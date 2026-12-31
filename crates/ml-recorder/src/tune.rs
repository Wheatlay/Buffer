//! Tuning: the graphics card's voltage curve, clocks and power, the processor's Curve Optimizer and limits.
//!
//! The elevated helper (shared with the fans, own pipe) writes; this thread decides what is set when. The rules:
//! - Something new is only TRIED: after `TRIAL` it goes back to what was kept before, unless the user keeps it. A picture that is
//!   gone or a PC that froze needs nobody to click anything.
//! - What was kept is set again at every start, but not after the PC went down hard or the graphics driver hung while it was in
//!   use: then it is on hold, everything stays as the PC came, and the page says so.
//! - Another card or processor than it was made for: on hold too.
//! - Turning it off, or quitting Buffer, gives both back.
//!
//! What the hardware can do comes from the helper as a list (`knobs`), plus the two settings Windows has for any processor (`plan.rs`).
//! A notebook can use another profile on battery.
//!
//! The driver forgets everything when the PC restarts, so there is nothing to clean up after a crash; the power plan is put back.
//! `tune.json` is written only here.

mod bench;
mod check;
mod events;
mod plan;
mod drives;
mod ram;

use crate::session::log;
use ml_fans::install;
use ml_tune::{client::Client, model::{drifted, knob, Cpu, File, Profile, Tune, Wishes}};
use serde_json::{json, Value};
use std::{
    sync::{mpsc, Mutex, OnceLock},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const TRIAL: Duration = Duration::from_secs(20);
/// How often it is checked that the driver still has what was set.
const WATCH: Duration = Duration::from_secs(10);
/// After a start of Windows: a moment to click "turn off" before anything is set.
const SETTLE: Duration = Duration::from_secs(20);

enum Req {
    /// the last one: a step of the automatic search, never more than a trial
    Try(Tune, Option<String>, bool),
    /// a finished search: a profile of its own, nothing is set
    Store(Profile),
    Keep(bool),
    Resume(bool),
    Enable(bool),
    Save(String),
    Delete(String),
    /// the profile for running on battery
    Battery(Option<String>),
    /// the shortcut: stock, then one profile after the other
    Next,
    /// what the memory sticks say about themselves
    Ram,
    /// how the SATA drives are
    Drives,
    Quit,
}

/// What the page reads; the worker owns the rest.
#[derive(Default)]
struct Shown {
    file: File,
    /// null = not asked yet
    chips: Value,
    sata: Value,
    now: Tune,
    connected: bool,
    ready: bool,
    error: String,
    info: Value,
    live: Value,
    trial: Option<Instant>,
    note: String,
    /// (has a battery, runs on it, its own profile is in use)
    battery: (bool, bool, bool),
    /// when the page asked last
    seen: Option<Instant>,
}

struct Hub {
    st: Mutex<Shown>,
    tx: Mutex<mpsc::Sender<(Req, mpsc::Sender<Result<(), String>>)>>,
    check: check::Check,
    bench: bench::Bench,
}

static HUB: OnceLock<Hub> = OnceLock::new();

fn path() -> std::path::PathBuf {
    crate::config::data_dir().join("tune.json")
}

fn uptime_ms() -> u64 {
    unsafe { windows_sys::Win32::System::SystemInformation::GetTickCount64() }
}

/// When this Windows was started, in seconds. It moves a little when the clock is set: compare with `same_boot`.
fn booted() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0).saturating_sub(uptime_ms() / 1000)
}

fn same_boot(a: u64, b: u64) -> bool {
    a.abs_diff(b) < 120
}

pub fn init() {
    let (tx, rx) = mpsc::channel();
    let file: File = ml_core::store::load(&path());
    let _ = HUB.set(Hub { st: Mutex::new(Shown { file: file.clone(), ..Shown::default() }), tx: Mutex::new(tx), check: Default::default(), bench: Default::default() });
    thread::Builder::new().name("tune".into()).spawn(move || Worker::new(file).run(rx)).expect("spawn tune thread");
}

/// Clean exit: card and processor are given back.
pub fn shutdown() {
    if let Some(h) = HUB.get() {
        h.check.stop();
        h.bench.stop();
        let _ = ask(h, Req::Quit, Duration::from_secs(8));
    }
}

/// The shortcut. The name of what is set now ("" = stock); `None` when there is nothing to switch, or something is being tried.
pub fn next_profile() -> Option<String> {
    let h = HUB.get()?;
    ask(h, Req::Next, Duration::from_secs(12)).ok()?;
    Some(h.st.lock().unwrap().file.active.clone().unwrap_or_default())
}

/// For the table of known hardware (`share.rs`): only what was really asked, so nothing before the page or a setting needed it.
pub fn works() -> Vec<crate::share::Row> {
    let Some(h) = HUB.get() else { return vec![] };
    let (info, live, chips, sata) = {
        let st = h.st.lock().unwrap();
        if !st.ready || !st.live["cpu"].is_object() {
            return vec![];
        }
        (st.info.clone(), st.live.clone(), st.chips.clone(), st.sata.clone())
    };
    let some = |v: &Value| v.as_array().is_some_and(|a| !a.is_empty()) || v.as_object().is_some_and(|o| !o.is_empty());
    let name = |k: &str| info[k]["name"].as_str().unwrap_or("").to_string();
    let (cpu, gpu, mem) = (name("cpu"), name("gpu"), &live["cpu"]["mem"]);
    let mut v = vec![("cpu", cpu.clone(), "limits", some(&live["cpu"]["limits"])), ("cpu", cpu.clone(), "timings", mem["cl"].is_number()), ("cpu", cpu.clone(), "tuning", some(&info["cpu"]["knobs"]) || some(&info["cpu"]["co"]))];
    if cpu.contains("Ryzen") {
        v.push(("cpu", cpu, "fabric", mem["fclk"].is_number()));
    }
    v.push(("gpu", gpu, "tuning", some(&info["gpu"]["curve"]) || some(&info["gpu"]["knobs"])));
    if let Some(c) = chips.as_array() {
        v.extend(ram::sticks().iter().map(|s| ("stick", s.part.clone(), "chips", c.iter().any(|c| c["part"].as_str().is_some_and(|p| p.trim() == s.part.trim()) && c["chips"].is_string()))));
    }
    if !sata.is_null() {
        v.extend(drives::list(&sata).into_iter().filter(|d| !d.asleep).map(|d| ("drive", d.name, "health", d.bad.is_some())));
    }
    v
}

/// For a report: which hardware, what it lists and what is set. No serial numbers.
pub fn hardware() -> String {
    let Some(h) = HUB.get() else { return String::new() };
    // nobody may have looked at the page yet: ask now, for a few seconds at most
    let until = Instant::now() + Duration::from_secs(6);
    loop {
        let mut st = h.st.lock().unwrap();
        if !st.file.enabled || st.ready && st.live["cpu"].is_object() || Instant::now() > until {
            break;
        }
        st.seen = Some(Instant::now());
        drop(st);
        thread::sleep(Duration::from_millis(200));
    }
    if h.st.lock().unwrap().ready {
        let _ = ask(h, Req::Ram, Duration::from_secs(6));
        let _ = ask(h, Req::Drives, Duration::from_secs(6));
    }
    let st = h.st.lock().unwrap();
    let said = |v: &Value| if v.is_null() { "not read".to_string() } else { v.to_string() };
    let sticks: Vec<String> = ram::sticks().iter().map(|s| format!("{} {} {} GB at {} of {}", s.part, s.kind, s.gb, s.speed, s.rated)).collect();
    let yes = |on: bool| if on { "yes" } else { "no" };
    let disks: Vec<String> = drives::list(&st.sata).iter().map(|d| format!("{} {}: temperature {}, life {}, health {}", d.kind, d.name, if d.asleep { "asleep" } else { yes(d.temp.is_some()) }, yes(d.life.is_some()), yes(d.bad.is_some()))).collect();
    let read = format!("limits: {}\nmemory: {}\nsticks: {}\nchips: {}\ndrives: {}", said(&st.live["cpu"]["limits"]), said(&st.live["cpu"]["mem"]), sticks.join("; "), said(&st.chips), disks.join("; "));
    let part = |k: &str| {
        let i = &st.info[k];
        let knobs: Vec<String> = i["knobs"].as_array().into_iter().flatten().map(|k| format!("{} {}..{} own {} now {} {}", k["k"].as_str().unwrap_or(""), k["lo"], k["hi"], k["own"], k["now"], k["unit"].as_str().unwrap_or(""))).collect();
        format!("{k}: {} | driver {} | curve {} | margins {} | {}{}", i["name"].as_str().unwrap_or("not read yet"), i["driver"].as_str().unwrap_or("-"), i["curve"].as_array().map_or(0, |c| c.len()), i["co"].as_array().map_or(0, |c| c.len()), knobs.join("; "), i["error"].as_str().map(|e| format!(" | {e}")).unwrap_or_default())
    };
    format!("{}\n{}\n{read}\ntuning: {} | set {} | hold {:?} | {}", part("gpu"), part("cpu"), if st.file.enabled { "on" } else { "off" }, serde_json::to_string(&st.now).unwrap_or_default(), st.file.held, st.error)
}

fn ask(h: &Hub, r: Req, wait: Duration) -> Result<(), String> {
    let (tx, rx) = mpsc::channel();
    h.tx.lock().unwrap().send((r, tx)).map_err(|_| "tuning has stopped".to_string())?;
    rx.recv_timeout(wait).map_err(|_| "no answer".to_string())?
}

pub fn command(cmd: &str, arg: &str) -> Value {
    let err = |e: String| json!({ "ok": false, "error": e });
    let Some(h) = HUB.get() else { return err("tuning is not available".into()) };
    let name = || {
        let n: String = arg.trim().chars().take(32).collect();
        if n.is_empty() { Err("no name".to_string()) } else { Ok(n) }
    };
    let on = arg.trim() == "true";
    let r = match cmd {
        "tune-status" => Ok(None),
        // the readings alone, for the page's gauges: asked for several times a second
        "tune-live" => {
            let mut st = h.st.lock().unwrap();
            st.seen = Some(Instant::now());
            return json!({ "ok": true, "live": st.live, "memory": bench::used() });
        }
        "tune-memory" => {
            match arg.trim() {
                "speed" | "errors" => h.bench.start(arg.trim(), core_masks().len()),
                _ => h.bench.stop(),
            }
            Ok(None)
        }
        "tune-next" => Ok(Some(Req::Next)),
        "tune-ram" => Ok(Some(Req::Ram)),
        "tune-drives" => {
            // without the helper (starting, or an older one) the NVMe drives still answer
            let _ = ask(h, Req::Drives, Duration::from_secs(6));
            let sata = h.st.lock().unwrap().sata.clone();
            return json!({ "ok": true, "drives": drives::list(&sata) });
        }
        // {"tune":{..},"profile":"name"}: tried out, unless it is stock or a saved profile, which has been kept before
        "tune-try" => serde_json::from_str::<Value>(arg).map_err(|e| e.to_string()).and_then(|q| {
            let t = serde_json::from_value(q["tune"].clone()).map_err(|e| format!("not a setting: {e}"))?;
            Ok(Some(Req::Try(t, q["profile"].as_str().map(String::from), q["search"] == true)))
        }),
        "tune-keep" => Ok(Some(Req::Keep(on))),
        "tune-resume" => Ok(Some(Req::Resume(on))),
        "tune-enable" => Ok(Some(Req::Enable(on))),
        "tune-store" => serde_json::from_str::<Profile>(arg).map_err(|e| format!("not a profile: {e}")).and_then(|p| if p.name.trim().is_empty() || p.name.chars().count() > 32 || p.made.to_string().len() > 4000 { Err("not a profile".into()) } else { Ok(Some(Req::Store(p))) }),
        "tune-save" => name().map(|n| Some(Req::Save(n))),
        "tune-delete" => name().map(|n| Some(Req::Delete(n))),
        "tune-battery" => serde_json::from_str(arg).map_err(|e| e.to_string()).map(|b| Some(Req::Battery(b))),
        "tune-check" => {
            if on { h.check.start(core_masks()) } else { h.check.stop() }
            Ok(None)
        }
        _ => Err("unknown tuning command".into()),
    };
    match r {
        Err(e) => return err(e),
        Ok(Some(q)) => {
            h.st.lock().unwrap().seen = Some(Instant::now());
            if let Err(e) = ask(h, q, Duration::from_secs(12)) {
                return err(e);
            }
        }
        Ok(None) => {}
    }
    let (installed, current) = (install::installed(), install::has(ml_tune::HELPER));
    let mut st = h.st.lock().unwrap();
    st.seen = Some(Instant::now());
    let f = &st.file;
    json!({ "ok": true, "installed": installed, "current": current, "can_install": install::downloadable() || install::local_zip().is_some(),
        "enabled": f.enabled, "connected": st.connected, "ready": st.ready, "error": st.error, "info": st.info, "live": st.live, "now": st.now, "kept": f.kept,
        "active": f.active, "profiles": f.profiles, "held": f.held, "note": st.note, "bios": f.bios, "battery": { "has": st.battery.0, "on": st.battery.1, "used": st.battery.2, "profile": f.battery },
        "trial": st.trial.map(|t| t.saturating_duration_since(Instant::now()).as_secs_f32().ceil()),
        "afterburner": crate::away::snapshot().iter().any(|p| p == "msiafterburner.exe"), "check": h.check.report(), "ram": ram::sticks(), "chips": st.chips, "bench": h.bench.report(), "memory": bench::used() })
}

/// The threads of each core as bit masks.
fn core_masks() -> Vec<usize> {
    let of = crate::fps::core_of();
    let mut m = vec![0usize; of.iter().max().map_or(0, |c| c + 1)];
    of.iter().enumerate().for_each(|(t, c)| m[*c] |= 1 << t);
    m.retain(|x| *x != 0);
    m
}

struct Worker {
    file: File,
    client: Option<Client>,
    starting: Option<Instant>,
    retry: Instant,
    born: Instant,
    info: Value,
    ready: bool,
    /// what this connection has set; None = nothing yet, the card is as we found it
    applied: Option<Tune>,
    applied_at: Instant,
    checked: Instant,
    fixes: u32,
    trial: Option<(Tune, Option<String>, Instant)>,
    /// something must be given back although nothing is wanted (a trial the last run did not survive)
    clean: bool,
    idle: Instant,
    /// (has a battery, runs on it), and whether something else was picked by hand since the plug was pulled
    power: (bool, bool),
    power_at: Instant,
    by_hand: bool,
    told: bool,
    /// the highest clock a core was read at, MHz
    seen: u32,
}

impl Worker {
    fn new(file: File) -> Worker {
        let now = Instant::now();
        Worker { clean: file.trying, file, client: None, starting: None, retry: now, born: now, info: Value::Null, ready: false, applied: None, applied_at: now, checked: now, fixes: 0, trial: None, idle: now, power: plan::battery(), power_at: now, by_hand: false, told: false, seen: 0 }
    }

    fn say(&self, f: impl FnOnce(&mut Shown)) {
        if let Some(h) = HUB.get() {
            f(&mut h.st.lock().unwrap());
        }
    }

    fn save(&self) {
        if let Err(e) = ml_core::store::save(&path(), &self.file) {
            log(&format!("tune.json: {e}"));
        }
        self.show();
    }

    fn show(&self) {
        self.say(|s| {
            s.file = self.file.clone();
            s.now = self.target();
            s.trial = self.trial.as_ref().map(|t| t.2);
            s.connected = self.client.is_some();
            s.ready = self.ready;
            s.battery = (self.power.0, self.power.1, self.on_battery().is_some());
        });
    }

    /// What should be set now.
    fn target(&self) -> Tune {
        match &self.trial {
            Some((t, ..)) => t.clone(),
            None if self.file.enabled && self.file.held.is_empty() => match self.on_battery() {
                Some(n) => self.file.profile(n).map(|p| p.tune.clone().sane(&self.info)).unwrap_or_default(),
                None => self.file.kept.clone(),
            },
            None => Tune::default(),
        }
    }

    /// The profile that counts because the plug is out ("" = stock).
    fn on_battery(&self) -> Option<&str> {
        self.file.battery.as_deref().filter(|_| self.power.1 && !self.by_hand)
    }

    /// What the helper says about the processor, completed: what it was set to when Windows started (the helper may have been restarted
    /// since), and what Windows itself offers.
    fn adopt(&mut self, mut cpu: Value) {
        if !cpu.is_object() {
            cpu = json!({ "name": "", "can": false });
        }
        let mut knobs = cpu["knobs"].as_array().cloned().unwrap_or_default();
        if same_boot(self.file.bios_at, booted()) {
            for k in &mut knobs {
                if let Some(v) = k["k"].as_str().and_then(|n| self.file.bios.set.get(n)) {
                    k["own"] = json!(v);
                }
            }
        }
        if let Some(now) = plan::read() {
            let own = self.file.plan.clone().filter(|p| p.scheme == now.scheme).unwrap_or_else(|| now.clone());
            knobs.extend(plan::knobs(&own, &now, self.seen));
        }
        cpu["knobs"] = json!(knobs);
        self.info["cpu"] = cpu;
    }

    /// The Windows power plan gets what `t` wants of it, or its own values back.
    fn plan(&mut self, t: &Tune) -> Result<(), String> {
        let wish = plan::KEYS.iter().any(|k| t.cpu.set.contains_key(*k));
        if !wish && self.file.plan.is_none() {
            return Ok(());
        }
        let now = plan::read().ok_or("Windows has no power plan")?;
        // another plan was chosen meanwhile: the old one gets its values back
        if let Some(old) = self.file.plan.take_if(|p| !wish || p.scheme != now.scheme) {
            let r = plan::write(&old);
            self.save();
            r?;
            if !wish {
                return Ok(());
            }
        }
        if self.file.plan.is_none() {
            self.file.plan = Some(now.clone());
            self.save();                                      // before anything is changed
        }
        let to = plan::wanted(self.file.plan.as_ref().unwrap(), t);
        if to != now {
            plan::write(&to)?;
            if plan::read().as_ref() != Some(&to) {
                return Err("Windows kept its own power plan".into());
            }
        }
        Ok(())
    }

    fn page_open(&self, within: u64) -> bool {
        HUB.get().and_then(|h| h.st.lock().unwrap().seen).is_some_and(|t| t.elapsed() < Duration::from_secs(within))
    }

    fn run(mut self, rx: mpsc::Receiver<(Req, mpsc::Sender<Result<(), String>>)>) {
        self.first_look();
        self.show();
        loop {
            let busy = self.trial.is_some() || self.page_open(4) || self.starting.is_some();
            match rx.recv_timeout(Duration::from_millis(if self.page_open(2) { 200 } else if busy { 900 } else { 3000 })) {
                Ok((Req::Quit, back)) => {
                    self.give_back();
                    let _ = back.send(Ok(()));
                    return;
                }
                Ok((r, back)) => {
                    let r = self.handle(r);
                    self.show();
                    let _ = back.send(r);
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(_) => return,
            }
            if let Err(e) = self.tick() {
                log(&format!("tuning: {e}"));
                crate::trouble::note("tuning", &e);
                self.forget();
                self.retry = Instant::now() + Duration::from_secs(4);
                self.say(|s| s.error = e);
            }
            self.show();
        }
    }

    /// Before anything is set: did the last time end badly?
    fn first_look(&mut self) {
        let boot = booted();
        if self.file.trying {
            self.file.trying = false;
            self.say(|s| s.note = "trial".into());
            self.save();
        }
        let used = self.file.enabled && !self.file.kept.is_stock() && self.file.held.is_empty();
        if used && self.file.ran != 0 && !same_boot(self.file.ran, boot) && events::went_down_hard(uptime_ms()) {
            log("tuning on hold: the PC went down hard while it was in use");
            self.file.held = "crash".into();
            self.save();
        }
    }

    fn forget(&mut self) {
        (self.client, self.starting, self.ready, self.applied) = (None, None, false, None);
        self.say(|s| s.live = Value::Null);
    }

    /// Stock, and the helper may go.
    fn give_back(&mut self) {
        self.trial = None;
        if let Err(e) = self.plan(&Tune::default()) {
            log(&format!("tuning: {e}"));
        }
        if self.applied.as_ref().is_some_and(|t| !t.is_stock()) {
            if let Err(e) = self.apply(&Tune::default()) {
                log(&format!("tuning: giving back failed: {e}"));
            }
        }
        if self.file.trying {
            self.file.trying = false;
            self.save();
        }
        if let Some(c) = self.client.take() {
            c.leave();
        }
        self.forget();
    }

    fn points(&self) -> usize {
        self.info["gpu"]["curve"].as_array().map_or(1, |c| c.len())
    }

    /// Sets all of `t` and checks that it took.
    fn apply(&mut self, t: &Tune) -> Result<(), String> {
        let points = self.points();
        let before = self.applied.clone();
        self.plan(t)?;
        let c = self.client.as_mut().ok_or("not_connected")?;
        if self.info["gpu"].is_object() && before.as_ref().map(|b| &b.gpu) != Some(&t.gpu) {
            let mut state = c.gpu(&t.gpu, points)?;
            // the driver answers with the old values for a moment (an RTX 3090: under 0.3 s)
            for _ in 0..5 {
                if !drifted(&t.gpu, &state, &self.info["gpu"], points) {
                    break;
                }
                thread::sleep(Duration::from_millis(250));
                state = c.read(false)?["gpu"]["state"].clone();
            }
            if drifted(&t.gpu, &state, &self.info["gpu"], points) {
                let _ = c.gpu_stock();
                self.applied = None;
                return Err("the card did not take it".into());
            }
        }
        // the processor is left alone until the user sets something there
        let was = before.map(|b| b.cpu).unwrap_or_default();
        let was_set = was.set.clone();
        if self.info["cpu"]["can"] == true && (t.cpu != was || (self.clean && t.cpu == Cpu::default())) {
            let sent = orders(&t.cpu, &was, &self.file.bios, &self.info["cpu"], self.clean);
            if sent != Cpu::default() {
                let now = c.cpu(&sent, &self.file.first)?;
                self.adopt(now);
            }
        }
        if t.cpu.set != was_set {
            let cpu = self.info["cpu"].take();
            let own = without_plan(cpu);
            self.adopt(own);
        }
        self.applied = Some(t.clone());
        self.applied_at = Instant::now();
        self.checked = Instant::now();
        let info = self.info.clone();
        self.say(|s| (s.info, s.error) = (info, String::new()));
        Ok(())
    }

    /// Goes to what should be set now; if that fails, everything goes to stock and stays there.
    fn settle(&mut self) -> Result<(), String> {
        let t = self.target();
        let r = self.apply(&t);
        if r.is_err() {
            self.trial = None;
            self.file.trying = false;
            let _ = self.client.as_mut().map(|c| c.gpu_stock());
            let _ = self.plan(&Tune::default());
            self.applied = None;
        }
        r
    }

    fn handle(&mut self, r: Req) -> Result<(), String> {
        match r {
            Req::Store(p) => {
                let p = Profile { tune: p.tune.sane(&self.info), ..p };
                match self.file.profiles.iter().position(|x| x.name == p.name) {
                    Some(i) => self.file.profiles[i] = p,
                    None if self.file.profiles.len() < 20 => self.file.profiles.push(p),
                    None => return Err("too many".into()),
                }
                self.save();
                Ok(())
            }
            Req::Try(t, profile, search) => {
                if !self.ready {
                    return Err("not_connected".into());
                }
                let t = t.sane(&self.info);
                let known = !search && (t.is_stock() || profile.as_ref().and_then(|n| self.file.profile(n)).is_some_and(|p| p.tune.clone().sane(&self.info) == t));
                self.say(|s| s.note.clear());
                if known {
                    self.trial = None;
                    let old = (self.file.kept.clone(), self.file.active.clone(), self.file.held.clone());
                    (self.file.kept, self.file.active) = (t, profile);
                    self.file.held.clear();
                    self.by_hand = true;
                    self.stamp();
                    let r = self.settle();
                    if r.is_err() {
                        (self.file.kept, self.file.active, self.file.held) = old;
                    }
                    self.save();
                    return r;
                }
                self.trial = Some((t, profile, Instant::now() + TRIAL));
                self.file.trying = true;
                self.save();                                  // before anything is set: this is what a freeze leaves behind
                let r = self.settle();
                self.save();
                r
            }
            Req::Keep(yes) => {
                let Some((t, profile, _)) = self.trial.take() else { return Ok(()) };
                self.file.trying = false;
                if yes {
                    (self.file.kept, self.file.active) = (t, profile);
                    self.file.held.clear();
                    self.by_hand = true;
                    self.stamp();
                    self.save();
                    return Ok(());
                }
                self.save();
                self.settle()
            }
            // after a hold: use it again, or go on with stock
            Req::Resume(yes) => {
                self.file.held.clear();
                self.fixes = 0;
                if !yes {
                    (self.file.kept, self.file.active) = (Tune::default(), None);
                }
                self.stamp();
                self.save();
                if self.ready { self.settle() } else { Ok(()) }
            }
            Req::Enable(on) => {
                if !on {
                    self.give_back();
                }
                self.file.enabled = on;
                self.save();
                Ok(())
            }
            // the profile gets what is kept now
            Req::Save(name) => {
                let tune = self.file.kept.clone();
                if let Some(p) = self.file.profiles.iter_mut().find(|p| p.name == name) {
                    if p.tune != tune {
                        p.made = Value::Null;                 // measured with other values
                    }
                    p.tune = tune;
                } else if self.file.profiles.len() < 20 {
                    self.file.profiles.push(Profile { name: name.clone(), tune, made: Value::Null });
                } else {
                    return Err("too many".into());
                }
                self.file.active = Some(name);
                self.save();
                Ok(())
            }
            Req::Delete(name) => {
                self.file.profiles.retain(|p| p.name != name);
                self.file.active = self.file.active.take().filter(|a| *a != name);
                self.file.battery = self.file.battery.take().filter(|a| *a != name);
                self.save();
                Ok(())
            }
            Req::Battery(p) => {
                self.file.battery = p.filter(|n| n.is_empty() || self.file.profile(n).is_some());
                self.by_hand = false;
                self.save();
                if self.ready && self.trial.is_none() { self.settle() } else { Ok(()) }
            }
            Req::Ram => {
                if let Some(c) = self.client.as_mut().filter(|_| self.ready) {
                    // an older helper does not know the question: then there is nothing to show
                    let r = c.ram().unwrap_or_else(|e| {
                        log(&format!("memory sticks: {e}"));
                        json!([])
                    });
                    self.say(|s| s.chips = r);
                }
                Ok(())
            }
            Req::Drives => {
                if let Some(c) = self.client.as_mut().filter(|_| self.ready) {
                    let r = c.drives().unwrap_or_default();
                    self.say(|s| s.sata = r);
                }
                Ok(())
            }
            Req::Next => {
                if !self.file.enabled || self.file.profiles.is_empty() || self.trial.is_some() {
                    return Err("nothing to switch".into());
                }
                let next = self.file.next();
                let old = (self.file.kept.clone(), self.file.active.clone(), self.file.held.clone());
                self.file.kept = next.as_ref().and_then(|n| self.file.profile(n)).map(|p| p.tune.clone().sane(&self.info)).unwrap_or_default();
                self.file.active = next;
                self.by_hand = true;
                self.file.held.clear();
                self.stamp();
                // with nobody looking the helper may be gone: `tick` starts it and sets this
                let r = if self.ready { self.settle() } else { Ok(()) };
                if r.is_err() {
                    (self.file.kept, self.file.active, self.file.held) = old;
                }
                self.save();
                r
            }
            Req::Quit => Ok(()),
        }
    }

    /// `kept` belongs to this hardware and to this start of Windows.
    fn stamp(&mut self) {
        let id = |v: &Value, k: &str| v[k].as_str().unwrap_or("").to_string();
        if self.ready {
            (self.file.card, self.file.processor) = (id(&self.info["gpu"], "id"), id(&self.info["cpu"], "name"));
        }
        self.file.ran = booted();
    }

    fn hold(&mut self, why: &str) {
        log(&format!("tuning on hold: {why}"));
        if why != "other" {
            crate::trouble::note("tuning", &format!("on hold: {why}"));
        }
        self.trial = None;
        self.file.trying = false;
        self.file.held = why.into();
        self.save();
    }

    fn tick(&mut self) -> Result<(), String> {
        if self.power_at.elapsed() >= Duration::from_secs(2) {
            self.power_at = Instant::now();
            let now = plan::battery();
            if now.1 != self.power.1 {
                self.by_hand = false;
            }
            self.power = now;
        }
        // left over from a Buffer that did not end properly, or nobody's wish any more
        if self.file.plan.is_some() && !plan::KEYS.iter().any(|k| self.target().cpu.set.contains_key(*k)) {
            self.plan(&Tune::default())?;
        }
        if !self.file.enabled || crate::fans::held() {
            if self.client.is_some() {
                // being replaced: the card keeps what it has, the new helper sets it again
                self.forget();
            }
            return Ok(());
        }
        let wanted = self.page_open(20) || self.clean || !self.target().is_stock();
        if wanted {
            self.idle = Instant::now();
        } else if self.idle.elapsed() > Duration::from_secs(40) {
            if let Some(c) = self.client.take() {
                c.leave();
                self.forget();
            }
            return Ok(());
        }
        if self.client.is_none() && !self.connect()? {
            return Ok(());
        }
        if !self.ready {
            let i = self.client.as_mut().unwrap().info()?;
            if i["ready"] != true {
                return Ok(());
            }
            self.info = i;
            self.ready = true;
            self.meet();
            self.seen = self.client.as_mut().unwrap().read(self.power.1)?["cpu"]["mhz"].as_u64().unwrap_or(0) as u32;
            let cpu = self.info["cpu"].take();
            self.adopt(cpu);
            let info = self.info.clone();
            self.say(|s| (s.info, s.error) = (info, String::new()));
        }
        if self.trial.as_ref().is_some_and(|t| Instant::now() >= t.2) {
            self.trial = None;
            self.file.trying = false;
            self.save();
            self.say(|s| s.note = "back".into());
        }
        let t = self.target();
        let early = uptime_ms() < 180_000 && self.born.elapsed() < SETTLE;
        if (self.clean || self.applied.as_ref().map_or(!t.is_stock(), |a| *a != t)) && !early {
            if let Err(e) = self.settle() {
                // refused twice in a row: asking again every few seconds would only keep the driver busy
                self.fixes += 1;
                if self.fixes > 1 && !self.file.kept.is_stock() {
                    self.hold("refused");
                }
                return Err(e);
            }
            self.clean = false;
            if !t.is_stock() && self.trial.is_none() && !same_boot(self.file.ran, booted()) {
                self.stamp();
                self.save();
            }
        }
        let watch = self.applied.as_ref().is_some_and(|a| !a.is_stock()) && self.checked.elapsed() >= WATCH;
        if watch || self.page_open(4) {
            // on battery a notebook's own card may be asleep: only somebody looking wakes it
            let quiet = self.power.1 && !self.page_open(4);
            let live = self.client.as_mut().unwrap().read(quiet)?;
            let state = live["gpu"]["state"].clone();
            self.say(|s| s.live = live);
            if watch {
                self.checked = Instant::now();
                self.watch(&state)?;
            }
        }
        Ok(())
    }

    /// Is it still set, and has the driver been well since?
    fn watch(&mut self, state: &Value) -> Result<(), String> {
        let t = self.target();
        if t.gpu != Default::default() && events::driver_hung(self.applied_at.elapsed().as_millis() as u64) {
            self.hold("driver");
            return self.settle();
        }
        if self.info["gpu"].is_object() && state.is_object() && drifted(&t.gpu, state, &self.info["gpu"], self.points()) {
            self.fixes += 1;
            if self.fixes > 3 {
                // somebody else keeps setting it: not a fight worth having
                self.hold("program");
                self.applied = Some(Tune::default());
                return Ok(());
            }
            log("tuning: the driver had something else, set again");
            self.applied = None;
            return self.settle();
        }
        // after sleep the processor is back at what the BIOS set
        if t.cpu != Cpu::default() && self.applied_at.elapsed() > Duration::from_secs(30) {
            let now = self.client.as_mut().unwrap().cpu_read()?;
            let off = t.cpu.set.iter().any(|(k, v)| knob(&now, k, "now").is_some_and(|n| (n - v).abs() > knob(&now, k, "step").unwrap_or(1)));
            if off || !t.cpu.co.is_empty() && now["co"] != json!(t.cpu.co) {
                // a notebook's firmware may do this every few seconds: said once
                if !std::mem::replace(&mut self.told, true) {
                    log("tuning: the processor had something else, set again");
                }
                self.applied = Some(Tune { cpu: Cpu::default(), ..t.clone() });
                return self.settle();
            }
        }
        self.plan(&t)?;
        Ok(())
    }

    /// The hardware answers for the first time: is it the one all this was made for, and what did the BIOS set?
    fn meet(&mut self) {
        let boot = booted();
        let cpu = &self.info["cpu"];
        if cpu["can"] == true && (!same_boot(self.file.bios_at, boot) || self.file.bios.set.is_empty()) {
            let set: Wishes = cpu["knobs"].as_array().into_iter().flatten().filter_map(|k| Some((k["k"].as_str()?.to_string(), k["own"].as_i64()? as i32))).collect();
            // the margins may have been read earlier in this start of Windows, before they were changed
            let co = if same_boot(self.file.bios_at, boot) && !self.file.bios.co.is_empty() { std::mem::take(&mut self.file.bios.co) } else { serde_json::from_value(cpu["co"].clone()).unwrap_or_default() };
            self.file.bios = Cpu { co, set };
            self.file.first = cpu["first"].clone();
            self.file.bios_at = boot;
            self.save();
        }
        let other = |have: &str, now: &Value| !have.is_empty() && now.as_str() != Some(have);
        if !self.file.kept.is_stock() && self.file.held.is_empty() && (other(&self.file.card, &self.info["gpu"]["id"]) || other(&self.file.processor, &self.info["cpu"]["name"])) {
            self.hold("other");
        }
    }

    /// Starts the helper and waits for its pipe without blocking; true = connected.
    fn connect(&mut self) -> Result<bool, String> {
        if Instant::now() < self.retry {
            return Ok(false);
        }
        match (Client::connect(), self.starting) {
            (Ok(c), _) => {
                (self.client, self.starting) = (Some(c), None);
                Ok(true)
            }
            (Err(_), None) => {
                if !install::has(ml_tune::HELPER) {
                    self.retry = Instant::now() + Duration::from_secs(5);
                    return Ok(false);
                }
                install::start()?;
                self.starting = Some(Instant::now());
                Ok(false)
            }
            (Err(_), Some(t)) if t.elapsed() > Duration::from_secs(20) => {
                self.starting = None;
                Err("the helper did not come up".into())
            }
            _ => Ok(false),
        }
    }
}

/// What the helper is told: every wish, and the BIOS's own value for each wish that is over (`all` = for everything, after a trial the last
/// run did not survive). A limit nobody touched is not sent at all.
fn orders(want: &Cpu, was: &Cpu, bios: &Cpu, info: &Value, all: bool) -> Cpu {
    let mut set: Wishes = bios.set.iter().filter(|(k, _)| all || was.set.contains_key(*k)).map(|(k, v)| (k.clone(), *v)).collect();
    set.extend(want.set.clone());
    set.retain(|k, _| !plan::KEYS.contains(&k.as_str()) && knob(info, k, "own").is_some());
    let co = if !want.co.is_empty() { want.co.clone() } else if all || !was.co.is_empty() { bios.co.clone() } else { vec![] };
    Cpu { co, set }
}

/// The helper's part of what `adopt` made.
fn without_plan(mut cpu: Value) -> Value {
    if let Some(k) = cpu["knobs"].as_array_mut() {
        k.retain(|k| !plan::KEYS.iter().any(|n| k["k"] == *n));
    }
    cpu
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cpu(v: Value) -> Cpu {
        serde_json::from_value(v).unwrap()
    }

    #[test]
    fn only_what_was_touched_is_sent_and_given_back() {
        let info = json!({ "knobs": [{ "k": "ppt", "own": 142 }, { "k": "tdc", "own": 95 }] });
        let bios = cpu(json!({ "co": [-30, -30], "set": { "ppt": 142, "tdc": 95 } }));
        let eco = cpu(json!({ "set": { "ppt": 88, "mhz": 3000 } }));
        assert_eq!(orders(&eco, &Cpu::default(), &bios, &info, false), cpu(json!({ "set": { "ppt": 88 } })), "the clock is Windows' business");
        assert_eq!(orders(&Cpu::default(), &eco, &bios, &info, false), cpu(json!({ "set": { "ppt": 142 } })));
        assert_eq!(orders(&Cpu::default(), &cpu(json!({ "co": [0, 0] })), &bios, &info, false), cpu(json!({ "co": [-30, -30] })));
        assert_eq!(orders(&Cpu::default(), &Cpu::default(), &bios, &info, true), bios);
    }

    #[test]
    fn on_battery_another_profile_counts_until_one_is_picked_by_hand() {
        let quiet: Tune = serde_json::from_value(json!({ "gpu": { "cap": 1200 } })).unwrap();
        let mut w = worker(File { enabled: true, kept: tuned(), profiles: vec![Profile { name: "Quiet".into(), tune: quiet.clone(), made: Value::Null }], battery: Some("Quiet".into()), ..File::default() });
        w.power = (true, false);
        assert_eq!(w.target(), tuned(), "plugged in");
        w.power = (true, true);
        assert_eq!(w.target(), quiet);
        w.file.battery = Some(String::new());
        assert!(w.target().is_stock());
        w.by_hand = true;
        assert_eq!(w.target(), tuned());
        w.file.battery = None;
        w.by_hand = false;
        assert_eq!(w.target(), tuned(), "the same as always");
    }

    fn worker(f: File) -> Worker {
        Worker::new(f)
    }

    fn tuned() -> Tune {
        serde_json::from_value(json!({ "gpu": { "cap": 1605, "core": 120 } })).unwrap()
    }

    #[test]
    fn a_trial_comes_before_what_was_kept_and_a_hold_means_stock() {
        let mut w = worker(File { enabled: true, kept: tuned(), ..File::default() });
        assert_eq!(w.target(), tuned());
        w.file.held = "crash".into();
        assert!(w.target().is_stock());
        let t: Tune = serde_json::from_value(json!({ "gpu": { "power": 300 } })).unwrap();
        w.trial = Some((t.clone(), None, Instant::now()));
        assert_eq!(w.target(), t);
        w.trial = None;
        w.file.held.clear();
        w.file.enabled = false;
        assert!(w.target().is_stock(), "turned off");
    }

    #[test]
    fn the_shortcut_goes_through_stock_and_every_profile() {
        let p = |n: &str, goal: &str| Profile { name: n.into(), tune: tuned(), made: if goal.is_empty() { Value::Null } else { json!({ "goal": goal }) } };
        let mut f = File { enabled: true, profiles: vec![p("Mine", ""), p("Max", "max"), p("Quiet", "quiet")], ..File::default() };
        let mut seen = vec![];
        for _ in 0..5 {
            f.active = f.next();
            f.kept = if f.active.is_some() { tuned() } else { Tune::default() };
            seen.push(f.active.clone().unwrap_or_default());
        }
        assert_eq!(seen, ["Quiet", "Max", "Mine", "", "Quiet"]);
        (f.active, f.kept) = (None, tuned());
        assert_eq!(f.next(), None, "something without a name: stock first");
        (f.active, f.held) = (Some("Max".into()), "crash".into());
        assert_eq!(f.next().as_deref(), Some("Quiet"), "on hold everything is at stock");
    }

    #[test]
    fn a_start_of_windows_is_recognised_although_the_clock_moves() {
        let b = booted();
        assert!(same_boot(b, booted()) && same_boot(b, b + 60) && !same_boot(b, b + 3600) && !same_boot(0, b));
    }

    #[test]
    fn every_core_has_its_threads() {
        let m = core_masks();
        assert!(!m.is_empty());
        assert_eq!(m.iter().map(|x| x.count_ones()).sum::<u32>() as usize, crate::fps::core_of().len());
    }
}
