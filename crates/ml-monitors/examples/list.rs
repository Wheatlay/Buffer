//! What is connected and what it can do. Reads only: `cargo run -p ml-monitors --example list`.
use ml_monitors::{ddc::Code, display, model};
use std::time::Instant;

fn main() {
    let t = Instant::now();
    let mut all = display::list();
    println!("{} monitors, {:?}, signature {}", all.len(), t.elapsed(), display::signature().len());
    for d in &mut all {
        let t = Instant::now();
        let deep = d.deep();
        println!("\n{} \"{}\" {:?} main {} maker's codes {} ({:?})", d.key, d.name, d.rect, d.main, deep, t.elapsed());
        println!("  Windows: {:?} Hz, HDR {:?}", ml_monitors::desktop::rates(&d.gdi), ml_monitors::desktop::hdr(&d.gdi));
        let t = Instant::now();
        let (caps, list) = model::listed(d);
        println!("  capabilities: {} characters, {} codes, {:?}; off = {:?}", caps.len(), list.len(), t.elapsed(), model::off_value(&list));
        let t = Instant::now();
        for s in model::settings(&d.pnp, &list) {
            let now = d.get(Code::parse(&s.code).unwrap());
            println!("  {:7} {:8} {:34} {:?} {}{}", s.code, s.group, s.name, now, s.choices.iter().map(|c| c.name.clone().unwrap_or(format!("{:X}?", c.v))).collect::<Vec<_>>().join("/"), if s.confirmed { "  CONFIRMED" } else { "" });
        }
        println!("  read in {:?}", t.elapsed());
    }
}
