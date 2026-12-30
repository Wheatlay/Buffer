//! How loud a group of fans gets, worked out from its speed: the no-microphone tuning reads every fan's rpm at a few speeds.
//!
//! A fan's sound power (A-weighted) grows with about the sixth power of its rpm. What one fan adds at 1000 rpm depends on where
//! it sits; those constants come from the microphone measurement on the dev PC of 2026-12-27 and its rpm of 2026-12-30. The
//! rule gives those 16 readings back within 0.6 dB for case, top and processor fans and up to 1.7 dB too loud for the card
//! (see the test). On another PC it is an estimate: fan size, blades and the room are not known.

use crate::preset::Group;

/// what one fan at 1000 rpm adds to the sound at the desk, against the room with every fan at 30 %
fn weight(g: Group) -> f32 {
    match g {
        Group::Gpu => 0.0101,
        Group::Case => 0.0165,
        Group::Top => 0.067,
        Group::Cpu => 0.0145,
    }
}

/// `[percent, dB(A) above everything at 30 %]` of a group. `fans`: per control how many fans it drives and its
/// `(percent, rpm)`, the slowest first; that one is the reference. `None` when no control reports a speed.
pub fn estimate(g: Group, fans: &[(usize, Vec<(f32, f32)>)]) -> Option<Vec<[f32; 2]>> {
    let sound = |i: usize| fans.iter().filter(|f| f.1.iter().all(|x| x.1 > 0.0)).filter_map(|(n, v)| v.get(i).map(|x| *n as f32 * (x.1 / 1000.0).powi(6))).sum::<f32>() * weight(g);
    let steps = &fans.iter().find(|f| f.1.len() > 1 && f.1.iter().all(|x| x.1 > 0.0))?.1;
    let base = sound(0);
    let mut last = 0.0f32;
    Some((1..steps.len()).map(|i| {
        last = last.max((100.0 * (1.0 + (sound(i) - base).max(0.0)).log10()).round() / 10.0);
        [steps[i].0, last]
    }).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fan(n: usize, rpm: [f32; 5]) -> (usize, Vec<(f32, f32)>) {
        (n, [30.0, 45.0, 60.0, 80.0, 100.0].into_iter().zip(rpm).collect())
    }

    #[test]
    fn rpm_alone_gives_back_what_the_microphone_heard() {
        let near = |g, fans: &[(usize, Vec<(f32, f32)>)], heard: [f32; 4], tol: f32| {
            for (got, want) in estimate(g, fans).unwrap().iter().zip(heard) {
                assert!((got[1] - want).abs() <= tol, "{g:?} at {} %: {} instead of {want}", got[0], got[1]);
            }
        };
        near(Group::Case, &[fan(4, [730.0, 922.0, 1149.0, 1429.0, 1575.0])], [0.0, 1.0, 2.0, 3.0], 0.6);
        near(Group::Top, &[fan(3, [667.0, 951.0, 1194.0, 1492.0, 1724.0])], [0.0, 2.0, 5.5, 8.0], 0.6);
        near(Group::Cpu, &[fan(1, [761.0, 994.0, 1203.0, 1427.0, 1559.0]), fan(1, [770.0, 1024.0, 1311.0, 1636.0, 1847.0])], [0.0, 0.0, 1.5, 2.5], 0.6);
        near(Group::Gpu, &[fan(1, [1374.0, 1737.0, 2192.0, 2794.0, 3388.0]), fan(2, [1358.0, 1738.0, 2192.0, 2796.0, 3395.0])], [2.0, 4.5, 10.5, 16.7], 1.8);
    }

    #[test]
    fn a_fan_without_a_speed_sensor_is_left_out() {
        assert!(estimate(Group::Case, &[]).is_none());
        assert!(estimate(Group::Case, &[fan(1, [0.0; 5])]).is_none());
        let one = estimate(Group::Case, &[fan(1, [700.0, 900.0, 1100.0, 1400.0, 1600.0])]);
        assert_eq!(estimate(Group::Case, &[fan(1, [0.0; 5]), fan(1, [700.0, 900.0, 1100.0, 1400.0, 1600.0])]), one);
    }
}
