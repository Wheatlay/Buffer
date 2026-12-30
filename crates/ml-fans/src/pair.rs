//! Pairing a control with its speed sensor by trying it: the control is driven hard for a few seconds and the fan whose
//! speed rose is the one that belongs to it. Pure maths here; the recorder does the driving (`ml-recorder/src/fans.rs`).

/// The fan that answered: the one whose speed rose the most, if it rose by at least `min_rise` rpm AND clearly more than
/// every other fan (twice as much), so two fans that both drift a little never get paired by luck.
/// `before` and `after` are `(fan sensor id, rpm)`.
pub fn answering_fan(before: &[(String, f32)], after: &[(String, f32)], min_rise: f32) -> Option<(String, f32)> {
    let mut rises: Vec<(String, f32)> = after
        .iter()
        .filter_map(|(id, a)| before.iter().find(|(b, _)| b == id).map(|(_, b)| (id.clone(), a - b)))
        .collect();
    rises.sort_by(|x, y| y.1.total_cmp(&x.1));
    let (best, second) = (rises.first()?, rises.get(1).map_or(0.0, |s| s.1.max(0.0)));
    (best.1 >= min_rise && best.1 >= second * 2.0).then(|| best.clone())
}

/// Speeds from several readings in a row. Some boards read 0 now and then while the fan spins, so a 0 counts only when every
/// reading was 0; otherwise it is the middle of the others.
pub fn settled(readings: &[Vec<(String, f32)>]) -> Vec<(String, f32)> {
    let Some(first) = readings.first() else { return vec![] };
    first.iter().map(|(id, _)| {
        let mut v: Vec<f32> = readings.iter().flatten().filter(|(i, r)| i == id && *r > 0.0).map(|x| x.1).collect();
        v.sort_by(f32::total_cmp);
        (id.clone(), v.get(v.len() / 2).copied().unwrap_or(0.0))
    }).collect()
}

/// A speed sensor belongs to one control: the one it answered most clearly. The others lose it.
pub fn one_each(results: &mut [(String, Option<String>, f32)]) {
    for i in 0..results.len() {
        let Some(fan) = results[i].1.clone() else { continue };
        if results.iter().enumerate().any(|(j, r)| j != i && r.1.as_ref() == Some(&fan) && (r.2 > results[i].2 || (r.2 == results[i].2 && j < i))) {
            results[i].1 = None;
            results[i].2 = 0.0;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_stray_zero_is_not_a_stopped_fan() {
        // fan #6 of the dev PC's board: 0 now and then at 1200 rpm. It must not "answer" for an empty header...
        let before = settled(&[v(&[("f5", 0.0), ("f1", 900.0)]), v(&[("f5", 1200.0), ("f1", 905.0)]), v(&[("f5", 1210.0), ("f1", 910.0)])]);
        assert_eq!(before, v(&[("f5", 1210.0), ("f1", 905.0)]));
        assert_eq!(answering_fan(&before, &settled(&[v(&[("f5", 1200.0), ("f1", 900.0)])]), 150.0), None);
        // ...and its own answer must not be missed
        let after = settled(&[v(&[("f5", 1700.0), ("f1", 900.0)]), v(&[("f5", 1720.0), ("f1", 900.0)]), v(&[("f5", 0.0), ("f1", 900.0)])]);
        assert_eq!(answering_fan(&before, &after, 150.0).unwrap().0, "f5");
        assert_eq!(settled(&[v(&[("f", 0.0)]), v(&[("f", 0.0)])]), v(&[("f", 0.0)]));
        assert!(settled(&[]).is_empty());
    }

    #[test]
    fn a_speed_sensor_belongs_to_one_control() {
        let r = |c: &str, f: Option<&str>, d| (c.to_string(), f.map(String::from), d);
        let mut v = vec![r("a", Some("f1"), 400.0), r("b", Some("f1"), 900.0), r("c", None, 0.0), r("d", Some("f2"), 300.0), r("e", Some("f2"), 300.0)];
        one_each(&mut v);
        assert_eq!(v.iter().map(|x| x.1.as_deref()).collect::<Vec<_>>(), [None, Some("f1"), None, Some("f2"), None]);
    }

    fn v(a: &[(&str, f32)]) -> Vec<(String, f32)> {
        a.iter().map(|(k, x)| (k.to_string(), *x)).collect()
    }

    #[test]
    fn the_fan_that_rose_the_most_is_the_pair() {
        let before = v(&[("f1", 800.0), ("f2", 900.0), ("f3", 0.0)]);
        let after = v(&[("f1", 820.0), ("f2", 1500.0), ("f3", 0.0)]);
        assert_eq!(answering_fan(&before, &after, 150.0), Some(("f2".into(), 600.0)));
    }

    #[test]
    fn nothing_is_paired_when_no_fan_clearly_answered() {
        let before = v(&[("f1", 800.0), ("f2", 900.0)]);
        assert_eq!(answering_fan(&before, &v(&[("f1", 850.0), ("f2", 940.0)]), 150.0), None, "too small a rise");
        assert_eq!(answering_fan(&before, &v(&[("f1", 1200.0), ("f2", 1400.0)]), 150.0), None, "two fans rose alike: ambiguous");
        assert_eq!(answering_fan(&before, &[], 150.0), None);
        assert_eq!(answering_fan(&[], &before, 150.0), None);
    }

    #[test]
    fn a_fan_that_was_stopped_can_answer() {
        assert_eq!(answering_fan(&v(&[("f1", 0.0), ("f2", 1000.0)]), &v(&[("f1", 700.0), ("f2", 1010.0)]), 150.0), Some(("f1".into(), 700.0)));
    }
}
