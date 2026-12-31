//! Fan hosting: the recorder is the always-on process, so it owns the control loop and the fans keep following their
//! curves after the Buffer window is closed.
//!
//! One worker thread. While `enabled` (fans.json) and the helper is installed it starts the elevated helper through its
//! task (or reuses a running one), connects to its pipe and, once a second, reads the sensors, runs `ml_fans::curve::Engine`
//! and sends the changed speeds. Safety lives on two levels: the helper's own watchdog puts every control Buffer touched
//! to the fail-safe speed if we go quiet (recorder crash), and a clean stop or disable asks the helper to `quit`, which
//! hands every control back. Another fan program (FanControl, ...) pauses the controls it can fight us over.
//! `fans.json` is written only here, like rgb.json.

mod tune;

use crate::session::log;
use ml_fans::{
    client::{Client, SensorInfo},
    curve::{Engine, Out, Readings},
    discover::discover,
    install,
    model::{Preset, Setup},
    preset,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap},
    path::PathBuf,
    sync::{Arc, Condvar, Mutex, OnceLock},
    thread,
    time::{Duration, Instant},
};

#[derive(Serialize, Deserialize, Default)]
struct File {
    #[serde(default)]
    version: u32,
    #[serde(default)]
    enabled: bool,
    #[serde(default)]
    setup: Setup,
    /// named setups (curve profiles) and the one in use
    #[serde(default)]
    profiles: BTreeMap<String, Setup>,
    #[serde(default)]
    active_profile: Option<String>,
}

fn file_path() -> PathBuf {
    crate::config::data_dir().join("fans.json")
}

impl File {
    fn load() -> File {
        ml_core::store::load(&file_path())
    }

    fn save(&mut self) -> Result<(), String> {
        self.version = 1;
        ml_core::store::save(&file_path(), self)
    }
}

#[derive(Default)]
struct St {
    file: File,
    /// bumped by every outside request; the worker sleeps until it changes
    gen: u64,
    quit: bool,
    done: bool,
    connected: bool,
    admin: bool,
    version: String,
    error: String,
    sensors: Vec<SensorInfo>,
    readings: Readings,
    outputs: HashMap<String, f32>,
    taken: Vec<String>,
    failed: bool,
    /// other fan programs that are running: (name, they only touch the graphics card)
    conflicts: Vec<(&'static str, bool)>,
    /// `fans-hold`: the helper is being replaced or removed; nobody connects or starts it until then
    hold: Option<Instant>,
    /// the worker resets the curve engine at its next cycle
    reset_engine: bool,
    /// `fans-probe-start`: the worker spins each control up in turn and pairs it with the fan that answered
    probe_req: bool,
    /// `fans-probe-stop`: the running probe gives its fan back and ends within a second
    probe_stop: bool,
    probe: Probe,
    /// `fans-boost`: one control held at a speed until then (the setup wizard spins a fan so the user can see which it is);
    /// it ends by itself, so a page that goes away leaves nothing loud behind
    boost: Option<(String, f32, Instant)>,
    /// `fans-tune-*`: the microphone tuning, its progress and what the page asked for
    tune_req: tune::Req,
    tune: tune::Tune,
    /// the microphone the wizard's level meter listens to (it closes by itself when the page stops asking)
    mic: Option<crate::mic::Mic>,
}

/// Progress of the pairing probe, shown by the page.
#[derive(Serialize, Default, Clone)]
struct Probe {
    running: bool,
    done: bool,
    total: usize,
    index: usize,
    /// the control being tried now
    current: Option<String>,
    /// (control id, the fan sensor that answered, its rise in rpm)
    results: Vec<(String, Option<String>, f32)>,
    error: String,
}

pub struct Hub {
    st: Mutex<St>,
    cv: Condvar,
}

static HUB: OnceLock<Arc<Hub>> = OnceLock::new();

pub fn init() {
    let hub = Arc::new(Hub { st: Mutex::new(St { file: File::load(), ..St::default() }), cv: Condvar::new() });
    let w = hub.clone();
    thread::Builder::new().name("fans".into()).spawn(move || Worker { hub: w, client: None, engine: Engine::new(), sent: HashMap::new(), seen: 0, started: Instant::now(), failsafe: 100.0 }.run()).expect("spawn fans thread");
    let _ = HUB.set(hub);
}

/// Clean exit: the helper hands every control back and ends.
pub fn shutdown() {
    if let Some(h) = HUB.get() {
        h.shutdown();
    }
}

/// The shortcut: the next mode. `None` when there is nothing to switch (fans off, not connected).
pub fn next_preset() -> Option<Preset> {
    let h = HUB.get()?;
    let next = Preset::next(h.lock().file.setup.preset);
    (h.command("fans-preset", next.key())["ok"] == true).then_some(next)
}

/// The helper is being replaced or removed: the FPS overlay keeps away from it too.
/// For the table of known hardware: the board and its fan chip.
pub fn works() -> Vec<crate::share::Row> {
    let Some(h) = HUB.get() else { return vec![] };
    let st = h.lock();
    if !st.connected || st.readings.is_empty() {
        return vec![];
    }
    let bios = |v: &str| ml_eq::apo::hklm_string(r"HARDWARE\DESCRIPTION\System\BIOS", v).unwrap_or_default();
    let chip = |s: &&SensorInfo| matches!(s.hw_type.as_str(), "SuperIO" | "EmbeddedController");
    let turning = |hw: Option<&str>| st.sensors.iter().filter(chip).any(|s| hw.is_none_or(|h| s.hw == h) && s.kind == "fan" && st.readings.get(&s.id).is_some_and(|v| *v > 0.0));
    let controls = |hw: Option<&str>| st.sensors.iter().filter(chip).any(|s| hw.is_none_or(|h| s.hw == h) && s.kind == "control");
    let board = format!("{} {}", bios("BaseBoardManufacturer"), bios("BaseBoardProduct"));
    let mut v = vec![("board", board.clone(), "fans", turning(None)), ("board", board, "control", controls(None))];
    for s in st.sensors.iter().filter(chip) {
        v.push(("chip", s.hw.clone(), "fans", turning(Some(&s.hw))));
        v.push(("chip", s.hw.clone(), "control", controls(Some(&s.hw))));
    }
    v
}

/// For a report: the parts the helper found, how many fans, controls and temperatures each has, and which controls moved no fan.
pub fn hardware() -> String {
    let Some(h) = HUB.get() else { return String::new() };
    let st = h.lock();
    let mut parts: BTreeMap<(&str, &str), [usize; 4]> = BTreeMap::new();
    for s in &st.sensors {
        let n = parts.entry((&s.hw_type, &s.hw)).or_default();
        match s.kind.as_str() {
            "fan" => {
                n[0] += 1;
                n[1] += (st.readings.get(&s.id).is_some_and(|v| *v > 0.0)) as usize;
            }
            "control" => n[2] += 1,
            "temperature" => n[3] += 1,
            _ => {}
        }
    }
    let list: Vec<String> = parts.iter().filter(|(_, n)| n[0] + n[2] + n[3] > 0).map(|((t, hw), n)| format!("{hw} ({t}) {} fans, {} turning, {} controls, {} temperatures", n[0], n[1], n[2], n[3])).collect();
    let alone: Vec<&str> = st.probe.results.iter().filter(|r| r.1.is_none()).map(|r| r.0.as_str()).collect();
    format!("fans: {} | helper {} | {}{}{}{}", if !st.file.enabled { "off" } else if st.connected { "connected" } else { "not connected" }, if st.version.is_empty() { "-" } else { &st.version }, list.join("; "),
        if alone.is_empty() { String::new() } else { format!(" | no fan answered to {}", alone.join(", ")) },
        if st.conflicts.is_empty() { String::new() } else { format!(" | also running: {}", st.conflicts.iter().map(|c| c.0).collect::<Vec<_>>().join(", ")) },
        if st.error.is_empty() { String::new() } else { format!(" | {}", st.error) })
}

pub fn held() -> bool {
    HUB.get().is_some_and(|h| h.lock().held())
}

pub fn command(cmd: &str, arg: &str) -> Value {
    match HUB.get() {
        Some(h) => h.command(cmd, arg),
        None => json!({ "ok": false, "error": "fans are not available" }),
    }
}

fn err(e: impl ToString) -> Value {
    json!({ "ok": false, "error": e.to_string() })
}

impl Hub {
    fn lock(&self) -> std::sync::MutexGuard<'_, St> {
        self.st.lock().unwrap()
    }

    fn poke(&self, st: &mut St) {
        st.gen += 1;
        self.cv.notify_all();
    }

    /// A loaded profile starts the curves from scratch (their hysteresis memory belongs to the old ones).
    fn engine_reset(&self, st: &mut St) {
        st.reset_engine = true;
    }

    fn shutdown(&self) {
        let mut st = self.lock();
        st.quit = true;
        self.poke(&mut st);
        let _ = self.cv.wait_timeout_while(st, Duration::from_secs(10), |s| !s.done);
    }

    fn status(&self) -> Value {
        let (installed, st) = (install::installed(), self.lock());
        let values: BTreeMap<&String, f32> = st.readings.iter().map(|(k, v)| (k, *v)).collect();
        json!({
            "ok": true, "installed": installed, "enabled": st.file.enabled, "connected": st.connected, "admin": st.admin, "recorder": true,
            "version": st.version, "error": st.error, "downloadable": install::downloadable(), "dev_build": install::local_zip().is_some(),
            "conflicts": st.conflicts.iter().map(|(n, g)| json!({ "name": n, "gpu_only": g })).collect::<Vec<_>>(),
            "sensors": st.sensors.iter().map(|s| json!({ "id": s.id, "name": s.name, "hw": s.hw, "hw_type": s.hw_type, "kind": s.kind, "control": s.control })).collect::<Vec<_>>(),
            "probe": st.probe, "boost": st.boost.as_ref().filter(|b| b.2 > Instant::now()).map(|b| &b.0), "values": values, "outputs": st.outputs, "taken": st.taken, "failed": st.failed,
            "setup": st.file.setup, "profiles": st.file.profiles.keys().collect::<Vec<_>>(), "profile": st.file.active_profile,
            // the setup was changed since that profile was saved or loaded
            "profile_changed": st.file.active_profile.as_ref().and_then(|n| st.file.profiles.get(n)).is_some_and(|p| preset::differs(p, &st.file.setup)),
            "tune": st.tune,
        })
    }

    fn command(&self, cmd: &str, arg: &str) -> Value {
        match cmd {
            "fans-status" => self.status(),
            "fans-enable" => {
                let mut st = self.lock();
                st.file.enabled = true;
                st.error.clear();
                if let Err(e) = st.file.save() {
                    return err(e);
                }
                self.poke(&mut st);
                json!({ "ok": true })
            }
            "fans-disable" => {
                let mut st = self.lock();
                st.file.enabled = false;
                if let Err(e) = st.file.save() {
                    return err(e);
                }
                self.poke(&mut st);
                // the worker hands the controls back and stops the helper; wait for that (the caller may uninstall next)
                let _ = self.cv.wait_timeout_while(st, Duration::from_secs(10), |s| s.connected);
                json!({ "ok": true })
            }
            // while the app installs or removes the helper (at most 2 minutes, should the app disappear meanwhile)
            "fans-hold" | "fans-resume" => {
                let mut st = self.lock();
                st.hold = (cmd == "fans-hold").then(|| Instant::now() + Duration::from_secs(120));
                self.poke(&mut st);
                if cmd == "fans-hold" {
                    let _ = self.cv.wait_timeout_while(st, Duration::from_secs(10), |s| s.connected);
                }
                json!({ "ok": true })
            }
            "fans-setup-set" => match serde_json::from_str::<Setup>(arg) {
                Ok(setup) => {
                    let mut st = self.lock();
                    st.file.setup = setup;
                    st.refresh_preset();
                    if let Err(e) = st.file.save() {
                        return err(e);
                    }
                    self.poke(&mut st);
                    json!({ "ok": true })
                }
                Err(e) => err(format!("not a fan setup: {e}")),
            },
            // `fans-profile save|load|delete <name>`: a named copy of the whole setup (curves, mixes, controls)
            "fans-profile" => {
                let (action, name) = arg.trim().split_once(' ').unwrap_or((arg.trim(), ""));
                let name = name.trim().to_string();
                if name.is_empty() || name.len() > 60 {
                    return err("a profile needs a name of up to 60 characters");
                }
                let mut st = self.lock();
                match action {
                    "save" => {
                        let cur = st.file.setup.clone();
                        st.file.profiles.insert(name.clone(), cur);
                        st.file.active_profile = Some(name);
                    }
                    "load" => match st.file.profiles.get(&name).cloned() {
                        Some(p) => {
                            // the measurements and where the fans are belong to this PC, not to a profile
                            let old = std::mem::replace(&mut st.file.setup, p);
                            let s = &mut st.file.setup;
                            if old.tuned.is_some() {
                                s.tuned = old.tuned;
                            }
                            if !old.layout.is_empty() {
                                (s.layout, s.flow) = (old.layout, old.flow);
                            }
                            st.refresh_preset();
                            st.file.active_profile = Some(name);
                            self.engine_reset(&mut st);
                        }
                        None => return err("no such profile"),
                    },
                    "delete" => {
                        st.file.profiles.remove(&name);
                        if st.file.active_profile.as_deref() == Some(name.as_str()) {
                            st.file.active_profile = None;
                        }
                    }
                    _ => return err("unknown profile action"),
                }
                if let Err(e) = st.file.save() {
                    return err(e);
                }
                self.poke(&mut st);
                json!({ "ok": true })
            }
            // `fans-preset quiet|normal|performance|own`: a ready-made mode, or back to the user's own setup
            "fans-preset" => {
                let mut st = self.lock();
                if !st.file.enabled || !st.connected {
                    return err("the fan helper is not running");
                }
                let sensors = st.sensors.clone();
                match (arg.trim(), Preset::parse(arg.trim())) {
                    ("own", _) => preset::restore(&mut st.file.setup),
                    (_, Some(p)) => {
                        if let Err(e) = preset::apply(&mut st.file.setup, &sensors, p) {
                            return err(e);
                        }
                    }
                    _ => return err("usage: fans-preset quiet|normal|performance|own"),
                }
                if let Err(e) = st.file.save() {
                    return err(e);
                }
                self.engine_reset(&mut st);
                self.poke(&mut st);
                json!({ "ok": true, "setup": st.file.setup })
            }
            // the microphones, and with an id the level it hears now; asking again within 5 s keeps it listening
            "fans-mic" => {
                let id = arg.trim();
                if id.is_empty() {
                    let list: Vec<Value> = crate::endpoints::inputs().iter().map(|e| json!({ "id": e.id, "name": e.name })).collect();
                    return json!({ "ok": true, "mics": list, "default": crate::endpoints::default_capture() });
                }
                let mut st = self.lock();
                if id == "off" {
                    if let Some(m) = st.mic.take() {
                        m.close();
                    }
                    return json!({ "ok": true });
                }
                let same = st.mic.as_ref().is_some_and(|m| m.id == id && (m.alive() || !m.error().is_empty()));
                if !same {
                    if let Some(m) = st.mic.replace(crate::mic::Mic::open(id)) {
                        m.close();
                    }
                }
                let m = st.mic.as_ref().unwrap();
                m.keep(5);
                json!({ "ok": true, "db": m.now(), "error": m.error() })
            }
            "fans-tune-start" => {
                let mut st = self.lock();
                if !st.connected {
                    return err("the fan helper is not running");
                }
                if let Some((name, _)) = st.conflicts.first() {
                    return err(format!("{name} is running"));
                }
                if st.tune.running || st.probe.running {
                    return err("already running");
                }
                if arg.trim().is_empty() {
                    return err("usage: fans-tune-start <microphone id>|none|quick");
                }
                if let Some(m) = st.mic.take() {
                    m.close();
                }
                st.boost = None;
                st.tune = tune::Tune { running: true, mic: !["none", "quick"].contains(&arg.trim()), ..Default::default() };
                st.tune_req = tune::Req { mic: Some(arg.trim().to_string()), beat: Some(Instant::now()), ..Default::default() };
                self.poke(&mut st);
                json!({ "ok": true })
            }
            "fans-tune-beat" => {
                let mut st = self.lock();
                st.tune_req.beat = Some(Instant::now());
                json!({ "ok": true, "tune": st.tune })
            }
            // `skip` ends only the part under load and keeps the noise result
            "fans-tune-stop" | "fans-tune-skip" => {
                let mut st = self.lock();
                if cmd == "fans-tune-skip" {
                    st.tune_req.skip = true;
                    self.poke(&mut st);
                } else {
                    st.tune_req.stop = true;
                    self.poke(&mut st);
                    let _ = self.cv.wait_timeout_while(st, Duration::from_secs(6), |s| s.tune.running);
                }
                json!({ "ok": true })
            }
            // spins every board control up in turn and pairs it with the fan that answered (the page asks first: it is audible)
            "fans-probe-start" => {
                let mut st = self.lock();
                if !st.connected {
                    return err("the fan helper is not running");
                }
                if st.conflicts.iter().any(|(_, gpu_only)| !gpu_only) {
                    return err("another fan program is running");
                }
                if st.probe.running || st.tune.running {
                    return err("already running");
                }
                st.probe = Probe { running: true, ..Probe::default() };
                st.probe_req = true;
                st.probe_stop = false;
                self.poke(&mut st);
                json!({ "ok": true })
            }
            // waits until the fan being tried is handed back, so the caller sees the final state
            "fans-probe-stop" => {
                let mut st = self.lock();
                st.probe_stop = true;
                self.poke(&mut st);
                let _ = self.cv.wait_timeout_while(st, Duration::from_secs(5), |s| s.probe.running);
                json!({ "ok": true })
            }
            // `fans-boost <control id> <percent> <seconds>` holds one control at a speed for at most 15 s (the page renews it
            // while a wizard step is open); `fans-boost off` ends it at once
            "fans-boost" => {
                let mut st = self.lock();
                if arg.trim() == "off" {
                    st.boost = None;
                    self.poke(&mut st);
                    return json!({ "ok": true });
                }
                let mut it = arg.trim().rsplitn(3, ' ');
                let (Some(secs), Some(pct), Some(id)) = (it.next(), it.next(), it.next()) else { return err("usage: fans-boost <id> <percent> <seconds>") };
                let (Ok(secs), Ok(pct)) = (secs.parse::<f32>(), pct.parse::<f32>()) else { return err("bad number") };
                if !st.connected {
                    return err("the fan helper is not running");
                }
                if st.probe.running || st.tune.running {
                    return err("a test is running");
                }
                if !st.file.setup.controls.iter().any(|c| c.id == id) {
                    return err("no such control");
                }
                if st.conflicts.iter().any(|(_, gpu_only)| !gpu_only || id.starts_with("/gpu")) {
                    return err("another fan program is running");
                }
                st.boost = Some((id.to_string(), pct.clamp(0.0, 100.0), Instant::now() + Duration::from_secs_f32(secs.clamp(1.0, 15.0))));
                self.poke(&mut st);
                json!({ "ok": true })
            }
            "fans-import-find" => json!({ "ok": true, "paths": ml_fans::import::candidates().iter().map(|p| p.to_string_lossy()).collect::<Vec<_>>() }),
            // reads a FanControl configuration and returns what it would become; nothing is applied (the page applies it)
            "fans-import" => {
                let path = arg.trim().trim_matches('"');
                let text = match std::fs::read_to_string(path) {
                    Ok(t) => t,
                    Err(e) => return err(format!("cannot read {path}: {e}")),
                };
                let st = self.lock();
                match ml_fans::import::from_fancontrol(&text, &st.sensors, &st.file.setup) {
                    Ok(r) => json!({ "ok": true, "controls": r.controls, "curves": r.curves, "mixes": r.mixes, "hidden": r.hidden, "notes": r.notes, "setup": r.setup }),
                    Err(e) => err(e),
                }
            }
            "fans-detect" => {
                let mut st = self.lock();
                let sensors = st.sensors.clone();
                let added = discover(&mut st.file.setup, &sensors);
                if added > 0 {
                    st.refresh_preset();
                    let _ = st.file.save();
                    self.poke(&mut st);
                }
                json!({ "ok": true, "added": added })
            }
            _ => err("unknown fans command"),
        }
    }
}

impl St {
    fn held(&self) -> bool {
        self.hold.is_some_and(|t| t > Instant::now())
    }

    /// A mode's curves depend on which fans there are, where they sit and what was measured: made again after a change.
    fn refresh_preset(&mut self) {
        if let Some(p) = self.file.setup.preset {
            let sensors = self.sensors.clone();
            let _ = preset::apply(&mut self.file.setup, &sensors, p);
        }
    }
}

struct Worker {
    hub: Arc<Hub>,
    client: Option<Client>,
    engine: Engine,
    /// what the helper was last given per control (so unchanged speeds are not sent again)
    sent: HashMap<String, f32>,
    seen: u64,
    started: Instant,
    /// the fail-safe speed the helper knows
    failsafe: f32,
}

/// A processor or graphics card this warm must not have a fan stopped by the wizard.
const HOT: f32 = 85.0;

fn too_hot(r: &Readings) -> bool {
    r.iter().any(|(id, v)| id.contains("/temperature/") && ["/amdcpu", "/intelcpu", "/gpu"].iter().any(|p| id.starts_with(p)) && *v >= HOT)
}

impl Worker {
    fn run(mut self) {
        loop {
            let (quit, enabled, setup) = {
                let mut st = self.hub.lock();
                if std::mem::take(&mut st.reset_engine) {
                    self.engine.reset();
                    self.sent.clear();
                }
                (st.quit, st.file.enabled && !st.held(), st.file.setup.clone())
            };
            if quit {
                self.hand_back();
                break;
            }
            if !enabled || !install::installed() {
                if self.client.is_some() {
                    self.hand_back();
                }
                self.set_connected(false, "");
                self.wait(Duration::from_secs(2));
                continue;
            }
            if self.client.is_some() && std::mem::take(&mut self.hub.lock().probe_req) {
                let r = self.probe();
                // the probe moved the fans behind the curves' back: whatever its end, everything is sent again
                self.sent.clear();
                self.engine.reset();
                if let Err(e) = r {
                    log(&format!("fans probe: {e}"));
                    let current = self.hub.lock().probe.current.take();
                    if let (Some(id), Some(c)) = (current, self.client.as_mut()) {
                        let _ = c.release(&[id]);
                    }
                    let mut st = self.hub.lock();
                    st.probe.running = false;
                    st.probe.done = true;
                    st.probe.error = e;
                    self.hub.cv.notify_all();
                }
                continue;
            }
            if self.client.is_some() {
                let mic = self.hub.lock().tune_req.mic.take();
                if let Some(mic) = mic {
                    self.tune(mic);
                    // every fan goes back to what drives it
                    self.sent.clear();
                    self.engine.reset();
                    if let (Ok(s), Some(c)) = (self.auto_controls(), self.client.as_mut()) {
                        let _ = c.release(&s);
                    }
                    continue;
                }
            }
            if self.client.is_none() {
                if let Err(e) = self.connect(&setup) {
                    self.set_connected(false, &e);
                    self.wait(Duration::from_secs(3));
                    continue;
                }
            }
            if let Err(e) = self.tick(&setup) {
                log(&format!("fans: {e}"));
                self.client = None;
                self.sent.clear();
                self.set_connected(false, &e);
            }
            self.wait(Duration::from_secs(1));
        }
        let mut st = self.hub.lock();
        st.done = true;
        self.hub.cv.notify_all();
    }

    /// Controls the board or the card drives itself.
    fn auto_controls(&self) -> Result<Vec<String>, String> {
        let st = self.hub.lock();
        let v: Vec<String> = st.file.setup.controls.iter().filter(|c| c.mode == ml_fans::model::Mode::Auto && st.taken.contains(&c.id)).map(|c| c.id.clone()).collect();
        if v.is_empty() { Err("none".into()) } else { Ok(v) }
    }

    fn wait(&mut self, d: Duration) {
        let seen = self.seen;
        let st = self.hub.lock();
        let (st, _) = self.hub.cv.wait_timeout_while(st, d, |s| s.gen == seen && !s.quit).unwrap();
        self.seen = st.gen;
    }

    fn set_connected(&self, on: bool, error: &str) {
        let mut st = self.hub.lock();
        st.connected = on;
        if !error.is_empty() && st.error != error.to_string() {
            crate::trouble::note("fans", &error.to_string());
        }
        st.error = error.to_string();
        if !on {
            st.taken.clear();
            st.outputs.clear();
            // the last temperatures must not look live
            st.readings.clear();
        }
        self.hub.cv.notify_all();
    }

    fn connect(&mut self, setup: &Setup) -> Result<(), String> {
        let mut c = match Client::connect() {
            Ok(c) => c,
            Err(_) => {
                install::start()?;
                let mut got = None;
                // opening the hardware takes longer while another program (OpenRGB) scans the same bus
                for _ in 0..140 {
                    if self.hub.lock().quit {
                        break;
                    }
                    thread::sleep(Duration::from_millis(250));
                    if let Ok(c) = Client::connect() {
                        got = Some(c);
                        break;
                    }
                }
                got.ok_or_else(|| "the fan helper did not come up".to_string())?
            }
        };
        let (version, admin) = c.hello()?;
        // if we ever go quiet (a crash) the helper puts what we touched to the fail-safe speed on its own
        c.failsafe(setup.failsafe, 10.0)?;
        self.failsafe = setup.failsafe;
        let sensors = c.list()?;
        {
            let mut st = self.hub.lock();
            st.version = version;
            st.admin = admin;
            let added = discover(&mut st.file.setup, &sensors);
            st.sensors = sensors;
            if added > 0 {
                log(&format!("fans: {added} new controls found"));
                st.refresh_preset();
                let _ = st.file.save();
            }
        }
        self.client = Some(c);
        self.sent.clear();
        self.engine.reset();
        Ok(())
    }

    fn tick(&mut self, setup: &Setup) -> Result<(), String> {
        let c = self.client.as_mut().ok_or("not connected")?;
        if self.failsafe != setup.failsafe {
            c.failsafe(setup.failsafe, 10.0)?;
            self.failsafe = setup.failsafe;
        }
        let reading = c.read()?;
        let procs = crate::away::snapshot();
        let conflicts = crate::away::fan_conflicts(&procs);
        let now = self.started.elapsed().as_secs_f64();
        let mut steps = self.engine.step(setup, now, &reading.values);
        // a wizard boost replaces that one control's curve until it runs out
        let boost = {
            let mut st = self.hub.lock();
            if st.boost.as_ref().is_some_and(|b| b.2 <= Instant::now() || (b.1 < 50.0 && too_hot(&reading.values))) {
                st.boost = None;
            }
            st.boost.clone()
        };
        if let Some((bid, pct, _)) = &boost {
            match steps.iter_mut().find(|(id, _)| id == bid) {
                Some(s) => s.1 = Out::Set(*pct),
                None => steps.push((bid.clone(), Out::Set(*pct))),
            }
        }
        let (mut set, mut release) = (Vec::new(), Vec::new());
        for (id, out) in steps {
            let blocked = conflicts.iter().any(|(_, gpu_only)| !gpu_only || id.starts_with("/gpu"));
            match out {
                Out::Set(p) if !blocked => {
                    let p = p.clamp(0.0, 100.0);
                    let unchanged = self.sent.get(&id).is_some_and(|s| (s - p).abs() < 0.5) && reading.taken.contains(&id);
                    if !unchanged {
                        self.sent.insert(id.clone(), p);
                        set.push((id, p));
                    }
                }
                _ => {
                    self.sent.remove(&id);
                    if reading.taken.contains(&id) {
                        release.push(id);
                    }
                }
            }
        }
        if reading.failed {
            // the helper's watchdog fired while we were away: everything must be sent again
            self.sent.clear();
        }
        if !set.is_empty() {
            c.set(&set)?;
        }
        if !release.is_empty() {
            c.release(&release)?;
        }
        let mut st = self.hub.lock();
        st.connected = true;
        st.error.clear();
        st.readings = reading.values;
        st.outputs = self.engine.outputs.clone();
        if let Some((id, pct, _)) = boost {
            st.outputs.insert(id, pct);
        }
        st.taken = reading.taken;
        st.failed = reading.failed;
        st.conflicts = conflicts;
        self.hub.cv.notify_all();
        Ok(())
    }

    /// One second of the probe; an error when it has to end now (stopped by the user, turned off, Buffer closing, another
    /// fan program started).
    fn probe_wait(&self) -> Result<(), String> {
        let st = self.hub.lock();
        let (st, _) = self.hub.cv.wait_timeout_while(st, Duration::from_secs(1), |s| !s.quit && !s.probe_stop && s.file.enabled).unwrap();
        if st.quit || st.probe_stop || !st.file.enabled {
            return Err("stopped".into());
        }
        drop(st);
        match crate::away::fan_conflicts(&crate::away::snapshot()).iter().find(|c| !c.1) {
            Some((name, _)) => Err(format!("{name} is running")),
            None => Ok(()),
        }
    }

    /// Pairs every board control with the fan that answers when it is driven to 100 %. The curve loop is paused meanwhile;
    /// the helper's watchdog stays fed by the one-second reads. GPU controls are left alone (they are paired by number).
    fn probe(&mut self) -> Result<(), String> {
        let (ctls, sensors): (Vec<String>, Vec<SensorInfo>) = {
            let st = self.hub.lock();
            (st.file.setup.controls.iter().filter(|c| !c.id.starts_with("/gpu")).map(|c| c.id.clone()).collect(), st.sensors.clone())
        };
        let fans: Vec<&str> = sensors.iter().filter(|s| s.kind == "fan").map(|s| s.id.as_str()).collect();
        self.hub.lock().probe.total = ctls.len();
        let rpms = |r: &ml_fans::client::Reading| -> Vec<(String, f32)> { fans.iter().filter_map(|f| r.values.get(*f).map(|v| (f.to_string(), *v))).collect() };
        let mut turned = std::collections::BTreeSet::new();
        for (i, id) in ctls.iter().enumerate() {
            {
                let mut st = self.hub.lock();
                st.probe.index = i;
                st.probe.current = Some(id.clone());
                self.hub.cv.notify_all();
            }
            // several readings before and after: some boards read 0 now and then while the fan spins
            let mut before = vec![rpms(&self.client.as_mut().ok_or("not connected")?.read()?)];
            for _ in 0..2 {
                self.probe_wait()?;
                before.push(rpms(&self.client.as_mut().ok_or("not connected")?.read()?));
            }
            self.client.as_mut().ok_or("not connected")?.set(&[(id.clone(), 100.0)])?;
            let mut after = vec![];
            for _ in 0..7 {
                self.probe_wait()?;
                after.push(rpms(&self.client.as_mut().ok_or("not connected")?.read()?));
            }
            for (f, v) in before.iter().chain(&after).flatten() {
                if *v > 0.0 {
                    turned.insert(f.clone());
                }
            }
            self.client.as_mut().ok_or("not connected")?.release(&[id.clone()])?;
            let found = ml_fans::pair::answering_fan(&ml_fans::pair::settled(&before), &ml_fans::pair::settled(&after[after.len() - 3..]), 150.0);
            self.hub.lock().probe.results.push((id.clone(), found.as_ref().map(|f| f.0.clone()), found.map_or(0.0, |f| f.1)));
            // the fan slows down again before the next one is tried
            for _ in 0..2 {
                self.probe_wait()?;
                self.client.as_mut().ok_or("not connected")?.read()?;
            }
        }
        let mut st = self.hub.lock();
        ml_fans::pair::one_each(&mut st.probe.results);
        let results = st.probe.results.clone();
        for (id, fan, _) in results {
            let Some(c) = st.file.setup.controls.iter_mut().find(|c| c.id == id) else { continue };
            match fan {
                // it answered: it is paired, and it is plainly a real fan
                Some(fan) => {
                    c.fan = Some(fan);
                    c.hidden = false;
                }
                // driven to 100 % and nothing moved, and its own speed sensor read 0 the whole time: an empty header (this is proof, unlike
                // a single 0 in a list; the page lists hidden ones, and Detect shows one again when a fan is plugged in)
                None if c.fan.as_ref().is_some_and(|f| !turned.contains(f)) => c.hidden = true,
                None => {}
            }
        }
        st.refresh_preset();
        let _ = st.file.save();
        st.probe.running = false;
        st.probe.done = true;
        st.probe.current = None;
        self.hub.cv.notify_all();
        Ok(())
    }

    /// Hands every control back and stops the helper (it releases them with SetDefault before it exits); with the FPS overlay
    /// still on it only lets go of the fans.
    fn hand_back(&mut self) {
        if let Some(c) = self.client.take() {
            install::leave(c);
        }
        self.sent.clear();
        self.engine.reset();
        self.set_connected(false, "");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_hot_processor_or_card_forbids_stopping_a_fan() {
        let r = |id: &str, v: f32| Readings::from([(id.to_string(), v)]);
        assert!(too_hot(&r("/amdcpu/0/temperature/2", 90.0)));
        assert!(too_hot(&r("/gpu-nvidia/0/temperature/0", 85.0)));
        assert!(!too_hot(&r("/gpu-nvidia/0/temperature/0", 60.0)));
        assert!(!too_hot(&r("/lpc/nct6797d/0/temperature/4", 110.0)), "unused board inputs read nonsense");
        assert!(!too_hot(&r("/gpu-nvidia/0/load/0", 99.0)), "a load is not a temperature");
    }
}
