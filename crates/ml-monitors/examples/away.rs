//! Takes a monitor off the desktop for a few seconds and puts it back: `cargo run -p ml-monitors --example away DEL4073`
use ml_monitors::{desktop, display};
use std::{thread::sleep, time::Duration};

fn main() {
    let was = desktop::layout();
    println!("{was:#?}\nidle: {:?}", desktop::idle());
    let Some(pnp) = std::env::args().nth(1) else { return };
    let path = display::list().into_iter().find(|d| d.pnp == pnp).expect("no such monitor").path.clone();
    println!("off the desktop: {:?}", desktop::disconnect(&path));
    sleep(Duration::from_secs(5));
    println!("left: {}, idle: {:?}", desktop::layout().len(), desktop::idle());
    println!("back: {:?}", desktop::connect(&path, &was));
    sleep(Duration::from_secs(4));
    let (mut a, mut b) = (was, desktop::layout());
    a.sort_by(|x, y| x.path.cmp(&y.path));
    b.sort_by(|x, y| x.path.cmp(&y.path));
    println!("{}", if a == b { "exactly as before".into() } else { format!("NOT as before: {b:#?}") });
}
