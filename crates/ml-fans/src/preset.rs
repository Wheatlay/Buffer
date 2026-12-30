//! Quiet / Normal / Performance: curves made for the user from one rule instead of drawn by hand.
//!
//! Each mode has a noise budget (dB(A) above the fans at 30 %). The budget is split between the groups of fans by how much
//! each one cools, and a group's speed in the warm zone is the fastest one that fits its part. How loud a group is at which
//! speed comes from the microphone tuning when the user ran it (`Setup::tuned`), else from the measurement on the dev PC of
//! 2026-12-27 (FANS-SPEC.md) with careful limits. Above the warm zone every curve climbs to 100 %, whatever the mode.
//!
//! The curves carry ids `preset:<group>`; what the controls did before is kept in `Setup::own` and comes back with `restore`.

use crate::client::SensorInfo;
use crate::model::*;

pub const PREFIX: &str = "preset:";

#[derive(Clone, Copy, PartialEq, Eq, Debug, PartialOrd, Ord)]
pub enum Group {
    Gpu,
    Case,
    Top,
    Cpu,
}

impl Group {
    pub const ALL: [Group; 4] = [Group::Gpu, Group::Case, Group::Top, Group::Cpu];

    pub fn key(self) -> &'static str {
        match self {
            Group::Gpu => "gpu",
            Group::Case => "case",
            Group::Top => "top",
            Group::Cpu => "cpu",
        }
    }

    fn name(self) -> &'static str {
        match self {
            Group::Gpu => "Graphics card",
            Group::Case => "Case",
            Group::Top => "Case, top",
            Group::Cpu => "Processor",
        }
    }

    /// part of the noise budget: the card's own fans cool it by far the most, front and rear fans are cheap and help everything
    pub fn prior(self) -> f32 {
        match self {
            Group::Gpu => 0.70,
            Group::Case => 0.18,
            Group::Top => 0.07,
            Group::Cpu => 0.05,
        }
    }

    /// `[percent, dB(A) above everything at 30 %]`, measured on the dev PC
    fn noise(self) -> &'static [[f32; 2]] {
        match self {
            Group::Gpu => &[[45.0, 2.0], [60.0, 4.5], [80.0, 10.5], [100.0, 16.7]],
            Group::Case => &[[45.0, 0.0], [60.0, 1.0], [80.0, 2.0], [100.0, 3.0]],
            Group::Top => &[[45.0, 0.0], [60.0, 2.0], [80.0, 5.5], [100.0, 8.0]],
            Group::Cpu => &[[45.0, 0.0], [60.0, 0.0], [80.0, 1.5], [100.0, 2.5]],
        }
    }
}

impl Preset {
    pub fn parse(s: &str) -> Option<Preset> {
        Some(match s {
            "quiet" => Preset::Quiet,
            "normal" => Preset::Normal,
            "performance" => Preset::Performance,
            _ => return None,
        })
    }

    pub fn key(self) -> &'static str {
        match self {
            Preset::Quiet => "quiet",
            Preset::Normal => "normal",
            Preset::Performance => "performance",
        }
    }

    /// what the shortcut goes to next
    pub fn next(cur: Option<Preset>) -> Preset {
        match cur {
            Some(Preset::Quiet) | None => Preset::Normal,
            Some(Preset::Normal) => Preset::Performance,
            Some(Preset::Performance) => Preset::Quiet,
        }
    }

    fn budget_db(self) -> f32 {
        match self {
            Preset::Quiet => 4.0,
            Preset::Normal => 8.0,
            Preset::Performance => 12.0,
        }
    }

    /// Fastest warm-zone speed when this PC's own noise is unknown: its fans may be much louder than the measured ones.
    fn unmeasured_cap(self) -> f32 {
        match self {
            Preset::Quiet => 60.0,
            Preset::Normal => 80.0,
            Preset::Performance => 100.0,
        }
    }

    /// the warm zone moves up (quieter for longer) or down (cooler sooner) by this many degrees
    fn shift(self) -> f32 {
        match self {
            Preset::Quiet => 2.0,
            Preset::Normal => 0.0,
            Preset::Performance => -5.0,
        }
    }

    fn floor(self) -> f32 {
        if self == Preset::Performance { 40.0 } else { 30.0 }
    }
}

/// Coolant pumps must not follow a quiet curve: they stay with the BIOS.
pub fn is_pump(setup: &Setup, c: &Control) -> bool {
    let n = c.name.to_lowercase();
    ["pump", "aio", "pompa"].iter().any(|w| n.contains(w)) || places(setup, c).any(|p| p == "pump")
}

fn places<'a>(setup: &'a Setup, c: &Control) -> impl Iterator<Item = &'a str> {
    setup.layout.get(&c.id).map(String::as_str).unwrap_or("").split(',').map(str::trim).filter(|p| !p.is_empty())
}

pub fn group_of(setup: &Setup, c: &Control) -> Group {
    if c.id.starts_with("/gpu") {
        return Group::Gpu;
    }
    let p: Vec<&str> = places(setup, c).collect();
    if p.iter().any(|x| x.starts_with("cpu")) {
        return Group::Cpu;
    }
    if !p.is_empty() {
        return if p.iter().all(|x| x.starts_with("top")) { Group::Top } else { Group::Case };
    }
    if c.name.to_lowercase().contains("cpu") { Group::Cpu } else { Group::Case }
}

/// The controls a mode drives, by group.
pub fn members(setup: &Setup, g: Group) -> Vec<String> {
    setup.controls.iter().filter(|c| !c.hidden && !is_pump(setup, c) && group_of(setup, c) == g).map(|c| c.id.clone()).collect()
}

/// The temperature people mean by "CPU" / "GPU" (package or core); the card that has controllable fans comes first.
pub fn primary(sensors: &[SensorInfo], setup: &Setup, gpu: bool) -> Option<String> {
    let list: Vec<&SensorInfo> = sensors.iter().filter(|s| s.kind == "temperature" && s.hw_type.starts_with(if gpu { "Gpu" } else { "Cpu" })).collect();
    let good = |s: &&&SensorInfo| {
        let n = s.name.to_lowercase();
        ["package", "tctl", "core (max)", "gpu core"].iter().any(|w| n.contains(w))
    };
    if gpu {
        for c in setup.controls.iter().filter(|c| !c.hidden && c.id.starts_with("/gpu")) {
            let card = c.id.split("/control/").next().unwrap_or("");
            let own: Vec<&&SensorInfo> = list.iter().filter(|s| s.id.starts_with(&format!("{card}/"))).collect();
            if let Some(s) = own.iter().copied().find(good).or(own.first().copied()) {
                return Some(s.id.clone());
            }
        }
    }
    list.iter().find(good).or(list.first()).map(|s| s.id.clone())
}

/// The warmer of processor and card; an equal Mix the user already has is used instead of adding another one.
fn hottest(setup: &mut Setup, cpu: String, gpu: String) -> String {
    let same = |m: &MixSensor| m.func == MixFn::Max && m.inputs.len() == 2 && m.inputs.contains(&cpu) && m.inputs.contains(&gpu);
    if let Some(m) = setup.mixes.iter().find(|m| same(m)) {
        return format!("mix:{}", m.id);
    }
    setup.mixes.retain(|m| m.id != "preset");
    setup.mixes.push(MixSensor { id: "preset".into(), name: "Max (CPU, GPU)".into(), func: MixFn::Max, inputs: vec![cpu, gpu] });
    "mix:preset".into()
}

/// Fastest speed that stays within `db`, from points `[percent, dB]`.
fn fastest_within(points: &[[f32; 2]], db: f32) -> f32 {
    let (mut p0, mut d0) = (30.0f32, 0.0f32);
    for [p, d] in points {
        // a louder reading at a lower speed is measuring error: noise never falls with speed
        let d = d.max(d0);
        if d > db {
            return p0 + (p - p0) * (db - d0) / (d - d0);
        }
        (p0, d0) = (*p, d);
    }
    p0
}

/// How fast a mode lets the fans speed up, % per second: a processor jumps by 20 degrees for a second when a program opens,
/// and fans that follow it are heard more than fans that are steadily faster. None = at once.
fn rise(p: Preset) -> Option<f32> {
    match p {
        Preset::Quiet => Some(2.0),
        Preset::Normal => Some(4.0),
        Preset::Performance => None,
    }
}

/// The limit for a fan on this curve now: (% per second, the speed it starts from). Only for the curves of a mode, and not
/// from the hot end on (the point before the last): there the fans go to where they are needed at once.
pub fn gentle(setup: &Setup, c: &Curve, temp: impl Fn(&str) -> Option<f32>) -> Option<(f32, f32)> {
    let rate = rise(setup.preset.filter(|_| c.id.starts_with(PREFIX))?)?;
    let Kind::Graph { src, points } = &c.kind else { return None };
    let hot = points.get(points.len().checked_sub(2)?)?[0];
    (temp(src)? < hot).then_some((rate, points[0][1]))
}

/// Warm-zone speed of a group in a mode.
pub fn warm_speed(setup: &Setup, g: Group, p: Preset) -> f32 {
    let tuned = setup.tuned.as_ref();
    let measured = tuned.and_then(|t| t.noise.get(g.key())).filter(|n| !n.is_empty());
    let share = tuned.and_then(|t| t.share.get(g.key()).copied()).unwrap_or_else(|| g.prior());
    let power = 10f32.powf(p.budget_db() / 10.0) - 1.0;
    let db = 10.0 * (1.0 + power * share.clamp(0.02, 1.0)).log10();
    let v = match measured {
        // worked out from rpm: closer to this PC than the usual values, but not heard, so the careful limit stays
        Some(n) if tuned.is_some_and(|t| t.estimated) => fastest_within(n, db).min(p.unmeasured_cap()),
        Some(n) => fastest_within(n, db),
        None => fastest_within(g.noise(), db).min(p.unmeasured_cap()),
    };
    v.clamp(p.floor(), 100.0)
}

fn points(setup: &Setup, g: Group, p: Preset) -> Vec<[f32; 2]> {
    let warm = warm_speed(setup, g, p);
    // a fan that stands still below its stop speed must not be asked for less
    let stop = setup.controls.iter().filter(|c| !c.hidden && group_of(setup, c) == g).map(|c| c.tuning.stop).fold(0.0, f32::max);
    let floor = p.floor().max((stop + 1.0).min(60.0));
    let warm = warm.max(floor);
    let (s, end) = (p.shift(), if g == Group::Gpu { 86.0 } else { 88.0 });
    let at = |f: f32| (floor + (warm - floor) * f).round();
    vec![
        [40.0 + s, floor.round()],
        [55.0 + s, at(0.42)],
        [65.0 + s, at(0.71)],
        [75.0 + s, warm.round()],
        [80.0 + s, (warm + (100.0 - warm) * 0.38).round()],
        [end, 100.0],
    ]
}

/// Puts a mode on: makes its curves and hands every visible fan to them. The user's own setup is kept for `restore`.
pub fn apply(setup: &mut Setup, sensors: &[SensorInfo], p: Preset) -> Result<(), String> {
    let (cpu, gpu) = (primary(sensors, setup, false), primary(sensors, setup, true));
    let Some(any) = cpu.clone().or(gpu.clone()) else { return Err("no temperature to follow".into()) };
    if setup.preset.is_none() {
        setup.own = setup.controls.iter().map(|c| (c.id.clone(), Drive { mode: c.mode, curve: c.curve.clone(), manual: c.manual })).collect();
        adopt(setup);
    }
    setup.curves.retain(|c| !c.id.starts_with(PREFIX));
    for g in Group::ALL {
        let ids = members(setup, g);
        if ids.is_empty() {
            continue;
        }
        let src = match (g, &cpu, &gpu) {
            (Group::Cpu, Some(c), _) => c.clone(),
            (Group::Gpu, _, Some(g)) => g.clone(),
            (Group::Case | Group::Top, Some(c), Some(g)) => hottest(setup, c.clone(), g.clone()),
            _ => any.clone(),
        };
        let id = format!("{PREFIX}{}", g.key());
        let pts = points(setup, g, p);
        // falling is slow (no hunting up and down), rising is always followed at once
        let (hyst, resp) = match p {
            Preset::Quiet => (4.0, 5.0),
            Preset::Normal => (3.0, 3.0),
            Preset::Performance => (2.0, 2.0),
        };
        setup.curves.push(Curve { id: id.clone(), name: g.name().into(), kind: Kind::Graph { src, points: pts }, hyst, resp, skip_edges: true });
        for c in setup.controls.iter_mut().filter(|c| ids.contains(&c.id)) {
            c.mode = Mode::Curve;
            c.curve = Some(id.clone());
        }
    }
    for i in 0..setup.controls.len() {
        if !setup.controls[i].hidden && is_pump(setup, &setup.controls[i]) {
            setup.controls[i].mode = Mode::Auto;
        }
    }
    setup.preset = Some(p);
    Ok(())
}

/// Curves of a mode that the user edited belong to the user's setup now: they get ids of their own, so the next mode does
/// not overwrite them.
fn adopt(setup: &mut Setup) {
    let stray: Vec<String> = setup.curves.iter().filter(|c| c.id.starts_with(PREFIX)).map(|c| c.id.clone()).collect();
    for old in stray {
        let base = old.replace(PREFIX, "own-");
        let new = (1..).map(|n| format!("{base}-{n}")).find(|n| !setup.curves.iter().any(|c| c.id == *n)).unwrap();
        let swap = |id: &mut Option<String>| {
            if id.as_deref() == Some(old.as_str()) {
                *id = Some(new.clone());
            }
        };
        setup.controls.iter_mut().for_each(|c| swap(&mut c.curve));
        setup.own.values_mut().for_each(|d| swap(&mut d.curve));
        for c in &mut setup.curves {
            if c.id == old {
                c.id = new.clone();
            }
            if let Kind::Mix { curves, .. } = &mut c.kind {
                curves.iter_mut().filter(|x| **x == old).for_each(|x| *x = new.clone());
            }
        }
    }
}

/// Back to what the user had before the first mode.
pub fn restore(setup: &mut Setup) {
    if setup.preset.take().is_none() {
        return;
    }
    let own = std::mem::take(&mut setup.own);
    for c in &mut setup.controls {
        match own.get(&c.id) {
            Some(d) => (c.mode, c.curve, c.manual) = (d.mode, d.curve.clone(), d.manual),
            // found after the mode was chosen: the user never set it up
            None => (c.mode, c.curve) = (Mode::Auto, None),
        }
    }
    setup.curves.retain(|c| !c.id.starts_with(PREFIX));
    if !setup.curves.iter().any(|c| matches!(&c.kind, Kind::Graph { src, .. } | Kind::Linear { src, .. } | Kind::Trigger { src, .. } | Kind::Auto { src, .. } if src == "mix:preset")) {
        setup.mixes.retain(|m| m.id != "preset");
    }
}

/// Splits the noise budget by what each group cooled here (degrees, 60 % -> 100 %, under load), compared with the dev PC the
/// priors come from. A single run is a rough number, so a group gets at most twice and at least half of its usual part.
pub fn shares(cooled: &std::collections::BTreeMap<String, f32>) -> std::collections::BTreeMap<String, f32> {
    let usual = |g: Group| match g {
        Group::Gpu => 1.5,
        Group::Case => 1.6,
        Group::Top => 0.8,
        Group::Cpu => 0.5,
    };
    let raw: Vec<(Group, f32)> = Group::ALL.iter().filter_map(|g| cooled.get(g.key()).map(|c| (*g, g.prior() * (c / usual(*g)).clamp(0.5, 2.0)))).collect();
    // groups that were not measured keep their part out of the sum
    let (sum, part): (f32, f32) = raw.iter().fold((0.0, 0.0), |a, (g, v)| (a.0 + v, a.1 + g.prior()));
    raw.into_iter().map(|(g, v)| (g.key().to_string(), v / sum * part)).collect()
}

/// How many fans a control drives: the places it has, at least one.
pub fn fan_count(setup: &Setup, id: &str) -> usize {
    setup.controls.iter().find(|c| c.id == id).map_or(1, |c| places(setup, c).count().max(1))
}

/// The speed of every group in every mode while the PC is warm: what a tuning means, in numbers a page can show.
pub fn plan(setup: &Setup) -> std::collections::BTreeMap<&'static str, std::collections::BTreeMap<&'static str, f32>> {
    [Preset::Quiet, Preset::Normal, Preset::Performance].into_iter().map(|p| {
        (p.key(), Group::ALL.into_iter().filter(|g| !members(setup, *g).is_empty()).map(|g| (g.key(), warm_speed(setup, g, p).round())).collect())
    }).collect()
}

/// The user's own setup whatever mode is on, without the measurements: what a saved profile is compared with.
pub fn own_view(setup: &Setup) -> Setup {
    let mut s = setup.clone();
    restore(&mut s);
    s.tuned = None;
    s.own.clear();
    s
}

/// Whether two setups differ in what a profile is about. Where the fans are is this PC's, whatever the profile.
pub fn differs(a: &Setup, b: &Setup) -> bool {
    let v = |s: &Setup| Setup { layout: Default::default(), flow: Default::default(), ..own_view(s) };
    v(a) != v(b)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::curve::interp;

    fn sensor(id: &str, name: &str, hw_type: &str) -> SensorInfo {
        SensorInfo { id: id.into(), name: name.into(), hw: "x".into(), hw_type: hw_type.into(), kind: "temperature".into(), value: Some(40.0), control: false }
    }
    fn sensors() -> Vec<SensorInfo> {
        vec![sensor("/amdcpu/0/temperature/2", "Core (Tctl/Tdie)", "Cpu"), sensor("/gpu-nvidia/0/temperature/0", "GPU Core", "GpuNvidia")]
    }
    fn control(id: &str, name: &str) -> Control {
        Control { id: id.into(), fan: None, name: name.into(), curve: Some("mine".into()), mode: Mode::Curve, manual: 50.0, hidden: false, tuning: Tuning::default() }
    }
    fn setup() -> Setup {
        let mut s = Setup { curves: vec![Curve::flat("mine", "Mine", 40.0)], ..Setup::default() };
        for (id, name, place) in [("/lpc/c/0/control/1", "A", "cpu"), ("/lpc/c/0/control/4", "B", "top1,top2"), ("/lpc/c/0/control/5", "C", "front1,rear1"), ("/gpu-nvidia/0/control/1", "G", "gpuf1")] {
            s.controls.push(control(id, name));
            s.layout.insert(id.into(), place.into());
        }
        s
    }
    fn measured() -> Tuned {
        Tuned { noise: Group::ALL.iter().map(|g| (g.key().to_string(), g.noise().to_vec())).collect(), ..Tuned::default() }
    }
    fn pts<'a>(s: &'a Setup, g: &str) -> &'a [[f32; 2]] {
        match &s.curves.iter().find(|c| c.id == format!("preset:{g}")).unwrap().kind {
            Kind::Graph { points, .. } => points,
            _ => panic!(),
        }
    }

    /// The hand-tuned curves of 2026-12-27 are what Normal must come out as on the PC they were measured on.
    #[test]
    fn normal_is_the_hand_tuned_setup() {
        let mut s = setup();
        s.tuned = Some(measured());
        apply(&mut s, &sensors(), Preset::Normal).unwrap();
        let hand: [(&str, &[[f32; 2]]); 4] = [
            ("gpu", &[[40.0, 25.0], [55.0, 45.0], [65.0, 55.0], [75.0, 68.0], [80.0, 80.0], [86.0, 100.0]]),
            ("case", &[[40.0, 25.0], [55.0, 55.0], [65.0, 80.0], [75.0, 100.0]]),
            ("top", &[[40.0, 25.0], [55.0, 35.0], [65.0, 45.0], [75.0, 55.0], [80.0, 60.0], [88.0, 100.0]]),
            ("cpu", &[[50.0, 35.0], [65.0, 54.0], [75.0, 64.0], [80.0, 70.0], [88.0, 100.0]]),
        ];
        for (g, h) in hand {
            for t in [55.0, 65.0, 75.0] {
                let (a, b) = (interp(pts(&s, g), t), interp(h, t));
                assert!((a - b).abs() <= 14.0, "{g} at {t}: {a} instead of {b}");
            }
        }
    }

    #[test]
    fn modes_are_ordered_never_fall_and_always_end_at_full_speed() {
        for tuned in [None, Some(measured())] {
            let mut last: Vec<Vec<f32>> = vec![];
            for p in [Preset::Quiet, Preset::Normal, Preset::Performance] {
                let mut s = setup();
                s.tuned = tuned.clone();
                apply(&mut s, &sensors(), p).unwrap();
                let mut now = vec![];
                for g in Group::ALL {
                    let q = pts(&s, g.key());
                    assert!(q.windows(2).all(|w| w[0][0] < w[1][0] && w[0][1] <= w[1][1]), "{p:?} {g:?} {q:?}");
                    assert_eq!(interp(q, 88.0), 100.0);
                    now.push((40..=90).map(|t| interp(q, t as f32)).collect::<Vec<_>>());
                }
                let flat: Vec<f32> = now.concat();
                if let Some(prev) = last.last() {
                    assert!(prev.iter().zip(&flat).all(|(a, b)| *a <= b + 0.6), "{p:?} is not faster than the mode before it");
                }
                last.push(flat);
            }
        }
    }

    #[test]
    fn a_group_that_cools_more_may_be_louder() {
        let c = |v: [f32; 4]| Group::ALL.iter().zip(v).map(|(g, x)| (g.key().to_string(), x)).collect();
        let usual = shares(&c([1.5, 1.6, 0.8, 0.5]));
        assert!(Group::ALL.iter().all(|g| (usual[g.key()] - g.prior()).abs() < 0.001));
        let s = shares(&c([1.5, 9.0, -3.0, 0.5]));
        assert!(s["case"] > usual["case"] && s["top"] < usual["top"]);
        assert!((s.values().sum::<f32>() - 1.0).abs() < 0.001);
    }

    #[test]
    fn own_setup_comes_back() {
        let before = setup();
        let mut s = before.clone();
        for p in [Preset::Quiet, Preset::Performance, Preset::Normal] {
            apply(&mut s, &sensors(), p).unwrap();
        }
        assert_eq!(own_view(&s), before);
        restore(&mut s);
        assert_eq!(s, before);
    }

    #[test]
    fn an_edited_mode_survives_the_next_one() {
        let mut s = setup();
        apply(&mut s, &sensors(), Preset::Quiet).unwrap();
        // the page does this when the user changes a curve of the mode
        s.preset = None;
        s.own.clear();
        let mine = pts(&s, "gpu").to_vec();
        apply(&mut s, &sensors(), Preset::Performance).unwrap();
        restore(&mut s);
        let id = s.controls.iter().find(|c| c.id.starts_with("/gpu")).unwrap().curve.clone().unwrap();
        match &s.curves.iter().find(|c| c.id == id).unwrap().kind {
            Kind::Graph { points, .. } => assert_eq!(*points, mine),
            _ => panic!(),
        }
    }

    #[test]
    fn a_pump_stays_with_the_board_and_hidden_fans_are_left_alone() {
        let mut s = setup();
        s.controls.push(control("/lpc/c/0/control/2", "AIO Pump"));
        let mut h = control("/lpc/c/0/control/3", "Empty");
        h.hidden = true;
        s.controls.push(h.clone());
        apply(&mut s, &sensors(), Preset::Quiet).unwrap();
        assert_eq!(s.controls[4].mode, Mode::Auto);
        assert_eq!(s.controls[5], h);
    }

    #[test]
    fn without_a_temperature_nothing_changes() {
        let mut s = setup();
        assert!(apply(&mut s, &[], Preset::Quiet).is_err());
        assert_eq!(s, setup());
    }
}
