//! How fast is the memory, and does it keep what is written to it? `speed`: reading and writing with all cores, and how long one
//! jump to a random place takes. `errors`: a quarter of the free memory is filled and read back again and again.
//! A pass says that nothing obvious is wrong; hours of MemTest say more.

use serde::Serialize;
use std::hint::black_box;
use std::sync::{
    atomic::{AtomicBool, AtomicU64, Ordering::Relaxed},
    Arc, Mutex,
};
use std::time::{Duration, Instant};
use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
use windows_sys::Win32::System::Threading::{GetCurrentThread, SetThreadPriority, THREAD_PRIORITY_BELOW_NORMAL};

const MB: usize = 1 << 20;
/// `u64`s in a block; larger than any cache of a desktop processor when all threads have one
const JUMP: usize = 384 * MB / 64;

#[derive(Serialize, Clone, Default, Debug)]
pub struct Report {
    pub running: bool,
    /// `speed` or `errors`
    pub what: &'static str,
    pub pct: u32,
    /// GB/s, GB/s, ns
    pub read: f64,
    pub write: f64,
    pub ns: f64,
    /// GB looked at in all, places that had something else
    pub gb: f64,
    pub bad: u64,
    pub done: bool,
}

#[derive(Default, Clone)]
pub struct Bench {
    report: Arc<Mutex<Report>>,
    stop: Arc<AtomicBool>,
}

/// (in use, all of it) in GB
pub fn used() -> (f64, f64) {
    let mut m: MEMORYSTATUSEX = unsafe { std::mem::zeroed() };
    m.dwLength = std::mem::size_of::<MEMORYSTATUSEX>() as u32;
    if unsafe { GlobalMemoryStatusEx(&mut m) } == 0 {
        return (0.0, 0.0);
    }
    let gb = |b: u64| (b as f64 / (1u64 << 30) as f64 * 10.0).round() / 10.0;
    (gb(m.ullTotalPhys - m.ullAvailPhys), gb(m.ullTotalPhys))
}

fn free_bytes() -> usize {
    let (u, all) = used();
    ((all - u).max(0.0) * (1u64 << 30) as f64) as usize
}

fn polite() {
    unsafe { SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL) };
}

/// GB/s of `f` run over each thread's own block again and again
fn flow(blocks: &mut [Vec<u64>], span: Duration, f: impl Fn(&mut [u64]) + Sync) -> f64 {
    let (moved, t0) = (AtomicU64::new(0), Instant::now());
    std::thread::scope(|s| {
        for b in blocks.iter_mut() {
            let (f, moved) = (&f, &moved);
            s.spawn(move || {
                while t0.elapsed() < span {
                    f(b);
                    moved.fetch_add(b.len() as u64 * 8, Relaxed);
                }
            });
        }
    });
    moved.load(Relaxed) as f64 / t0.elapsed().as_secs_f64() / 1e9
}

fn read(b: &mut [u64]) {
    // eight sums side by side, so the processor is not what is measured
    let mut a = [0u64; 8];
    for c in b.chunks_exact(8) {
        for k in 0..8 {
            a[k] = a[k].wrapping_add(c[k]);
        }
    }
    black_box(a);
}

/// ns for one step along a ring that visits every cache line of a large block once, in no order
fn latency(span: Duration) -> f64 {
    let mut order: Vec<u32> = (0..JUMP as u32).collect();
    let mut x = 0x9e37_79b9_7f4a_7c15u64;
    for i in (1..order.len()).rev() {
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        order.swap(i, (x % (i as u64 + 1)) as usize);
    }
    let mut ring = vec![0u32; JUMP * 16];
    for w in 0..order.len() {
        ring[order[w] as usize * 16] = order[(w + 1) % order.len()] * 16;
    }
    drop(order);
    let (mut at, mut n, t0) = (0u32, 0u64, Instant::now());
    while t0.elapsed() < span {
        for _ in 0..10_000 {
            at = ring[at as usize];
        }
        n += 10_000;
    }
    black_box(at);
    t0.elapsed().as_nanos() as f64 / n as f64
}

fn mix(i: u64, seed: u64) -> u64 {
    (i ^ seed).wrapping_mul(0x9e37_79b9_7f4a_7c15).rotate_left(29) ^ seed
}

/// Places in `b` that do not have what `seed` put there.
fn wrong(b: &[u64], seed: u64) -> u64 {
    b.iter().enumerate().filter(|(i, v)| **v != mix(*i as u64, seed)).count() as u64
}

impl Bench {
    pub fn report(&self) -> Report {
        self.report.lock().unwrap().clone()
    }

    pub fn stop(&self) {
        self.stop.store(true, Relaxed);
    }

    /// `what` = `speed` | `errors`
    pub fn start(&self, what: &str, threads: usize) {
        self.run(what, threads.clamp(1, 32), 128 * MB, Duration::from_secs(60));
    }

    fn run(&self, what: &str, threads: usize, block: usize, long: Duration) {
        let mut r = self.report.lock().unwrap();
        if r.running {
            return;
        }
        let old = r.clone();
        *r = if what == "errors" { Report { running: true, what: "errors", read: old.read, write: old.write, ns: old.ns, ..Report::default() } } else { Report { running: true, what: "speed", ..Report::default() } };
        drop(r);
        self.stop.store(false, Relaxed);
        let me = self.clone();
        let errors = what == "errors";
        std::thread::spawn(move || {
            polite();
            if errors { me.errors(threads, long) } else { me.speed(threads, block) }
            let mut r = me.report.lock().unwrap();
            (r.running, r.done) = (false, !me.stop.load(Relaxed));
        });
    }

    fn say(&self, f: impl FnOnce(&mut Report)) {
        f(&mut self.report.lock().unwrap());
    }

    fn speed(&self, threads: usize, block: usize) {
        let block = block.min(free_bytes() / 4 / threads);
        let mut blocks: Vec<Vec<u64>> = (0..threads).map(|t| vec![t as u64 + 1; (block / 8).max(1024)]).collect();
        let span = Duration::from_millis(1200);
        // the best of three: anything else that runs can only make it slower
        for k in 0..3u32 {
            if self.stop.load(Relaxed) {
                return;
            }
            let v = flow(&mut blocks, span, read);
            self.say(|r| (r.read, r.pct) = (r.read.max(v), 5 + k * 28));
            let v = flow(&mut blocks, span, |b| {
                b.fill(black_box(7));
                black_box(b);
            });
            self.say(|r| (r.write, r.pct) = (r.write.max(v), 19 + k * 28));
        }
        drop(blocks);
        if free_bytes() > 2048 * MB && !self.stop.load(Relaxed) {
            let v = latency(Duration::from_millis(1500));
            self.say(|r| (r.ns, r.pct) = (v, 100));
        }
    }

    fn errors(&self, threads: usize, long: Duration) {
        let each = (free_bytes() / 4).min(8192 * MB) / threads / 8;
        let (t0, bad, seen) = (Instant::now(), AtomicU64::new(0), AtomicU64::new(0));
        std::thread::scope(|s| {
            for t in 0..threads as u64 {
                let (bad, seen, stop) = (&bad, &seen, &self.stop);
                s.spawn(move || {
                    polite();
                    let mut b = vec![0u64; each.max(1024)];
                    let mut round = 0u64;
                    while t0.elapsed() < long && !stop.load(Relaxed) {
                        let seed = mix(t << 32 | round, 0x5bd1_e995);
                        for (i, v) in b.iter_mut().enumerate() {
                            *v = mix(i as u64, seed);
                        }
                        // twice: a weak place can also lose its value while others are read
                        for _ in 0..2 {
                            bad.fetch_add(wrong(black_box(&b), seed), Relaxed);
                            seen.fetch_add(b.len() as u64 * 8, Relaxed);
                        }
                        round += 1;
                    }
                });
            }
            while t0.elapsed() < long && !self.stop.load(Relaxed) {
                std::thread::sleep(Duration::from_millis(100).min(long));
                self.say(|r| {
                    r.pct = (t0.elapsed().as_secs_f64() / long.as_secs_f64() * 100.0).min(99.0) as u32;
                    (r.gb, r.bad) = (seen.load(Relaxed) as f64 / 1e9, bad.load(Relaxed));
                });
            }
        });
        self.say(|r| (r.gb, r.bad, r.pct) = (seen.load(Relaxed) as f64 / 1e9, bad.load(Relaxed), 100));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_changed_place_is_found() {
        let mut b: Vec<u64> = (0..5000).map(|i| mix(i, 9)).collect();
        assert_eq!(wrong(&b, 9), 0);
        b[1234] ^= 1 << 17;
        assert_eq!(wrong(&b, 9), 1);
    }

    #[test]
    fn a_short_run_measures_something_and_ends() {
        let b = Bench::default();
        b.run("errors", 1, MB, Duration::from_millis(30));
        let end = Instant::now() + Duration::from_secs(60);
        while b.report().running && Instant::now() < end {
            std::thread::sleep(Duration::from_millis(20));
        }
        let r = b.report();
        assert!(r.done && r.bad == 0 && r.gb > 0.0, "{r:?}");
        assert!(used().1 > 0.5);
    }
}
