//! The FPS overlay: frame rate, slowest frames, a frame time graph and the hardware, in a corner of the running game.
//!
//! Nothing is put into the game. The elevated helper (shared with the fans, own pipe) reads from Windows when the game shows
//! a frame; this thread asks it ten times a second, does the maths (`ml-fps`) and draws a small click-through window over
//! the game (`fps/card.rs`). Like the popups it cannot appear above a game in *exclusive* fullscreen.
//! The helper is connected only while the overlay is on and a game was in front within the last minute (or it is shown on the
//! desktop too).
//! `fps.json` is written only here.

mod card;
pub use card::Tone;

use crate::session::{log, Shared};
use ml_fans::install;
use ml_fps::{client::Client, model::{Kind, Preset, Settings}, sensors, stats::Stats};
use serde_json::{json, Value};
use std::{
    collections::{HashSet, VecDeque},
    sync::{Arc, Condvar, Mutex, OnceLock},
    thread,
    time::{Duration, Instant},
};

/// The helper is let go when no game was in front for this long.
const IDLE: Duration = Duration::from_secs(60);
/// Seconds of hardware readings kept for the graphs: more bars than any overlay has.
const HISTORY: usize = 120;

#[derive(Default)]
struct St {
    set: Settings,
    quit: bool,
    done: bool,
    /// programs the shortcut was pressed in although they are no detected game: shown there until they close
    pinned: HashSet<u32>,
    connected: bool,
    error: String,
    /// what the overlay shows now, for the page
    live: Value,
    /// what this PC's sensors do not tell; None = the overlay has not run yet
    missing: Option<Vec<&'static str>>,
    /// processor, graphics card
    names: (String, String),
}

struct Hub {
    st: Mutex<St>,
    cv: Condvar,
}

static HUB: OnceLock<Arc<Hub>> = OnceLock::new();

fn file() -> std::path::PathBuf {
    crate::config::data_dir().join("fps.json")
}

fn save(s: &Settings) -> Result<(), String> {
    ml_core::store::save(&file(), s)
}

pub fn init(shared: Arc<Shared>) {
    let set: Settings = ml_core::store::load(&file());
    let hub = Arc::new(Hub { st: Mutex::new(St { set: set.sane(), ..St::default() }), cv: Condvar::new() });
    let h = hub.clone();
    thread::Builder::new().name("fps".into()).spawn(move || Worker::new(h, shared).run()).expect("spawn fps thread");
    let _ = HUB.set(hub);
}

pub fn shutdown() {
    if let Some(h) = HUB.get() {
        let mut st = h.st.lock().unwrap();
        st.quit = true;
        h.cv.notify_all();
        let _ = h.cv.wait_timeout_while(st, Duration::from_secs(8), |s| !s.done);
    }
}

/// What the shortcut did.
pub enum Pressed {
    /// the module is off, or its helper is missing or too old
    Unavailable,
    /// the overlay is where the user looks: it answers for itself
    Shown,
    /// nothing to see right now: name the preset (None = off), or nobody would know that anything happened
    Preset(Option<String>),
}

/// The shortcut: the next preset, then off. Pressed in a program that is no detected game, it shows the overlay there first.
pub fn next_preset(shared: &Shared) -> Pressed {
    let Some(h) = HUB.get() else { return Pressed::Unavailable };
    if !h.st.lock().unwrap().set.enabled || !install::has(ml_fps::HELPER) {
        return Pressed::Unavailable;
    }
    let front = crate::win::foreground().filter(|f| !is_shell(&f.stem));
    let shown = front.as_ref().is_some_and(|f| is_target(shared, f, &h.st.lock().unwrap().pinned));
    let mut st = h.st.lock().unwrap();
    let pin = front.as_ref().filter(|_| !shown).map(|f| f.pid);
    if let Some(pid) = pin {
        st.pinned.insert(pid);
    }
    // it was on but not visible here: the press asks for it, not for the next step
    if pin.is_none() || st.set.active == 0 {
        st.set.active = st.set.next();
    }
    if let Err(e) = save(&st.set) {
        log(&format!("fps.json: {e}"));
    }
    h.cv.notify_all();
    let on_desktop = st.set.desktop && st.set.shown().is_some_and(|p| p.hardware() && !p.on_desktop().lines.is_empty());
    if front.is_some() || on_desktop {
        return Pressed::Shown;
    }
    Pressed::Preset(st.set.shown().map(|p| if p.name.is_empty() { crate::lang::t(&format!("fps.{}", p.id)) } else { p.name.clone() }))
}

/// Buffer itself and what belongs to Windows: never measured.
fn is_shell(stem: &str) -> bool {
    ["buffer", "buffer-recorder", "explorer", "searchhost", "startmenuexperiencehost", "shellexperiencehost", "applicationframehost", "lockapp", "textinputhost", "taskmgr"].contains(&stem)
}

/// The detected game; a program on the user's own "never record" list (that is about recording: somebody's own game builds
/// are exactly where a frame rate is wanted); or one the shortcut was pressed in.
fn is_target(shared: &Shared, f: &crate::win::Foreground, pinned: &HashSet<u32>) -> bool {
    pinned.contains(&f.pid)
        || shared.active_game.lock().unwrap().as_ref().is_some_and(|g| g.pid == f.pid)
        || (!is_shell(&f.stem) && crate::config::listed(&shared.cfg.lock().unwrap().ignore_apps, &f.stem, &f.exe))
}

pub fn command(cmd: &str, arg: &str) -> Value {
    let err = |e: String| json!({ "ok": false, "error": e });
    let Some(h) = HUB.get() else { return err("the overlay is not available".into()) };
    match cmd {
        "fps-status" => {
            let installed = install::installed();
            let st = h.st.lock().unwrap();
            // an older helper measures frames just as well: a new one is asked for only by who shows what it alone knows
            let heat = st.set.presets.iter().any(|p| p.lines.iter().any(|l| l.kind == Kind::Throttle));
            let current = install::has(if heat { ml_fps::HELPER_HEAT } else { ml_fps::HELPER });
            json!({ "ok": true, "installed": installed, "current": current, "can_install": install::downloadable() || install::local_zip().is_some(),
                "settings": st.set, "connected": st.connected, "error": st.error, "live": st.live })
        }
        // a preset as it would look, for the page: `{"preset":{..},"settings":{..},"scale":1.5,"fit":[400,300]}`; no `px` = it is empty
        "fps-picture" => {
            let q: Value = serde_json::from_str(arg).unwrap_or_default();
            let mut set = serde_json::from_value::<Settings>(q["settings"].clone()).unwrap_or_default();
            match serde_json::from_value(q["preset"].clone()) {
                Ok(p) => (set.presets, set.active) = (vec![p], 1),
                Err(e) => return err(format!("not a preset: {e}")),
            }
            let set = set.sane();
            let fit = |i: usize| q["fit"][i].as_f64().unwrap_or(4000.0).max(20.0);
            let v = set.shown().map(card::sample).unwrap_or_default();
            match card::picture(&v, &set, q["scale"].as_f64().unwrap_or(1.0).clamp(0.3, 8.0), (fit(0), fit(1))) {
                Some((w, h, px)) => json!({ "ok": true, "w": w, "h": h, "px": ml_core::elevate::base64(&px) }),
                None => json!({ "ok": true }),
            }
        }
        // any of the settings; the rest stay as they are
        "fps-set" => {
            let mut st = h.st.lock().unwrap();
            let mut v = serde_json::to_value(&st.set).unwrap_or_default();
            match serde_json::from_str::<Value>(arg) {
                Ok(Value::Object(patch)) if patch.contains_key("reset") => {
                    let mut s = st.set.clone();
                    s.restore();
                    v = serde_json::to_value(&s).unwrap_or_default();
                }
                Ok(Value::Object(patch)) => patch.into_iter().for_each(|(k, x)| v[k] = x),
                _ => return err("not a settings object".into()),
            }
            match serde_json::from_value::<Settings>(v) {
                Ok(s) => st.set = s.sane(),
                Err(e) => return err(format!("not overlay settings: {e}")),
            }
            let r = save(&st.set);
            h.cv.notify_all();
            r.map_or_else(err, |_| json!({ "ok": true, "settings": st.set }))
        }
        _ => err("unknown fps command".into()),
    }
}

struct Worker {
    hub: Arc<Hub>,
    shared: Arc<Shared>,
    client: Option<Client>,
    /// when the helper was asked to start; it takes a moment to open its pipe
    starting: Option<Instant>,
    retry: Instant,
    watched: u32,
    stats: Stats,
    age: f64,
    api: String,
    picks: Option<sensors::Picks>,
    hw: sensors::Hardware,
    hw_at: Instant,
    /// one reading a second, for the graphs
    hist: VecDeque<sensors::Hardware>,
    seen: Option<Instant>,
    peak: card::Peak,
}

impl Worker {
    fn new(hub: Arc<Hub>, shared: Arc<Shared>) -> Worker {
        let now = Instant::now();
        Worker { hub, shared, client: None, starting: None, retry: now, watched: 0, stats: Stats::default(), age: -1.0, api: String::new(), picks: None, hw: Default::default(), hw_at: now, hist: VecDeque::new(), seen: None, peak: Default::default() }
    }

    fn run(mut self) {
        let mut win = card::Card::new();
        let mut shown: Option<card::View> = None;
        let mut numbers_at = Instant::now();
        loop {
            card::pump();
            let (set, quit) = {
                let mut st = self.hub.st.lock().unwrap();
                if !st.pinned.is_empty() {
                    st.pinned.retain(|p| crate::win::pid_alive(*p));
                }
                (st.set.clone(), st.quit)
            };
            let preset = set.shown().filter(|_| set.enabled && !quit && !crate::fans::held()).cloned();
            let on = preset.is_some();
            let front = if on { crate::win::foreground() } else { None };
            let target = front.filter(|f| is_target(&self.shared, f, &self.hub.st.lock().unwrap().pinned));
            // without a game: what needs none, if that is wanted
            let desktop = target.is_none() && set.desktop;
            let look = preset.map(|p| if target.is_some() { p } else { p.on_desktop() }).filter(|p| (target.is_some() || desktop) && !p.lines.is_empty());
            if look.is_some() {
                self.seen = Some(Instant::now());
            }
            if !on || self.seen.is_none_or(|t| t.elapsed() > IDLE) {
                self.leave();
                if quit {
                    break;
                }
            } else if let Err(e) = self.measure(target.as_ref().map(|t| t.pid), look.as_ref().is_some_and(|p| p.hardware()), set.every) {
                log(&format!("fps: {e}"));
                // tried again every few seconds: the same trouble counts once
                if self.hub.st.lock().unwrap().error != e {
                    crate::trouble::note("fps", &e);
                }
                self.client = None;
                self.watched = 0;
                self.retry = Instant::now() + Duration::from_secs(3);
                self.say(false, &e);
            }

            let showing = look.is_some();
            match look {
                Some(p) => {
                    // the graph of the frames moves with every round, the numbers as often as the user wants
                    let fresh = shown.as_ref().is_none_or(|v| v.lines != p.lines) || numbers_at.elapsed() >= Duration::from_millis(set.every as u64 - 20);
                    let mut v = shown.take().unwrap_or_default();
                    if fresh {
                        numbers_at = Instant::now();
                        v = self.numbers(&p);
                        self.hub.st.lock().unwrap().live = json!({ "game": target.as_ref().map(|t| &t.stem), "fps": v.fps, "low": v.low, "low01": v.low01, "ms": v.ms,
                            "stutters": v.stutters, "pace": v.pace, "limit": v.limit.map(|l| format!("{l:?}")), "api": self.api, "hot": v.hot, "hw": v.hw });
                    }
                    v.shape = p.shape;
                    v.frames = card::columns(&v).into_iter().zip(&p.lines).map(|(n, l)| {
                        if n > 0 && l.kind == Kind::Frames { self.stats.columns(n, l.secs as f64 * 1000.0 / n as f64) } else { vec![] }
                    }).collect();
                    win.show(&v, &set, desktop);
                    shown = Some(v);
                }
                None => {
                    if shown.take().is_some() {
                        self.hub.st.lock().unwrap().live = Value::Null;
                    }
                    win.hide();
                }
            }
            let nap = if target.is_some() { 100 } else if showing { set.every.min(500) as u64 } else if on { 300 } else { 2000 };
            let until = Instant::now() + Duration::from_millis(nap);
            loop {
                let left = until.saturating_duration_since(Instant::now());
                let st = self.hub.st.lock().unwrap();
                if left.is_zero() || st.quit || (st.set != set && showing) {
                    break;
                }
                // while something is shown, the mouse pointer is looked at in between
                let (st, slept) = self.hub.cv.wait_timeout(st, if showing { left.min(Duration::from_millis(card::HOVER)) } else { left }).unwrap();
                drop(st);
                if !slept.timed_out() {
                    break;
                }
                if showing {
                    win.hover();
                }
            }
        }
        win.hide();
        self.hub.st.lock().unwrap().done = true;
        self.hub.cv.notify_all();
    }

    /// The numbers of this moment; what the last game left behind is not shown.
    fn numbers(&self, p: &Preset) -> card::View {
        let live = self.client.is_some() && (0.0..2000.0).contains(&self.age);
        let s = &self.stats;
        let last: Vec<_> = self.hist.iter().skip(self.hist.len().saturating_sub(4)).cloned().collect();
        let mut v = card::View { hw: self.hw.clone(), hist: self.hist.iter().cloned().collect(), ..card::View::of(p) };
        v.hot = sensors::throttled(&last);
        v.peak = self.peak;
        v.rec = p.lines.iter().any(|l| l.kind == Kind::Rec).then(|| crate::tray::brief(&self.shared));
        if live {
            (v.fps, v.low, v.low01, v.ms) = (s.fps(), s.low1(), s.low01(), s.frame_ms());
            (v.stutters, v.pace, v.limit) = (s.stutters(), s.pace(), sensors::limit(&last));
        }
        v
    }

    fn say(&self, connected: bool, error: &str) {
        let mut st = self.hub.st.lock().unwrap();
        st.connected = connected;
        st.error = error.into();
    }

    fn leave(&mut self) {
        if let Some(c) = self.client.take() {
            c.leave();
            self.say(false, "");
        }
        self.starting = None;
        self.watched = 0;
        self.picks = None;
        self.stats.clear();
        self.peak = Default::default();
        self.hist.clear();
        self.hw = Default::default();
    }

    /// One round with the helper; it is started and waited for without blocking the window.
    fn measure(&mut self, pid: Option<u32>, hardware: bool, every: u32) -> Result<(), String> {
        if self.client.is_none() {
            if Instant::now() < self.retry {
                return Ok(());
            }
            match (Client::connect(), self.starting) {
                (Ok(c), _) => {
                    self.client = Some(c);
                    self.starting = None;
                    self.picks = None;
                    self.say(true, "");
                }
                (Err(_), None) => {
                    if !install::has(ml_fps::HELPER) {
                        self.retry = Instant::now() + Duration::from_secs(5);
                        return Ok(());
                    }
                    install::start()?;
                    self.starting = Some(Instant::now());
                    return Ok(());
                }
                (Err(_), Some(t)) if t.elapsed() > Duration::from_secs(20) => {
                    self.starting = None;
                    return Err("the helper did not come up".into());
                }
                _ => return Ok(()),
            }
        }
        let c = self.client.as_mut().unwrap();
        // another program in front that is no game: the last one stays watched, so coming back to it shows numbers at once
        if let Some(pid) = pid.filter(|p| *p != self.watched) {
            c.watch(pid)?;
            self.watched = pid;
            self.stats.clear();
            self.peak = Default::default();
        }
        let f = c.frames()?;
        f.ms.iter().for_each(|m| self.stats.push(*m));
        self.age = f.age;
        self.api = f.api;
        // the helper reads the sensors once a second at most: asking more often would bring the same numbers again
        if !hardware || self.hw_at.elapsed() < Duration::from_millis(every.max(1000) as u64 - 100) {
            return Ok(());
        }
        self.hw_at = Instant::now();
        if self.picks.is_none() {
            // empty until the helper has opened the hardware
            let list = c.list()?;
            if !list.is_empty() {
                let mut p = sensors::pick(&list);
                p.pair_threads(&core_of());
                let mut st = self.hub.st.lock().unwrap();
                (st.missing, st.names) = (Some(p.missing()), p.names.clone());
                drop(st);
                self.picks = Some(p);
            }
        }
        if let Some(p) = &self.picks {
            self.hw = p.read(&c.read()?);
            self.peak.see(&self.hw);
        }
        (self.hw.ram, self.hw.ram_total) = ram_gb().unzip();
        if self.hist.len() == HISTORY {
            self.hist.pop_front();
        }
        self.hist.push_back(self.hw.clone());
        Ok(())
    }
}

/// For the table of known hardware: the numbers people miss first.
pub fn works() -> Vec<crate::share::Row> {
    let Some(h) = HUB.get() else { return vec![] };
    let st = h.st.lock().unwrap();
    let Some(m) = &st.missing else { return vec![] };
    let of = |kind, name: &String, part: &str| ["temperature", "power", "load"].map(|w| (kind, name.clone(), w, !m.contains(&format!("{part} {w}").as_str())));
    of("cpu", &st.names.0, "processor").into_iter().chain(of("gpu", &st.names.1, "graphics")).collect()
}

/// For a report.
pub fn hardware() -> String {
    let Some(h) = HUB.get() else { return String::new() };
    let st = h.st.lock().unwrap();
    let missing = match &st.missing {
        None => "sensors not read yet".to_string(),
        Some(m) if m.is_empty() => "all sensors found".into(),
        Some(m) => format!("no sensor for {}", m.join(", ")),
    };
    format!("overlay: {} | {missing}{}", if st.set.enabled { "on" } else { "off" }, if st.error.is_empty() { String::new() } else { format!(" | {}", st.error) })
}

/// Which core each of Windows' processors (threads) belongs to; empty if unknown.
pub fn core_of() -> Vec<usize> {
    use windows_sys::Win32::System::SystemInformation::{GetLogicalProcessorInformation, RelationProcessorCore, SYSTEM_LOGICAL_PROCESSOR_INFORMATION as Info};
    let one = std::mem::size_of::<Info>();
    let mut len = 0u32;
    unsafe { GetLogicalProcessorInformation(std::ptr::null_mut(), &mut len) };
    let mut v: Vec<Info> = Vec::with_capacity(len as usize / one + 1);
    if len == 0 || unsafe { GetLogicalProcessorInformation(v.as_mut_ptr(), &mut len) } == 0 {
        return vec![];
    }
    unsafe { v.set_len(len as usize / one) };
    let mut masks: Vec<usize> = v.iter().filter(|i| i.Relationship == RelationProcessorCore).map(|i| i.ProcessorMask).collect();
    masks.sort_by_key(|m| m.trailing_zeros());
    (0..usize::BITS).map_while(|t| masks.iter().position(|m| m >> t & 1 == 1)).collect()
}

/// Memory in use and all there is, in GB.
fn ram_gb() -> Option<(f32, f32)> {
    use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    let mut m: MEMORYSTATUSEX = unsafe { std::mem::zeroed() };
    m.dwLength = std::mem::size_of::<MEMORYSTATUSEX>() as u32;
    (unsafe { GlobalMemoryStatusEx(&mut m) } != 0).then(|| ((m.ullTotalPhys - m.ullAvailPhys) as f32 / (1u64 << 30) as f32, m.ullTotalPhys as f32 / (1u64 << 30) as f32))
}
