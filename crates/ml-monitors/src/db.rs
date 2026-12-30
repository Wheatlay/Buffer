//! What the codes mean: `data/db.json`, made by `scripts/build-monitor-db.js` from the open database monitor-vcp-codes (CC0).

use crate::ddc::Code;
use serde::Deserialize;
use std::{collections::BTreeMap, sync::OnceLock};

#[derive(Deserialize)]
struct Db {
    sets: Vec<Set>,
    models: BTreeMap<String, Model>,
}

#[derive(Deserialize)]
struct Set {
    #[serde(default)]
    prefix: String,
    /// the makers it is for; empty = everybody whose monitor lists such a code
    #[serde(default)]
    makers: Vec<String>,
    items: BTreeMap<String, Item>,
}

#[derive(Deserialize)]
pub struct Item {
    #[serde(rename = "n")]
    pub name: String,
    #[serde(rename = "g", default)]
    pub group: String,
    /// names of its values, by their hex number
    #[serde(rename = "v", default)]
    pub values: BTreeMap<String, String>,
    /// runs for a long time with the screen dark
    #[serde(default)]
    pub long: bool,
    /// models somebody saw it work on
    #[serde(default)]
    pub ok: Vec<String>,
}

#[derive(Deserialize)]
struct Model {
    maker: String,
    model: String,
    ok: Vec<String>,
}

fn db() -> &'static Db {
    static DB: OnceLock<Db> = OnceLock::new();
    DB.get_or_init(|| serde_json::from_str(include_str!("../data/db.json")).expect("data/db.json"))
}

/// What `code` is on a monitor of this model, if known: the maker's own meaning first, then the shared ones.
pub fn find(pnp: &str, code: Code) -> Option<&'static Item> {
    let hex = code.to_string();
    let own = |s: &&Set| s.makers.iter().any(|m| pnp.starts_with(m.as_str()));
    let of = |s: &'static Set| s.items.get(hex.strip_prefix(s.prefix.as_str())?);
    let all = &db().sets;
    all.iter().filter(own).find_map(of).or_else(|| all.iter().filter(|s| s.makers.is_empty()).find_map(of))
}

/// A name for one of its values: the maker's, else the standard's.
pub fn value(pnp: &str, code: Code, v: u16) -> Option<&'static str> {
    let key = format!("{v:02X}");
    let own = find(pnp, code)?;
    own.values.get(&key).or_else(|| {
        // a maker's list wins as a whole: half of each would mix two meanings of the same number
        if own.values.is_empty() && code.single().is_some() { find("", code)?.values.get(&key) } else { None }
    }).map(|s| s.as_str())
}

/// Somebody saw this code work on this model.
pub fn confirmed(pnp: &str, code: Code) -> bool {
    let hex = code.to_string();
    find(pnp, code).is_some_and(|i| i.ok.iter().any(|m| m == pnp)) || db().models.get(pnp).is_some_and(|m| m.ok.contains(&hex))
}

/// "Philips 34M2C8600", if the model is known.
pub fn name(pnp: &str) -> Option<String> {
    db().models.get(pnp).map(|m| format!("{} {}", m.maker, m.model))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn c(s: &str) -> Code {
        Code::parse(s).unwrap()
    }

    #[test]
    fn meanings_belong_to_their_maker() {
        assert_eq!(find("PHLC29F", c("E2A035")).unwrap().name, "Screen saver");
        assert_eq!(value("PHLC29F", c("E2A035"), 3), Some("Fast"));
        assert!(confirmed("PHLC29F", c("E2A035")) && !confirmed("PHLC29F", c("E2A015")));
        assert_eq!(find("PHLC29F", c("10")).unwrap().name, "Brightness");
        // E0 is something else on every maker's monitors, and unknown on the others
        assert!(find("GSM5B7F", c("E0")).is_some() && find("PHLC29F", c("E0")).is_none());
        assert_ne!(find("GSM5B7F", c("E0")).unwrap().name, find("DEL4073", c("E0")).unwrap().name);
        assert_eq!(value("SAM1234", c("60"), 5), Some("HDMI 1"));
        assert_eq!(value("SAM1234", c("60"), 0x11), None, "Samsung numbers its inputs its own way");
        assert_eq!(value("XXX0000", c("60"), 0x11), Some("HDMI-1"));
        assert_eq!(value("DEL4073", c("DC"), 3), Some("Movie"));
        assert_eq!(name("DEL4073").as_deref(), Some("Dell U2312HM"));
    }

    #[test]
    fn nothing_dangerous_is_in_it() {
        for i in db().sets.iter().flat_map(|s| s.items.values()) {
            let n = i.name.to_lowercase();
            assert!(!n.contains("factory") && !n.split(|c: char| !c.is_alphanumeric()).any(|w| w == "reset"), "{}", i.name);
        }
        assert!(["04", "05", "06", "08", "0A"].iter().all(|x| find("PHLC29F", c(x)).is_none()));
        assert!(find("PHLC29F", c("E2A036")).unwrap().long);
    }
}
