//! The monitors connected now, and a way to each.

use crate::{ddc::{self, Bus, Code}, nvapi};
use windows_sys::Win32::{
    Devices::Display::{CapabilitiesRequestAndCapabilitiesReply, DestroyPhysicalMonitor, GetCapabilitiesStringLength, GetNumberOfPhysicalMonitorsFromHMONITOR, GetPhysicalMonitorsFromHMONITOR, GetVCPFeatureAndVCPFeatureReply, SetVCPFeature, PHYSICAL_MONITOR},
    Foundation::{BOOL, HANDLE, LPARAM, RECT},
    Graphics::Gdi::{EnumDisplayDevicesW, EnumDisplayMonitors, GetMonitorInfoW, DISPLAY_DEVICEW, HDC, HMONITOR, MONITORINFO, MONITORINFOEXW},
    System::Registry::{RegGetValueW, HKEY_LOCAL_MACHINE, RRF_RT_REG_BINARY},
};

/// Where it is on the desktop, in pixels: left, top, right, bottom.
pub type Rect = (i32, i32, i32, i32);

pub struct Display {
    /// maker and product from the monitor itself, e.g. `PHLC29F`
    pub pnp: String,
    /// the same monitor after a restart too: `PHLC29F`, a second one of the same model `PHLC29F#2`
    pub key: String,
    pub name: String,
    pub rect: Rect,
    pub main: bool,
    /// its part of the desktop, for `desktop`
    pub gdi: String,
    /// its device path, for `desktop::disconnect`
    pub path: String,
    edid: Vec<u8>,
    handle: HANDLE,
    raw: Option<Option<nvapi::Output>>,
}

// the handle is a plain number for Windows' monitor service, valid in every thread
unsafe impl Send for Display {}

impl Drop for Display {
    fn drop(&mut self) {
        unsafe { DestroyPhysicalMonitor(self.handle) };
    }
}

fn text(w: &[u16]) -> String {
    String::from_utf16_lossy(&w[..w.iter().position(|c| *c == 0).unwrap_or(w.len())])
}

/// The id a monitor's description block (EDID) carries, and the name in it. Its serial number is not looked at.
pub fn identity(edid: &[u8]) -> Option<(String, String)> {
    let e = edid.get(..128).filter(|e| e[..8] == [0, 255, 255, 255, 255, 255, 255, 0])?;
    let w = u16::from_be_bytes([e[8], e[9]]);
    let maker: String = [10, 5, 0].iter().map(|s| (((w >> s & 31) as u8) + 64) as char).collect();
    let name = (54..126).step_by(18).map(|i| &e[i..i + 18]).find(|d| d[..4] == [0, 0, 0, 0xfc]);
    let name = name.map(|d| String::from_utf8_lossy(&d[5..]).split('\n').next().unwrap_or("").trim().to_string());
    Some((format!("{maker}{:04X}", u16::from_le_bytes([e[10], e[11]])), name.unwrap_or_default()))
}

/// `\\?\DISPLAY#PHLC29F#5&1a2b&0&UID4352#{...}` -> its EDID in the registry
fn edid_of(interface: &str) -> Vec<u8> {
    let mut p = interface.split('#').skip(1);
    let (Some(id), Some(at)) = (p.next(), p.next()) else { return vec![] };
    let w = |s: &str| s.encode_utf16().chain(Some(0)).collect::<Vec<u16>>();
    let (path, value) = (w(&format!("SYSTEM\\CurrentControlSet\\Enum\\DISPLAY\\{id}\\{at}\\Device Parameters")), w("EDID"));
    let (mut buf, mut n) = ([0u8; 1024], 1024u32);
    let r = unsafe { RegGetValueW(HKEY_LOCAL_MACHINE, path.as_ptr(), value.as_ptr(), RRF_RT_REG_BINARY, std::ptr::null_mut(), buf.as_mut_ptr().cast(), &mut n) };
    if r == 0 { buf[..n as usize].to_vec() } else { vec![] }
}

unsafe extern "system" fn each(m: HMONITOR, _: HDC, _: *mut RECT, p: LPARAM) -> BOOL {
    (*(p as *mut Vec<HMONITOR>)).push(m);
    1
}

fn handles() -> Vec<HMONITOR> {
    let mut v: Vec<HMONITOR> = Vec::new();
    unsafe { EnumDisplayMonitors(std::ptr::null_mut(), std::ptr::null(), Some(each), &mut v as *mut _ as LPARAM) };
    v
}

/// The monitors on one part of the desktop (more than one when they show the same): their device paths.
fn paths(adapter: &[u16; 32]) -> Vec<String> {
    (0..).map_while(|i| unsafe {
        let mut d: DISPLAY_DEVICEW = std::mem::zeroed();
        d.cb = std::mem::size_of::<DISPLAY_DEVICEW>() as u32;
        // 1 = the device path instead of the class id
        (EnumDisplayDevicesW(adapter.as_ptr(), i, &mut d, 1) != 0).then(|| (d.StateFlags & 1 != 0, text(&d.DeviceID)))
    }).filter(|d| d.0).map(|d| d.1).collect()
}

fn info(m: HMONITOR) -> Option<(MONITORINFOEXW, Rect)> {
    let mut i: MONITORINFOEXW = unsafe { std::mem::zeroed() };
    i.monitorInfo.cbSize = std::mem::size_of::<MONITORINFOEXW>() as u32;
    let r = unsafe { GetMonitorInfoW(m, &mut i as *mut _ as *mut MONITORINFO) } != 0;
    let c = i.monitorInfo.rcMonitor;
    r.then_some((i, (c.left, c.top, c.right, c.bottom)))
}

/// What is connected, without asking the monitors: changes when one comes, goes or moves.
pub fn signature() -> String {
    handles().into_iter().filter_map(info).map(|(i, r)| format!("{:?}{r:?}", paths(&i.szDevice))).collect()
}

pub fn list() -> Vec<Display> {
    let mut out: Vec<Display> = Vec::new();
    for m in handles() {
        let Some((i, rect)) = info(m) else { continue };
        let paths = paths(&i.szDevice);
        let mut n = 0u32;
        if unsafe { GetNumberOfPhysicalMonitorsFromHMONITOR(m, &mut n) } == 0 || n == 0 {
            continue;
        }
        let mut all: Vec<PHYSICAL_MONITOR> = vec![unsafe { std::mem::zeroed() }; n as usize];
        if unsafe { GetPhysicalMonitorsFromHMONITOR(m, n, all.as_mut_ptr()) } == 0 {
            continue;
        }
        for (k, p) in all.iter().enumerate() {
            let path = paths.get(k).cloned().unwrap_or_default();
            let edid = edid_of(&path);
            let (pnp, name) = identity(&edid).unwrap_or_else(|| (path.split('#').nth(1).unwrap_or("").into(), String::new()));
            let desc = p.szPhysicalMonitorDescription;
            let name = if name.is_empty() { text(&desc) } else { name };
            out.push(Display { key: pnp.clone(), pnp, name, rect, main: i.monitorInfo.dwFlags & 1 != 0, gdi: text(&i.szDevice), path, edid, handle: p.hPhysicalMonitor, raw: None });
        }
    }
    // left to right, as they stand
    out.sort_by_key(|d| (d.rect.0, d.rect.1));
    for i in 0..out.len() {
        let before = out[..i].iter().filter(|d| d.pnp == out[i].pnp).count();
        if before > 0 {
            out[i].key = format!("{}#{}", out[i].pnp, before + 1);
        }
    }
    out
}

impl Display {
    fn raw(&mut self) -> Result<&nvapi::Output, String> {
        if self.raw.is_none() {
            let mut same: Vec<_> = nvapi::outputs().into_iter().filter(|o| self.edid.len() >= 128 && o.edid == self.edid[..128]).collect();
            // two that cannot be told apart: better none than the wrong one
            self.raw = Some(if same.len() == 1 { same.pop() } else { None });
        }
        self.raw.as_ref().unwrap().as_ref().ok_or_else(|| "no way to the maker's own codes on this graphics card".into())
    }

    /// The makers' own codes can be sent.
    pub fn deep(&mut self) -> bool {
        self.raw().is_ok()
    }

    /// (now, most)
    pub fn get(&mut self, c: Code) -> Result<(u16, u16), String> {
        let Some(b) = c.single() else { return ddc::get(self.raw()?, c) };
        let mut last = 0;
        for _ in 0..3 {
            let (mut now, mut most) = (0u32, 0u32);
            if unsafe { GetVCPFeatureAndVCPFeatureReply(self.handle, b, std::ptr::null_mut(), &mut now, &mut most) } != 0 {
                return Ok((now as u16, most as u16));
            }
            last = std::io::Error::last_os_error().raw_os_error().unwrap_or(0) as u32;
            // "the monitor does not know this code": asking again changes nothing
            if last == 0xc026_2584 {
                return Err("not supported".into());
            }
            std::thread::sleep(std::time::Duration::from_millis(60));
        }
        // Windows' way gives up now and then (right after a start, or beside another program that asks): the direct one may get through
        if let Ok(raw) = self.raw() {
            return ddc::get(raw, c);
        }
        Err(format!("no answer ({last:#x})"))
    }

    pub fn set(&mut self, c: Code, value: u16) -> Result<(), String> {
        match c.single() {
            Some(b) if unsafe { SetVCPFeature(self.handle, b, value as u32) } == 0 => Err(format!("no answer ({:#x})", std::io::Error::last_os_error().raw_os_error().unwrap_or(0))),
            Some(_) => Ok(()),
            None => {
                let raw: &dyn Bus = self.raw()?;
                ddc::set(raw, c, value)
            }
        }
    }

    /// What the monitor says it understands. Takes a second or two.
    pub fn capabilities(&mut self) -> Result<String, String> {
        for _ in 0..3 {
            let mut n = 0u32;
            if unsafe { GetCapabilitiesStringLength(self.handle, &mut n) } != 0 && (2..8192).contains(&n) {
                let mut b = vec![0u8; n as usize];
                if unsafe { CapabilitiesRequestAndCapabilitiesReply(self.handle, b.as_mut_ptr(), n) } != 0 {
                    b.truncate(b.iter().position(|c| *c == 0).unwrap_or(b.len()));
                    return Ok(String::from_utf8_lossy(&b).into_owned());
                }
            }
            std::thread::sleep(std::time::Duration::from_millis(150));
        }
        Err("no answer".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn who_is_it() {
        let mut e = vec![0u8; 128];
        e[..8].copy_from_slice(&[0, 255, 255, 255, 255, 255, 255, 0]);
        e[8..12].copy_from_slice(&[0x41, 0x0c, 0x9f, 0xc2]);
        e[72..77].copy_from_slice(&[0, 0, 0, 0xfc, 0]);
        e[77..90].copy_from_slice(b"PHL 34M2C8600");
        assert_eq!(identity(&e), Some(("PHLC29F".into(), "PHL 34M2C8600".into())));
        assert_eq!(identity(&e[..100]), None);
        assert_eq!(identity(&[0; 128]), None);
    }
}
