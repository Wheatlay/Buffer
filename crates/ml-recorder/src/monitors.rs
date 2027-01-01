//! Monitors: brightness, picture mode, input and the makers' own settings, over the video cable (`ml-monitors`).
//!
//! One thread talks to the monitors (a value takes about 50 ms, a monitor's list of codes seconds); everybody else reads the
//! copy it keeps and leaves wishes in a queue, where a newer one for the same setting replaces the older. Nothing is asked
//! while the module is off. `monitors.json` is written only here.
//!
//! Off = what the monitor's own power button does. It is switched on again by hand, or by Windows when it wakes.

use crate::{overlay::{Event, Popup}, session::{log, Shared}};
use ml_monitors::{caps, ddc::Code, desktop, display::{self, Display, Rect}, model::{self, Setting}};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    sync::{Arc, Condvar, Mutex, OnceLock},
    thread,
    time::{Duration, Instant},
};

/// An input or a refresh rate nobody confirmed is left again after this time: the picture may be gone and the page with it.
const KEEP: Duration = Duration::from_secs(15);

/// Where confirmed settings go when the user shares them (`services/monitor-reports`); empty = there is no such place yet:
/// nobody is asked and nothing is fetched.
const SERVICE: &str = include_str!("../../../monitors-db/service.txt").trim_ascii();
/// What everybody's answers add up to, after somebody looked at them.
const LIST_URL: &str = "https://wheatlay.github.io/Buffer/monitors.json";

type Names = BTreeMap<String, BTreeMap<String, String>>;

#[derive(Serialize, Deserialize, Clone)]
#[serde(default)]
struct File {
    enabled: bool,
    /// the brightness of all monitors moves together
    link: bool,
    /// what the shortcuts change the brightness by, %
    step: u16,
    /// what a model says it understands (asking takes seconds and it never changes)
    caps: BTreeMap<String, String>,
    /// model -> code -> value -> the user's name for it
    names: BTreeMap<String, Names>,
    /// monitor -> the user's name for it; never shared
    titles: BTreeMap<String, String>,
    /// model -> values of the picture mode the shortcut goes through; none = all that have a name
    cycle: BTreeMap<String, Vec<u16>>,
    /// model -> code -> the user saw it work, or not
    tried: BTreeMap<String, BTreeMap<String, bool>>,
    /// device path of a monitor taken off the desktop -> how all of them stood before
    places: BTreeMap<String, Vec<desktop::Place>>,
    /// monitors the "off" shortcut leaves alone
    stay_on: Vec<String>,
    /// the user's answer to "help others with this monitor?"; None = not asked yet
    share: Option<bool>,
    /// what is still to be sent
    outbox: Vec<Value>,
}

impl Default for File {
    fn default() -> Self {
        File { enabled: false, link: true, step: 10, caps: BTreeMap::new(), names: BTreeMap::new(), titles: BTreeMap::new(), cycle: BTreeMap::new(), tried: BTreeMap::new(), places: BTreeMap::new(), stay_on: vec![], share: None, outbox: vec![] }
    }
}

#[derive(Clone)]
struct Mon {
    key: String,
    pnp: String,
    name: String,
    rect: Rect,
    main: bool,
    /// the maker's own codes can be sent
    deep: bool,
    /// the value that turns it off, if it can be
    off: Option<u16>,
    /// Windows' side of it: refresh rate now and all it can do, HDR (None = it has none)
    hz: u32,
    rates: Vec<u32>,
    hdr: Option<bool>,
    settings: Vec<Setting>,
    /// every setting was read, not only the common ones
    full: bool,
    error: String,
}

#[derive(Clone, PartialEq, Debug)]
enum Job {
    Set { key: String, code: Code, value: u16 },
    Full(String),
    /// refresh rate; `keep` = also after a restart
    Rate { key: String, hz: u32, keep: bool },
    Hdr { key: String, on: bool },
    /// off the desktop: Windows does not use it any more; and back, by its device path
    Away(String),
    Back(String),
    /// it stays away after a restart too
    Stay,
}

/// What a trial goes back to.
#[derive(Clone, PartialEq, Debug)]
enum Old {
    Input(u16),
    Rate(u32),
    Away(String),
}

#[derive(Default)]
struct St {
    file: File,
    quit: bool,
    done: bool,
    mons: Vec<Mon>,
    /// plugged in, but not on the desktop: (device path, name)
    idle: Vec<(String, String)>,
    /// looked for monitors at least once
    ready: bool,
    jobs: Vec<Job>,
    /// a setting the monitor did not take: (key, code)
    refused: Option<(String, String)>,
    /// counts them: the page tells each once, and none from before it was opened
    refusals: u32,
    /// where the linked monitors would stand if brightness had no ends: they come back to their distance after 0 or 100
    level: BTreeMap<String, i32>,
    /// the page or a shortcut wanted something lately: values are kept fresh only then
    asked: Option<Instant>,
    /// look for monitors again although nothing seems to have changed
    again: bool,
    /// what goes back unless somebody keeps it
    trial: Option<(String, Old, Instant)>,
}

impl St {
    fn refuse(&mut self, key: &str, code: &str) {
        self.refusals += 1;
        self.refused = Some((key.into(), code.into()));
    }

    /// Starts a trial that goes back to `old`. A second try of the same thing goes back to what was before the first one,
    /// and coming back by hand ends it; one about something else is given up first, so nothing is forgotten halfway.
    fn try_out(&mut self, key: &str, old: Old, new: Option<&Old>) {
        let same = matches!((&self.trial, &old), (Some((k, Old::Input(_), _)), Old::Input(_)) | (Some((k, Old::Rate(_), _)), Old::Rate(_)) if k == key);
        let old = if same { self.trial.take().unwrap().1 } else { old };
        self.settle();
        self.trial = (new != Some(&old)).then(|| (key.into(), old, Instant::now()));
    }

    /// Ends the running trial: everything as before.
    fn settle(&mut self) {
        match self.trial.take() {
            Some((key, Old::Input(value), _)) => want(self, &key, model::INPUT, value),
            Some((key, Old::Rate(hz), _)) => self.jobs.push(Job::Rate { key, hz, keep: false }),
            Some((_, Old::Away(path), _)) => self.jobs.push(Job::Back(path)),
            None => {}
        }
    }
}

struct Hub {
    st: Mutex<St>,
    cv: Condvar,
}

static HUB: OnceLock<Arc<Hub>> = OnceLock::new();

fn path() -> std::path::PathBuf {
    crate::config::data_dir().join("monitors.json")
}

fn save(f: &File) {
    if let Err(e) = ml_core::store::save(&path(), f) {
        log(&format!("monitors.json: {e}"));
    }
}

pub fn init() {
    let mut file: File = ml_core::store::load(&path());
    file.step = file.step.clamp(1, 50);
    let hub = Arc::new(Hub { st: Mutex::new(St { file, ..St::default() }), cv: Condvar::new() });
    let h = hub.clone();
    thread::Builder::new().name("monitors".into()).spawn(move || run(&h)).expect("spawn monitors thread");
    if !SERVICE.is_empty() {
        let h = hub.clone();
        thread::Builder::new().name("monitors share".into()).spawn(move || post(&h)).expect("spawn share thread");
    }
    let _ = HUB.set(hub);
}

/* ───────── sharing (only after a yes) ───────── */

/// What others learn from: which model, the list of codes it sends itself, which setting worked, and names given to its
/// values. No serial number (it is never read), no name of a PC or a person, no current settings.
fn report(f: &File, m: &Mon, code: &str, extra: Value) -> Value {
    let model: String = m.name.chars().filter(|c| c.is_ascii_alphanumeric() || " ._()+/-".contains(*c)).take(48).collect();
    let mut v = json!({ "v": 1, "pnp": m.pnp, "model": model.trim(), "capabilities": f.caps.get(&m.pnp), "code": code });
    for (k, x) in extra.as_object().into_iter().flatten() {
        v[k] = x.clone();
    }
    v
}

/// Whether a name for this value may be shared: only for a mode no list has a name for. What somebody calls an input
/// ("Anna's PS5") or a mode that has a name already is theirs.
fn helps(m: &Mon, code: &str, v: &str) -> bool {
    let v = u16::from_str_radix(v, 16).ok();
    code != "60" && m.settings.iter().any(|s| s.code == code && s.choices.iter().any(|c| Some(c.v) == v && c.name.is_none()))
}

/// Puts a report into the outbox, once. Without the monitor's own list there is nothing to check it against.
fn tell(f: &mut File, v: Value) {
    if f.share == Some(true) && v["capabilities"].is_string() && !f.outbox.contains(&v) && f.outbox.len() < 200 {
        f.outbox.push(v);
    }
}

/// Everything the user confirmed or named so far, for a yes that comes later.
fn all_reports(st: &St) -> Vec<Value> {
    let f = &st.file;
    let mut out = Vec::new();
    for m in &st.mons {
        for code in f.tried.get(&m.pnp).into_iter().flatten().filter(|t| *t.1).map(|t| t.0) {
            out.push(report(f, m, code, json!({ "works": true })));
        }
        for (code, names) in f.names.get(&m.pnp).into_iter().flatten() {
            out.extend(names.iter().filter(|(v, _)| helps(m, code, v)).map(|(v, n)| report(f, m, code, json!({ "value": v, "name": n }))));
        }
    }
    out.retain(|r| r["capabilities"].is_string());
    out
}

/// The answer to a report, or the text of a page. Through curl.exe, which every Windows has.
pub fn curl(args: &[&str], body: Option<&str>) -> Option<String> {
    use std::{io::Write, os::windows::process::CommandExt, process::{Command, Stdio}};
    let mut c = Command::new("curl.exe").args(["-sS", "--proto", "=https", "--max-time", "20"]).args(args)
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).creation_flags(0x0800_0000).spawn().ok()?;
    // over stdin: an argument would lose letters like "ł" on the way
    c.stdin.take()?.write_all(body.unwrap_or("").as_bytes()).ok()?;
    let o = c.wait_with_output().ok()?;
    if o.status.success() { String::from_utf8(o.stdout).ok() } else { None }
}

/// Whether a report leaves the outbox after this answer. A refused one never gets better; a busy service does.
fn settled(status: &str) -> bool {
    status == "204" || (status.starts_with('4') && !["408", "429"].contains(&status))
}

/// The list of confirmed settings, a week old at most.
fn refresh() -> bool {
    let file = crate::config::data_dir().join("monitors-confirmed.json");
    let fresh = std::fs::metadata(&file).and_then(|m| m.modified()).is_ok_and(|t| t.elapsed().is_ok_and(|e| e < Duration::from_secs(7 * 86400)));
    if fresh {
        return true;
    }
    match curl(&["--fail", "--max-filesize", "2000000", LIST_URL], None) {
        Some(t) if ml_monitors::db::learn(&t) => std::fs::write(&file, t).is_ok(),
        _ => false,
    }
}

fn post(h: &Hub) {
    if let Ok(t) = std::fs::read_to_string(crate::config::data_dir().join("monitors-confirmed.json")) {
        ml_monitors::db::learn(&t);
    }
    let url = format!("{SERVICE}/v1/report");
    let (mut look, mut send) = (Instant::now(), Instant::now());
    loop {
        let (on, one) = {
            let st = h.st.lock().unwrap();
            if st.quit {
                return;
            }
            (st.file.enabled, if st.file.share == Some(true) { st.file.outbox.first().cloned() } else { None })
        };
        if on && Instant::now() >= look {
            look = Instant::now() + Duration::from_secs(if refresh() { 6 * 3600 } else { 3600 });
        }
        if let Some(v) = one.filter(|_| Instant::now() >= send) {
            let status = curl(&["-o", "NUL", "-w", "%{http_code}", "-H", "Content-Type: application/json", "--data-binary", "@-", &url], Some(&v.to_string()));
            let gone = status.as_deref().is_some_and(settled);
            if gone {
                let mut st = h.st.lock().unwrap();
                st.file.outbox.retain(|x| *x != v);
                save(&st.file);
            }
            send = Instant::now() + Duration::from_secs(if gone { 3 } else { 600 });
        }
        let st = h.st.lock().unwrap();
        drop(h.cv.wait_timeout_while(st, Duration::from_secs(5), |s| !s.quit));
    }
}

pub fn shutdown() {
    if let Some(h) = HUB.get() {
        let mut st = h.st.lock().unwrap();
        st.quit = true;
        h.cv.notify_all();
        let _ = h.cv.wait_timeout_while(st, Duration::from_secs(4), |s| !s.done);
    }
}

/// For a report: the models and how much of each can be set, not the names given to them.
pub fn hardware() -> String {
    let Some(h) = HUB.get() else { return String::new() };
    let st = h.st.lock().unwrap();
    let list: Vec<String> = st.mons.iter().map(|m| {
        let (all, read) = (m.settings.len(), m.settings.iter().filter(|s| s.now.is_some()).count());
        format!("{} {}: {all} settings, {read} read{}{}", m.pnp, m.name, if m.deep { "" } else { ", maker's codes cannot be sent" }, if m.error.is_empty() { String::new() } else { format!(", {}", m.error) })
    }).collect();
    format!("monitors: {} | {}", if st.file.enabled { "on" } else { "off" }, list.join("; "))
}

pub fn enabled() -> bool {
    HUB.get().is_some_and(|h| h.st.lock().unwrap().file.enabled)
}

/* ───────── the thread that talks to the monitors ───────── */

/// The settings read for every monitor; the rest only when its Advanced page is open.
fn common(s: &Setting) -> bool {
    matches!(s.code.as_str(), "10" | "12" | "14" | "60" | "62" | "DC") || mode_code(std::slice::from_ref(s)).is_some()
}

fn read(d: &mut Display, s: &mut Setting) {
    let Some(code) = Code::parse(&s.code) else { return };
    match d.get(code) {
        Ok((now, max)) => (s.now, s.max) = (Some(now), max),
        Err(_) => s.now = None,
    }
}

fn look(h: &Hub, old: &mut Vec<Display>) {
    old.clear();
    let mut all = display::list();
    let mut mons = Vec::new();
    for d in &mut all {
        let known = h.st.lock().unwrap().file.caps.get(&d.pnp).cloned();
        let list = match known {
            Some(c) => caps::parse(&c),
            None => {
                let (c, list) = model::listed(d);
                if !c.is_empty() {
                    let mut st = h.st.lock().unwrap();
                    st.file.caps.insert(d.pnp.clone(), c);
                    save(&st.file);
                }
                list
            }
        };
        let deep = d.deep();
        let off = model::off_value(&list);
        let mut settings = model::settings(&d.pnp, &list);
        // makers' codes that cannot be sent on this graphics card are not offered
        settings.retain(|s| deep || s.code.len() == 2);
        settings.iter_mut().filter(|s| common(s)).for_each(|s| read(d, s));
        let error = if settings.iter().any(|s| s.now.is_some()) { "" } else if desktop::internal(&d.path) { "internal" } else { "silent" };
        log(&format!("monitor {} \"{}\": {} settings{}", d.key, d.name, settings.len(), if error.is_empty() { "" } else { ", does not answer" }));
        mons.push(Mon { key: d.key.clone(), pnp: d.pnp.clone(), name: ml_monitors::db::name(&d.pnp).unwrap_or_else(|| d.name.clone()), rect: d.rect, main: d.main, deep, off, hz: 0, rates: vec![], hdr: None, settings, full: false, error: error.into() });
    }
    *old = all;
    let idle = desktop::idle();
    let mut st = h.st.lock().unwrap();
    (st.mons, st.idle) = (mons, idle);
    drop(st);
    windows(h, old);
    let mut st = h.st.lock().unwrap();
    st.ready = true;
}

/// Reads what Windows says about each; quick, the monitors are not asked.
fn windows(h: &Hub, all: &[Display]) {
    for d in all {
        let (rates, hdr) = (desktop::rates(&d.gdi), desktop::hdr(&d.gdi));
        if let Some(m) = h.st.lock().unwrap().mons.iter_mut().find(|m| m.key == d.key) {
            (m.hz, m.rates) = rates.unwrap_or_default();
            m.hdr = hdr;
        }
    }
}

/// Writes one value and looks whether the monitor took it.
fn apply(h: &Hub, all: &mut [Display], key: &str, code: Code, value: u16) {
    let Some(d) = all.iter_mut().find(|d| d.key == key) else { return };
    let wrote = d.set(code, value);
    if code == model::POWER {
        log(&format!("monitor {key}: off ({value}) {wrote:?}"));
        return;
    }
    // while a slider moves the next value is already waiting: no time for questions
    if h.st.lock().unwrap().jobs.iter().any(|j| matches!(j, Job::Set { key: k, code: c, .. } if k == key && *c == code)) {
        return;
    }
    thread::sleep(Duration::from_millis(250));
    let got = d.get(code);
    // an input switch may cut the line; that is no refusal
    let refused = wrote.is_err() || (code != model::INPUT && got.as_ref().is_ok_and(|g| g.0 != value));
    let hex = code.to_string();
    // every picture mode has its own brightness, contrast and colours: what is shown has to follow
    let mode = h.st.lock().unwrap().mons.iter().find(|m| m.key == key).is_some_and(|m| mode_code(&m.settings).is_some_and(|s| s.code == hex));
    if mode && !refused {
        thread::sleep(Duration::from_millis(600));
        let list: Vec<Setting> = h.st.lock().unwrap().mons.iter().find(|m| m.key == key).map(|m| m.settings.iter().filter(|s| s.code != hex && (common(s) || (m.full && s.group == "picture"))).cloned().collect()).unwrap_or_default();
        for mut s in list {
            read(d, &mut s);
            let mut st = h.st.lock().unwrap();
            if !st.jobs.is_empty() {
                break;
            }
            if let Some(o) = st.mons.iter_mut().find(|m| m.key == key).and_then(|m| m.settings.iter_mut().find(|o| o.code == s.code)) {
                *o = s;
            }
        }
    }
    let mut st = h.st.lock().unwrap();
    let newer = st.jobs.iter().any(|j| matches!(j, Job::Set { key: k, code: c, .. } if k == key && *c == code));
    if let (Ok((now, max)), false) = (got, newer) {
        if let Some(s) = st.mons.iter_mut().find(|m| m.key == key).and_then(|m| m.settings.iter_mut().find(|s| s.code == hex)) {
            (s.now, s.max) = (Some(now), max);
        }
    }
    if refused {
        log(&format!("monitor {key}: {hex} = {value:#x} not taken ({})", wrote.err().unwrap_or_else(|| "it kept its own value".into())));
        st.refuse(key, &hex);
    }
}

fn run(h: &Hub) {
    let mut all: Vec<Display> = Vec::new();
    let (mut seen, mut looked, mut fresh) = (String::new(), Instant::now(), Instant::now());
    let mut was_on = false;
    loop {
        let (on, quit, asked, job) = {
            let mut st = h.st.lock().unwrap();
            let on = st.file.enabled && !st.quit;
            let job = if on && st.ready && !st.jobs.is_empty() { Some(st.jobs.remove(0)) } else { None };
            (on, st.quit, st.asked.is_some_and(|t| t.elapsed() < Duration::from_secs(10)), job)
        };
        if !on {
            if was_on {
                all.clear();
                let mut st = h.st.lock().unwrap();
                // nobody is left to bring it back later
                if let Some((_, Old::Away(path), _)) = st.trial.take() {
                    let was = st.file.places.get(&path).cloned().unwrap_or_default();
                    drop(st);
                    let _ = desktop::connect(&path, &was);
                    st = h.st.lock().unwrap();
                }
                (st.mons, st.ready, st.trial, st.refused) = (vec![], false, None, None);
                st.jobs.clear();
                was_on = false;
            }
            let st = h.st.lock().unwrap();
            if quit {
                break;
            }
            drop(h.cv.wait_timeout_while(st, Duration::from_secs(5), |s| !s.quit && !s.file.enabled));
            continue;
        }
        // monitors came, went or moved
        // (asking Windows takes ~10 ms: less often while nobody looks at the page)
        if !was_on || looked.elapsed() > Duration::from_secs(if asked { 2 } else { 5 }) {
            looked = Instant::now();
            let now = display::signature();
            let again = std::mem::take(&mut h.st.lock().unwrap().again);
            // one that is not on the desktop leaves no other sign when it is unplugged
            if asked && !h.st.lock().unwrap().idle.is_empty() {
                let idle = desktop::idle();
                h.st.lock().unwrap().idle = idle;
            }
            if !was_on || again || now != seen {
                if was_on && !again {
                    // Windows is still rearranging things
                    thread::sleep(Duration::from_millis(1200));
                }
                seen = display::signature();
                look(h, &mut all);
                fresh = Instant::now();
                was_on = true;
            }
        }
        let back = {
            let mut st = h.st.lock().unwrap();
            st.trial.take_if(|t| t.2.elapsed() > KEEP)
        };
        match back {
            Some((key, Old::Input(value), _)) => {
                apply(h, &mut all, &key, model::INPUT, value);
                continue;
            }
            Some((key, Old::Rate(hz), _)) => h.st.lock().unwrap().jobs.push(Job::Rate { key, hz, keep: false }),
            Some((_, Old::Away(path), _)) => h.st.lock().unwrap().jobs.push(Job::Back(path)),
            None => {}
        }
        match job {
            Some(Job::Set { key, code, value }) => {
                apply(h, &mut all, &key, code, value);
                continue;
            }
            Some(Job::Rate { key, hz, keep }) => {
                if let Some(Err(e)) = all.iter().find(|d| d.key == key).map(|d| desktop::set_rate(&d.gdi, hz, keep)) {
                    log(&format!("monitor {key}: {e}"));
                    let mut st = h.st.lock().unwrap();
                    st.refuse(&key, "hz");
                    st.trial = None;
                }
                windows(h, &all);
                continue;
            }
            Some(Job::Hdr { key, on }) => {
                if let Some(Err(e)) = all.iter().find(|d| d.key == key).map(|d| desktop::set_hdr(&d.gdi, on)) {
                    log(&format!("monitor {key}: {e}"));
                    h.st.lock().unwrap().refuse(&key, "hdr");
                }
                // the monitor takes a moment to change over, and has other values in HDR
                thread::sleep(Duration::from_millis(1500));
                look(h, &mut all);
                continue;
            }
            Some(Job::Away(key)) => {
                let Some(path) = all.iter().find(|d| d.key == key).map(|d| d.path.clone()) else { continue };
                let was = desktop::layout();
                let r = desktop::disconnect(&path);
                log(&format!("monitor {key}: off the desktop {r:?}"));
                {
                    let mut st = h.st.lock().unwrap();
                    if r.is_ok() {
                        st.file.places.insert(path.clone(), was);
                        save(&st.file);
                        st.try_out(&key, Old::Away(path), None);
                    } else {
                        st.refuse(&key, "away");
                    }
                }
                thread::sleep(Duration::from_millis(800));
                seen = display::signature();
                look(h, &mut all);
                continue;
            }
            Some(Job::Back(path)) => {
                let was = h.st.lock().unwrap().file.places.get(&path).cloned().unwrap_or_default();
                let r = desktop::connect(&path, &was);
                log(&format!("monitor back on the desktop: {r:?}"));
                if r.is_err() {
                    h.st.lock().unwrap().refuse(&path, "back");
                }
                // it wakes up first
                thread::sleep(Duration::from_millis(2500));
                seen = display::signature();
                look(h, &mut all);
                continue;
            }
            Some(Job::Stay) => {
                if let Err(e) = desktop::keep() {
                    log(&format!("monitors: {e}"));
                }
                continue;
            }
            Some(Job::Full(key)) => {
                let list = h.st.lock().unwrap().mons.iter().find(|m| m.key == key).map(|m| m.settings.clone());
                if let (Some(list), Some(d)) = (list, all.iter_mut().find(|d| d.key == key)) {
                    for mut s in list {
                        read(d, &mut s);
                        let mut st = h.st.lock().unwrap();
                        // somebody moves a slider: the rest of the reading comes after that
                        let busy = st.quit || st.jobs.iter().any(|j| matches!(j, Job::Set { .. }));
                        let Some(m) = st.mons.iter_mut().find(|m| m.key == key) else { break };
                        if let Some(o) = m.settings.iter_mut().find(|o| o.code == s.code) {
                            *o = s;
                        }
                        if busy {
                            st.jobs.push(Job::Full(key.clone()));
                            break;
                        }
                    }
                    let mut st = h.st.lock().unwrap();
                    if !st.jobs.contains(&Job::Full(key.clone())) {
                        if let Some(m) = st.mons.iter_mut().find(|m| m.key == key) {
                            m.full = true;
                        }
                    }
                }
                continue;
            }
            None => {}
        }
        // the monitor's own buttons may have changed it while the page is open
        if asked && fresh.elapsed() > Duration::from_secs(5) {
            fresh = Instant::now();
            windows(h, &all);
            // what did not answer when the monitors were found gets another chance
            let missing: Vec<(String, Setting)> = h.st.lock().unwrap().mons.iter().flat_map(|m| m.settings.iter().filter(|s| s.now.is_none() && common(s)).map(|s| (m.key.clone(), s.clone()))).collect();
            for (key, mut s) in missing {
                let Some(d) = all.iter_mut().find(|d| d.key == key) else { continue };
                read(d, &mut s);
                let mut st = h.st.lock().unwrap();
                if let Some(m) = st.mons.iter_mut().find(|m| m.key == key) {
                    if s.now.is_some() {
                        m.error.clear();
                    }
                    if let Some(o) = m.settings.iter_mut().find(|o| o.code == s.code && o.now.is_none()) {
                        *o = s;
                    }
                }
            }
            for d in &mut all {
                let Ok((now, max)) = d.get(model::BRIGHTNESS) else { continue };
                let mut st = h.st.lock().unwrap();
                if st.jobs.is_empty() {
                    if let Some(s) = st.mons.iter_mut().find(|m| m.key == d.key).and_then(|m| m.settings.iter_mut().find(|s| s.code == "10")) {
                        (s.now, s.max) = (Some(now), max);
                    }
                }
            }
        }
        let st = h.st.lock().unwrap();
        if st.jobs.is_empty() && !st.quit {
            drop(h.cv.wait_timeout(st, Duration::from_secs(1)));
        }
    }
    h.st.lock().unwrap().done = true;
    h.cv.notify_all();
}

/* ───────── wishes ───────── */

/// Shows `value` at once and queues it for the monitor.
fn want(st: &mut St, key: &str, code: Code, value: u16) {
    let hex = code.to_string();
    if let Some(s) = st.mons.iter_mut().find(|m| m.key == key).and_then(|m| m.settings.iter_mut().find(|s| s.code == hex)) {
        s.now = Some(value);
    }
    if st.refused.as_ref().is_some_and(|r| r.0 == key && r.1 == hex) {
        st.refused = None;
    }
    let job = Job::Set { key: key.into(), code, value };
    match st.jobs.iter_mut().find(|j| matches!(j, Job::Set { key: k, code: c, .. } if k == key && *c == code)) {
        Some(j) => *j = job,
        None => st.jobs.push(job),
    }
}

fn brightness(m: &Mon) -> Option<(u16, u16)> {
    m.settings.iter().find(|s| s.code == "10").and_then(|s| Some((s.now?, s.max.max(1))))
}

/// Moves the brightness of one monitor to `to` % ; with `link` the others move as far, each from where it stands.
fn brighten(st: &mut St, key: &str, to: i32) {
    let Some(m) = st.mons.iter().find(|m| m.key == key) else { return };
    let Some((now, max)) = brightness(m) else { return };
    let pct = |now: u16, max: u16| (now as i32 * 100 + max as i32 / 2) / max as i32;
    let by = to.clamp(0, 100) - pct(now, max);
    let all: Vec<(String, u16, u16)> = st.mons.iter().filter(|m| st.file.link || m.key == key).filter_map(|m| brightness(m).map(|b| (m.key.clone(), b.0, b.1))).collect();
    for (k, now, max) in all {
        // somebody moved it another way meanwhile: from where it stands, then
        let from = st.level.get(&k).copied().filter(|l| k != key && l.clamp(&0, &100) == &pct(now, max)).unwrap_or(pct(now, max));
        st.level.insert(k.clone(), from + by);
        let v = ((from + by).clamp(0, 100) * max as i32 / 100) as u16;
        if v != now {
            want(st, &k, model::BRIGHTNESS, v);
        }
    }
}

/// The picture mode of a monitor: standard code DC, else the place some makers keep it, else its colour preset.
fn mode_code(s: &[Setting]) -> Option<&Setting> {
    let named = |c: &str, name: &str| s.iter().find(|s| s.code == c && s.choices.len() > 1 && s.name.to_lowercase().contains(name));
    named("DC", "mode").or_else(|| named("15", "picture mode")).or_else(|| named("E02C", "picture mode")).or_else(|| named("F8E111", "picture")).or_else(|| named("14", ""))
}

/// The name of a value: the user's own, else the known one.
fn called(f: &File, pnp: &str, s: &Setting, v: u16) -> Option<String> {
    let own = f.names.get(pnp).and_then(|n| n.get(&s.code)).and_then(|n| n.get(&format!("{v:02X}")));
    own.cloned().or_else(|| s.choices.iter().find(|c| c.v == v).and_then(|c| c.name.clone()))
}

/// What the user calls the monitor, else its model.
fn title(f: &File, m: &Mon) -> String {
    f.titles.get(&m.key).unwrap_or(&m.name).clone()
}

fn cycle(f: &File, m: &Mon) -> Vec<u16> {
    let Some(s) = mode_code(&m.settings) else { return vec![] };
    match f.cycle.get(&m.pnp).filter(|c| !c.is_empty()) {
        Some(c) => s.choices.iter().map(|c| c.v).filter(|v| c.contains(v)).collect(),
        None => s.choices.iter().map(|c| c.v).filter(|v| called(f, &m.pnp, s, *v).is_some()).collect(),
    }
}

/* ───────── shortcuts ───────── */

/// The monitor the mouse is on; the main one if that cannot be told.
fn under_mouse(mons: &[Mon]) -> Option<&Mon> {
    let mut p = windows_sys::Win32::Foundation::POINT { x: 0, y: 0 };
    unsafe { windows_sys::Win32::UI::WindowsAndMessaging::GetCursorPos(&mut p) };
    let on = |m: &&Mon| (m.rect.0..m.rect.2).contains(&p.x) && (m.rect.1..m.rect.3).contains(&p.y);
    mons.iter().find(on).or_else(|| mons.iter().find(|m| m.main)).or(mons.first())
}

/// A card without a sound: the change itself is the answer, and it may come many times in a row.
fn quiet(shared: &Shared, title: String, sub: String) {
    if shared.cfg.lock().unwrap().popup {
        let _ = shared.popups.lock().unwrap().send(Popup { event: Event::Game, title, sub });
        crate::overlay::wake();
    }
}

fn off_note(shared: &Shared) {
    shared.popup(Event::GameWarn, crate::lang::t("pop.mon_off"), crate::lang::t("pop.mon_off_sub"));
}

/// Brighter (`up`) or darker by one step: all monitors when they are linked, else the one the mouse is on.
pub fn step(shared: &Shared, up: bool) {
    let Some(h) = HUB.get() else { return };
    let said = {
        let mut st = h.st.lock().unwrap();
        if !st.file.enabled {
            None
        } else {
            st.asked = Some(Instant::now());
            let by = st.file.step as i32 * if up { 1 } else { -1 };
            let key = under_mouse(&st.mons).filter(|m| brightness(m).is_some()).or_else(|| st.mons.iter().find(|m| brightness(m).is_some())).map(|m| m.key.clone());
            Some(key.map(|key| {
                let pct = |st: &St| st.mons.iter().find(|m| m.key == key).and_then(brightness).map_or(0, |b| (b.0 as i32 * 100 + b.1 as i32 / 2) / b.1 as i32);
                let to = pct(&st) + by;
                brighten(&mut st, &key, to);
                h.cv.notify_all();
                let link = st.file.link;
                let each: Vec<String> = st.mons.iter().filter(|m| link || m.key == key).filter_map(|m| brightness(m).map(|b| format!("{} {}%", title(&st.file, m), b.0 as u32 * 100 / b.1 as u32))).collect();
                (pct(&st), each.join(" · "))
            }))
        }
    };
    match said {
        None => off_note(shared),
        Some(None) => shared.popup(Event::GameWarn, crate::lang::t("pop.mon_silent"), crate::lang::t("pop.mon_silent_sub")),
        Some(Some((n, each))) => quiet(shared, crate::lang::f("pop.bright", &[("n", &n)]), each),
    }
}

/// The next picture mode of the monitor the mouse is on.
pub fn next_mode(shared: &Shared) {
    let Some(h) = HUB.get() else { return };
    let said = {
        let mut st = h.st.lock().unwrap();
        if !st.file.enabled {
            None
        } else {
            st.asked = Some(Instant::now());
            Some(under_mouse(&st.mons).cloned().and_then(|m| {
                let list = cycle(&st.file, &m);
                let s = mode_code(&m.settings)?;
                let at = list.iter().position(|v| Some(*v) == s.now);
                let next = *list.get(at.map_or(0, |i| (i + 1) % list.len()))?;
                want(&mut st, &m.key, Code::parse(&s.code)?, next);
                h.cv.notify_all();
                Some((called(&st.file, &m.pnp, s, next).unwrap_or_else(|| format!("{next:02X}")), title(&st.file, &m)))
            }))
        }
    };
    match said {
        None => off_note(shared),
        Some(None) => shared.popup(Event::GameWarn, crate::lang::t("pop.mode_none"), crate::lang::t("pop.mode_none_sub")),
        Some(Some((mode, name))) => quiet(shared, crate::lang::f("pop.mode", &[("mode", &mode)]), name),
    }
}

/// Turns the monitors off, as their power buttons do.
pub fn turn_off(shared: &Shared) {
    let Some(h) = HUB.get() else { return };
    let mut st = h.st.lock().unwrap();
    if !st.file.enabled {
        drop(st);
        return off_note(shared);
    }
    let all: Vec<_> = st.mons.iter().filter(|m| !st.file.stay_on.contains(&m.key)).filter_map(|m| Some((m.key.clone(), m.off?))).collect();
    let none = all.is_empty();
    // side monitors first: the main one goes last, with whatever is on it
    st.jobs.extend(all.into_iter().map(|(key, value)| Job::Set { key, code: model::POWER, value }));
    h.cv.notify_all();
    drop(st);
    if none {
        shared.popup(Event::GameWarn, crate::lang::t("pop.mon_silent"), crate::lang::t("pop.mon_silent_sub"));
    }
}

/* ───────── the page ───────── */

fn view(st: &St) -> Value {
    let f = &st.file;
    let mons: Vec<Value> = st.mons.iter().map(|m| {
        let tried = f.tried.get(&m.pnp);
        let settings: Vec<Value> = m.settings.iter().map(|s| {
            let mut v = serde_json::to_value(s).unwrap_or_default();
            for c in v["choices"].as_array_mut().into_iter().flatten() {
                let n = c["v"].as_u64().unwrap_or(0) as u16;
                c["name"] = json!(called(f, &m.pnp, s, n));
                c["own"] = json!(f.names.get(&m.pnp).and_then(|x| x.get(&s.code)).is_some_and(|x| x.contains_key(&format!("{n:02X}"))));
            }
            // the list of confirmed ones may be newer than this reading
            v["confirmed"] = json!(s.confirmed || Code::parse(&s.code).is_some_and(|c| ml_monitors::db::confirmed(&m.pnp, c)));
            v["tried"] = json!(tried.and_then(|t| t.get(&s.code)));
            v
        }).collect();
        json!({ "key": m.key, "pnp": m.pnp, "name": title(f, m), "model": m.name, "rect": [m.rect.0, m.rect.1, m.rect.2, m.rect.3], "main": m.main, "deep": m.deep, "full": m.full, "error": m.error,
            "off": m.off.is_some(), "hz": m.hz, "rates": m.rates, "hdr": m.hdr, "stays": f.stay_on.contains(&m.key), "mode": mode_code(&m.settings).map(|s| &s.code), "cycle": cycle(f, m), "settings": settings })
    }).collect();
    let idle: Vec<Value> = st.idle.iter().map(|(path, name)| {
        let pnp = path.split('#').nth(1).unwrap_or("");
        let name = f.titles.get(pnp).cloned().or_else(|| ml_monitors::db::name(pnp)).unwrap_or_else(|| if name.is_empty() { pnp.into() } else { name.clone() });
        json!({ "path": path, "name": name })
    }).collect();
    json!({ "ok": true, "enabled": f.enabled, "link": f.link, "step": f.step, "ready": st.ready, "monitors": mons, "idle": idle, "can_share": !SERVICE.is_empty(), "share": f.share,
        "refused": st.refused.as_ref().map(|r| json!({ "key": r.0, "code": r.1, "n": st.refusals })),
        "trial": st.trial.as_ref().map(|t| json!({ "key": t.0, "what": match t.1 { Old::Rate(_) => "hz", Old::Input(_) => "input", Old::Away(_) => "away" }, "left": KEEP.saturating_sub(t.2.elapsed()).as_secs() })) })
}

pub fn command(cmd: &str, arg: &str) -> Value {
    let err = |e: &str| json!({ "ok": false, "error": e });
    let Some(h) = HUB.get() else { return err("the recorder is starting") };
    let q: Value = if arg.is_empty() { Value::Null } else { match serde_json::from_str(arg) { Ok(v) => v, Err(e) => return err(&e.to_string()) } };
    let key = q["key"].as_str().unwrap_or("").to_string();
    let mut st = h.st.lock().unwrap();
    st.asked = Some(Instant::now());
    let mon = st.mons.iter().find(|m| m.key == key).cloned();
    let code = q["code"].as_str().and_then(Code::parse);
    let value = q["value"].as_u64().map(|v| v.min(0xffff) as u16);
    // only what this monitor offers can be sent: no code from outside reaches the cable otherwise
    let offered = mon.as_ref().zip(code).and_then(|(m, c)| m.settings.iter().find(|s| s.code == c.to_string()));
    match cmd {
        "mon-get" => {}
        "mon-config" => {
            let f = &mut st.file;
            f.enabled = q["enabled"].as_bool().unwrap_or(f.enabled);
            f.link = q["link"].as_bool().unwrap_or(f.link);
            f.step = q["step"].as_u64().map_or(f.step, |s| s.clamp(1, 50) as u16);
            save(&st.file);
        }
        "mon-bright" => match value {
            Some(v) if mon.is_some() => brighten(&mut st, &key, v as i32),
            _ => return err("no such monitor"),
        },
        "mon-set" => {
            let (Some(s), Some(c), Some(v)) = (offered, code, value) else { return err("this monitor has no such setting") };
            if s.code == "D6" || !(s.choices.is_empty() || s.choices.iter().any(|x| x.v == v)) || (s.choices.is_empty() && s.max > 0 && v > s.max) {
                return err("not a value of this setting");
            }
            if c == model::INPUT {
                match s.now.filter(|n| *n != v) {
                    // the page is on this very monitor: nobody could answer there, so it asked before
                    Some(_) if q["keep"] == json!(true) => st.trial = None,
                    Some(old) => st.try_out(&key, Old::Input(old), Some(&Old::Input(v))),
                    None => {}
                }
            }
            want(&mut st, &key, c, v);
        }
        "mon-rate" => {
            let Some((m, hz)) = mon.as_ref().zip(value).map(|(m, v)| (m, v as u32)).filter(|(m, hz)| m.rates.contains(hz)) else { return err("this monitor has no such refresh rate") };
            if m.hz != hz {
                st.try_out(&key, Old::Rate(m.hz), Some(&Old::Rate(hz)));
                st.mons.iter_mut().filter(|m| m.key == key).for_each(|m| m.hz = hz);
                st.jobs.retain(|j| !matches!(j, Job::Rate { key: k, .. } if *k == key));
                st.jobs.push(Job::Rate { key: key.clone(), hz, keep: false });
            }
        }
        "mon-hdr" => {
            let on = q["on"] == json!(true);
            if mon.as_ref().is_none_or(|m| m.hdr.is_none()) {
                return err("this monitor has no HDR");
            }
            st.mons.iter_mut().filter(|m| m.key == key).for_each(|m| m.hdr = Some(on));
            st.jobs.push(Job::Hdr { key: key.clone(), on });
        }
        "mon-keep" => {
            match (st.trial.take(), q["keep"] == json!(true)) {
                (Some((_, Old::Away(path), _)), keep) => st.jobs.push(if keep { Job::Stay } else { Job::Back(path) }),
                (Some((k, Old::Input(old), _)), false) => want(&mut st, &k, model::INPUT, old),
                (Some((key, Old::Rate(hz), _)), false) => st.jobs.push(Job::Rate { key, hz, keep: false }),
                (Some((key, Old::Rate(_), _)), true) => {
                    if let Some(hz) = st.mons.iter().find(|m| m.key == key).map(|m| m.hz) {
                        st.jobs.push(Job::Rate { key, hz, keep: true });
                    }
                }
                _ => {}
            }
        }
        "mon-full" if mon.is_some() => {
            let j = Job::Full(key.clone());
            if !st.jobs.contains(&j) {
                st.jobs.push(j);
            }
        }
        "mon-off" => {
            let Some((key, value)) = mon.as_ref().and_then(|m| Some((m.key.clone(), m.off?))) else { return err("this monitor cannot be turned off from the PC") };
            st.jobs.push(Job::Set { key, code: model::POWER, value });
        }
        "mon-away" => {
            if mon.is_none() {
                return err("no such monitor");
            }
            if st.mons.len() < 2 || matches!(st.trial, Some((_, Old::Away(_), _))) || st.jobs.iter().any(|j| matches!(j, Job::Away(_))) {
                return err("one monitor has to stay");
            }
            st.jobs.push(Job::Away(key.clone()));
        }
        "mon-back" => {
            let path = q["path"].as_str().unwrap_or("");
            if !st.idle.iter().any(|i| i.0 == path) {
                return err("no such monitor");
            }
            if matches!(&st.trial, Some((_, Old::Away(p), _)) if p == path) {
                st.trial = None;
            }
            if !st.jobs.contains(&Job::Back(path.into())) {
                st.jobs.push(Job::Back(path.into()));
            }
        }
        // the shortcut leaves this one on, or takes it along again
        "mon-stay" => {
            let Some(m) = &mon else { return err("no such monitor") };
            st.file.stay_on.retain(|p| *p != m.key);
            if q["on"] == json!(true) {
                st.file.stay_on.push(m.key.clone());
            }
            save(&st.file);
        }
        "mon-name" => {
            let (Some(m), Some(s), Some(v)) = (&mon, offered, value) else { return err("no such setting") };
            let name: String = q["name"].as_str().unwrap_or("").trim().chars().take(24).collect();
            let of = st.file.names.entry(m.pnp.clone()).or_default().entry(s.code.clone()).or_default();
            let k = format!("{v:02X}");
            if name.is_empty() {
                of.remove(&k);
            } else {
                of.insert(k.clone(), name.clone());
                if helps(m, &s.code, &k) {
                    let r = report(&st.file, m, &s.code, json!({ "value": k, "name": name }));
                    tell(&mut st.file, r);
                }
            }
            save(&st.file);
        }
        // an empty name gives it its own back
        "mon-title" => {
            if mon.is_none() {
                return err("no such monitor");
            }
            let name: String = q["name"].as_str().unwrap_or("").trim().chars().take(32).collect();
            if name.is_empty() { st.file.titles.remove(&key); } else { st.file.titles.insert(key.clone(), name); }
            save(&st.file);
        }
        "mon-cycle" => {
            let Some(m) = &mon else { return err("no such monitor") };
            let list: Vec<u16> = q["values"].as_array().into_iter().flatten().filter_map(|v| v.as_u64()).map(|v| v as u16).collect();
            st.file.cycle.insert(m.pnp.clone(), list);
            save(&st.file);
        }
        "mon-tried" => {
            let (Some(m), Some(s)) = (&mon, offered) else { return err("no such setting") };
            let of = st.file.tried.entry(m.pnp.clone()).or_default();
            match q["works"].as_bool() {
                Some(w) => { of.insert(s.code.clone(), w); }
                None => { of.remove(&s.code); }
            }
            if q["works"] == json!(true) {
                let r = report(&st.file, m, &s.code, json!({ "works": true }));
                tell(&mut st.file, r);
            }
            save(&st.file);
        }
        "mon-share" => {
            let on = q["on"] == json!(true);
            st.file.share = Some(on);
            // a no takes back what is still waiting
            st.file.outbox = if on { all_reports(&st) } else { vec![] };
            save(&st.file);
        }
        "mon-again" => st.again = true,
        _ => return err("unknown monitor command"),
    }
    h.cv.notify_all();
    view(&st)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mon(key: &str, now: u16) -> Mon {
        let list = caps::parse("vcp(10 12 14(05 06) 60(0F 11) D6(01 04) DC(00 03 05 21))");
        let mut settings = model::settings("XXX0001", &list);
        settings.iter_mut().filter(|s| s.code == "10").for_each(|s| (s.now, s.max) = (Some(now), 100));
        Mon { key: key.into(), pnp: "XXX0001".into(), name: key.into(), rect: (0, 0, 100, 100), main: true, deep: false, off: None, hz: 60, rates: vec![60], hdr: None, settings, full: false, error: String::new() }
    }

    fn at(st: &St, i: usize) -> u16 {
        brightness(&st.mons[i]).unwrap().0
    }

    #[test]
    fn linked_monitors_keep_their_distance() {
        let mut st = St { mons: vec![mon("A", 50), mon("B", 80)], ..St::default() };
        brighten(&mut st, "A", 60);
        assert_eq!((at(&st, 0), at(&st, 1)), (60, 90));
        brighten(&mut st, "A", 100);
        assert_eq!((at(&st, 0), at(&st, 1)), (100, 100));
        brighten(&mut st, "A", 50);
        assert_eq!((at(&st, 0), at(&st, 1)), (50, 80), "the end of the scale does not eat the distance");
        brighten(&mut st, "A", 100);
        st.file.link = false;
        brighten(&mut st, "B", 10);
        assert_eq!((at(&st, 0), at(&st, 1)), (100, 10));
        assert_eq!(st.jobs.len(), 2, "a newer wish replaces the older one");
    }

    #[test]
    fn nothing_waits_to_be_sent_without_a_yes() {
        let mut st = St { mons: vec![mon("A", 50)], ..St::default() };
        st.file.caps.insert("XXX0001".into(), "vcp(10 DC)".into());
        let r = report(&st.file, &st.mons[0], "DC", json!({ "works": true }));
        tell(&mut st.file, r.clone());
        assert!(st.file.outbox.is_empty());
        st.file.share = Some(true);
        tell(&mut st.file, r.clone());
        tell(&mut st.file, r.clone());
        assert_eq!(st.file.outbox, std::slice::from_ref(&r));
        let keys: Vec<_> = r.as_object().unwrap().keys().cloned().collect();
        assert_eq!(keys, ["capabilities", "code", "model", "pnp", "v", "works"], "what is sent is what the page says is sent");
        st.file.tried.entry("XXX0001".into()).or_default().extend([("DC".to_string(), true), ("14".to_string(), false)]);
        assert_eq!(all_reports(&st).len(), 1);
        // names: only for the mode nobody has a name for, and never for an input
        for (code, v) in [("DC", "21"), ("DC", "03"), ("60", "11")] {
            st.file.names.entry("XXX0001".into()).or_default().entry(code.into()).or_default().insert(v.into(), "Mine".into());
        }
        st.file.titles.insert("A".into(), "Anna's".into());
        let all = all_reports(&st);
        assert_eq!(all.iter().filter(|r| r.get("name").is_some()).map(|r| (r["code"].as_str().unwrap(), r["value"].as_str().unwrap())).collect::<Vec<_>>(), [("DC", "21")]);
        assert!(!json!(all).to_string().contains("Anna"));
        st.file.caps.clear();
        assert!(all_reports(&st).is_empty(), "nothing to check it against");
    }

    #[test]
    fn a_refused_report_does_not_block_the_rest() {
        assert!(settled("204") && settled("400") && settled("413"));
        assert!(!settled("429") && !settled("500") && !settled("503") && !settled("000") && !settled(""));
    }

    #[test]
    fn a_trial_goes_back_to_what_worked() {
        let mut st = St { mons: vec![mon("A", 50)], ..St::default() };
        let old = |st: &St| st.trial.as_ref().map(|t| t.1.clone());
        st.try_out("A", Old::Input(15), Some(&Old::Input(17)));
        st.try_out("A", Old::Input(17), Some(&Old::Input(18)));
        assert_eq!(old(&st), Some(Old::Input(15)), "not the one tried in between");
        st.try_out("A", Old::Input(18), Some(&Old::Input(15)));
        assert_eq!(old(&st), None, "back by hand");
        st.try_out("A", Old::Rate(175), Some(&Old::Rate(60)));
        st.try_out("A", Old::Input(15), Some(&Old::Input(17)));
        assert_eq!((old(&st), st.jobs.clone()), (Some(Old::Input(15)), vec![Job::Rate { key: "A".into(), hz: 175, keep: false }]), "the other one is not forgotten");
    }

    #[test]
    fn the_mode_shortcut_goes_through_what_has_a_name() {
        let (m, mut f) = (mon("A", 50), File::default());
        assert_eq!(mode_code(&m.settings).unwrap().code, "DC");
        assert_eq!(cycle(&f, &m), [0, 3, 5]);
        f.names.entry("XXX0001".into()).or_default().entry("DC".into()).or_default().insert("21".into(), "Racing".into());
        assert_eq!(cycle(&f, &m), [0, 3, 5, 0x21]);
        f.cycle.insert("XXX0001".into(), vec![0x21, 3]);
        assert_eq!(cycle(&f, &m), [3, 0x21]);
    }
}
