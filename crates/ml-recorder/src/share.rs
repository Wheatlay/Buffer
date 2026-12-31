//! "This works on this part", for the table of known hardware (`HARDWARE.md`): only after a yes, only models of parts and what
//! Buffer could read or set on them. No names, no serial numbers, no logs, and nothing that says which parts are in one PC together
//! is kept there (`services/monitor-reports`). Off for everybody while `docs/hardware.json` does not say it is open.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::BTreeSet, sync::Mutex, thread, time::{Duration, SystemTime, UNIX_EPOCH}};

const SERVICE: &str = include_str!("../../../monitors-db/service.txt").trim_ascii();
/// `{"v":1,"open":true}`: whether reports are taken.
const OPEN_URL: &str = "https://wheatlay.github.io/Buffer/hardware.json";
/// The service counts a person once a day.
const EVERY: u64 = 25 * 3600;
/// As many as the service takes at once.
const MOST: usize = 60;

/// (kind of part, model, what, works)
pub type Row = (&'static str, String, &'static str, bool);

#[derive(Serialize, Deserialize, Default, Clone)]
#[serde(default)]
struct File {
    /// null = not asked yet
    share: Option<bool>,
    /// what was told already
    sent: BTreeSet<String>,
    /// when, in seconds
    at: u64,
}

struct St {
    file: File,
    open: bool,
    rows: Vec<Row>,
}

static ST: Mutex<Option<St>> = Mutex::new(None);

fn path() -> std::path::PathBuf {
    crate::config::data_dir().join("share.json")
}

fn with<T>(f: impl FnOnce(&mut St) -> T) -> T {
    let mut s = ST.lock().unwrap_or_else(|e| e.into_inner());
    f(s.get_or_insert_with(|| St { file: ml_core::store::load(&path()), open: false, rows: vec![] }))
}

fn save(f: &File) {
    if let Err(e) = ml_core::store::save(&path(), f) {
        crate::session::log(&format!("share: {e}"));
    }
}

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// The model of a part, in the letters the service takes; None = nothing that says which part it is.
pub fn model(name: &str) -> Option<String> {
    let s: String = name.chars().map(|c| if c.is_ascii_alphanumeric() || " ._()+/#-".contains(c) { c } else { ' ' }).collect();
    let s = s.split_whitespace().collect::<Vec<_>>().join(" ");
    let s: String = s.trim_start_matches(|c: char| !c.is_ascii_alphanumeric()).chars().take(64).collect();
    let s = s.trim_end().to_string();
    (s.len() > 1 && !s.to_lowercase().contains("unknown") && !s.to_lowercase().contains("to be filled")).then_some(s)
}

/// One line per part and thing: four equal memory sticks are one.
fn tidy(all: Vec<Row>) -> Vec<Row> {
    let mut out: Vec<Row> = vec![];
    for (kind, name, what, ok) in all {
        let Some(name) = model(&name) else { continue };
        match out.iter_mut().find(|r| r.0 == kind && r.1 == name && r.2 == what) {
            Some(r) => r.3 |= ok,
            None => out.push((kind, name, what, ok)),
        }
    }
    out.sort();
    out
}

fn key(r: &Row) -> String {
    format!("{}|{}|{}|{}", r.0, r.1, r.2, r.3)
}

/// What was not told yet.
fn fresh(f: &File, rows: &[Row]) -> Vec<Row> {
    rows.iter().filter(|r| !f.sent.contains(&key(r))).take(MOST).cloned().collect()
}

fn body(rows: &[Row]) -> Value {
    json!({ "v": 1, "items": rows.iter().map(|(kind, name, what, ok)| json!({ "kind": kind, "name": name, "what": what, "ok": ok })).collect::<Vec<_>>() })
}

fn gather() -> Vec<Row> {
    let mut all = crate::tune::works();
    all.extend(crate::fans::works());
    all.extend(crate::fps::works());
    all.extend(crate::rgb::works());
    tidy(all)
}

/// Whether anybody is asked. `ask` = it may be looked up online: only for a Buffer that has something to tell and was not told no.
fn look(ask: bool) -> bool {
    let file = crate::config::data_dir().join("hardware-open.json");
    let old = std::fs::metadata(&file).and_then(|m| m.modified()).ok().and_then(|t| t.elapsed().ok()).is_none_or(|e| e > Duration::from_secs(3 * 86400));
    if ask && old {
        if let Some(t) = crate::monitors::curl(&["--fail", "--max-filesize", "10000", OPEN_URL], None) {
            let _ = std::fs::write(&file, t);
        }
    }
    std::fs::read_to_string(&file).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()).is_some_and(|v| v["v"] == 1 && v["open"] == true)
}

pub fn init() {
    if SERVICE.is_empty() {
        return;
    }
    thread::Builder::new().name("share".into()).spawn(|| {
        // the sections need a while after a start of Windows
        thread::sleep(Duration::from_secs(120));
        loop {
            round();
            thread::sleep(Duration::from_secs(600));
        }
    }).expect("spawn share thread");
}

fn round() {
    if with(|s| s.file.share == Some(false)) {
        // the switch in Settings stays, for a change of mind
        let open = look(false);
        return with(|s| s.open = open);
    }
    let rows = gather();
    let open = !rows.is_empty() && look(true);
    let due = with(|s| {
        s.open = open;
        s.rows = rows;
        let due = open && s.file.share == Some(true) && now().saturating_sub(s.file.at) > EVERY;
        if due { fresh(&s.file, &s.rows) } else { vec![] }
    });
    if due.is_empty() {
        return;
    }
    let url = format!("{SERVICE}/v1/hardware");
    let status = crate::monitors::curl(&["-o", "NUL", "-w", "%{http_code}", "-H", "Content-Type: application/json", "--data-binary", "@-", &url], Some(&body(&due).to_string()));
    // 409: somebody behind the same address told today already; 404: not there yet. Another day then
    let told = matches!(status.as_deref(), Some("204" | "400"));
    with(|s| {
        if told {
            s.file.sent.extend(due.iter().map(key));
        }
        if told || status.as_deref() == Some("409") {
            s.file.at = now();
            save(&s.file);
        }
    });
}

/// For the page: `ask` = the question is due, `open` = sharing exists, `on` = the answer.
pub fn status() -> Value {
    with(|s| json!({ "ask": s.open && s.file.share.is_none() && !s.rows.is_empty(), "open": s.open || s.file.share == Some(true), "on": s.file.share }))
}

/// `share-rows` = what would be told; `share-set on|off` = the answer.
pub fn command(cmd: &str, arg: &str) -> Value {
    match (cmd, arg) {
        ("share-rows", _) => {
            let rows = gather();
            json!({ "ok": true, "items": body(&rows)["items"] })
        }
        ("share-set", "on" | "off") => {
            with(|s| {
                s.file.share = Some(arg == "on");
                save(&s.file);
            });
            json!({ "ok": true, "share": status() })
        }
        _ => json!({ "ok": false, "error": "unknown share command" }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn equal_parts_are_one_line_and_names_are_plain() {
        let r = tidy(vec![("stick", "CMW16  ".into(), "chips", false), ("stick", "CMW16".into(), "chips", true), ("board", "Micro-Star Co., Ltd <b>".into(), "fans", true), ("drive", "?".into(), "health", true), ("board", "To be filled by O.E.M.".into(), "fans", true)]);
        assert_eq!(r, [("board", "Micro-Star Co. Ltd b".to_string(), "fans", true), ("stick", "CMW16".to_string(), "chips", true)]);
        assert_eq!(model(&"x".repeat(90)).unwrap().len(), 64);
    }

    #[test]
    fn told_once_and_again_when_it_changed() {
        let r: Row = ("cpu", "A".into(), "limits", false);
        let mut f = File::default();
        assert_eq!(fresh(&f, std::slice::from_ref(&r)).len(), 1);
        f.sent.insert(key(&r));
        assert!(fresh(&f, std::slice::from_ref(&r)).is_empty());
        assert_eq!(fresh(&f, &[(r.0, r.1, r.2, true)]).len(), 1, "it works now");
    }
}
