//! Does every core still count right? Too little voltage shows first on one core alone at its highest clock, so each core is
//! loaded by itself, then all together. The same sum is worked out again and again; another result is a mistake of the core.
//! A pass says that nothing obvious is wrong, not that the PC will never freeze: idling cores can fail too.

use serde::Serialize;
use std::sync::{
    atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering::Relaxed},
    Arc, Mutex,
};
use std::time::{Duration, Instant};
use windows_sys::Win32::System::Threading::{GetCurrentThread, SetThreadAffinityMask, SetThreadPriority, THREAD_PRIORITY_BELOW_NORMAL};

const ALONE: Duration = Duration::from_secs(5);
const TOGETHER: Duration = Duration::from_secs(20);

#[derive(Serialize, Clone, Default, Debug)]
pub struct Report {
    pub running: bool,
    /// the core being tested, from 0; = `cores` while all run together
    pub core: usize,
    pub cores: usize,
    /// 0..100
    pub pct: u32,
    /// cores that got something wrong
    pub bad: Vec<usize>,
    /// ran to its end
    pub done: bool,
}

#[derive(Default, Clone)]
pub struct Check {
    report: Arc<Mutex<Report>>,
    stop: Arc<AtomicBool>,
}

/// Floating point and integer work that depends on every step before it; about a millisecond.
#[inline(never)]
fn sum(seed: u64) -> u64 {
    let mut f = [1.1f64 + seed as f64 * 1e-3, 2.3, 0.7, 1.9];
    let mut n = seed | 1;
    for i in 0..60_000u32 {
        for k in 0..4 {
            f[k] = (f[k] * 1.000_123_7 + f[(k + 1) & 3] * 0.731).sqrt() + (i & 7) as f64 * 0.01;
        }
        n = (n ^ f[(i & 3) as usize].to_bits()).wrapping_mul(0x9e37_79b9_7f4a_7c15).rotate_left(23);
    }
    n ^ f.iter().fold(0, |a, x| a ^ x.to_bits())
}

/// Runs on the threads of `mask` until `until`; false = a wrong result.
fn hammer(mask: usize, until: Instant, want: &[u64; 4], stop: &AtomicBool) -> bool {
    unsafe {
        SetThreadAffinityMask(GetCurrentThread(), mask);
        // the desktop stays usable
        SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL);
    }
    while Instant::now() < until && !stop.load(Relaxed) {
        for (s, w) in want.iter().enumerate() {
            if std::hint::black_box(sum(std::hint::black_box(s as u64))) != *w {
                return false;
            }
        }
    }
    true
}

impl Check {
    pub fn report(&self) -> Report {
        self.report.lock().unwrap().clone()
    }

    pub fn stop(&self) {
        self.stop.store(true, Relaxed);
    }

    /// `masks` = the threads of each core.
    pub fn start(&self, masks: Vec<usize>) {
        self.run(masks, ALONE, TOGETHER);
    }

    fn run(&self, masks: Vec<usize>, alone: Duration, together: Duration) {
        let mut r = self.report.lock().unwrap();
        if r.running || masks.is_empty() {
            return;
        }
        let n = masks.len();
        *r = Report { running: true, cores: n, ..Report::default() };
        self.stop.store(false, Relaxed);
        let me = self.clone();
        std::thread::spawn(move || {
            // the right results: what most of the cores say
            let all: Vec<[u64; 4]> = masks.iter().map(|m| {
                let m = *m;
                std::thread::spawn(move || { unsafe { SetThreadAffinityMask(GetCurrentThread(), m) }; [0, 1, 2, 3].map(sum) }).join().unwrap_or_default()
            }).collect();
            let want = Arc::new(*all.iter().max_by_key(|a| all.iter().filter(|b| b == a).count()).unwrap());
            let bad: Vec<AtomicBool> = all.iter().map(|a| AtomicBool::new(a != &*want)).collect();
            let bad = Arc::new(bad);
            let (start, whole) = (Instant::now(), alone * n as u32 + together);
            let over = Arc::new(AtomicUsize::new(0));
            let shown = Arc::new(AtomicU32::new(0));
            let watch = {
                let (me, bad, over, shown) = (me.clone(), bad.clone(), over.clone(), shown.clone());
                std::thread::spawn(move || while over.load(Relaxed) == 0 {
                    let mut r = me.report.lock().unwrap();
                    r.pct = (start.elapsed().as_secs_f32() / whole.as_secs_f32() * 100.0).min(99.0) as u32;
                    r.core = shown.load(Relaxed) as usize;
                    r.bad = (0..n).filter(|i| bad[*i].load(Relaxed)).collect();
                    drop(r);
                    std::thread::sleep(Duration::from_millis(200));
                })
            };
            for (i, m) in masks.iter().enumerate() {
                shown.store(i as u32, Relaxed);
                // one thread on the core's first half: that is where it clocks highest
                let (one, want, stop) = (1usize << m.trailing_zeros(), want.clone(), me.stop.clone());
                if !std::thread::spawn(move || hammer(one, Instant::now() + alone, &want, &stop)).join().unwrap_or(false) {
                    bad[i].store(true, Relaxed);
                }
            }
            shown.store(n as u32, Relaxed);
            let until = Instant::now() + together;
            let hands: Vec<_> = masks.iter().enumerate().flat_map(|(i, m)| (0..usize::BITS).map(|b| 1usize << b).filter(move |b| m & b != 0).map(move |b| (i, b))).map(|(i, bit)| {
                let (want, stop) = (want.clone(), me.stop.clone());
                (i, std::thread::spawn(move || hammer(bit, until, &want, &stop)))
            }).collect();
            for (i, h) in hands {
                if !h.join().unwrap_or(false) {
                    bad[i].store(true, Relaxed);
                }
            }
            over.store(1, Relaxed);
            let _ = watch.join();
            let mut r = me.report.lock().unwrap();
            r.bad = (0..n).filter(|i| bad[*i].load(Relaxed)).collect();
            (r.running, r.done, r.pct) = (false, !me.stop.load(Relaxed), 100);
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_short_run_finds_nothing_and_ends() {
        let c = Check::default();
        let ms = Duration::from_millis(60);
        c.run(vec![1, 2], ms, ms);
        assert!(c.report().running);
        let end = Instant::now() + Duration::from_secs(20);
        while c.report().running && Instant::now() < end {
            std::thread::sleep(Duration::from_millis(20));
        }
        let r = c.report();
        assert!(r.done && !r.running && r.bad.is_empty() && r.cores == 2, "{r:?}");
    }

    #[test]
    fn a_wrong_result_is_noticed() {
        let mut want = [0, 1, 2, 3].map(sum);
        let until = || Instant::now() + Duration::from_millis(50);
        assert!(hammer(1, until(), &want, &AtomicBool::new(false)));
        want[2] ^= 1;
        assert!(!hammer(1, until(), &want, &AtomicBool::new(false)));
    }
}
