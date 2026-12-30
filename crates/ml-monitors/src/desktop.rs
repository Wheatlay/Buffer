//! What Windows itself decides about a monitor: refresh rate and HDR. `gdi` is the name of its part of the desktop (`\\.\DISPLAY1`).

use serde::{Deserialize, Serialize};
use windows_sys::Win32::{
    Devices::Display::{
        SetDisplayConfig, DISPLAYCONFIG_DEVICE_INFO_GET_TARGET_NAME, DISPLAYCONFIG_MODE_INFO_TYPE_SOURCE, DISPLAYCONFIG_TARGET_DEVICE_NAME, QDC_ALL_PATHS, SDC_ALLOW_CHANGES, SDC_APPLY, SDC_SAVE_TO_DATABASE,
        SDC_TOPOLOGY_EXTEND, SDC_USE_SUPPLIED_DISPLAY_CONFIG,
        DisplayConfigGetDeviceInfo, DisplayConfigSetDeviceInfo, GetDisplayConfigBufferSizes, QueryDisplayConfig, DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME, DISPLAYCONFIG_DEVICE_INFO_HEADER, DISPLAYCONFIG_MODE_INFO,
        DISPLAYCONFIG_PATH_INFO, DISPLAYCONFIG_SOURCE_DEVICE_NAME, QDC_ONLY_ACTIVE_PATHS,
    },
    Graphics::Gdi::{ChangeDisplaySettingsExW, EnumDisplaySettingsExW, CDS_UPDATEREGISTRY, DEVMODEW, DISP_CHANGE_SUCCESSFUL, DM_DISPLAYFREQUENCY, ENUM_CURRENT_SETTINGS},
};

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(Some(0)).collect()
}

fn mode(gdi: &[u16], i: u32) -> Option<DEVMODEW> {
    let mut m: DEVMODEW = unsafe { std::mem::zeroed() };
    m.dmSize = std::mem::size_of::<DEVMODEW>() as u16;
    (unsafe { EnumDisplaySettingsExW(gdi.as_ptr(), i, &mut m, 0) } != 0).then_some(m)
}

/// (now, all it can do at this resolution, fastest first)
pub fn rates(gdi: &str) -> Option<(u32, Vec<u32>)> {
    let w = wide(gdi);
    let now = mode(&w, ENUM_CURRENT_SETTINGS)?;
    let same = |m: &DEVMODEW| m.dmBitsPerPel == now.dmBitsPerPel && m.dmPelsWidth == now.dmPelsWidth && m.dmPelsHeight == now.dmPelsHeight && unsafe { m.Anonymous2.dmDisplayFlags == now.Anonymous2.dmDisplayFlags };
    let hz = (0..).map_while(|i| mode(&w, i)).filter(same).map(|m| m.dmDisplayFrequency).collect();
    Some((now.dmDisplayFrequency, tidy(hz, now.dmDisplayFrequency)))
}

/// 59.94 is listed as 59 beside 60: one of them is enough, the one in use if it is one of the two.
fn tidy(mut v: Vec<u32>, now: u32) -> Vec<u32> {
    v.retain(|h| *h > 1);
    v.push(now);
    v.sort_unstable();
    v.dedup();
    let all = v.clone();
    let twin = |h: u32| (h % 5 == 4 || [23, 47, 71, 143].contains(&h)) && all.contains(&(h + 1));
    v.retain(|h| *h == now || !(twin(*h) || h - 1 == now && twin(now)));
    v.reverse();
    v
}

/// `keep` = also after a restart; without it Windows goes back to the old rate then.
pub fn set_rate(gdi: &str, hz: u32, keep: bool) -> Result<(), String> {
    let w = wide(gdi);
    let mut m = mode(&w, ENUM_CURRENT_SETTINGS).ok_or("no such screen")?;
    m.dmDisplayFrequency = hz;
    m.dmFields = DM_DISPLAYFREQUENCY;
    let r = unsafe { ChangeDisplaySettingsExW(w.as_ptr(), &m, std::ptr::null_mut(), if keep { CDS_UPDATEREGISTRY } else { 0 }, std::ptr::null()) };
    if r == DISP_CHANGE_SUCCESSFUL { Ok(()) } else { Err(format!("Windows refused {hz} Hz ({r})")) }
}

/* HDR. Windows 11 24H2 tells HDR and "wide colour" apart (types 15 and 16, wingdi.h); before that there is one switch for both. */

#[repr(C)]
struct Info {
    header: DISPLAYCONFIG_DEVICE_INFO_HEADER,
    bits: u32,
    encoding: i32,
    depth: u32,
    /// only in the newer one
    mode: i32,
}

#[repr(C)]
struct Set {
    header: DISPLAYCONFIG_DEVICE_INFO_HEADER,
    on: u32,
}

type Config = (Vec<DISPLAYCONFIG_PATH_INFO>, Vec<DISPLAYCONFIG_MODE_INFO>);

fn config(which: u32) -> Option<Config> {
    let (mut np, mut nm) = (0u32, 0u32);
    if unsafe { GetDisplayConfigBufferSizes(which, &mut np, &mut nm) } != 0 {
        return None;
    }
    let mut paths: Vec<DISPLAYCONFIG_PATH_INFO> = vec![unsafe { std::mem::zeroed() }; np as usize];
    let mut modes: Vec<DISPLAYCONFIG_MODE_INFO> = vec![unsafe { std::mem::zeroed() }; nm as usize];
    if unsafe { QueryDisplayConfig(which, &mut np, paths.as_mut_ptr(), &mut nm, modes.as_mut_ptr(), std::ptr::null_mut()) } != 0 {
        return None;
    }
    paths.truncate(np as usize);
    modes.truncate(nm as usize);
    Some((paths, modes))
}

/// The screen's address in Windows' display configuration.
fn target(gdi: &str) -> Option<DISPLAYCONFIG_PATH_INFO> {
    config(QDC_ONLY_ACTIVE_PATHS)?.0.into_iter().find(|p| {
        let mut n: DISPLAYCONFIG_SOURCE_DEVICE_NAME = unsafe { std::mem::zeroed() };
        n.header = DISPLAYCONFIG_DEVICE_INFO_HEADER { r#type: DISPLAYCONFIG_DEVICE_INFO_GET_SOURCE_NAME, size: std::mem::size_of_val(&n) as u32, adapterId: p.sourceInfo.adapterId, id: p.sourceInfo.id };
        let ok = unsafe { DisplayConfigGetDeviceInfo(&mut n.header) } == 0;
        ok && wide(gdi).iter().zip(&n.viewGdiDeviceName).all(|(a, b)| a == b)
    })
}

fn ask(p: &DISPLAYCONFIG_PATH_INFO, kind: i32, size: usize) -> Option<u32> {
    let mut i: Info = unsafe { std::mem::zeroed() };
    i.header = DISPLAYCONFIG_DEVICE_INFO_HEADER { r#type: kind, size: size as u32, adapterId: p.targetInfo.adapterId, id: p.targetInfo.id };
    (unsafe { DisplayConfigGetDeviceInfo(&mut i.header) } == 0).then_some(i.bits)
}

/// On or off; None = this screen has no HDR.
pub fn hdr(gdi: &str) -> Option<bool> {
    let p = target(gdi)?;
    let full = std::mem::size_of::<Info>();
    if let Some(b) = ask(&p, 15, full) {
        return (b >> 4 & 1 == 1).then_some(b >> 5 & 1 == 1);
    }
    let b = ask(&p, 9, full - 4)?;
    (b & 1 == 1).then_some(b >> 1 & 1 == 1)
}

pub fn set_hdr(gdi: &str, on: bool) -> Result<(), String> {
    let p = target(gdi).ok_or("no such screen")?;
    let new = ask(&p, 15, std::mem::size_of::<Info>()).is_some();
    let s = Set { header: DISPLAYCONFIG_DEVICE_INFO_HEADER { r#type: if new { 16 } else { 10 }, size: std::mem::size_of::<Set>() as u32, adapterId: p.targetInfo.adapterId, id: p.targetInfo.id }, on: on as u32 };
    let r = unsafe { DisplayConfigSetDeviceInfo(&s.header) };
    if r == 0 { Ok(()) } else { Err(format!("Windows refused HDR ({r})")) }
}

/* Taking a monitor off the desktop and back. `path` is its device path, the one thing about it that stays the same. */

const ACTIVE: u32 = 1;
const NONE: u32 = u32::MAX;

/// Where a monitor stood and how it ran, to put it back exactly.
#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
pub struct Place {
    pub path: String,
    x: i32,
    y: i32,
    w: u32,
    h: u32,
    format: i32,
    rotation: i32,
    hz: (u32, u32),
}

/// (device path, name) of what is at the other end
fn end(p: &DISPLAYCONFIG_PATH_INFO) -> Option<(String, String)> {
    let mut n: DISPLAYCONFIG_TARGET_DEVICE_NAME = unsafe { std::mem::zeroed() };
    n.header = DISPLAYCONFIG_DEVICE_INFO_HEADER { r#type: DISPLAYCONFIG_DEVICE_INFO_GET_TARGET_NAME, size: std::mem::size_of_val(&n) as u32, adapterId: p.targetInfo.adapterId, id: p.targetInfo.id };
    let text = |w: &[u16]| String::from_utf16_lossy(&w[..w.iter().position(|c| *c == 0).unwrap_or(w.len())]);
    let ok = unsafe { DisplayConfigGetDeviceInfo(&mut n.header) } == 0;
    (ok && n.monitorDevicePath[0] != 0).then(|| (text(&n.monitorDevicePath), text(&n.monitorFriendlyDeviceName)))
}

/// A laptop's own screen: it has no such cable, Windows itself sets its brightness.
pub fn internal(path: &str) -> bool {
    config(QDC_ONLY_ACTIVE_PATHS).is_some_and(|c| c.0.iter().any(|p| [i32::MIN, 6, 11, 13].contains(&p.targetInfo.outputTechnology) && is(p, path)))
}

fn is(p: &DISPLAYCONFIG_PATH_INFO, path: &str) -> bool {
    end(p).is_some_and(|e| e.0.eq_ignore_ascii_case(path))
}

/// which entry of `modes` holds its place on the desktop
fn source(p: &DISPLAYCONFIG_PATH_INFO, modes: &[DISPLAYCONFIG_MODE_INFO]) -> Option<usize> {
    let i = unsafe { p.sourceInfo.Anonymous.modeInfoIdx } as usize;
    modes.get(i).is_some_and(|m| m.infoType == DISPLAYCONFIG_MODE_INFO_TYPE_SOURCE).then_some(i)
}

/// All monitors as they stand now.
pub fn layout() -> Vec<Place> {
    let Some((paths, modes)) = config(QDC_ONLY_ACTIVE_PATHS) else { return vec![] };
    paths.iter().filter_map(|p| {
        let s = unsafe { modes[source(p, &modes)?].Anonymous.sourceMode };
        let hz = p.targetInfo.refreshRate;
        Some(Place { path: end(p)?.0, x: s.position.x, y: s.position.y, w: s.width, h: s.height, format: s.pixelFormat, rotation: p.targetInfo.rotation, hz: (hz.Numerator, hz.Denominator) })
    }).collect()
}

/// Plugged in, but not part of the desktop: (device path, name).
pub fn idle() -> Vec<(String, String)> {
    let Some((all, _)) = config(QDC_ALL_PATHS) else { return vec![] };
    let same = |a: &DISPLAYCONFIG_PATH_INFO, b: &DISPLAYCONFIG_PATH_INFO| (a.targetInfo.id, a.targetInfo.adapterId.LowPart, a.targetInfo.adapterId.HighPart) == (b.targetInfo.id, b.targetInfo.adapterId.LowPart, b.targetInfo.adapterId.HighPart);
    let (on, off): (Vec<_>, Vec<_>) = all.into_iter().filter(|p| p.targetInfo.targetAvailable != 0).partition(|p| p.flags & ACTIVE != 0);
    let mut out: Vec<(String, String)> = Vec::new();
    for (i, p) in off.iter().enumerate() {
        // one line per possible connection: each monitor once
        if on.iter().chain(&off[..i]).any(|o| same(o, p)) {
            continue;
        }
        out.extend(end(p));
    }
    out
}

fn put((paths, modes): &Config, extra: u32) -> Result<(), String> {
    let r = unsafe { SetDisplayConfig(paths.len() as u32, paths.as_ptr(), modes.len() as u32, modes.as_ptr(), SDC_APPLY | SDC_USE_SUPPLIED_DISPLAY_CONFIG | SDC_ALLOW_CHANGES | extra) };
    if r == 0 { Ok(()) } else { Err(format!("Windows refused the change ({r})")) }
}

/// Takes a monitor off the desktop, until `keep` or the next restart. Never the last one.
pub fn disconnect(path: &str) -> Result<(), String> {
    let (mut paths, mut modes) = config(QDC_ONLY_ACTIVE_PATHS).ok_or("no answer from Windows")?;
    let before = paths.len();
    paths.retain(|p| !is(p, path));
    if paths.len() == before {
        return Err("no such monitor".into());
    }
    let left: Vec<usize> = paths.iter().filter_map(|p| source(p, &modes)).collect();
    let Some(first) = left.first() else { return Err("it is the only one".into()) };
    // one monitor stands at 0,0: that is what makes it the main one
    let at = |i: usize| unsafe { modes[i].Anonymous.sourceMode.position };
    if !left.iter().any(|i| (at(*i).x, at(*i).y) == (0, 0)) {
        let o = at(*first);
        let mut each = left.clone();
        each.sort_unstable();
        each.dedup();
        for i in each {
            let p = unsafe { &mut modes[i].Anonymous.sourceMode.position };
            (p.x, p.y) = (p.x - o.x, p.y - o.y);
        }
    }
    put(&(paths, modes), 0)
}

/// What is set now stays after a restart too.
pub fn keep() -> Result<(), String> {
    put(&config(QDC_ONLY_ACTIVE_PATHS).ok_or("no answer from Windows")?, SDC_SAVE_TO_DATABASE)
}

/// Puts a monitor back on the desktop; `was` = how all of them stood before, if known.
pub fn connect(path: &str, was: &[Place]) -> Result<(), String> {
    let (mut paths, mut modes) = config(QDC_ONLY_ACTIVE_PATHS).ok_or("no answer from Windows")?;
    if paths.iter().any(|p| is(p, path)) {
        return Ok(());
    }
    let all = config(QDC_ALL_PATHS).ok_or("no answer from Windows")?.0;
    let taken = |p: &DISPLAYCONFIG_PATH_INFO| paths.iter().any(|a| (a.sourceInfo.id, a.sourceInfo.adapterId.LowPart, a.sourceInfo.adapterId.HighPart) == (p.sourceInfo.id, p.sourceInfo.adapterId.LowPart, p.sourceInfo.adapterId.HighPart));
    let mut new = all.into_iter().find(|p| p.targetInfo.targetAvailable != 0 && !taken(p) && is(p, path)).ok_or("it is not plugged in")?;
    new.flags = ACTIVE;
    new.sourceInfo.Anonymous.modeInfoIdx = NONE;
    new.targetInfo.Anonymous.modeInfoIdx = NONE;
    let place = |p: &str| was.iter().find(|w| w.path.eq_ignore_ascii_case(p));
    // the old picture fits only when the others are still as they were
    let others: Vec<_> = paths.iter().map(|p| {
        let (i, w) = (source(p, &modes)?, place(&end(p)?.0)?);
        let s = unsafe { modes[i].Anonymous.sourceMode };
        ((s.width, s.height) == (w.w, w.h)).then_some((i, w.x, w.y))
    }).collect();
    if let (Some(w), true) = (place(path), others.iter().all(|o| o.is_some())) {
        for (i, x, y) in others.into_iter().flatten() {
            let p = unsafe { &mut modes[i].Anonymous.sourceMode.position };
            (p.x, p.y) = (x, y);
        }
        let mut m: DISPLAYCONFIG_MODE_INFO = unsafe { std::mem::zeroed() };
        (m.infoType, m.id, m.adapterId) = (DISPLAYCONFIG_MODE_INFO_TYPE_SOURCE, new.sourceInfo.id, new.sourceInfo.adapterId);
        unsafe {
            let s = &mut m.Anonymous.sourceMode;
            (s.width, s.height, s.pixelFormat, s.position.x, s.position.y) = (w.w, w.h, w.format, w.x, w.y);
        }
        new.sourceInfo.Anonymous.modeInfoIdx = modes.len() as u32;
        modes.push(m);
        new.targetInfo.rotation = w.rotation;
        (new.targetInfo.refreshRate.Numerator, new.targetInfo.refreshRate.Denominator) = w.hz;
    }
    paths.push(new);
    put(&(paths, modes), SDC_SAVE_TO_DATABASE).or_else(|e| {
        // "extend these displays", as the user would choose it in Windows
        let r = unsafe { SetDisplayConfig(0, std::ptr::null(), 0, std::ptr::null(), SDC_APPLY | SDC_TOPOLOGY_EXTEND) };
        if r == 0 { Ok(()) } else { Err(e) }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn twin_rates_are_one() {
        assert_eq!(tidy(vec![59, 60, 60, 100, 119, 120, 143, 144, 165, 175, 1, 0], 175), [175, 165, 144, 120, 100, 60]);
        assert_eq!(tidy(vec![59, 60, 75], 59), [75, 59]);
        assert_eq!(tidy(vec![], 60), [60]);
        assert_eq!(tidy(vec![23, 24, 50], 50), [50, 24]);
    }
}
