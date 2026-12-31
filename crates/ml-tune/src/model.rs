//! What can be set, and `tune.json`.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

/// The driver counts clocks in steps of this many MHz.
pub const STEP: i32 = 15;
/// What the helper takes for a core's voltage margin (one count is roughly 3-5 mV).
pub const CO: (i32, i32) = (-30, 10);

/// A setting somebody asked for, by the name the helper gives it (`knobs`). A `null` is nobody's wish.
pub type Wishes = BTreeMap<String, i32>;

fn wishes<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Wishes, D::Error> {
    Ok(BTreeMap::<String, Option<i32>>::deserialize(d)?.into_iter().filter_map(|(k, v)| Some((k, v?))).collect())
}

/// Only what this hardware offers, inside its limits; its own value is no wish.
fn offered(set: Wishes, info: &Value) -> Wishes {
    let Some(knobs) = info["knobs"].as_array() else { return set };
    let n = |k: &Value, f: &str| k[f].as_i64().unwrap_or(0) as i32;
    set.into_iter()
        .filter_map(|(key, v)| {
            let k = knobs.iter().find(|k| k["k"] == key.as_str())?;
            let (lo, own, hi, step) = (n(k, "lo"), n(k, "own"), n(k, "hi"), n(k, "step").max(1));
            // a board without a limit says 4095 W: the top of the scale means that
            let v = if own > hi && v >= hi { own } else if v == own { own } else { (lo + (v - lo + step / 2).div_euclid(step) * step).clamp(lo.min(hi), hi) };
            (v != own).then_some((key, v))
        })
        .collect()
}

/// What each setting is now, or by itself, in `knobs`.
pub fn knob(info: &Value, key: &str, field: &str) -> Option<i32> {
    info["knobs"].as_array()?.iter().find(|k| k["k"] == key)?[field].as_i64().map(|v| v as i32)
}

fn snap(mhz: i32) -> i32 {
    (mhz as f64 / STEP as f64).round() as i32 * STEP
}

/// The graphics card. Default = as it came.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(default)]
pub struct Gpu {
    /// watts; None = the card's own
    pub power: Option<i32>,
    /// MHz the core never goes above
    pub cap: Option<i32>,
    /// MHz added to every point of the voltage curve: more clock at the same voltage, so less voltage at the same clock
    pub core: i32,
    /// points of the curve with an offset of their own (instead of `core`)
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub points: BTreeMap<u16, i32>,
    pub mem: i32,
    /// a card that lists `knobs` (AMD, Intel) has these and nothing of the above
    #[serde(deserialize_with = "wishes", skip_serializing_if = "BTreeMap::is_empty")]
    pub set: Wishes,
}

impl Gpu {
    pub fn deltas(&self, n: usize) -> Vec<i32> {
        (0..n.max(1)).map(|i| self.points.get(&(i as u16)).copied().unwrap_or(self.core)).collect()
    }

    /// Within what this card allows (`info` of the helper); without one nothing is known and only the steps are tidied.
    fn sane(mut self, info: &Value) -> Gpu {
        if info["knobs"].is_array() {
            return Gpu { set: offered(self.set, info), ..Gpu::default() };
        }
        if info.is_object() {
            self.set.clear();
        }
        let range = |k: &str, i: usize| info[k][i].as_i64().map(|v| v as i32);
        let within = |v: i32, k: &str| match (range(k, 0), range(k, 1)) {
            (Some(lo), Some(hi)) if lo <= hi => v.clamp(lo, hi),
            _ => v,
        };
        if let (Some(lo), Some(own), Some(hi)) = (range("power", 0), range("power", 1), range("power", 2)) {
            self.power = self.power.map(|w| w.clamp(lo, hi)).filter(|w| *w != own && hi > 0);
        }
        self.cap = self.cap.map(|m| snap(m).clamp(300, 5000));
        self.core = snap(within(self.core, "core"));
        self.mem = within(self.mem, "memory");
        let n = info["curve"].as_array().map_or(usize::MAX, |c| c.len());
        let core = self.core;
        self.points = std::mem::take(&mut self.points).into_iter().filter(|(i, _)| (*i as usize) < n).map(|(i, d)| (i, snap(within(d, "core")))).filter(|(_, d)| *d != core).collect();
        self
    }
}

/// The processor. Default = as the BIOS set it.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(default)]
pub struct Cpu {
    /// Curve Optimizer, one per core; empty = the BIOS's
    pub co: Vec<i32>,
    #[serde(deserialize_with = "wishes", skip_serializing_if = "BTreeMap::is_empty")]
    pub set: Wishes,
}

impl Cpu {
    fn sane(mut self, info: &Value) -> Cpu {
        if info["co"].as_array().is_some_and(|c| c.len() != self.co.len()) {
            self.co.clear();
        }
        if info.is_object() && !info["co"].is_array() {
            self.co.clear();
        }
        let end = |i: usize, or: i32| info["range"][i].as_i64().map_or(or, |v| v as i32);
        let (lo, hi) = (end(0, CO.0), end(1, CO.1));
        self.co.iter_mut().for_each(|m| *m = (*m).clamp(lo.min(hi), hi));
        self.set = offered(self.set, info);
        self
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(default)]
pub struct Tune {
    pub gpu: Gpu,
    pub cpu: Cpu,
}

impl Tune {
    pub fn is_stock(&self) -> bool {
        *self == Tune::default()
    }

    pub fn sane(self, info: &Value) -> Tune {
        Tune { gpu: self.gpu.sane(&info["gpu"]), cpu: self.cpu.sane(&info["cpu"]) }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(default)]
pub struct Profile {
    pub name: String,
    pub tune: Tune,
    /// what the automatic search measured (`ui/js/tune-auto.js` writes and reads it): goal, before and after
    #[serde(skip_serializing_if = "Value::is_null")]
    pub made: Value,
}

/// `tune.json`, written only by the recorder.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(default)]
pub struct File {
    pub enabled: bool,
    /// what the user kept; it is set again at every start
    pub kept: Tune,
    /// the profile it came from
    pub active: Option<String>,
    pub profiles: Vec<Profile>,
    /// the card and the processor all this was made for: another one starts at stock
    pub card: String,
    pub processor: String,
    /// when the Windows that last ran with `kept` was started (seconds): a crash since then puts it on hold
    pub ran: u64,
    /// why it is not being used although it is kept: `crash`, `driver`, `other` (new hardware); empty = it is
    pub held: String,
    /// something is being tried out right now: found at a start, the PC or Buffer did not survive it
    pub trying: bool,
    /// what the BIOS set, read before Buffer changed anything, and in which Windows start
    pub bios: Cpu,
    pub bios_at: u64,
    /// what the helper wants to have back to undo everything (Intel's registers as they were), from the same start
    pub first: Value,
    /// the Windows power plan before Buffer changed it. Unlike all the rest it survives a restart, so it is written down first
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plan: Option<Plan>,
    /// the profile for a notebook that is not plugged in: None = the same as always, "" = stock
    pub battery: Option<String>,
}

/// Two values of a Windows power plan, plugged in and on battery: the highest clock per kind of core (MHz, 0 = none) and how it boosts.
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(default)]
pub struct Plan {
    pub scheme: String,
    pub mhz: Vec<[u32; 2]>,
    pub boost: Option<[u32; 2]>,
}

impl File {
    /// What the shortcut goes to from here; None = stock.
    pub fn next(&self) -> Option<String> {
        let order = self.order();
        if self.kept.is_stock() || !self.held.is_empty() {
            return order.first().cloned();
        }
        let at = order.iter().position(|n| Some(n) == self.active.as_ref())?;
        order.get(at + 1).cloned()
    }

    /// The profiles in the order the page shows them: the measured modes from calm to fast, then the user's own.
    pub fn order(&self) -> Vec<String> {
        let rank = |p: &Profile| ["quiet", "same", "max"].iter().position(|g| p.made["goal"] == *g).unwrap_or(9);
        let mut v: Vec<&Profile> = self.profiles.iter().collect();
        v.sort_by_key(|p| rank(p));
        v.into_iter().map(|p| p.name.clone()).collect()
    }

    pub fn profile(&self, name: &str) -> Option<&Profile> {
        self.profiles.iter().find(|p| p.name == name)
    }
}

/// The driver has something else than `want`: it was reset, or another program changed it.
pub fn drifted(want: &Gpu, state: &Value, info: &Value, points: usize) -> bool {
    if info["knobs"].is_array() {
        return info["knobs"].as_array().unwrap().iter().any(|k| {
            let key = k["k"].as_str().unwrap_or("");
            let to = want.set.get(key).copied().or(k["own"].as_i64().map(|v| v as i32)).unwrap_or(0);
            knob(state, key, "now").is_some_and(|now| (now - to).abs() > k["step"].as_i64().unwrap_or(1) as i32)
        });
    }
    let have: Vec<i64> = state["deltas"].as_array().map(|a| a.iter().filter_map(|v| v.as_i64()).collect()).unwrap_or_default();
    let power = want.power.map(i64::from).or(info["power"][1].as_i64()).unwrap_or(0);
    let off = |a: i64, b: i64| (a - b).abs() >= STEP as i64;
    let cap = |v: &Value| v.as_i64().unwrap_or(0);
    have.len() != points.max(1)
        || have.iter().zip(want.deltas(points)).any(|(h, w)| off(*h, w as i64))
        || (power > 0 && (state["power"].as_i64().unwrap_or(0) - power).abs() > 1)
        || off(cap(&state["cap"]), want.cap.unwrap_or(0) as i64)
        || off(cap(&state["mem"]), want.mem as i64)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn info() -> Value {
        json!({ "gpu": { "power": [100, 350, 365], "core": [-1000, 1000], "memory": [-2000, 6000], "curve": [[700, 1245], [775, 1470], [825, 1590], [950, 1830]] }, "cpu": { "co": [0, 0], "range": [-30, 10], "knobs": [{ "k": "ppt", "lo": 56, "own": 142, "hi": 230, "step": 1 }, { "k": "pl1", "lo": 50, "own": 4095, "hi": 300, "step": 1 }, { "k": "volt", "lo": -150, "own": 0, "hi": 50, "step": 5 }] } })
    }

    #[test]
    fn values_stay_inside_what_the_hardware_allows() {
        let t: Tune = serde_json::from_value(json!({ "gpu": { "power": 900, "cap": 1604, "core": 125, "mem": 99999, "points": { "1": 4000, "2": 118, "77": 30 } }, "cpu": { "co": [-90, 50], "set": { "ppt": 9999, "pl1": 300, "volt": -83, "gone": 5 } } })).unwrap();
        let t = t.sane(&info());
        assert_eq!((t.gpu.power, t.gpu.cap, t.gpu.core, t.gpu.mem), (Some(365), Some(1605), 120, 6000));
        // a point the curve does not have is gone, and so is one that says the same as all the others
        assert_eq!(t.gpu.deltas(4), [120, 1005, 120, 120]);
        assert_eq!(t.gpu.points.len(), 1);
        assert_eq!(t.cpu.co, [-30, 10]);
        // the top of a scale without a limit is "no limit", and what this processor does not have is dropped
        assert_eq!(t.cpu.set, BTreeMap::from([("ppt".into(), 230), ("volt".into(), -85)]));
    }

    #[test]
    fn the_cards_own_power_limit_is_stock() {
        let t: Tune = serde_json::from_value(json!({ "gpu": { "power": 350 }, "cpu": { "co": [1, 2, 3] } })).unwrap();
        assert!(t.sane(&info()).is_stock(), "350 W is the card's own, and margins for another number of cores are dropped");
    }

    #[test]
    fn a_card_with_settings_of_its_own_gets_only_those() {
        let i = json!({ "gpu": { "knobs": [{ "k": "volt", "lo": 700, "own": 1150, "hi": 1200, "step": 5 }, { "k": "power", "lo": -10, "own": 0, "hi": 15, "step": 1 }] }, "cpu": {} });
        let t: Tune = serde_json::from_value(json!({ "gpu": { "power": 300, "cap": 1605, "core": 120, "set": { "volt": 1052, "power": 0 } }, "cpu": { "co": [-30, -30], "ppt": null } })).unwrap();
        let t = t.sane(&i);
        assert_eq!((t.gpu.set.clone(), t.gpu.power, t.gpu.cap, t.gpu.core, t.cpu.co.len()), (BTreeMap::from([("volt".into(), 1050)]), None, None, 0, 0));
        let state = |v: i32| json!({ "knobs": [{ "k": "volt", "now": v }, { "k": "power", "now": 0 }] });
        assert!(!drifted(&t.gpu, &state(1050), &i["gpu"], 1) && drifted(&t.gpu, &state(1150), &i["gpu"], 1));
        assert!(drifted(&Gpu::default(), &state(1050), &i["gpu"], 1));
        // the profile of an NVIDIA card is stock here, not half of something
        assert!(serde_json::from_value::<Tune>(json!({ "gpu": { "power": 300, "cap": 1605 } })).unwrap().sane(&i).is_stock());
    }

    #[test]
    fn a_reset_driver_is_noticed_and_rounding_is_not() {
        let g = Gpu { cap: Some(1605), core: 120, power: Some(300), ..Gpu::default() };
        let i = &info()["gpu"];
        assert!(!drifted(&g, &json!({ "power": 300, "cap": 1605, "mem": 0, "deltas": [120, 120, 120, 120] }), i, 4));
        assert!(drifted(&g, &json!({ "power": 300, "cap": 1605, "mem": 0, "deltas": [0, 0, 0, 0] }), i, 4));
        assert!(drifted(&g, &json!({ "power": 350, "cap": 1605, "mem": 0, "deltas": [120, 120, 120, 120] }), i, 4));
        assert!(!drifted(&Gpu::default(), &json!({ "power": 350, "cap": 0, "mem": 0, "deltas": [0, 0, 0, 0] }), i, 4));
    }

    #[test]
    fn the_file_survives_a_round_trip() {
        let mut f = File { enabled: true, ..File::default() };
        f.kept.gpu.points.insert(60, 135);
        f.profiles.push(Profile { name: "Cool".into(), tune: f.kept.clone(), made: serde_json::json!({ "goal": "same" }) });
        assert_eq!(serde_json::from_str::<File>(&serde_json::to_string(&f).unwrap()).unwrap(), f);
        assert_eq!(serde_json::from_str::<File>("{}").unwrap(), File::default());
    }
}
