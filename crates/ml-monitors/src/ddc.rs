//! The bytes on the cable (VESA DDC/CI), for the ways that give raw access to it.

use std::{fmt, thread::sleep, time::Duration};

/// A VCP code: one byte for the standard ones, more for some makers' own (`E2A035`).
#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
pub struct Code {
    b: [u8; 4],
    n: u8,
}

impl Code {
    pub const fn std(c: u8) -> Code {
        Code { b: [c, 0, 0, 0], n: 1 }
    }

    pub fn parse(s: &str) -> Option<Code> {
        if s.is_empty() || s.len() % 2 == 1 || s.len() > 8 || !s.bytes().all(|c| c.is_ascii_hexdigit()) {
            return None;
        }
        let mut c = Code { b: [0; 4], n: (s.len() / 2) as u8 };
        for i in 0..s.len() / 2 {
            c.b[i] = u8::from_str_radix(&s[i * 2..i * 2 + 2], 16).ok()?;
        }
        Some(c)
    }

    pub fn bytes(&self) -> &[u8] {
        &self.b[..self.n as usize]
    }

    /// the byte of a standard code
    pub fn single(&self) -> Option<u8> {
        (self.n == 1).then_some(self.b[0])
    }
}

impl fmt::Display for Code {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        self.bytes().iter().try_for_each(|b| write!(f, "{b:02X}"))
    }
}

/// Raw access to one monitor's cable. `addr` is the 8 bit address, without the read bit.
pub trait Bus {
    fn write(&self, addr: u8, data: &[u8]) -> Result<(), String>;
    fn read(&self, addr: u8, n: usize) -> Result<Vec<u8>, String>;
}

const ADDR: u8 = 0x6e;
const WAIT: Duration = Duration::from_millis(50);

/// What follows the address: 51, 80|length, payload, checksum.
fn frame(payload: &[u8]) -> Vec<u8> {
    let mut v = vec![0x51, 0x80 | payload.len() as u8];
    v.extend(payload);
    v.push(v.iter().fold(ADDR, |a, b| a ^ b));
    v
}

/// The payload of a reply, or None when it is garbled, empty ("busy") or no reply at all.
fn payload(raw: &[u8]) -> Option<&[u8]> {
    // some drivers put bytes in front of it
    (0..raw.len().min(4)).filter(|i| raw[*i] == ADDR).find_map(|i| {
        let b = &raw[i..];
        let len = (*b.get(1)? & 0x7f) as usize;
        let sum = b.get(..2 + len)?.iter().fold(0x50, |a, x| a ^ x);
        (b[1] & 0x80 != 0 && len > 0 && sum == *b.get(2 + len)?).then(|| &b[2..2 + len])
    })
}

/// (now, most)
pub fn get(bus: &dyn Bus, code: Code) -> Result<(u16, u16), String> {
    let mut last = String::from("no answer");
    for round in 0..3 {
        if round > 0 {
            sleep(WAIT * round);
        }
        let ask = [&[0x01], code.bytes()].concat();
        let raw = bus.write(ADDR, &frame(&ask)).and_then(|_| {
            sleep(WAIT);
            bus.read(ADDR, 40)
        });
        let raw = match raw {
            Ok(r) => r,
            Err(e) => {
                last = e;
                continue;
            }
        };
        let Some(p) = payload(&raw).filter(|p| p.len() >= 8 && p[0] == 0x02) else { continue };
        // only the first byte of a longer code comes back
        if p[2] != code.bytes()[0] {
            continue;
        }
        if p[1] != 0 {
            return Err("not supported".into());
        }
        return Ok((u16::from_be_bytes([p[6], p[7]]), u16::from_be_bytes([p[4], p[5]])));
    }
    Err(last)
}

pub fn set(bus: &dyn Bus, code: Code, value: u16) -> Result<(), String> {
    let r = bus.write(ADDR, &frame(&[&[0x03], code.bytes(), &value.to_be_bytes()].concat()));
    sleep(WAIT);
    r
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    struct Fake(RefCell<Vec<Vec<u8>>>, Vec<u8>);
    impl Bus for Fake {
        fn write(&self, _: u8, d: &[u8]) -> Result<(), String> {
            self.0.borrow_mut().push(d.to_vec());
            Ok(())
        }
        fn read(&self, _: u8, _: usize) -> Result<Vec<u8>, String> {
            Ok(self.1.clone())
        }
    }

    fn reply(p: &[u8]) -> Vec<u8> {
        let mut v = vec![ADDR, 0x80 | p.len() as u8];
        v.extend(p);
        v.push(v.iter().fold(0x50, |a, b| a ^ b));
        v.resize(40, 0);
        v
    }

    #[test]
    fn frames_and_replies() {
        // the well known "brightness to 50"
        assert_eq!(frame(&[0x03, 0x10, 0x00, 0x32]), [0x51, 0x84, 0x03, 0x10, 0x00, 0x32, 0x6e ^ 0x51 ^ 0x84 ^ 0x03 ^ 0x10 ^ 0x32]);
        let bus = Fake(RefCell::default(), reply(&[0x02, 0, 0x10, 0, 0, 100, 0, 50]));
        assert_eq!(get(&bus, Code::std(0x10)), Ok((50, 100)));
        assert!(get(&bus, Code::std(0x12)).is_err(), "an answer to another question");
        let long = Fake(RefCell::default(), reply(&[0x02, 0, 0xe2, 0, 0, 3, 0, 2]));
        let c = Code::parse("E2A035").unwrap();
        assert_eq!(get(&long, c), Ok((2, 3)));
        set(&long, c, 3).unwrap();
        assert_eq!(long.0.borrow().last().unwrap()[..8], [0x51, 0x86, 0x03, 0xe2, 0xa0, 0x35, 0x00, 0x03]);
        assert_eq!(get(&Fake(RefCell::default(), reply(&[0x02, 1, 0x10, 0, 0, 0, 0, 0])), Code::std(0x10)), Err("not supported".into()));
        assert!(get(&Fake(RefCell::default(), vec![0; 40]), Code::std(0x10)).is_err());
    }

    #[test]
    fn codes() {
        assert_eq!(Code::parse("e2a035").unwrap().to_string(), "E2A035");
        assert_eq!(Code::parse("10").unwrap().single(), Some(0x10));
        assert!(["", "1", "zz", "0011223344"].iter().all(|s| Code::parse(s).is_none()));
    }
}
