//! The drives and how they are: temperature, how much of an SSD's life is left, and whether one reports trouble. NVMe drives tell
//! anybody (their health log, through Windows); SATA ones only the elevated helper (`helpers/fans/Smart.cs`), whose answer is laid over.
//! Nothing here wakes a sleeping drive. Serial numbers are not read out.

use serde::Serialize;
use serde_json::Value;
use std::ptr::null_mut;
use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE};
use windows_sys::Win32::Storage::FileSystem::{CreateFileW, OPEN_EXISTING};
use windows_sys::Win32::System::IO::DeviceIoControl;

const QUERY: u32 = 0x2D_1400;
const GEOMETRY: u32 = 0x7_00A0;
const NVME: u32 = 17;

#[derive(Serialize, Default, Debug, PartialEq, Clone)]
pub struct Drive {
    /// Windows' number of it
    pub n: u32,
    pub name: String,
    pub gb: u64,
    /// NVMe, SSD or HDD
    pub kind: &'static str,
    pub temp: Option<i32>,
    /// percent left; only solid state drives count it
    pub life: Option<u32>,
    /// it says itself that something is wrong; None = it says nothing
    pub bad: Option<bool>,
    pub asleep: bool,
    /// TB written over its life
    pub written: Option<f64>,
    pub hours: Option<u64>,
}

struct Open(HANDLE);

impl Drop for Open {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.0) };
    }
}

impl Open {
    /// Without any rights: enough to ask what it is.
    fn new(n: u32) -> Option<Open> {
        let path: Vec<u16> = format!(r"\\.\PhysicalDrive{n}").encode_utf16().chain(Some(0)).collect();
        let h = unsafe { CreateFileW(path.as_ptr(), 0, 3, null_mut(), OPEN_EXISTING, 0, null_mut()) };
        (h != INVALID_HANDLE_VALUE).then_some(Open(h))
    }

    fn ask(&self, code: u32, q: &[u8], room: usize) -> Option<Vec<u8>> {
        let mut out = vec![0u8; room];
        let mut got = 0;
        let ok = unsafe { DeviceIoControl(self.0, code, q.as_ptr().cast(), q.len() as u32, out.as_mut_ptr().cast(), room as u32, &mut got, null_mut()) };
        out.truncate(got as usize);
        (ok != 0).then_some(out)
    }
}

fn u32_at(b: &[u8], o: usize) -> u32 {
    b.get(o..o + 4).map_or(0, |x| u32::from_le_bytes(x.try_into().unwrap()))
}

fn u64_at(b: &[u8], o: usize) -> u64 {
    b.get(o..o + 8).map_or(0, |x| u64::from_le_bytes(x.try_into().unwrap()))
}

fn words(list: &[u32]) -> Vec<u8> {
    list.iter().flat_map(|w| w.to_le_bytes()).collect()
}

/// STORAGE_DEVICE_DESCRIPTOR -> name and bus.
fn describe(b: &[u8]) -> (String, u32) {
    let text = |o: usize| match u32_at(b, o) as usize {
        0 => String::new(),
        at => b.get(at..).map(|t| String::from_utf8_lossy(t.split(|c| *c == 0).next().unwrap_or(&[])).trim().to_string()).unwrap_or_default(),
    };
    let (vendor, product) = (text(12), text(16));
    // an NVMe drive's vendor is the word "NVMe", a SATA one's "ATA": neither is a name
    let name = if vendor.is_empty() || ["NVME", "ATA"].contains(&vendor.to_uppercase().as_str()) { product } else { format!("{vendor} {product}") };
    (name, u32_at(b, 28))
}

/// The NVMe health log (log page 2, 512 bytes).
fn health(d: &mut Drive, l: &[u8]) {
    if l.len() < 512 {
        return;
    }
    let kelvin = u16::from_le_bytes([l[1], l[2]]) as i32;
    d.temp = Some(kelvin - 273).filter(|t| (1..=120).contains(t));
    // "used" may pass 100: the drive has outlived what it was made for
    d.life = Some(100u32.saturating_sub(l[5] as u32));
    // bit 1 is only "too warm right now"
    d.bad = Some(l[0] & !2 != 0 || l[3] < l[4]);
    d.written = Some(u64_at(l, 48) as f64 * 512_000.0 / 1e12);
    d.hours = Some(u64_at(l, 128));
}

/// What the helper found out about the SATA ones.
fn lay_over(d: &mut Drive, s: &Value) {
    if s["asleep"] == true {
        d.asleep = true;
        return;
    }
    let n = |k: &str| s[k].as_u64();
    d.temp = n("temp").map(|t| t as i32).or(d.temp);
    if d.kind == "SSD" {
        d.life = n("life").map(|l| l as u32).or(d.life);
    }
    d.hours = n("hours").or(d.hours);
    // sectors that wait to be replaced or cannot be read any more; ones already replaced are past
    let sick = n("waiting").unwrap_or(0) > 0 || n("lost").unwrap_or(0) > 0;
    d.bad = Some(sick || s["failing"] == true || (d.kind == "SSD" && d.life == Some(0)));
}

fn one(n: u32) -> Option<Drive> {
    let h = Open::new(n)?;
    let (name, bus) = describe(&h.ask(QUERY, &words(&[0, 0, 0]), 1024)?);
    // sticks, card readers, disks that are files, and storage spaces (made of the drives listed anyway)
    if matches!(bus, 7 | 12 | 13 | 14 | 15 | 16) {
        return None;
    }
    let seeks = h.ask(QUERY, &words(&[7, 0, 0]), 12).and_then(|b| b.get(8).copied());
    let gb = h.ask(GEOMETRY, &[], 256).map_or(0, |b| u64_at(&b, 24)) / 1_000_000_000;
    let mut d = Drive { n, name, gb, kind: if bus == NVME { "NVMe" } else if seeks == Some(0) { "SSD" } else { "HDD" }, ..Drive::default() };
    if bus == NVME {
        // the drive's protocol data: NVMe, a log page, number 2, for the whole drive; 512 bytes behind the 40 of the question
        let mut q = words(&[50, 0, 3, 2, 2, 0, 40, 512, 0, 0, 0, 0]);
        q.resize(8 + 40 + 512, 0);
        if let Some(b) = h.ask(QUERY, &q, q.len()) {
            health(&mut d, b.get(48..).unwrap_or(&[]));
        }
    }
    Some(d)
}

pub fn list(sata: &Value) -> Vec<Drive> {
    let mut all: Vec<Drive> = (0..32).filter_map(one).collect();
    for s in sata.as_array().into_iter().flatten() {
        if let Some(d) = all.iter_mut().find(|d| d.kind != "NVMe" && s["n"] == d.n) {
            lay_over(d, s);
        }
    }
    all
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn an_nvme_drives_log_is_read() {
        let mut l = vec![0u8; 512];
        (l[1], l[2], l[3], l[4], l[5]) = (0x45, 0x01, 100, 5, 2);
        l[48..56].copy_from_slice(&109_000_000u64.to_le_bytes());
        l[128] = 200;
        let mut d = Drive::default();
        health(&mut d, &l);
        assert_eq!((d.temp, d.life, d.bad, d.hours), (Some(52), Some(98), Some(false), Some(200)));
        assert!((d.written.unwrap() - 55.808).abs() < 0.001);
        l[0] = 2;
        health(&mut d, &l);
        assert_eq!(d.bad, Some(false), "warm is not broken");
        (l[3], l[5]) = (4, 130);
        health(&mut d, &l);
        assert_eq!((d.bad, d.life), (Some(true), Some(0)));
        let before = d.clone();
        health(&mut d, &[]);
        assert_eq!(d, before);
    }

    #[test]
    fn a_sata_drives_answer_is_laid_over() {
        let of = |kind, s: Value| {
            let mut d = Drive { kind, ..Drive::default() };
            lay_over(&mut d, &s);
            d
        };
        let d = of("SSD", json!({"n":3,"temp":31,"life":87,"moved":3,"waiting":0,"lost":0,"failing":false}));
        assert_eq!((d.temp, d.life, d.bad), (Some(31), Some(87), Some(false)));
        assert_eq!(of("HDD", json!({"life":100})).life, None, "a disk does not wear like that");
        assert_eq!(of("HDD", json!({"waiting":8})).bad, Some(true));
        let d = of("HDD", json!({"asleep":true}));
        assert_eq!((d.asleep, d.bad), (true, None));
    }

    /// `cargo test -p ml-recorder these_drives -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn these_drives() {
        list(&Value::Null).iter().for_each(|d| println!("{d:?}"));
    }
}
