//! The capabilities string: what a monitor says it understands.

use crate::ddc::Code;

/// `(prot(monitor)...vcp(10 12 60(11 12 0F ) E2A035(00 02 03))...)` -> each code with the values it takes (empty = a number).
/// Makers are careless with spaces and brackets, so anything that is not hex is passed over.
pub fn parse(s: &str) -> Vec<(Code, Vec<u16>)> {
    let low = s.to_ascii_lowercase();
    let Some(at) = low.find("vcp(") else { return vec![] };
    let mut out: Vec<(Code, Vec<u16>)> = Vec::new();
    let (mut depth, mut word, mut inner) = (1, String::new(), Vec::new());
    for c in s[at + 4..].chars() {
        if c.is_ascii_hexdigit() {
            word.push(c);
            continue;
        }
        let done = std::mem::take(&mut word);
        match depth {
            1 if !done.is_empty() => add(&done, &mut out),
            2 if !done.is_empty() => inner.extend(u16::from_str_radix(&done, 16)),
            _ => {}
        }
        match c {
            '(' => {
                depth += 1;
                inner.clear();
            }
            ')' => {
                depth -= 1;
                if depth == 1 {
                    if let Some(last) = out.last_mut() {
                        last.1 = std::mem::take(&mut inner);
                    }
                } else if depth <= 0 {
                    break;
                }
            }
            _ => {}
        }
    }
    out
}

/// One word of the list: a code, or (some monitors leave the spaces out) standard codes in a row.
fn add(word: &str, out: &mut Vec<(Code, Vec<u16>)>) {
    if let Some(c) = Code::parse(word) {
        if !out.iter().any(|o| o.0 == c) {
            out.push((c, vec![]));
        }
    }
}

/// `model(34M2C8600MV)`
pub fn model(s: &str) -> Option<String> {
    let at = s.to_ascii_lowercase().find("model(")? + 6;
    let m = s[at..].split(')').next()?.trim();
    (!m.is_empty()).then(|| m.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_what_real_monitors_send() {
        let s = "(prot(monitor)type(LCD)model(34M2C8600MV)cmds(01 02 03 07 0C E3 F3)vcp(02 04 10 12 14(02 04 05 0D ) 60(11 12 0F 15 ) 62 D6(01 04 05) DC(00 01 E2) E2A00A E2A035(00 02 03) F7(42)FD FF)mswhql(1)asset_eep(40)mccs_ver(2.2))";
        let v = parse(s);
        let of = |c: &str| v.iter().find(|x| x.0 == Code::parse(c).unwrap()).map(|x| x.1.clone());
        assert_eq!(of("60"), Some(vec![0x11, 0x12, 0x0f, 0x15]));
        assert_eq!(of("14"), Some(vec![2, 4, 5, 0x0d]));
        assert_eq!(of("E2A035"), Some(vec![0, 2, 3]));
        assert_eq!(of("10"), Some(vec![]));
        assert!(of("FD").is_some() && of("FF").is_some());
        assert_eq!(of("42"), None, "a value is not a code");
        assert_eq!(of("40"), None, "what follows the list is not part of it");
        assert_eq!(model(s).as_deref(), Some("34M2C8600MV"));
    }

    #[test]
    fn survives_nonsense() {
        for s in ["", "vcp(", "(vcp(10 12", "vcp())))", "vcp(zz 10(()) 12)", "vcp(10(11 12)", "vcp(1 2 3)", "VCP(10)"] {
            parse(s);
        }
        assert_eq!(parse("(vcp(10 12").len(), 1, "cut off: the last word may be half a code");
        assert_eq!(parse("VCP(10)").len(), 1);
    }
}
