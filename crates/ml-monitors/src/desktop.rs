//! What Windows itself decides about a monitor: refresh rate and HDR. `gdi` is the name of its part of the desktop (`\\.\DISPLAY1`).

use windows_sys::Win32::{
    Devices::Display::{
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

/// The screen's address in Windows' display configuration.
fn target(gdi: &str) -> Option<DISPLAYCONFIG_PATH_INFO> {
    let (mut np, mut nm) = (0u32, 0u32);
    if unsafe { GetDisplayConfigBufferSizes(QDC_ONLY_ACTIVE_PATHS, &mut np, &mut nm) } != 0 {
        return None;
    }
    let mut paths: Vec<DISPLAYCONFIG_PATH_INFO> = vec![unsafe { std::mem::zeroed() }; np as usize];
    let mut modes: Vec<DISPLAYCONFIG_MODE_INFO> = vec![unsafe { std::mem::zeroed() }; nm as usize];
    if unsafe { QueryDisplayConfig(QDC_ONLY_ACTIVE_PATHS, &mut np, paths.as_mut_ptr(), &mut nm, modes.as_mut_ptr(), std::ptr::null_mut()) } != 0 {
        return None;
    }
    paths.truncate(np as usize);
    paths.into_iter().find(|p| {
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
