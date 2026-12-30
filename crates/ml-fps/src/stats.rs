//! Numbers from frame times.

use std::collections::VecDeque;

/// How far back the graph can go.
const KEEP_MS: f64 = 90_000.0;
/// How far back the slowest frames are looked for.
const LOW_MS: f64 = 30_000.0;
/// The FPS number is an average over this long: steadier than one frame, quick enough to follow a drop.
const NOW_MS: f64 = 1_000.0;
/// Stutters are counted over this long, and evenness over `PACE_MS`.
const STUTTER_MS: f64 = 60_000.0;
const PACE_MS: f64 = 10_000.0;

/// A frame that stands out from the usual ones around it: one feels that.
pub fn is_hitch(ms: f64, usual: f64) -> bool {
    ms > usual * 1.8 && ms > usual + 4.0
}

#[derive(Default)]
pub struct Stats {
    /// oldest first, in ms
    ms: VecDeque<f64>,
    sum: f64,
    /// everything since the game was first watched: frames, ms
    all: (f64, f64),
}

impl Stats {
    pub fn clear(&mut self) {
        *self = Stats::default();
    }

    pub fn push(&mut self, ms: f64) {
        if !(ms.is_finite() && ms > 0.0) {
            return;
        }
        // a pause (loading, alt-tab, a minimised game) is not a slow frame: start again after it
        if ms > 2_000.0 {
            self.ms.clear();
            self.sum = 0.0;
            return;
        }
        self.all = (self.all.0 + 1.0, self.all.1 + ms);
        self.ms.push_back(ms);
        self.sum += ms;
        while self.sum > KEEP_MS {
            self.sum -= self.ms.pop_front().unwrap_or(self.sum);
        }
    }

    /// The newest frames that together last at least `span` ms (or all there are): `(count, ms)`.
    fn tail(&self, span: f64) -> (usize, f64) {
        let mut t = 0.0;
        for (i, m) in self.ms.iter().rev().enumerate() {
            t += m;
            if t >= span {
                return (i + 1, t);
            }
        }
        (self.ms.len(), t)
    }

    pub fn fps(&self) -> Option<f64> {
        let (n, t) = self.tail(NOW_MS);
        (n >= 2).then(|| n as f64 * 1000.0 / t)
    }

    /// The average frame time behind `fps`.
    pub fn frame_ms(&self) -> Option<f64> {
        self.fps().map(|f| 1000.0 / f)
    }

    /// Since the game was first watched, without its pauses.
    pub fn average(&self) -> Option<f64> {
        (self.all.0 >= 100.0).then(|| self.all.0 * 1000.0 / self.all.1)
    }

    /// The frame rate of the slowest `1 / part` of the last `span` ms. Needs `part` frames to mean anything.
    fn low(&self, part: usize, span: f64) -> Option<f64> {
        let n = self.tail(span).0;
        if n < part {
            return None;
        }
        let mut v: Vec<f64> = self.ms.iter().rev().take(n).copied().collect();
        let k = n / part;
        v.select_nth_unstable_by(n - k, f64::total_cmp);
        Some(k as f64 * 1000.0 / v[n - k..].iter().sum::<f64>())
    }

    /// "1 % low".
    pub fn low1(&self) -> Option<f64> {
        self.low(100, LOW_MS)
    }

    /// "0.1 % low": so few frames that it looks further back.
    pub fn low01(&self) -> Option<f64> {
        self.low(1000, KEEP_MS)
    }

    /// Hitches in the last minute. Each is held against the frames just before it, so a scene that is slower as a whole is
    /// no stutter, and slow frames in a row are one.
    pub fn stutters(&self) -> Option<u32> {
        let n = self.tail(STUTTER_MS).0;
        if n < 100 {
            return None;
        }
        let mut it = self.ms.iter().skip(self.ms.len() - n);
        let mut usual = it.by_ref().take(20).sum::<f64>() / 20.0;
        let (mut count, mut within) = (0, false);
        for m in it {
            let hitch = is_hitch(*m, usual);
            count += (hitch && !within) as u32;
            within = hitch;
            usual += (m.min(usual * 1.8) - usual) * 0.1;
        }
        Some(count)
    }

    /// How much a frame's time differs from the one before it, on average, in ms: 0 = perfectly even.
    pub fn pace(&self) -> Option<f64> {
        let n = self.tail(PACE_MS).0;
        if n < 100 {
            return None;
        }
        let new = || self.ms.iter().rev().take(n);
        Some(new().zip(new().skip(1)).map(|(a, b)| (a - b).abs()).sum::<f64>() / (n - 1) as f64)
    }

    /// The last `n * step` ms as `n` columns, oldest first: the slowest frame that was on screen in it (a hitch of
    /// one frame must not be averaged away) and the average one, by time. (0, 0) = nothing yet.
    pub fn columns(&self, n: usize, step: f64) -> Vec<(f64, f64)> {
        let mut out = vec![(0.0f64, 0.0f64); n];
        let mut time = vec![(0.0f64, 0.0f64); n]; // ms covered, frames
        let mut end = 0.0; // ms before now where the frame ends
        for m in self.ms.iter().rev() {
            let first = (end / step) as usize;
            if first >= n {
                break;
            }
            let from = end;
            end += m;
            let last = ((end / step).ceil() as usize).max(first + 1).min(n);
            for c in &mut out[n - last..n - first] {
                c.0 = c.0.max(*m);
            }
            for k in first..last {
                let part = (end.min((k + 1) as f64 * step) - from.max(k as f64 * step)).max(0.0);
                time[n - 1 - k].0 += part;
                time[n - 1 - k].1 += part / m;
            }
        }
        for (c, (ms, frames)) in out.iter_mut().zip(time) {
            c.1 = if frames > 0.0 { ms / frames } else { 0.0 };
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn of(v: impl IntoIterator<Item = f64>) -> Stats {
        let mut s = Stats::default();
        v.into_iter().for_each(|m| s.push(m));
        s
    }

    #[test]
    fn fps_is_frames_over_time_not_an_average_of_rates() {
        assert_eq!(Stats::default().fps(), None);
        assert!((of(vec![10.0; 500]).fps().unwrap() - 100.0).abs() < 0.01);
        // half the time at 5 ms, half at 20 ms: 125 frames in a second
        let mixed = of([5.0, 5.0, 5.0, 5.0, 20.0].repeat(100));
        assert!((mixed.fps().unwrap() - 125.0).abs() < 2.0, "{:?}", mixed.fps());
    }

    #[test]
    fn low_is_the_slowest_hundredth() {
        assert_eq!(of(vec![10.0; 99]).low1(), None);
        let mut v = vec![10.0; 990];
        v.extend([50.0; 10]);
        assert!((of(v).low1().unwrap() - 20.0).abs() < 0.01);
        assert!((of(vec![10.0; 1000]).low1().unwrap() - 100.0).abs() < 0.01);
    }

    #[test]
    fn the_slowest_thousandth_is_never_faster_than_the_slowest_hundredth() {
        assert_eq!(of(vec![10.0; 999]).low01(), None);
        let mut v = vec![10.0; 4000];
        (v[100], v[2000], v[3990]) = (80.0, 40.0, 60.0);
        let s = of(v);
        assert!((s.low01().unwrap() - 4000.0 / 190.0).abs() < 0.01, "{:?}", s.low01());
        assert!(s.low01() < s.low1());
    }

    #[test]
    fn stutters_are_counted_once_and_a_slower_scene_is_none() {
        assert_eq!(of(vec![7.0; 50]).stutters(), None);
        let mut v = vec![7.0; 3000];
        (v[500], v[501], v[1500]) = (40.0, 35.0, 25.0);
        assert_eq!(of(v).stutters(), Some(2));
        let slower = of((0..4000).map(|i| 7.0 + i as f64 * 0.003));
        assert_eq!(slower.stutters(), Some(0));
        // more than a minute ago
        let mut old = vec![7.0; 500];
        old.push(60.0);
        old.extend([10.0; 6200]);
        assert_eq!(of(old).stutters(), Some(0));
    }

    #[test]
    fn pace_is_the_step_from_frame_to_frame() {
        assert_eq!(of(vec![7.0; 500]).pace(), Some(0.0));
        assert!((of([6.0, 8.0].repeat(300)).pace().unwrap() - 2.0).abs() < 0.001);
    }

    #[test]
    fn the_average_goes_over_a_pause_but_not_into_the_next_game() {
        let mut s = of(vec![10.0; 200]);
        s.push(5_000.0);
        (0..200).for_each(|_| s.push(30.0));
        assert!((s.average().unwrap() - 50.0).abs() < 0.01);
        s.clear();
        assert_eq!(s.average(), None);
    }

    #[test]
    fn old_frames_leave_and_a_pause_starts_again() {
        let mut s = of(vec![50.0; 10]);
        (0..4000).for_each(|_| s.push(10.0));
        assert!((s.low1().unwrap() - 100.0).abs() < 0.01);
        s.push(5_000.0);
        assert_eq!(s.fps(), None);
        s.push(f64::NAN);
        s.push(-1.0);
        assert!(s.ms.is_empty());
    }

    #[test]
    fn a_single_hitch_stays_visible_in_the_graph() {
        let mut v = vec![5.0; 200];
        v[150] = 60.0;
        let c = of(v).columns(40, 25.0);
        assert_eq!(c.len(), 40);
        assert_eq!(c.iter().cloned().map(|x| x.0).fold(0.0, f64::max), 60.0);
        // on average that column still ran at a normal rate for most of its time
        assert!(c.iter().all(|x| x.1 <= x.0 && x.1 > 0.0), "{c:?}");
        assert!(c.iter().filter(|x| x.0 == 60.0).count() <= 4);
        assert_eq!(of(vec![10.0; 3]).columns(10, 25.0)[..8], [(0.0, 0.0); 8]);
    }
}
