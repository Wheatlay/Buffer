//! Turns one monitor off for a few seconds and on again, to see what this model does:
//! `cargo run -p ml-monitors --example off -- DEL4073 4 [seconds]`. The brightness is moved and put back first.
use ml_monitors::{display, model::*};
use std::{thread::sleep, time::{Duration, Instant}};

fn main() {
    let a: Vec<String> = std::env::args().collect();
    let (key, how, secs) = (&a[1], a[2].parse::<u16>().unwrap(), a.get(3).and_then(|s| s.parse().ok()).unwrap_or(5));
    let mut all = display::list();
    let before = display::signature();
    let d = all.iter_mut().find(|d| &d.key == key).expect("no such monitor");
    let (b, _) = d.get(BRIGHTNESS).expect("brightness");
    let to = if b > 20 { b - 15 } else { b + 15 };
    println!("brightness {b} -> {to}: {:?}, reads {:?}", d.set(BRIGHTNESS, to), d.get(BRIGHTNESS));
    sleep(Duration::from_millis(700));
    println!("back to {b}: {:?}, reads {:?}", d.set(BRIGHTNESS, b), d.get(BRIGHTNESS));
    if how == 0 {
        return;
    }
    println!("off ({how}): {:?}", d.set(POWER, how));
    let t = Instant::now();
    while t.elapsed() < Duration::from_secs(secs) {
        sleep(Duration::from_millis(1500));
        println!("  {:.1} s: power reads {:?}, desktop changed {}", t.elapsed().as_secs_f32(), d.get(POWER), display::signature() != before);
    }
    for i in 1..=5 {
        println!("on, try {i}: {:?}", d.set(POWER, 1));
        sleep(Duration::from_millis(2500));
        let r = d.get(POWER);
        println!("  power reads {r:?}, desktop changed {}", display::signature() != before);
        if r.is_ok_and(|r| r.0 == 1) {
            break;
        }
    }
}
