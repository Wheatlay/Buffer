//! What keeps going wrong. The page then offers to put together a report the user can send. Nothing is ever sent from here: this
//! only writes the text, with the names of the person and the PC taken out, and the user reads it, edits it and posts it, or not.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{collections::BTreeMap, io::{Read, Seek, SeekFrom}, path::Path, sync::Mutex, time::{SystemTime, UNIX_EPOCH}};

const DAY: u64 = 86_400;
/// This often in a day is "repeatedly".
const OFTEN: usize = 3;

#[derive(Serialize, Deserialize, Default, Clone, Debug)]
#[serde(default)]
struct Book {
    /// (kind, when in seconds, what)
    seen: Vec<(String, u64, String)>,
    /// asked about already: not again before then
    quiet: BTreeMap<String, u64>,
}

static BOOK: Mutex<Option<Book>> = Mutex::new(None);

fn path() -> std::path::PathBuf {
    crate::config::local_dir().join("trouble.json")
}

fn now() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

impl Book {
    fn add(&mut self, kind: &str, what: &str, now: u64) -> bool {
        // the same thing within seconds is one failure tried again
        if self.seen.iter().any(|(k, at, _)| k == kind && now.saturating_sub(*at) < 10) {
            return false;
        }
        self.seen.retain(|(_, at, _)| now.saturating_sub(*at) < 7 * DAY);
        self.seen.push((kind.into(), now, what.chars().take(300).collect()));
        let many = self.seen.len().saturating_sub(60);
        self.seen.drain(..many);
        true
    }

    fn offer(&self, now: u64) -> Option<(&str, usize)> {
        let last = self.seen.iter().rev().find(|(k, at, _)| now.saturating_sub(*at) < DAY && self.quiet.get(k).is_none_or(|q| *q < now) && self.count(k, now) >= OFTEN)?;
        Some((&last.0, self.count(&last.0, now)))
    }

    fn count(&self, kind: &str, now: u64) -> usize {
        self.seen.iter().filter(|(k, at, _)| k == kind && now.saturating_sub(*at) < DAY).count()
    }
}

fn with<T>(f: impl FnOnce(&mut Book) -> T) -> T {
    let mut b = BOOK.lock().unwrap();
    f(b.get_or_insert_with(|| ml_core::store::load(&path())))
}

/// `kind`: `recording`, `saving`, `tuning`, `fans`, `rgb`, `fps`, `eq` (each needs its `rep.k.` text on the page).
pub fn note(kind: &str, what: &str) {
    with(|b| {
        if b.add(kind, what, now()) {
            let _ = ml_core::store::save(&path(), b);
        }
    });
}

/// `{kind, n}` when something failed often today and nobody was asked yet; else null.
pub fn status() -> Value {
    with(|b| b.offer(now()).map_or(Value::Null, |(kind, n)| json!({ "kind": kind, "n": n })))
}

/// `report` = the text, `report hardware` = only what this PC has and what of it can be read; `report-quiet` = no more questions about what failed so far, for a week.
pub fn command(cmd: &str, arg: &str) -> Value {
    if cmd == "report-quiet" {
        with(|b| {
            for (k, ..) in &b.seen {
                b.quiet.insert(k.clone(), now() + 7 * DAY);
            }
            let _ = ml_core::store::save(&path(), b);
        });
        return json!({ "ok": true });
    }
    json!({ "ok": true, "text": text(arg == "hardware") })
}

/// The first block has no empty line: the page keeps it whole when the rest has to be cut to fit into a link.
fn text(only_hardware: bool) -> String {
    let bios = |v: &str| ml_eq::apo::hklm_string(r"HARDWARE\DESCRIPTION\System\BIOS", v).unwrap_or_default();
    let board = format!("board: {} {} | BIOS {} {}", bios("BaseBoardManufacturer"), bios("BaseBoardProduct"), bios("BIOSVersion"), bios("BIOSReleaseDate"));
    let parts = [board, crate::tune::hardware(), crate::fans::hardware(), crate::fps::hardware(), crate::rgb::hardware(), crate::monitors::hardware(), crate::eq::hardware()];
    let mut s = format!("Buffer {}\nWindows {}\n", env!("CARGO_PKG_VERSION"), windows());
    for l in parts.iter().flat_map(|p| p.lines()).filter(|l| !l.trim().is_empty()) {
        s += &format!("{l}\n");
    }
    let env = |k: &str| std::env::var(k).unwrap_or_default();
    let clean = |s: &str| clean(s, &env("USERPROFILE"), &[env("USERNAME"), env("COMPUTERNAME")]);
    if only_hardware {
        return clean(&s);
    }
    let seen = with(|b| b.seen.clone());
    if !seen.is_empty() {
        s += "\nFailed in the last 7 days:\n";
        for (kind, at, what) in seen.iter().rev().take(15) {
            let h = now().saturating_sub(*at) / 3600;
            s += &format!("- {kind}, {}: {what}\n", if h < 1 { "just now".into() } else { format!("{h} h ago") });
        }
    }
    let dir = crate::config::local_dir();
    for (name, lines) in [("recorder.log", 90), ("app.log", 15)] {
        let l = tail(&dir.join(name), lines);
        if !l.is_empty() {
            s += &format!("\n{name}:\n{}\n", l.join("\n"));
        }
    }
    clean(&s)
}

fn windows() -> String {
    let mut v: windows_sys::Win32::System::SystemInformation::OSVERSIONINFOW = unsafe { std::mem::zeroed() };
    v.dwOSVersionInfoSize = size_of_val(&v) as u32;
    #[link(name = "ntdll")]
    extern "system" {
        fn RtlGetVersion(v: *mut windows_sys::Win32::System::SystemInformation::OSVERSIONINFOW) -> i32;
    }
    unsafe { RtlGetVersion(&mut v) };
    format!("{}.{}.{}", v.dwMajorVersion, v.dwMinorVersion, v.dwBuildNumber)
}

/// The last lines worth reading: the lights write one every few minutes that says all is well.
fn tail(p: &Path, n: usize) -> Vec<String> {
    let Ok(mut f) = std::fs::File::open(p) else { return vec![] };
    let len = f.metadata().map_or(0, |m| m.len());
    let _ = f.seek(SeekFrom::Start(len.saturating_sub(400_000)));
    let mut b = vec![];
    let _ = f.read_to_end(&mut b);
    let t = String::from_utf8_lossy(&b);
    let l: Vec<&str> = t.lines().filter(|l| !l.trim().is_empty() && !l.contains("rgb stream:")).collect();
    l[l.len().saturating_sub(n)..].iter().map(|l| l.chars().take(400).collect()).collect()
}

/// Takes out what says who and where: the home folder, the names of user and PC, mail addresses, serial numbers of devices.
fn clean(s: &str, home: &str, names: &[String]) -> String {
    let mut s = replace(s, home, "~");
    s = replace(&s, &home.replace('\\', "/"), "~");
    for n in names.iter().filter(|n| n.chars().count() > 2) {
        s = replace(&s, n, "***");
    }
    s.split_inclusive([' ', '\n', '\t', ',', ';', '"', '\'', '(', ')', '<', '>'])
        .map(|w| {
            let t = w.trim_end_matches([' ', '\n', '\t', ',', ';', '"', '\'', '(', ')', '<', '>']);
            let mail = t.split_once('@').is_some_and(|(a, b)| !a.is_empty() && b.contains('.'));
            let serial = t.starts_with("GPU-") || t.starts_with("AMD-") || t.contains("\\\\?\\") || t.contains("{0.0.");
            if mail || serial { format!("***{}", &w[t.len()..]) } else { w.to_string() }
        })
        .collect()
}

/// Whatever the case of the letters.
fn replace(s: &str, what: &str, with: &str) -> String {
    if what.is_empty() {
        return s.into();
    }
    // lower case letter by letter: a text whose length changes with its case would shift the places
    let low = |t: &str| t.chars().map(|c| c.to_lowercase().next().unwrap_or(c)).collect::<Vec<char>>();
    let (from, hay, what) = (s.chars().collect::<Vec<char>>(), low(s), low(what));
    let (mut out, mut i) = (String::with_capacity(s.len()), 0);
    while i < from.len() {
        if hay[i..].starts_with(&what) {
            out += with;
            i += what.len();
        } else {
            out.push(from[i]);
            i += 1;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_places_and_serials_are_taken_out() {
        let s = clean("saved C:\\Users\\Ania\\Videos\\a.mp4, c:/users/ania/x for ania@example.com on DESK-ÓŁ7 (GPU-1a2b3c4d-5e6f) 5@ok", "C:\\Users\\Ania", &["Ania".into(), "desk-ół7".into()]);
        assert_eq!(s, "saved ~\\Videos\\a.mp4, ~/x for *** on *** (***) 5@ok");
    }

    #[test]
    fn asked_only_when_it_keeps_failing_and_once() {
        let mut b = Book::default();
        let t = 1_000_000;
        assert!(b.add("recording", "x", t) && !b.add("recording", "x", t + 5), "tried again at once is the same failure");
        b.add("fans", "y", t + 20);
        b.add("recording", "x", t + 60);
        assert_eq!(b.offer(t + 61), None);
        b.add("recording", "x", t + 120);
        assert_eq!(b.offer(t + 121), Some(("recording", 3)));
        b.quiet.insert("recording".into(), t + DAY);
        assert_eq!(b.offer(t + 122), None);
        b.quiet.clear();
        assert_eq!(b.offer(t + 2 * DAY), None, "yesterday's");
    }
}
