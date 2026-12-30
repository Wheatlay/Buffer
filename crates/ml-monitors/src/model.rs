//! A monitor as the page and the shortcuts see it: the settings it has, their names and what they can be.

use crate::{caps, db, ddc::Code, display::Display};
use serde::Serialize;

pub const BRIGHTNESS: Code = Code::std(0x10);
pub const CONTRAST: Code = Code::std(0x12);
pub const COLOUR: Code = Code::std(0x14);
pub const INPUT: Code = Code::std(0x60);
pub const VOLUME: Code = Code::std(0x62);
pub const POWER: Code = Code::std(0xd6);
pub const MODE: Code = Code::std(0xdc);

/// Standard codes that are always an amount, whatever a monitor lists beside them.
const AMOUNTS: [u8; 12] = [0x10, 0x12, 0x16, 0x18, 0x1a, 0x62, 0x6c, 0x6e, 0x70, 0x87, 0x8a, 0x72];

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Choice {
    pub v: u16,
    /// None: the monitor offers it, nobody has written down what it is
    pub name: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
pub struct Setting {
    pub code: String,
    pub name: String,
    pub group: String,
    /// empty = an amount from 0 to `max`
    pub choices: Vec<Choice>,
    /// a code of the VESA standard; the others are the maker's own
    pub standard: bool,
    /// called as in the standard, so the name can be translated; makers use some of its codes for other things
    pub common: bool,
    /// seen working on this model
    pub confirmed: bool,
    pub long: bool,
    pub now: Option<u16>,
    pub max: u16,
}

/// The settings of a monitor of this model that lists `caps`; no values yet, nothing is asked.
pub fn settings(pnp: &str, list: &[(Code, Vec<u16>)]) -> Vec<Setting> {
    let mut v: Vec<Setting> = Vec::new();
    for (code, takes) in list {
        let Some(item) = db::find(pnp, *code) else { continue };
        let named = |v: u16| Choice { v, name: db::value(pnp, *code, v).map(str::to_string) };
        let amount = code.single().is_some_and(|c| AMOUNTS.contains(&c) && !(c == 0x72 && !takes.is_empty()));
        let choices = if amount {
            vec![]
        } else if !takes.is_empty() {
            takes.iter().map(|x| named(*x)).collect()
        } else {
            item.values.keys().filter_map(|k| u16::from_str_radix(k, 16).ok()).map(named).collect()
        };
        // one possible value is no setting
        if choices.len() == 1 {
            continue;
        }
        v.push(Setting { code: code.to_string(), name: item.name.clone(), group: if item.group.is_empty() { "other".into() } else { item.group.clone() }, choices, standard: code.single().is_some_and(|c| c < 0xe0), common: db::find("", *code).is_some_and(|i| i.name == item.name), confirmed: db::confirmed(pnp, *code), long: item.long, now: None, max: 0 });
    }
    v
}

/// What a monitor lists; one that does not answer that question is asked for the common codes one by one (reading only).
pub fn listed(d: &mut Display) -> (String, Vec<(Code, Vec<u16>)>) {
    if let Ok(s) = d.capabilities() {
        let v = caps::parse(&s);
        if !v.is_empty() {
            return (s, v);
        }
    }
    (String::new(), without_list(d))
}

pub fn without_list(d: &mut Display) -> Vec<(Code, Vec<u16>)> {
    [BRIGHTNESS, CONTRAST, COLOUR, INPUT, VOLUME, POWER, MODE].into_iter().filter(|c| d.get(*c).is_ok_and(|v| v.1 > 0)).map(|c| (c, vec![])).collect()
}

/// The value that turns it off for good, as its power button does (05). "Off" (04) is a sleep: some monitors come back from it
/// by themselves at once, because the PC sees them leave and return (Dell U2312HM on DisplayPort). Only what the monitor lists.
pub fn off_value(list: &[(Code, Vec<u16>)]) -> Option<u16> {
    let takes = &list.iter().find(|l| l.0 == POWER)?.1;
    if takes.is_empty() { Some(5) } else { [5, 4, 3, 2].into_iter().find(|v| takes.contains(v)) }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PHL: &str = "vcp(02 04 10 12 14(02 05 0B) 60(11 0F 15) 62 72(50 64 78) D6(01 04 05) DC(00 01 E2) E0(01 02) E2A00A E2A010(00 01 02) E2A035(00 02 03) E2A036(00 01) E2A038(01) FD)";

    #[test]
    fn a_real_list_becomes_settings() {
        let list = caps::parse(PHL);
        let v = settings("PHLC29F", &list);
        let of = |c: &str| v.iter().find(|s| s.code == c);
        assert!(of("04").is_none() && of("02").is_none() && of("E0").is_none() && of("FD").is_none(), "no resets, nothing without a name");
        assert!(of("10").unwrap().choices.is_empty() && of("10").unwrap().standard);
        assert_eq!(of("60").unwrap().choices, [Choice { v: 0x11, name: Some("HDMI-1".into()) }, Choice { v: 0x0f, name: Some("DisplayPort-1".into()) }, Choice { v: 0x15, name: None }]);
        assert_eq!(of("DC").unwrap().choices[2], Choice { v: 0xe2, name: None });
        assert_eq!(of("72").unwrap().choices.len(), 3);
        let s = of("E2A035").unwrap();
        assert!(s.confirmed && !s.standard && s.group == "oled");
        assert!(of("E2A036").unwrap().long && !of("E2A036").unwrap().confirmed);
        assert!(of("E2A00A").unwrap().choices.is_empty(), "an amount");
        assert_eq!(off_value(&list), Some(5));
        assert_eq!(off_value(&caps::parse("vcp(D6(01 04))")), Some(4));
        assert_eq!(off_value(&caps::parse("vcp(10)")), None);
    }
}
