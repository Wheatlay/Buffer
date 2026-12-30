//! The microphone tuning (`fans-tune-start <mic id>`): how loud each group of fans is at which speed, then, with the PC
//! under load, how much each group cools. The result feeds the Quiet / Normal / Performance modes (`ml_fans::preset`).
//!
//! 1. noise: every fan at 30 %, then one group after another at 45, 60, 80 and 100 %;
//! 2. soak: the page heats the PC up (`Tune::load`), all fans at 60 % until the temperatures stand still;
//! 3. cool: one group at a time at 100 %, with all at 60 % before and after as the reference;
//! 4. check: Normal, made from the result, under the same load.
//!
//! Without a microphone (`fans-tune-start none|quick`) step 1 reads the fans' rpm at each speed instead, already under load, and
//! works out from it how loud they are (`ml_fans::loudness`); what an earlier run heard with a microphone is kept. `quick` has
//! shorter steps and no check: a rough result, so the cooling counts only half against the usual values.
//!
//! The load runs in the page, so closing the window ends it. The page also has to keep calling (`fans-tune-beat`): without it
//! the run stops within seconds and the fans go back to their curves. Stopping after phase 1 keeps the noise result.

use super::*;
use crate::mic::{Level, Mic};
use ml_fans::{
    model::{Preset, Tuned},
    preset::{self, Group},
};

const SPEEDS: [f32; 4] = [45.0, 60.0, 80.0, 100.0];
/// all groups while the PC is under load; one goes to 100 % at a time
const REF: f32 = 60.0;
/// a page that has not called for this long is gone
const BEAT: Duration = Duration::from_secs(12);

#[derive(Serialize, Default, Clone)]
pub struct Tune {
    pub running: bool,
    pub done: bool,
    /// measuring with a microphone
    pub mic: bool,
    /// "noise" or "sweep", "soak", "cool", "check"
    pub phase: &'static str,
    pub group: &'static str,
    pub pct: f32,
    /// seconds so far and in all (an estimate: soaking ends when the temperatures stand still)
    pub at: f32,
    pub total: f32,
    /// the page keeps processor and card busy while this is set
    pub load: bool,
    /// something else was audible: the step is measured again
    pub noisy: bool,
    pub groups: Vec<&'static str>,
    pub noise: BTreeMap<&'static str, Vec<[f32; 2]>>,
    pub cooled: BTreeMap<&'static str, f32>,
    /// where Normal settled under load
    pub check: Option<Heat>,
    pub result: Option<Tuned>,
    /// with the result: the speed of each group in each mode
    pub plan: BTreeMap<&'static str, BTreeMap<&'static str, f32>>,
    /// why the part under load is missing ("skipped", "hot", "cold") although the noise was measured
    pub partial: &'static str,
    pub error: String,
}

#[derive(Serialize, Default, Clone, Copy, Debug)]
pub struct Heat {
    pub cpu: f32,
    pub gpu: f32,
    #[serde(skip)]
    cpu_w: f32,
    #[serde(skip)]
    gpu_w: f32,
}

#[derive(Default)]
pub struct Req {
    /// a run was asked for: the microphone's id, `none` or `quick` (both without one)
    pub mic: Option<String>,
    pub stop: bool,
    /// keep the noise result and end the part under load
    pub skip: bool,
    pub beat: Option<Instant>,
}

/// Length of a step; the debug build can run the whole thing in a minute or two to test everything around it.
fn secs(s: f32) -> f32 {
    if cfg!(debug_assertions) && std::env::var_os("BUFFER_TUNE_FAST").is_some() { (s * 0.12).max(1.0) } else { s }
}

/// how long the steps under load take, in seconds
struct Times {
    soak: (f32, f32),
    up: f32,
    back: f32,
    check: f32,
}
const FULL: Times = Times { soak: (90.0, 240.0), up: 75.0, back: 60.0, check: 120.0 };
const QUICK: Times = Times { soak: (40.0, 70.0), up: 30.0, back: 22.0, check: 0.0 };
/// one speed of the rpm reading: getting there, then a few readings
const SWEEP: f32 = 5.0;

struct Sources {
    cpu: Option<String>,
    gpu: Option<String>,
    cpu_w: Option<String>,
    gpu_w: Option<String>,
}

impl Sources {
    fn heat(&self, r: &Readings) -> Heat {
        let v = |id: &Option<String>| id.as_ref().and_then(|i| r.get(i)).copied().unwrap_or(0.0);
        Heat { cpu: v(&self.cpu), gpu: v(&self.gpu), cpu_w: v(&self.cpu_w), gpu_w: v(&self.gpu_w) }
    }
}

fn average(v: &[Heat]) -> Heat {
    let n = v.len().max(1) as f32;
    let f = |g: fn(&Heat) -> f32| v.iter().map(g).sum::<f32>() / n;
    Heat { cpu: f(|h| h.cpu), gpu: f(|h| h.gpu), cpu_w: f(|h| h.cpu_w), gpu_w: f(|h| h.gpu_w) }
}

/// The average of the readings that are between `from` and `to` seconds older than the last one (a busy PC reads less often
/// than once a second, so readings cannot be counted).
fn mean(v: &[(Instant, Heat)], from: f32, to: f32) -> Heat {
    let Some(last) = v.last() else { return Heat::default() };
    let part: Vec<Heat> = v.iter().filter(|x| (from..=to).contains(&last.0.duration_since(x.0).as_secs_f32())).map(|x| x.1).collect();
    if part.is_empty() { last.1 } else { average(&part) }
}

/// Degrees a step took off against the reference around it. The load is never quite steady, so the temperature above the
/// room (taken as 25 °C) is scaled to the reference's power first.
fn drop(r: Heat, h: Heat) -> f32 {
    let part = |rt: f32, t: f32, rw: f32, w: f32| {
        if rt <= 0.0 || t <= 0.0 {
            return 0.0;
        }
        let scale = if rw > 10.0 && w > 10.0 { (rw / w).clamp(0.8, 1.25) } else { 1.0 };
        rt - (25.0 + (t - 25.0) * scale)
    };
    0.6 * part(r.gpu, h.gpu, r.gpu_w, h.gpu_w) + 0.4 * part(r.cpu, h.cpu, r.cpu_w, h.cpu_w)
}

/// Why a phase ended early: the user (or something else) stopped everything, or only the part under load has to end.
enum End {
    Stop(String),
    Part(&'static str),
}
type Run<T> = Result<T, End>;

impl From<String> for End {
    fn from(e: String) -> End {
        End::Stop(e)
    }
}

struct Ctx {
    groups: Vec<(Group, Vec<String>)>,
    src: Sources,
    mic: Option<Mic>,
    times: Times,
    quick: bool,
    t0: Instant,
}

impl Ctx {
    /// every group at `base`, except one
    fn speeds(&self, base: f32, one: Option<(Group, f32)>) -> Vec<(String, f32)> {
        self.groups.iter().flat_map(|(g, ids)| {
            let p = one.filter(|o| o.0 == *g).map_or(base, |o| o.1);
            ids.iter().map(move |id| (id.clone(), p))
        }).collect()
    }
}

impl Worker {
    /// Runs the whole tuning on the worker thread (the curve loop waits). The fans are given back by the caller, which sends
    /// every curve again.
    pub(super) fn tune(&mut self, mic_id: String) {
        let quick = mic_id == "quick";
        let mic = (!quick && mic_id != "none").then(|| Mic::open(&mic_id));
        let r = self.tune_all(mic.as_ref(), quick);
        if let Some(m) = &mic {
            m.close();
        }
        let mut st = self.hub.lock();
        st.tune.running = false;
        st.tune.done = true;
        st.tune.load = false;
        st.tune.noisy = false;
        if let Err(e) = r {
            let e = match e {
                End::Stop(e) => e,
                End::Part(why) => why.into(),
            };
            log(&format!("fans tuning: {e}"));
            st.tune.error = e;
            st.tune.result = None;
        }
        self.hub.cv.notify_all();
    }

    fn tune_all(&mut self, mic: Option<&Mic>, quick: bool) -> Run<()> {
        let ctx = {
            let st = self.hub.lock();
            let (s, sensors) = (&st.file.setup, &st.sensors);
            let watts = |cpu: bool| {
                sensors.iter().find(|x| x.kind == "power" && x.hw_type.starts_with(if cpu { "Cpu" } else { "Gpu" }) && x.name.to_lowercase().contains("package")).map(|x| x.id.clone())
            };
            Ctx {
                groups: Group::ALL.iter().map(|g| (*g, preset::members(s, *g))).filter(|g| !g.1.is_empty()).collect(),
                src: Sources { cpu: preset::primary(sensors, s, false), gpu: preset::primary(sensors, s, true), cpu_w: watts(true), gpu_w: watts(false) },
                mic: mic.cloned(),
                times: if quick { QUICK } else { FULL },
                quick,
                t0: Instant::now(),
            }
        };
        if ctx.groups.is_empty() {
            return Err(End::Stop("no fans to tune".into()));
        }
        let n = ctx.groups.len() as f32;
        {
            let mut st = self.hub.lock();
            st.tune.groups = ctx.groups.iter().map(|g| g.0.key()).collect();
            let listening = if mic.is_some() { secs(12.0) + n * (4.0 * secs(8.0) + secs(9.0)) } else { 5.0 * (secs(SWEEP) + 2.0) };
            let t = &ctx.times;
            st.tune.total = listening + secs((t.soak.0 + t.soak.1) / 2.0) + n * (secs(t.up) + secs(t.back)) + secs(t.check);
        }
        let (noise, estimated) = if mic.is_some() {
            self.phase("noise");
            (self.noise(&ctx)?, false)
        } else {
            self.phase("sweep");
            self.hub.lock().tune.load = true;
            let worked_out = self.sweep(&ctx)?;
            // what a microphone heard before is better than what rpm says
            match self.hub.lock().file.setup.tuned.as_ref().filter(|t| !t.estimated && !t.noise.is_empty()) {
                Some(t) => (t.noise.clone(), false),
                None => (worked_out, true),
            }
        };
        let mut tuned = Tuned { noise, estimated, at: std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_secs()), ..Tuned::default() };
        if mic.is_some() {
            self.keep(&tuned);
        }

        self.hub.lock().tune.load = true;
        let r = self.cooling(&ctx, &mut tuned);
        self.hub.lock().tune.load = false;
        match r {
            Ok(()) => Ok(()),
            Err(End::Part(why)) => {
                if why == "hot" {
                    // the load is off now; full speed until the worst is over
                    let all = ctx.speeds(100.0, None);
                    let _ = self.client.as_mut().ok_or("not connected".to_string())?.set(&all);
                    thread::sleep(Duration::from_secs_f32(secs(8.0)));
                }
                let mut st = self.hub.lock();
                st.tune.partial = why;
                // without a microphone the part under load is all there is
                if st.tune.result.is_none() { Err(End::Stop(why.into())) } else { Ok(()) }
            }
            e => e,
        }
    }

    /// the result so far, with what it means for the modes
    fn keep(&self, tuned: &Tuned) {
        let mut st = self.hub.lock();
        let mut trial = st.file.setup.clone();
        trial.tuned = Some(tuned.clone());
        st.tune.plan = preset::plan(&trial);
        st.tune.result = Some(tuned.clone());
    }

    /// Every fan's rpm at a few speeds, and from it how loud each group is. The PC is under load meanwhile.
    fn sweep(&mut self, ctx: &Ctx) -> Run<BTreeMap<String, Vec<[f32; 2]>>> {
        let (count, sensor): (BTreeMap<String, usize>, BTreeMap<String, String>) = {
            let st = self.hub.lock();
            let s = &st.file.setup;
            let ids = || ctx.groups.iter().flat_map(|g| &g.1);
            (ids().map(|id| (id.clone(), preset::fan_count(s, id))).collect(), ids().filter_map(|id| Some((id.clone(), s.controls.iter().find(|c| c.id == *id)?.fan.clone()?))).collect())
        };
        let mut rpm: BTreeMap<String, Vec<(f32, f32)>> = BTreeMap::new();
        for p in std::iter::once(30.0).chain(SPEEDS) {
            self.show("", p);
            let speeds = ctx.speeds(p, None);
            self.hold(ctx, &speeds, secs(SWEEP), true)?;
            let mut seen = vec![];
            for _ in 0..3 {
                self.hold(ctx, &speeds, 0.6, true)?;
                let r = self.hub.lock().readings.clone();
                seen.push(sensor.iter().map(|(id, f)| (id.clone(), r.get(f).copied().unwrap_or(0.0))).collect());
            }
            for (id, v) in ml_fans::pair::settled(&seen) {
                rpm.entry(id).or_default().push((p, v));
            }
        }
        let mut out = BTreeMap::new();
        for (g, ids) in &ctx.groups {
            let fans: Vec<_> = ids.iter().filter_map(|id| Some((count[id], rpm.get(id)?.clone()))).collect();
            if let Some(pts) = ml_fans::loudness::estimate(*g, &fans) {
                log(&format!("fans tuning: {} {pts:?} dB(A) from rpm {fans:?}", g.key()));
                out.insert(g.key().to_string(), pts);
            }
        }
        Ok(out)
    }

    fn phase(&self, p: &'static str) {
        let mut st = self.hub.lock();
        st.tune.phase = p;
        st.tune.group = "";
        self.hub.cv.notify_all();
    }

    fn noise(&mut self, ctx: &Ctx) -> Run<BTreeMap<String, Vec<[f32; 2]>>> {
        self.show("", 30.0);
        self.hold(ctx, &ctx.speeds(30.0, None), secs(9.0), false)?;
        let mut before = self.listen(ctx, None)?;
        let mut out = BTreeMap::new();
        let mut loudest = 0.0f32;
        for (g, _) in &ctx.groups {
            let mut raw = vec![];
            for p in SPEEDS {
                self.show(g.key(), p);
                self.hold(ctx, &ctx.speeds(30.0, Some((*g, p))), secs(5.0), false)?;
                let l = self.listen(ctx, Some((*g, p)))?;
                raw.push([p, l.db]);
                // shown at once, against the quiet level before this group
                let over = (l.db - before.db).max(0.0);
                self.hub.lock().tune.noise.entry(g.key()).or_default().push([p, (over * 10.0).round() / 10.0]);
            }
            self.show("", 30.0);
            self.hold(ctx, &ctx.speeds(30.0, None), secs(6.0), false)?;
            let after = self.listen(ctx, None)?;
            // the room gets a little louder or quieter meanwhile: the quiet level is the one around this group
            let base = (before.db + after.db) / 2.0;
            let mut last = 0.0f32;
            let pts: Vec<[f32; 2]> = raw.iter().map(|[p, d]| {
                last = last.max(((d - base) * 10.0).round() / 10.0);
                [*p, last]
            }).collect();
            loudest = loudest.max(last);
            log(&format!("fans tuning: {} {pts:?} dB(A) over {base:.1}", g.key()));
            self.hub.lock().tune.noise.insert(g.key(), pts.clone());
            out.insert(g.key().to_string(), pts);
            before = after;
        }
        // every fan at full speed and nothing to hear: a gate or noise suppression, or the microphone is far away
        if loudest < 3.0 && secs(10.0) == 10.0 {
            return Err(End::Stop("mic_deaf".into()));
        }
        Ok(out)
    }

    /// Three seconds of listening; repeated twice when somebody was talking.
    fn listen(&mut self, ctx: &Ctx, one: Option<(Group, f32)>) -> Run<Level> {
        let speeds = ctx.speeds(30.0, one);
        let mut best: Option<Level> = None;
        for _ in 0..3 {
            let from = Instant::now();
            self.hold(ctx, &speeds, 3.0f32.min(secs(25.0)), false)?;
            let Some(mic) = &ctx.mic else { return Err(End::Stop("mic_silent".into())) };
            let Some(l) = mic.since(from) else { return Err(End::Stop(if mic.alive() { "mic_silent".into() } else { format!("mic: {}", mic.error()) })) };
            if best.is_none_or(|b| l.spread < b.spread) {
                best = Some(l);
            }
            let noisy = l.spread > 6.0;
            self.hub.lock().tune.noisy = noisy;
            if !noisy {
                break;
            }
        }
        self.hub.lock().tune.noisy = false;
        Ok(best.unwrap())
    }

    fn cooling(&mut self, ctx: &Ctx, tuned: &mut Tuned) -> Run<()> {
        self.phase("soak");
        self.show("", REF);
        let mut heat: Vec<(Instant, Heat)> = vec![];
        let all = ctx.speeds(REF, None);
        let (min, max) = (secs(ctx.times.soak.0), secs(ctx.times.soak.1));
        let t0 = Instant::now();
        while t0.elapsed().as_secs_f32() < max {
            heat.extend(self.hold(ctx, &all, secs(20.0), true)?);
            if t0.elapsed().as_secs_f32() >= min {
                let (a, b) = (mean(&heat, secs(40.0), secs(60.0)), mean(&heat, 0.0, secs(20.0)));
                if (a.gpu - b.gpu).abs() < 0.7 && (a.cpu - b.cpu).abs() < 1.0 {
                    break;
                }
            }
        }
        let tail = |v: &[(Instant, Heat)]| mean(v, 0.0, secs(15.0));
        let mut before = tail(&heat);
        log(&format!("fans tuning: warmed up to {before:?}"));
        // nothing got warm: the page's load does not reach the card (a hidden window, a second card)
        let idle_card = before.gpu > 0.0 && before.gpu < 50.0 && before.gpu_w < 90.0 && ctx.groups.iter().any(|g| g.0 == Group::Gpu);
        if (before.cpu.max(before.gpu) < 55.0 || idle_card) && secs(10.0) == 10.0 {
            return Err(End::Part("cold"));
        }
        self.phase("cool");
        let mut cooled = BTreeMap::new();
        for (g, _) in &ctx.groups {
            self.show(g.key(), 100.0);
            let up = tail(&self.hold(ctx, &ctx.speeds(REF, Some((*g, 100.0))), secs(ctx.times.up), true)?);
            self.show("", REF);
            let after = tail(&self.hold(ctx, &all, secs(ctx.times.back), true)?);
            // the case keeps getting warmer for minutes: the reference is the middle of before and after
            let d = (drop(average(&[before, after]), up) * 10.0).round() / 10.0;
            log(&format!("fans tuning: {} at 100 % {up:?}, reference {before:?} / {after:?}: {d}", g.key()));
            self.hub.lock().tune.cooled.insert(g.key(), d);
            cooled.insert(g.key().to_string(), d);
            before = after;
        }
        tuned.share = preset::shares(&cooled);
        if ctx.quick {
            // half a minute per group tells the direction, not the amount
            for (g, v) in &mut tuned.share {
                if let Some(g) = Group::ALL.iter().find(|x| x.key() == g) {
                    *v = (*v + g.prior()) / 2.0;
                }
            }
        }
        tuned.cooled = cooled;
        self.keep(tuned);
        if ctx.times.check == 0.0 {
            return Ok(());
        }

        self.phase("check");
        let (mut trial, sensors) = {
            let st = self.hub.lock();
            (st.file.setup.clone(), st.sensors.clone())
        };
        trial.tuned = Some(tuned.clone());
        preset::apply(&mut trial, &sensors, Preset::Normal)?;
        let (mut engine, mut heat, t0) = (Engine::new(), vec![], Instant::now());
        while t0.elapsed().as_secs_f32() < secs(ctx.times.check) {
            let r = self.hub.lock().readings.clone();
            let speeds: Vec<(String, f32)> = engine.step(&trial, t0.elapsed().as_secs_f64(), &r).into_iter().filter_map(|(id, o)| match o {
                Out::Set(p) => Some((id, p)),
                Out::Release => None,
            }).collect();
            heat.extend(self.hold(ctx, &speeds, 1.0, true)?);
        }
        let h = tail(&heat);
        log(&format!("fans tuning: Normal settled at {h:?}"));
        self.hub.lock().tune.check = Some(h);
        Ok(())
    }

    fn show(&self, group: &'static str, pct: f32) {
        let mut st = self.hub.lock();
        st.tune.group = group;
        st.tune.pct = pct;
        self.hub.cv.notify_all();
    }

    /// Sets the speeds and keeps them for a while, watching for everything that has to end the run. Returns the temperatures,
    /// one a second.
    fn hold(&mut self, ctx: &Ctx, speeds: &[(String, f32)], s: f32, load: bool) -> Run<Vec<(Instant, Heat)>> {
        self.client.as_mut().ok_or("not connected".to_string())?.set(speeds)?;
        let end = Instant::now() + Duration::from_secs_f32(s);
        let mut out = vec![];
        loop {
            let left = end.saturating_duration_since(Instant::now());
            if left.is_zero() && !out.is_empty() {
                return Ok(out);
            }
            let step = left.min(Duration::from_secs(1));
            {
                let st = self.hub.lock();
                let (mut st, _) = self.hub.cv.wait_timeout_while(st, step, |s| !s.quit && !s.tune_req.stop && !(load && s.tune_req.skip) && s.file.enabled).unwrap();
                if st.quit || st.tune_req.stop || !st.file.enabled {
                    return Err(End::Stop("stopped".into()));
                }
                if load && st.tune_req.skip {
                    return Err(End::Part("skipped"));
                }
                if st.tune_req.beat.is_none_or(|b| b.elapsed() > BEAT) {
                    return Err(End::Stop("the window was closed".into()));
                }
                st.tune.at = ctx.t0.elapsed().as_secs_f32();
            }
            if out.len() % 5 == 0 {
                if let Some((name, _)) = crate::away::fan_conflicts(&crate::away::snapshot()).first() {
                    return Err(End::Stop(format!("{name} is running")));
                }
            }
            // reading the hardware can take seconds on a busy PC
            if let Some(m) = &ctx.mic {
                m.keep(20);
            }
            let r = self.client.as_mut().ok_or("not connected".to_string())?.read()?;
            let h = ctx.src.heat(&r.values);
            {
                let mut st = self.hub.lock();
                st.readings = r.values;
                st.taken = r.taken;
                st.outputs = speeds.iter().cloned().collect();
                self.hub.cv.notify_all();
            }
            // under load a processor may sit at 90-95 °C by design; without it the fans at 30 % must not cook anything
            if load && (h.gpu >= 88.0 || h.cpu >= 97.0) {
                return Err(End::Part("hot"));
            }
            if !load && (h.gpu >= 80.0 || h.cpu >= 90.0) {
                return Err(End::Stop("busy".into()));
            }
            out.push((Instant::now(), h));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn readings_are_averaged_by_time_not_by_count() {
        let t = Instant::now();
        let v: Vec<(Instant, Heat)> = [(0u64, 50.0), (30, 60.0), (38, 70.0), (40, 72.0)].iter().map(|(s, g)| (t + Duration::from_secs(*s), Heat { gpu: *g, ..Heat::default() })).collect();
        assert_eq!(mean(&v, 0.0, 5.0).gpu, 71.0);
        assert_eq!(mean(&v, 35.0, 45.0).gpu, 50.0);
        assert_eq!(mean(&v, 15.0, 20.0).gpu, 72.0, "nothing there: the last one");
        assert_eq!(mean(&[], 0.0, 5.0).gpu, 0.0);
    }

    #[test]
    fn a_step_is_compared_at_the_same_power() {
        let h = |cpu, gpu, gpu_w| Heat { cpu, gpu, cpu_w: 70.0, gpu_w };
        assert!((drop(h(70.0, 80.0, 300.0), h(70.0, 77.0, 300.0)) - 1.8).abs() < 0.01);
        // the card drew less, that is why it got cooler: no credit for the fans
        assert!(drop(h(70.0, 80.0, 300.0), h(70.0, 77.0, 283.0)).abs() < 0.2);
        assert_eq!(drop(Heat::default(), h(70.0, 77.0, 300.0)), 0.0);
    }
}
