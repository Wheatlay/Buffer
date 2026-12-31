//! What Windows itself lets one set on any processor, without a driver: the highest clock and whether it boosts, two values of the
//! active power plan (documented: "Processor power management", PROCFREQMAX and PERFBOOSTMODE). A plan survives a restart, so its own
//! values are written into `tune.json` before the first change and put back from there, by the next Buffer if this one is gone.

use ml_tune::model::{Plan, Tune};
use serde_json::{json, Value};
use std::ptr::null_mut;
use windows_sys::{core::GUID, Win32::System::{Power::*, SystemInformation::GetSystemFirmwareTable}};

/// what `tune.json` calls them
pub const KEYS: [&str; 2] = ["mhz", "boost"];

const PROCESSOR: GUID = GUID::from_u128(0x54533251_82be_4824_96c1_47b60b740d00);
/// one per kind of core: all the same, or small, large and (newest notebooks) a third kind
const MHZ: [GUID; 3] = [GUID::from_u128(0x75b0ae3f_bce0_45a7_8c89_c9611c25e100), GUID::from_u128(0x75b0ae3f_bce0_45a7_8c89_c9611c25e101), GUID::from_u128(0x75b0ae3f_bce0_45a7_8c89_c9611c25e102)];
const BOOST: GUID = GUID::from_u128(0xbe337238_0d82_4146_a960_4f3749d470c7);

/// The least the plan lets the processor run at, % of the base clock: on "High performance" 100, and then no limit below the base clock
/// does anything (a 5800X3D told 2000 MHz stayed at 3400).
const LEAST: GUID = GUID::from_u128(0x893dee8e_2bed_41e0_89c6_b55d0929964c);

fn least(scheme: &str) -> u32 {
    let mut v = 0u32;
    let ok = guid(scheme).is_some_and(|s| unsafe { PowerReadACValueIndex(null_mut(), &s, &PROCESSOR, &LEAST, &mut v) } == 0);
    if ok { v.min(100) } else { 0 }
}

fn text(g: &GUID) -> String {
    let d = g.data4;
    format!("{:08x}-{:04x}-{:04x}-{:02x}{:02x}-{}", g.data1, g.data2, g.data3, d[0], d[1], d[2..].iter().map(|b| format!("{b:02x}")).collect::<String>())
}

fn guid(s: &str) -> Option<GUID> {
    let hex: String = s.chars().filter(|c| *c != '-').collect();
    (hex.len() == 32).then(|| u128::from_str_radix(&hex, 16).ok()).flatten().map(GUID::from_u128)
}

/// The active plan's values; None = this Windows has no such setting.
pub fn read() -> Option<Plan> {
    unsafe {
        let mut p: *mut GUID = null_mut();
        if PowerGetActiveScheme(null_mut(), &mut p) != 0 || p.is_null() {
            return None;
        }
        let scheme = *p;
        windows_sys::Win32::Foundation::LocalFree(p as _);
        let get = |what: &GUID| {
            let (mut ac, mut dc) = (0u32, 0u32);
            (PowerReadACValueIndex(null_mut(), &scheme, &PROCESSOR, what, &mut ac) == 0 && PowerReadDCValueIndex(null_mut(), &scheme, &PROCESSOR, what, &mut dc) == 0).then_some([ac, dc])
        };
        Some(Plan { scheme: text(&scheme), mhz: MHZ.iter().map_while(get).collect(), boost: get(&BOOST) })
    }
}

/// Writes them; they count at once if it is the active plan.
pub fn write(p: &Plan) -> Result<(), String> {
    let scheme = guid(&p.scheme).ok_or("not a power plan")?;
    unsafe {
        let set = |what: &GUID, v: [u32; 2]| PowerWriteACValueIndex(null_mut(), &scheme, &PROCESSOR, what, v[0]) == 0 && PowerWriteDCValueIndex(null_mut(), &scheme, &PROCESSOR, what, v[1]) == 0;
        let ok = p.mhz.iter().zip(&MHZ).all(|(v, g)| set(g, *v)) && p.boost.is_none_or(|v| set(&BOOST, v));
        if read().is_some_and(|now| now.scheme == p.scheme) {
            PowerSetActiveScheme(null_mut(), &scheme);
        }
        if ok { Ok(()) } else { Err("Windows did not take the power plan".into()) }
    }
}

/// What the plan should have: its own values, with the wishes in their place.
pub fn wanted(own: &Plan, t: &Tune) -> Plan {
    let mut p = own.clone();
    if let Some(m) = t.cpu.set.get("mhz") {
        p.mhz.iter_mut().for_each(|v| *v = [*m as u32; 2]);
    }
    if let (Some(b), Some(on)) = (&mut p.boost, t.cpu.set.get("boost")) {
        *b = if *on == 0 { [0; 2] } else { [2; 2] };       // 2 = "aggressive", what Windows' own plans use
    }
    p
}

/// The two settings the way the helper lists its own.
/// `seen` = the highest clock a core has been read at.
pub fn knobs(own: &Plan, now: &Plan, seen: u32) -> Vec<Value> {
    let (base, named) = clocks();
    let top = top(base, named, seen);
    let mut v = vec![];
    if let (Some(o), Some(n)) = (own.mhz.first(), now.mhz.first()) {
        let hi = (top as i32 + 99) / 100 * 100;
        let of = |m: u32| if m == 0 { hi } else { (m as i32).min(hi) };
        v.push(json!({ "k": "mhz", "lo": (base as i32 * least(&now.scheme).max(40) as i32 / 100 + 50) / 100 * 100, "own": of(o[0]), "hi": hi, "step": 100, "unit": "MHz", "now": of(n[0]) }));
    }
    if let (Some(o), Some(n)) = (own.boost, now.boost) {
        v.push(json!({ "k": "boost", "lo": 0, "own": (o[0] != 0) as i32, "hi": 1, "step": 1, "unit": "", "now": (n[0] != 0) as i32 }));
    }
    v
}

/// Base clock and the highest one as somebody names it, MHz. Windows knows only the first; Intel's processors tell the second (CPUID 0x16), for others
/// the BIOS may (SMBIOS type 4), though some boards write the base clock there again and some what the socket could take.
fn clocks() -> (u32, u32) {
    static ONCE: std::sync::OnceLock<(u32, u32)> = std::sync::OnceLock::new();
    *ONCE.get_or_init(|| {
        let n = std::thread::available_parallelism().map_or(64, |n| n.get());
        let mut info: Vec<PROCESSOR_POWER_INFORMATION> = vec![unsafe { std::mem::zeroed() }; n.max(256)];
        let size = (info.len() * size_of::<PROCESSOR_POWER_INFORMATION>()) as u32;
        let ok = unsafe { CallNtPowerInformation(ProcessorInformation, null_mut(), 0, info.as_mut_ptr() as _, size) } == 0;
        let base = info.iter().map(|i| i.MaxMhz).max().filter(|m| ok && *m >= 400).unwrap_or(3000);
        (base, if intel_top() > 0 { intel_top() } else { bios_top() })
    })
}

/// Not believable: a little above what was seen, or generously estimated. A scale that is too long does no harm.
fn top(base: u32, named: u32, seen: u32) -> u32 {
    if named > base * 21 / 20 && named <= (base * 5 / 2).min(6500) {
        named.max(seen)
    } else if seen > base * 21 / 20 {
        seen + 200
    } else {
        base * 17 / 10
    }
}

fn intel_top() -> u32 {
    #[cfg(target_arch = "x86_64")]
    {
        use std::arch::x86_64::{__cpuid, __cpuid_count};
        let id = __cpuid_count(0, 0);
        if id.ebx == u32::from_le_bytes(*b"Genu") && id.eax >= 0x16 {
            return __cpuid(0x16).ebx & 0xffff;
        }
    }
    0
}

fn bios_top() -> u32 {
    const RSMB: u32 = u32::from_be_bytes(*b"RSMB");
    unsafe {
        let n = GetSystemFirmwareTable(RSMB, 0, null_mut(), 0);
        let mut b = vec![0u8; n as usize];
        GetSystemFirmwareTable(RSMB, 0, b.as_mut_ptr(), n);
        let mut t = b.get(8..).unwrap_or_default();
        while t.len() >= 4 && t[1] >= 4 && t.len() > t[1] as usize {
            if t[0] == 4 && t[1] >= 0x16 {
                return u16::from_le_bytes([t[0x14], t[0x15]]) as u32;
            }
            let len = t[1] as usize;
            let Some(end) = t[len..].windows(2).position(|w| w == [0, 0]) else { break };
            t = &t[len + end + 2..];
        }
        0
    }
}

/// (this PC has a battery, it runs on it now)
pub fn battery() -> (bool, bool) {
    let mut s: SYSTEM_POWER_STATUS = unsafe { std::mem::zeroed() };
    if unsafe { GetSystemPowerStatus(&mut s) } == 0 || s.BatteryFlag & 128 != 0 {
        return (false, false);
    }
    (true, s.ACLineStatus == 0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_plan_is_read_and_a_wish_leaves_the_rest() {
        let own = read().expect("a Windows has a power plan");
        assert_eq!(guid(&own.scheme).map(|g| text(&g)), Some(own.scheme.clone()));
        let t: Tune = serde_json::from_value(json!({ "cpu": { "set": { "mhz": 3000 } } })).unwrap();
        let p = wanted(&own, &t);
        assert!(p.mhz.iter().all(|m| *m == [3000; 2]) && p.boost == own.boost && p.scheme == own.scheme);
        assert_eq!(wanted(&own, &Tune::default()), own);
    }

    #[test]
    fn the_highest_clock_is_believable() {
        assert_eq!((top(3400, 4550, 0), top(3400, 8500, 0), top(3400, 3400, 4450), top(2400, 5000, 4100)), (4550, 5780, 4650, 5000));
        let (base, top) = clocks();
        assert!(base >= 400 && top < 10_000);
    }
}
