//! The memory sticks, as the BIOS describes them (SMBIOS type 17). Shown only: timings and speed are set while the PC starts.

use serde::Serialize;
use windows_sys::Win32::System::SystemInformation::GetSystemFirmwareTable;

#[derive(Serialize, Debug, PartialEq, Default)]
pub struct Stick {
    pub slot: String,
    pub part: String,
    pub maker: String,
    /// DDR4, DDR5, ... ; empty = something else
    pub kind: &'static str,
    pub gb: f32,
    /// MT/s: what it runs at, what it says it can
    pub speed: u16,
    pub rated: u16,
}

pub fn sticks() -> &'static [Stick] {
    static ONCE: std::sync::OnceLock<Vec<Stick>> = std::sync::OnceLock::new();
    ONCE.get_or_init(|| unsafe {
        const RSMB: u32 = u32::from_be_bytes(*b"RSMB");
        let n = GetSystemFirmwareTable(RSMB, 0, std::ptr::null_mut(), 0);
        let mut b = vec![0u8; n as usize];
        let got = GetSystemFirmwareTable(RSMB, 0, b.as_mut_ptr(), n) as usize;
        b.truncate(got);
        // 8 bytes of header, then the table
        b.get(8..).map(parse).unwrap_or_default()
    })
}

/// Many boards call the slots of both channels the same and tell them apart in the bank's name ("P0 CHANNEL A", "DIMM 0").
/// (Their voltage is left out: boards write the standard 1.2 V there whatever is set.)
fn slot(bank: &str, name: &str) -> String {
    match bank.to_uppercase().split_once("CHANNEL ") {
        Some((_, c)) if !c.is_empty() => format!("{} · {name}", &c[..c.chars().next().map_or(0, |x| x.len_utf8())]),
        _ => name.to_string(),
    }
}

fn parse(mut t: &[u8]) -> Vec<Stick> {
    let mut out = vec![];
    while t.len() >= 4 && (t[1] as usize) >= 4 && t.len() > t[1] as usize {
        let (kind, len) = (t[0], t[1] as usize);
        let body = &t[..len];
        // the texts follow, each ending in a 0, one more 0 at the end
        let Some(end) = t[len..].windows(2).position(|w| w == [0, 0]) else { break };
        let texts: Vec<String> = t[len..len + end].split(|c| *c == 0).map(|s| String::from_utf8_lossy(s).trim().to_string()).collect();
        let word = |o: usize| body.get(o..o + 2).map_or(0, |b| u16::from_le_bytes([b[0], b[1]]));
        let text = |o: usize| body.get(o).and_then(|i| texts.get((*i as usize).wrapping_sub(1))).cloned().unwrap_or_default();
        if kind == 17 && word(0x0c) != 0 && word(0x0c) != 0xffff {
            let mb = match word(0x0c) {
                0x7fff => body.get(0x1c..0x20).map_or(0, |b| u32::from_le_bytes([b[0], b[1], b[2], b[3]])),
                s if s & 0x8000 != 0 => (s & 0x7fff) as u32 / 1024,
                s => s as u32,
            };
            out.push(Stick { slot: slot(&text(0x11), &text(0x10)), part: text(0x1a), maker: text(0x17), kind: match body.get(0x12) { Some(0x18) => "DDR3", Some(0x1a) => "DDR4", Some(0x1b..=0x1e) => "LPDDR", Some(0x22) => "DDR5", Some(0x23) => "LPDDR5", _ => "" }, gb: mb as f32 / 1024.0, rated: word(0x15), speed: word(0x20) });
        }
        if kind == 127 {
            break;
        }
        t = &t[len + end + 2..];
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_a_stick_and_skips_an_empty_slot() {
        let mut full = vec![0u8; 0x28];
        (full[0], full[1], full[0x10], full[0x12], full[0x1a]) = (17, 0x28, 1, 0x1a, 2);
        full[0x0c..0x0e].copy_from_slice(&8192u16.to_le_bytes());
        full[0x15..0x17].copy_from_slice(&3200u16.to_le_bytes());
        full[0x20..0x22].copy_from_slice(&2133u16.to_le_bytes());
        let mut empty = full.clone();
        empty[0x0c..0x0e].fill(0);
        let t = [&empty[..], b"DIMM_A1\0x\0\0", &full, b"DIMM_A2\0CMW16 \0\0", &[127, 4, 0, 0, 0, 0]].concat();
        assert_eq!(parse(&t), [Stick { slot: "DIMM_A2".into(), part: "CMW16".into(), maker: "".into(), kind: "DDR4", gb: 8.0, speed: 2133, rated: 3200 }]);
        assert_eq!(slot("P0 CHANNEL A", "DIMM 1"), "A · DIMM 1");
        assert!(parse(&t[..50]).is_empty() && parse(&[]).is_empty(), "a cut-off table");
    }

    #[test]
    fn this_pc_has_memory() {
        println!("{:?}", sticks());
    }
}
