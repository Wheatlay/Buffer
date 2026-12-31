//! The overlay's window: a small card that lets clicks through, never takes the focus and stays out of recordings unless
//! asked. Drawn in software with real transparency (premultiplied pixels, `UpdateLayeredWindow`); GDI only supplies the
//! shapes of the letters. Look: DESIGN.md: lime = now, the graph's past fades like the logo's tails.

use ml_fps::{
    model::{Corner, Draw, Field, Kind, Line, Preset, Settings, Shape},
    sensors::{Hardware, Limit},
    stats::is_hitch,
};
use windows_sys::Win32::Foundation::{HWND, POINT, RECT, SIZE};
use windows_sys::Win32::Graphics::Gdi::*;
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::UI::WindowsAndMessaging::*;

/// Width of a letter for its size in the overlay's font (every letter is as wide as the next).
const ADVANCE: f64 = 0.586;

type Rgb = (u8, u8, u8);
const ACC: Rgb = (0xc6, 0xf4, 0x32);
const TEXT: Rgb = (0xee, 0xf0, 0xe6);
const MUTED: Rgb = (0xb7, 0xbd, 0xaa);
const WARN: Rgb = (0xff, 0xb4, 0x54);
const BAD: Rgb = (0xff, 0x6b, 0x6b);
/// Each part has its colour, so the eye finds it without reading (only here, see DESIGN.md).
const GPU: Rgb = (0x5f, 0xdd, 0xa4);
const CPU: Rgb = (0x74, 0xc4, 0xff);
const MEM: Rgb = (0xcb, 0xa6, 0xff);
const BG: Rgb = (0x0b, 0x0c, 0x0a);

/// How a word is meant.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Tone {
    Good,
    Quiet,
    Warn,
    Bad,
}

/// The highest of this game.
#[derive(Clone, Copy, Default, PartialEq, Debug)]
pub struct Peak {
    pub gpu_temp: Option<f32>,
    pub gpu_power: Option<f32>,
    pub cpu_temp: Option<f32>,
    pub cpu_power: Option<f32>,
}

impl Peak {
    pub fn see(&mut self, h: &Hardware) {
        // None counts as less than any number
        for (p, x) in [(&mut self.gpu_temp, h.gpu_temp), (&mut self.gpu_power, h.gpu_power), (&mut self.cpu_temp, h.cpu_temp), (&mut self.cpu_power, h.cpu_power)] {
            *p = (*p).into_iter().chain(x).reduce(f32::max);
        }
    }
}

/// Everything one picture is made of.
#[derive(Clone, Default)]
pub struct View {
    pub lines: Vec<Line>,
    pub shape: Shape,
    pub fps: Option<f64>,
    pub low: Option<f64>,
    pub low01: Option<f64>,
    pub ms: Option<f64>,
    pub stutters: Option<u32>,
    pub pace: Option<f64>,
    pub limit: Option<Limit>,
    /// slowed down by heat: graphics card, processor
    pub hot: Option<(bool, bool)>,
    /// what the recorder does
    pub rec: Option<(String, Tone)>,
    pub peak: Peak,
    pub hw: Hardware,
    /// for each of `lines`: slowest and average frame time of every bar, where it is a graph of the frames
    pub frames: Vec<Vec<(f64, f64)>>,
    /// one reading a second (fewer when the numbers change more slowly), oldest first
    pub hist: Vec<Hardware>,
}

impl View {
    pub fn of(p: &Preset) -> View {
        View { lines: p.lines.clone(), shape: p.shape, ..View::default() }
    }
}

/// A piece of text in the middle of its row (`y`, `h`); `right` = x is its right end.
struct Text {
    x: f64,
    y: f64,
    h: f64,
    size: f64,
    bold: bool,
    right: bool,
    s: String,
    c: Rgb,
}

/// A load as a scan (DESIGN.md): short segments, lit up to the value; the busiest core reaches further, faded.
struct Meter {
    x0: f64,
    x1: f64,
    /// middle
    y: f64,
    /// 0-1
    value: f64,
    peak: f64,
    c: Rgb,
}

/// A graph: the line it belongs to, its left end, top and height, and how many bars fit.
struct Strip {
    line: usize,
    x: f64,
    y: f64,
    h: f64,
    n: usize,
}

/// From one bar of a graph to the next.
const BAR: f64 = 3.0;

/// Where everything goes, in logical px.
#[derive(Default)]
struct Plan {
    w: f64,
    h: f64,
    texts: Vec<Text>,
    graphs: Vec<Strip>,
    meters: Vec<Meter>,
    /// a bar for every core: left and right end, top, height
    cores: Vec<(f64, f64, f64, f64)>,
    /// thin lines between the groups of the bar
    seps: Vec<f64>,
}

/// Warm and hot, for processors and graphics cards alike.
fn heat(d: f32) -> Rgb {
    if d >= 88.0 { BAD } else if d >= 78.0 { WARN } else { TEXT }
}

/// Slowest frames under half the frame rate: that is a stutter one can feel.
fn low_colour(v: &View) -> Rgb {
    if v.low.zip(v.fps).is_some_and(|(l, f)| l < f / 2.0) { BAD } else { TEXT }
}

/// Memory about to run out.
fn full_colour(used: f32, all: Option<f32>) -> Rgb {
    if all.is_some_and(|a| used > a * 0.95) { BAD } else { TEXT }
}

/// How many bars the graph of each line has: as many as fit, 0 = that line is no graph.
pub fn columns(v: &View) -> Vec<usize> {
    let mut n = vec![0; v.lines.len()];
    layout(v).graphs.iter().for_each(|g| n[g.line] = g.n);
    n
}

fn whole(n: Option<f64>) -> String {
    n.map_or("–".into(), |n| format!("{n:.0}"))
}

/// One number of a line, as it is written.
struct Value {
    s: String,
    unit: &'static str,
    c: Rgb,
}

/// "/82°" beside the number of now: the highest of this game.
fn peak(l: &Line, f: Field, v: &View) -> Option<(String, Rgb)> {
    let (p, gpu) = (&v.peak, l.kind == Kind::Gpu);
    if !l.has(Field::Peak) || !l.has(f) {
        return None;
    }
    match f {
        Field::Temp => (if gpu { p.gpu_temp } else { p.cpu_temp }).map(|t| (format!("/{t:.0}°"), if heat(t) == TEXT { MUTED } else { heat(t) })),
        Field::Power => (if gpu { p.gpu_power } else { p.cpu_power }).map(|w| (format!("/{w:.0}"), MUTED)),
        _ => None,
    }
}

/// What a processor or a card says about `f`; None = this PC does not report it.
fn reading(kind: Kind, f: Field, hw: &Hardware) -> Option<f32> {
    let gpu = kind == Kind::Gpu;
    match f {
        Field::Load => if gpu { hw.gpu } else { hw.cpu },
        Field::Core => hw.cpu_peak.filter(|_| !gpu),
        Field::Temp => if gpu { hw.gpu_temp } else { hw.cpu_temp },
        Field::Clock => if gpu { hw.gpu_clock } else { hw.cpu_clock },
        Field::Power => if gpu { hw.gpu_power } else { hw.cpu_power },
        Field::Pct => if gpu { hw.gpu_power_pct } else { hw.cpu_power_pct },
        _ => None,
    }
}

fn colour(kind: Kind) -> Rgb {
    match kind {
        Kind::Gpu => GPU,
        Kind::Cpu | Kind::Cores => CPU,
        _ => MEM,
    }
}

/// `l`'s number for `f`. The one its graph shows has the graph's colour, unless it warns.
fn value(l: &Line, f: Field, hw: &Hardware) -> Option<Value> {
    let x = reading(l.kind, f, hw).filter(|_| l.has(f))?;
    let (s, unit, c) = match f {
        Field::Temp => (format!("{x:.0}°"), "", heat(x)),
        Field::Clock => (format!("{x:.1}"), "GHz", TEXT),
        Field::Power => (format!("{x:.0}"), "W", TEXT),
        // "PWR": beside the load a bare percentage says nothing
        Field::Pct => (format!("{x:.0}%"), "PWR", if x >= 99.5 { WARN } else { MUTED }),
        Field::Core => (format!("↑{x:.0}%"), "", MUTED),
        _ => (format!("{x:.0}%"), "", TEXT),
    };
    Some(Value { s, unit, c: if l.draw == Draw::Graph && l.of == f && c == TEXT { colour(l.kind) } else { c } })
}

/// GB in use and all there is.
fn memory(kind: Kind, hw: &Hardware) -> (Option<f32>, Option<f32>) {
    let (used, all) = if kind == Kind::Ram { (hw.ram, hw.ram_total) } else { (hw.vram, hw.vram_total) };
    (used, all.filter(|a| *a > 0.0))
}

/// How full the memory is, as it is written.
fn full(l: &Line, hw: &Hardware) -> Option<Value> {
    let (used, all) = memory(l.kind, hw);
    let (g, a) = used.zip(all).filter(|_| l.has(Field::Full))?;
    Some(Value { s: format!("{:.0}%", g / a * 100.0), unit: "", c: full_colour(g, all) })
}

/// The memory's GB: the number, its colour, and what follows it in small letters.
fn gigabytes(l: &Line, hw: &Hardware) -> Option<(String, Rgb, String)> {
    let (used, all) = memory(l.kind, hw);
    match (used.filter(|_| l.has(Field::Used)), all.filter(|_| l.has(Field::Total))) {
        (Some(g), Some(a)) => Some((format!("{g:.1}"), full_colour(g, all), format!("/{a:.0} GB"))),
        (Some(g), None) => Some((format!("{g:.1}"), full_colour(g, all), " GB".into())),
        (None, Some(a)) => Some((format!("{a:.0}"), TEXT, " GB".into())),
        _ => None,
    }
}

/// A core with nothing left: what waits for it cannot go faster (the same bound as `Limit`).
fn core_colour(load: f32) -> Rgb {
    if load >= 90.0 { WARN } else { CPU }
}

/// The busiest core's load beside the bars of all.
fn busiest(l: &Line, hw: &Hardware) -> Option<Value> {
    let x = hw.cores.iter().copied().reduce(f32::max).filter(|_| l.has(Field::Core))?;
    Some(Value { s: format!("{x:.0}%"), unit: "", c: core_colour(x) })
}

fn name(kind: Kind) -> &'static str {
    match kind {
        Kind::Gpu => "GPU",
        Kind::Cpu => "CPU",
        Kind::Cores => "Cores",
        Kind::Ram => "RAM",
        Kind::Vram => "VRAM",
        Kind::Limit => "Limit",
        Kind::Stutters => "Stutters",
        Kind::Pace => "Pacing",
        Kind::Eff => "Efficiency",
        Kind::Throttle => "Throttling",
        Kind::Rec => "Recorder",
        Kind::Fps | Kind::Frames => "FPS",
    }
}

/// The calculated ones: one number each.
fn calculated(kind: Kind, v: &View) -> Option<Value> {
    let of = |s: Option<String>, unit, c| Some(Value { s: s.unwrap_or("–".into()), unit, c });
    match kind {
        Kind::Limit => match v.limit {
            Some(Limit::Gpu) => of(Some("GPU".into()), "", GPU),
            Some(Limit::Cpu) => of(Some("CPU".into()), "", CPU),
            Some(Limit::Neither) => of(Some("none".into()), "", TEXT),
            None => of(None, "", TEXT),
        },
        Kind::Rec => {
            let c = match v.rec.as_ref()?.1 { Tone::Good => ACC, Tone::Quiet => MUTED, Tone::Warn => WARN, Tone::Bad => BAD };
            of(v.rec.as_ref().map(|r| r.0.clone()), "", c)
        }
        Kind::Throttle => match v.hot {
            Some((false, false)) => of(Some("no".into()), "", TEXT),
            Some((gpu, cpu)) => of(Some(if !cpu { "GPU" } else if !gpu { "CPU" } else { "GPU+CPU" }.into()), "", BAD),
            None => of(None, "", TEXT),
        },
        Kind::Stutters => of(v.stutters.map(|n| n.to_string()), "/min", if v.stutters.is_some_and(|n| n > 0) { WARN } else { TEXT }),
        Kind::Pace => of(v.pace.map(|m| format!("±{m:.1}")), "ms", TEXT),
        Kind::Eff => of(v.fps.and_then(|f| v.hw.efficiency(f)).map(|e| if e < 10.0 { format!("{e:.2}") } else { format!("{e:.0}") }), "FPS/W", TEXT),
        _ => None,
    }
}

/// The frame rate's details: name in the block, name and unit in the bar, number.
fn detail(f: Field, v: &View) -> (&'static str, &'static str, &'static str, String, Rgb) {
    match f {
        Field::Low => ("1% low", "1%", "", whole(v.low), low_colour(v)),
        Field::Low01 => ("0.1% low", "0.1%", "", whole(v.low01), TEXT),
        _ => ("ms", "", "ms", v.ms.map_or("–".into(), |m| format!("{m:.1}")), TEXT),
    }
}

/// Nothing beside the frame rate: it gets a box of its own size.
fn alone(v: &View) -> bool {
    matches!(&v.lines[..], [l] if l.kind == Kind::Fps && l.rate && l.show.is_empty())
}

fn layout(v: &View) -> Plan {
    match v.shape {
        Shape::Bar => bar(v),
        Shape::Card => card(v),
    }
}

/// One line. Every number has a fixed place wide enough for what it usually is, so the line does not twitch; what this PC
/// does not report is left out.
fn bar(v: &View) -> Plan {
    const H: f64 = 24.0;
    /// width of a letter for its size (Cascadia Mono, rounded up; Consolas is narrower)
    const EM: f64 = 0.6;
    const GAP: f64 = 10.0;
    let mut p = Plan { w: 10.0, h: H, ..Plan::default() };
    let label = |p: &mut Plan, s: &str, c: Rgb| {
        p.texts.push(Text { x: p.w, y: 1.0, h: H - 1.0, size: 11.0, bold: c != MUTED, right: false, s: s.into(), c });
        p.w += s.chars().count() as f64 * 11.0 * EM + 8.0;
    };
    let number = |p: &mut Plan, s: String, chars: usize, size: f64, gap: f64, c: Rgb| {
        p.w += s.chars().count().max(chars) as f64 * size * EM;
        p.texts.push(Text { x: p.w, y: 0.0, h: H, size, bold: true, right: true, s, c });
        p.w += gap;
    };
    let unit = |p: &mut Plan, s: &str, gap: f64, c: Rgb| {
        p.texts.push(Text { x: p.w, y: 1.0, h: H - 1.0, size: 10.0, bold: false, right: false, s: s.into(), c });
        p.w += s.chars().count() as f64 * 10.0 * EM + gap;
    };
    let strip = |p: &mut Plan, line: usize, n: usize| {
        p.graphs.push(Strip { line, x: p.w, y: 4.0, h: 16.0, n });
        p.w += n as f64 * BAR - 1.0 + GAP;
    };
    for (i, l) in v.lines.iter().enumerate() {
        let hw = &v.hw;
        let nothing = match l.kind {
            Kind::Gpu | Kind::Cpu => l.kind.fields().iter().all(|f| reading(l.kind, *f, hw).is_none()),
            Kind::Ram | Kind::Vram => memory(l.kind, hw).0.is_none(),
            Kind::Cores => hw.cores.is_empty(),
            Kind::Throttle => v.hot.is_none(),
            Kind::Rec => v.rec.is_none(),
            _ => false,
        };
        if nothing {
            continue;
        }
        if p.w > 10.0 {
            p.seps.push(p.w);
            p.w += 11.0;
        }
        match l.kind {
            Kind::Fps => {
                label(&mut p, "FPS", MUTED);
                if l.rate {
                    let fps = whole(v.fps);
                    let (from, n) = (p.w, fps.chars().count() as f64);
                    number(&mut p, fps, if alone(v) { 1 } else { 3 }, 16.0, GAP, ACC);
                    if let Some(t) = p.texts.last_mut() {
                        t.x = from + n * 16.0 * EM;
                    }
                }
                for f in &l.show {
                    let (_, name, after, s, c) = detail(*f, v);
                    if !name.is_empty() {
                        label(&mut p, name, MUTED);
                    }
                    number(&mut p, s, if *f == Field::Ms { 4 } else { 3 }, 13.0, if after.is_empty() { GAP } else { 3.0 }, c);
                    if !after.is_empty() {
                        unit(&mut p, after, GAP, MUTED);
                    }
                }
            }
            Kind::Frames => strip(&mut p, i, 44),
            Kind::Cores => {
                label(&mut p, name(l.kind), CPU);
                let w = columns_of(&hw.cores).len() as f64 * 5.0 - 1.0;
                p.cores.push((p.w, p.w + w, 5.0, 14.0));
                p.w += w + GAP;
                if let Some(x) = busiest(l, hw) {
                    number(&mut p, x.s, 4, 13.0, GAP, x.c);
                }
            }
            Kind::Gpu | Kind::Cpu | Kind::Ram | Kind::Vram => {
                let c = colour(l.kind);
                label(&mut p, name(l.kind), c);
                let (used, all) = memory(l.kind, hw);
                let core = l.kind.fields().contains(&Field::Load);
                match l.draw {
                    Draw::Graph => strip(&mut p, i, 30),
                    Draw::Meter => {
                        let load = if core { reading(l.kind, Field::Load, hw).map(|x| x / 100.0) } else { used.zip(all).map(|(u, a)| u / a) };
                        if let Some(x) = load {
                            let peak = if l.has(Field::Core) { hw.cpu_peak.unwrap_or(0.0) / 100.0 } else { 0.0 };
                            p.meters.push(Meter { x0: p.w, x1: p.w + 34.0, y: 12.0, value: x as f64, peak: peak as f64, c });
                            p.w += 34.0 + 6.0;
                        }
                    }
                    Draw::None => {}
                }
                if !core {
                    if let Some(x) = full(l, hw) {
                        number(&mut p, x.s, 4, 13.0, GAP, x.c);
                    }
                    if let Some((s, c, rest)) = gigabytes(l, hw) {
                        number(&mut p, s, if l.has(Field::Used) { 4 } else { 1 }, 13.0, 2.0, c);
                        unit(&mut p, rest.trim_start(), GAP, MUTED);
                    }
                }
                for f in l.kind.fields() {
                    let Some(x) = value(l, *f, hw) else { continue };
                    match f {
                        // these two stand back: smaller, in a fixed width of their own
                        Field::Core => unit(&mut p, &format!("{:>5}", x.s), GAP, x.c),
                        Field::Pct => {
                            unit(&mut p, &format!("{:>4}", x.s), 3.0, x.c);
                            unit(&mut p, x.unit, GAP, MUTED);
                        }
                        _ => {
                            let top = peak(l, *f, v);
                            number(&mut p, x.s, 3, 13.0, if x.unit.is_empty() && top.is_none() { GAP } else { 3.0 }, x.c);
                            if let Some((s, c)) = top {
                                unit(&mut p, &format!("{s:<4}"), if x.unit.is_empty() { GAP } else { 3.0 }, c);
                            }
                            if !x.unit.is_empty() {
                                unit(&mut p, x.unit, GAP, MUTED);
                            }
                        }
                    }
                }
            }
            _ => {
                let Some(x) = calculated(l.kind, v) else { continue };
                label(&mut p, name(l.kind), MUTED);
                number(&mut p, x.s, if matches!(l.kind, Kind::Stutters) { 2 } else { 4 }, 13.0, if x.unit.is_empty() { GAP } else { 3.0 }, x.c);
                if !x.unit.is_empty() {
                    unit(&mut p, x.unit, GAP, MUTED);
                }
            }
        }
    }
    p
}

/// The block. Fixed widths: a number that gains a digit must not move it (alone, the frame rate gets a box of its own size).
fn card(v: &View) -> Plan {
    let mut p = Plan::default();
    if v.lines.is_empty() {
        return p;
    }
    let wide = |s: &str, size: f64| s.chars().count() as f64 * size * ADVANCE;

    // The number starts at the edge and its label follows it on the same line. With more beside it a fourth digit gets
    // smaller letters instead of more room.
    let fps = whole(v.fps);
    let size = if fps.chars().count() > 3 && !alone(v) { 18.0 } else { 24.0 };
    let unit = 10.0 + wide(&fps, size) + 6.0;
    // two details stand above each other, more of them in two columns; the number of each has 34 px
    let details = |l: &Line| -> Vec<Vec<Field>> { l.show.chunks(2).map(<[Field]>::to_vec).collect() };
    let detail_w = |col: &[Field]| col.iter().map(|f| wide(detail(*f, v).0, 10.0)).fold(0.0, f64::max) + 34.0;

    // The columns are laid from the right edge, the same for processor and card, so their numbers stand under each other;
    // the meters take what is left up to the name.
    const NAME: f64 = 49.0;
    /// the busiest core beside the bars of all
    const BUSY: f64 = 38.0;
    /// a graph this wide fits beside the numbers; else it goes under them
    const INLINE: f64 = 80.0;
    let chips = || v.lines.iter().filter(|l| matches!(l.kind, Kind::Gpu | Kind::Cpu));
    let shows = |f: Field| chips().any(|l| l.has(f) && !(f == Field::Core && l.draw == Draw::Meter));
    // where each number ends, seen from the right edge
    let mut taken = 0.0;
    let mut ends: Vec<(Field, f64)> = vec![];
    // room for "/341"
    let extra = |f: Field| if matches!(f, Field::Temp | Field::Power) && chips().any(|l| l.has(Field::Peak) && l.has(f)) { 25.0 } else { 0.0 };
    for (f, w) in [(Field::Pct, 52.0), (Field::Power, 44.0 + extra(Field::Power)), (Field::Clock, 50.0), (Field::Temp, 34.0 + extra(Field::Temp)), (Field::Core, 36.0), (Field::Load, 36.0)] {
        if shows(f) {
            ends.push((f, taken));
            taken += w;
        }
    }
    // memory has columns of its own: how full it is, then the GB at the edge
    let memories = || v.lines.iter().filter(|l| matches!(l.kind, Kind::Ram | Kind::Vram));
    let gb = memories().map(|l| match (l.has(Field::Used), l.has(Field::Total)) {
        (true, true) => 80.0,
        (true, false) => 60.0,
        (false, true) => 46.0,
        _ => 0.0,
    }).fold(0.0, f64::max);
    let mem = gb + if memories().any(|l| l.has(Field::Full)) { 38.0 } else { 0.0 };
    let numbers = mem.max(taken);
    let meter = if v.lines.iter().any(|l| l.draw == Draw::Meter) { 40.0 } else { 0.0 };
    p.w = v.lines.iter().map(|l| match l.kind {
        Kind::Fps if alone(v) => (unit + wide("FPS", 11.0) + 10.0).round(),
        Kind::Fps => details(l).iter().map(|c| 14.0 + detail_w(c)).sum::<f64>() + 10.0 + if l.rate { wide("888", 24.0) + 6.0 } else { 0.0 } + wide("FPS", 11.0) + 10.0,
        Kind::Frames => 230.0,
        Kind::Cores => 170.0 + if l.has(Field::Core) { BUSY } else { 0.0 },
        Kind::Gpu | Kind::Cpu | Kind::Ram | Kind::Vram => (NAME + meter + numbers + 10.0).max(match l.kind {
            _ if l.draw != Draw::Graph => 0.0,
            Kind::Ram | Kind::Vram => NAME + INLINE + mem + 10.0,
            _ => 170.0,
        }),
        _ => calculated(l.kind, v).map_or(0.0, |x| 10.0 + wide(name(l.kind), 11.0) + 14.0 + match l.kind { Kind::Throttle => 7.0, Kind::Rec => 11.0, _ => 5.0 } * 12.0 * ADVANCE + 3.0 + wide(x.unit, 10.0) + 10.0),
    }).fold(0.0, f64::max).ceil();
    let right = p.w - 10.0;
    let bars = |from: f64| ((right - from + 1.0) / BAR) as usize;

    let mut texts = vec![];
    let mut put = |x: f64, base: f64, size: f64, bold: bool, end: bool, s: String, c: Rgb| texts.push(Text::on(x, base, size, bold, end, s, c));
    // `y` = where the next line may begin
    let mut y = 10.0;
    for (i, l) in v.lines.iter().enumerate() {
        match l.kind {
            Kind::Fps => {
                // without the large number one detail is a line like the others
                let slim = !l.rate && l.show.len() < 2;
                let base = y + if slim { 10.0 } else { 16.5 };
                let rows: &[f64] = if l.show.len() > 1 { &[-10.0, 3.0] } else { &[0.0] };
                if l.rate {
                    put(10.0, base, size, true, false, fps.clone(), ACC);
                    put(unit, base, 11.0, false, false, "FPS".into(), MUTED);
                } else {
                    put(10.0, base + if slim { 0.0 } else { -3.5 }, 11.0, true, false, "FPS".into(), MUTED);
                }
                let mut x = right;
                for col in details(l).iter().rev() {
                    for (f, dy) in col.iter().zip(rows) {
                        let (name, _, _, s, c) = detail(*f, v);
                        put(x - 34.0, base + dy, 10.0, false, true, name.into(), MUTED);
                        put(x, base + dy, 12.0, true, true, s, c);
                    }
                    x -= detail_w(col) + 14.0;
                }
                y = base + if slim { ROW - 10.0 } else { 11.5 };
                p.h = base + if slim { 11.0 } else { 11.5 };
            }
            Kind::Frames => {
                p.graphs.push(Strip { line: i, x: 10.0, y, h: 26.0, n: bars(10.0) });
                p.h = y + 36.0;
                y += 38.0;
            }
            _ => {
                let base = y + 10.0;
                y = base + ROW - 10.0;
                p.h = base + 11.0;
                match l.kind {
                    Kind::Cores => {
                        put(10.0, base, 11.0, true, false, name(l.kind).into(), CPU);
                        if let Some(x) = busiest(l, &v.hw) {
                            put(right, base, 12.0, true, true, x.s, x.c);
                        }
                        if !v.hw.cores.is_empty() {
                            p.cores.push((NAME, right - if l.has(Field::Core) { BUSY } else { 0.0 }, base - 13.0, 14.0));
                        }
                    }
                    Kind::Gpu | Kind::Cpu | Kind::Ram | Kind::Vram => {
                        let c = colour(l.kind);
                        put(10.0, base, 11.0, true, false, name(l.kind).into(), c);
                        let mut part = reading(l.kind, Field::Load, &v.hw).filter(|_| matches!(l.kind, Kind::Gpu | Kind::Cpu)).map(|x| x as f64 / 100.0);
                        for (f, end) in &ends {
                            if *f == Field::Core && l.draw == Draw::Meter {
                                continue;
                            }
                            let Some(x) = value(l, *f, &v.hw) else { continue };
                            let small = matches!(f, Field::Pct | Field::Core);
                            let mut at = right - end;
                            if !x.unit.is_empty() {
                                put(at, base, 10.0, false, true, x.unit.into(), MUTED);
                                at -= wide(x.unit, 10.0) + 3.0;
                            }
                            // where only one of the two lines has a peak, the numbers of both still stand under each other
                            if let Some((s, c)) = peak(l, *f, v) {
                                put(at - 25.0 + 1.0, base, 10.0, false, false, s, c);
                            }
                            at -= extra(*f);
                            put(at, base, if small { 10.0 } else { 12.0 }, !small, true, x.s, x.c);
                        }
                        let silent = if matches!(l.kind, Kind::Ram | Kind::Vram) { memory(l.kind, &v.hw).0.is_none() } else { l.kind.fields().iter().all(|f| reading(l.kind, *f, &v.hw).is_none()) };
                        if silent && l.draw != Draw::Graph {
                            put(right, base, 12.0, true, true, "–".into(), MUTED);
                            continue;
                        }
                        if matches!(l.kind, Kind::Ram | Kind::Vram) {
                            if let Some((s, c, rest)) = gigabytes(l, &v.hw) {
                                put(right - wide(&rest, 10.0) - 1.0, base, 12.0, true, true, s, c);
                                put(right, base, 10.0, false, true, rest, MUTED);
                            }
                            if let Some(x) = full(l, &v.hw) {
                                put(right - gb, base, 12.0, true, true, x.s, x.c);
                            }
                            let (used, all) = memory(l.kind, &v.hw);
                            part = used.zip(all).map(|(g, a)| (g / a) as f64);
                        }
                        // the room its own numbers take
                        let own = if matches!(l.kind, Kind::Ram | Kind::Vram) { mem } else { taken };
                        match (l.draw, part) {
                            (Draw::Meter, Some(value)) => {
                                let peak = if l.has(Field::Core) { v.hw.cpu_peak.unwrap_or(0.0) as f64 / 100.0 } else { 0.0 };
                                p.meters.push(Meter { x0: NAME, x1: right - numbers, y: base - 3.0, value, peak, c });
                            }
                            (Draw::Graph, _) if right - NAME - own >= INLINE => {
                                p.graphs.push(Strip { line: i, x: NAME, y: base - 11.0, h: 12.0, n: ((right - own - NAME + 1.0) / BAR) as usize });
                            }
                            (Draw::Graph, _) => {
                                p.graphs.push(Strip { line: i, x: 10.0, y: base + 6.0, h: 16.0, n: bars(10.0) });
                                p.h = base + 32.0;
                                y = base + 30.0;
                            }
                            _ => {}
                        }
                    }
                    _ => {
                        let Some(x) = calculated(l.kind, v) else { continue };
                        put(10.0, base, 11.0, true, false, name(l.kind).into(), MUTED);
                        let mut at = right;
                        if !x.unit.is_empty() {
                            put(at, base, 10.0, false, true, x.unit.into(), MUTED);
                            at -= wide(x.unit, 10.0) + 3.0;
                        }
                        put(at, base, 12.0, true, true, x.s, x.c);
                    }
                }
            }
        }
    }
    p.texts = texts;
    p
}

/// The cores as they are drawn: side by side while there is room, else the busier one of every few neighbours.
fn columns_of(cores: &[f32]) -> Vec<f32> {
    cores.chunks(cores.len().div_ceil(24).max(1)).map(|c| c.iter().copied().fold(0.0, f32::max)).collect()
}

/// From one line of the block to the next.
const ROW: f64 = 18.0;

impl Text {
    /// Text standing on a line: `base` is where the letters end below (a capital is 0.7 of the size tall).
    fn on(x: f64, base: f64, size: f64, bold: bool, right: bool, s: String, c: Rgb) -> Text {
        let h = size * 1.25;
        Text { x, y: base - size * 0.35 - h / 2.0, h, size, bold, right, s, c }
    }

    fn span(&self) -> (f64, f64) {
        let n = self.s.chars().count() as f64 * self.size * ADVANCE;
        if self.right { (self.x - n, self.x) } else { (self.x, self.x + n) }
    }
}

/// What the settings page shows as an example.
pub fn sample(p: &Preset) -> View {
    let hw = Hardware { cores: vec![61.0, 35.0, 92.0, 44.0, 55.0, 66.0, 27.0, 48.0], cpu: Some(45.0), cpu_peak: Some(92.0), cpu_temp: Some(79.0), cpu_clock: Some(4.5), gpu: Some(97.0), gpu_power: Some(286.0), gpu_power_pct: Some(82.0), cpu_power: Some(74.0), cpu_power_pct: Some(52.0), gpu_temp: Some(66.0), gpu_clock: Some(1.9), ram: Some(14.2), ram_total: Some(32.0), vram: Some(6.1), vram_total: Some(16.0), gpu_hot: Some(false), cpu_hot: Some(false) };
    let hist = (0..120).map(|i| {
        let i = i as f32;
        let wave = |x: Option<f32>, by: f32, f: f32| x.map(|x| x * (1.0 + by * ((i * f).sin() + (i * f * 2.7).sin())));
        let warm = |x: Option<f32>| x.map(|x| x - 14.0 * (-i / 40.0).exp() + (i * 0.4).sin());
        Hardware { cores: vec![], cpu: wave(hw.cpu, 0.18, 0.31), gpu: wave(hw.gpu, 0.05, 0.23).map(|x| x.min(100.0)), cpu_power: wave(hw.cpu_power, 0.12, 0.31), gpu_power: wave(hw.gpu_power, 0.05, 0.23), cpu_clock: wave(hw.cpu_clock, 0.02, 0.5), gpu_clock: wave(hw.gpu_clock, 0.03, 0.2), cpu_temp: warm(hw.cpu_temp), gpu_temp: warm(hw.gpu_temp), ram: wave(hw.ram, 0.02, 0.05), vram: wave(hw.vram, 0.03, 0.04), ..hw.clone() }
    }).collect();
    let mut v = View { fps: Some(144.0), low: Some(112.0), low01: Some(78.0), ms: Some(6.9), stutters: Some(2), pace: Some(0.4), limit: Some(Limit::Gpu), hot: Some((false, false)), rec: Some(("on".into(), Tone::Good)), peak: Peak { gpu_temp: Some(71.0), gpu_power: Some(341.0), cpu_temp: Some(88.0), cpu_power: Some(96.0) }, hw, hist, ..View::of(p) };
    v.frames = columns(&v).into_iter().map(|n| {
        let mut graph: Vec<(f64, f64)> = (0..n).map(|i| 6.9 + (i as f64 * 0.9).sin() * 0.5 + (i as f64 * 0.23).sin() * 0.5).map(|m| (m, m - 0.2)).collect();
        if n > 30 {
            (graph[n / 3], graph[n * 4 / 5]) = ((14.5, 7.2), (21.0, 7.6));
        }
        graph
    }).collect();
    v
}

/// The overlay as straight RGBA, for the page: (width, height, pixels); smaller than `scale` where it would be larger than
/// `fit` (width, height) px.
pub fn picture(v: &View, set: &Settings, scale: f64, fit: (f64, f64)) -> Option<(i32, i32, Vec<u8>)> {
    let Plan { w, h, .. } = layout(v);
    if w <= 10.0 {
        return None;
    }
    let scale = scale.min(fit.0 / w).min(fit.1 / h);
    let mut p = base(v, set, scale)?;
    graph(&mut p, v, scale);
    let px = p.v.iter().flat_map(|c| {
        let a = c >> 24;
        let f = |sh: u32| if a == 0 { 0 } else { ((c >> sh & 0xff) * 255 / a).min(255) as u8 };
        [f(16), f(8), f(0), a as u8]
    });
    Some((p.w, p.h, px.collect()))
}

/// One bar of the graph, heights 0..1: the lime part, and an amber mark for a hitch (its height, counted from below).
#[derive(Default, Clone, Copy, PartialEq, Debug)]
struct Bar {
    lit: f64,
    hitch: Option<f64>,
}

/// Frame times: the scale follows the usual frame, so an even game draws a calm low line at any frame rate and a frame that
/// took twice as long stands out. Frames per second: the average fills the bar, a hitch shows how low it fell.
fn bars(graph: &[(f64, f64)], fps: bool) -> Vec<Bar> {
    let mut v: Vec<f64> = graph.iter().map(|m| if fps { m.1 } else { m.0 }).filter(|m| *m > 0.0).collect();
    if v.is_empty() {
        return vec![Bar::default(); graph.len()];
    }
    v.sort_by(f64::total_cmp);
    let usual = v[v.len() / 2];
    let best = 1000.0 / v[0];
    let bar = |&(worst, mean): &(f64, f64)| {
        if worst <= 0.0 {
            return Bar::default();
        }
        let hitch = is_hitch(worst, usual);
        if fps {
            let h = |ms: f64| (1000.0 / ms / best).min(1.0) * 0.92;
            Bar { lit: h(mean), hitch: hitch.then(|| h(worst)) }
        } else {
            let h = (worst / (usual * 3.0)).min(1.0);
            Bar { lit: if hitch { 0.0 } else { h }, hitch: hitch.then_some(h) }
        }
    };
    graph.iter().map(bar).collect()
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(Some(0)).collect()
}

/// Premultiplied BGRA.
#[derive(Clone)]
struct Pixels {
    v: Vec<u32>,
    w: i32,
    h: i32,
    /// how solid everything is that gets drawn from now on, 0-1
    ink: f64,
}

impl Pixels {
    fn over(&mut self, x: i32, y: i32, c: Rgb, a: f64) {
        let a = a * self.ink;
        if a <= 0.0 || x < 0 || y < 0 || x >= self.w || y >= self.h {
            return;
        }
        let p = &mut self.v[(y * self.w + x) as usize];
        let mix = |old: u32, new: f64| (new * a + (old & 0xff) as f64 * (1.0 - a)).round().min(255.0) as u32;
        *p = mix(*p >> 24, 255.0) << 24 | mix(*p >> 16, c.0 as f64) << 16 | mix(*p >> 8, c.1 as f64) << 8 | mix(*p, c.2 as f64);
    }

    fn rect(&mut self, x0: i32, y0: i32, x1: i32, y1: i32, c: Rgb, a: f64) {
        for y in y0..y1 {
            for x in x0..x1 {
                self.over(x, y, c, a);
            }
        }
    }

    /// Lays `top` over this, as solid as `ink` says.
    fn lay(&mut self, top: &Pixels) {
        for (p, t) in self.v.iter_mut().zip(&top.v).filter(|(_, t)| **t != 0) {
            let keep = 1.0 - (*t >> 24) as f64 / 255.0 * self.ink;
            let mix = |sh: u32| (((*t >> sh & 0xff) as f64 * self.ink + (*p >> sh & 0xff) as f64 * keep).round().min(255.0) as u32) << sh;
            *p = mix(24) | mix(16) | mix(8) | mix(0);
        }
    }

    /// The background; `flush` = where at the edge of the screen it sits: only the corners inside the picture are round then.
    fn back(&mut self, r: f64, flush: Option<Corner>, c: Rgb, a: f64) {
        let (w, h) = (self.w as f64, self.h as f64);
        for y in 0..self.h {
            for x in 0..self.w {
                let (left, top) = (x < self.w / 2, y < self.h / 2);
                let square = match flush {
                    None => false,
                    Some(Corner::Tc) => top,
                    Some(Corner::Bc) => !top,
                    Some(Corner::Tl) => left || top,
                    Some(Corner::Tr) => !left || top,
                    Some(Corner::Bl) => left || !top,
                    Some(Corner::Br) => !left || !top,
                };
                if square {
                    self.over(x, y, c, a);
                    continue;
                }
                let qx = ((x as f64 + 0.5 - w / 2.0).abs() - (w / 2.0 - r)).max(0.0);
                let qy = ((y as f64 + 0.5 - h / 2.0).abs() - (h / 2.0 - r)).max(0.0);
                self.over(x, y, c, a * (0.5 - ((qx * qx + qy * qy).sqrt() - r)).clamp(0.0, 1.0));
            }
        }
    }
}

/// A 32-bit bitmap GDI can draw into.
struct Dib {
    dc: HDC,
    bmp: HBITMAP,
    old: HGDIOBJ,
    px: *mut u32,
    w: i32,
    h: i32,
}

impl Dib {
    fn new(w: i32, h: i32) -> Option<Dib> {
        unsafe {
            let mut bi: BITMAPINFO = std::mem::zeroed();
            bi.bmiHeader = BITMAPINFOHEADER { biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32, biWidth: w, biHeight: -h, biPlanes: 1, biBitCount: 32, ..std::mem::zeroed() };
            let dc = CreateCompatibleDC(std::ptr::null_mut());
            let mut bits = std::ptr::null_mut();
            let bmp = CreateDIBSection(dc, &bi, DIB_RGB_COLORS, &mut bits, std::ptr::null_mut(), 0);
            if bmp.is_null() || bits.is_null() {
                DeleteDC(dc);
                return None;
            }
            Some(Dib { dc, bmp, old: SelectObject(dc, bmp), px: bits as *mut u32, w, h })
        }
    }

    fn slice(&mut self) -> &mut [u32] {
        unsafe { std::slice::from_raw_parts_mut(self.px, (self.w * self.h) as usize) }
    }
}

impl Drop for Dib {
    fn drop(&mut self) {
        unsafe {
            SelectObject(self.dc, self.old);
            DeleteObject(self.bmp);
            DeleteDC(self.dc);
        }
    }
}

/// The finished picture. `s` = px per logical px.
#[cfg(test)]
fn paint(v: &View, set: &Settings, s: f64) -> Option<Pixels> {
    let mut p = base(v, set, s)?;
    graph(&mut p, v, s);
    Some(p)
}

/// A line's readings as heights 0..1 with their colour, oldest first. Loads and memory count up to all there is,
/// temperatures from 30 to 95 degrees, power up to its limit where that is known, the rest up to the highest seen.
fn history(l: &Line, hist: &[Hardware]) -> Vec<(f64, Rgb)> {
    let of = |h: &Hardware| match l.kind {
        Kind::Ram | Kind::Vram => memory(l.kind, h).0,
        _ => reading(l.kind, l.of, h),
    };
    let most = hist.iter().filter_map(of).fold(0.0, f32::max);
    let top = match l.kind {
        Kind::Ram | Kind::Vram => hist.iter().rev().find_map(|h| memory(l.kind, h).1).unwrap_or(most),
        _ => match l.of {
            Field::Load => 100.0,
            Field::Power => hist.iter().rev().find_map(|h| Some(of(h)? / reading(l.kind, Field::Pct, h).filter(|p| *p >= 5.0)? * 100.0)).unwrap_or(most),
            _ => most,
        },
    };
    let bar = |x: f32| {
        if l.of == Field::Temp && matches!(l.kind, Kind::Gpu | Kind::Cpu) {
            let c = heat(x);
            return ((x - 30.0) / 65.0, if c == TEXT { colour(l.kind) } else { c });
        }
        (if top > 0.0 { x / top } else { 0.0 }, colour(l.kind))
    };
    hist.iter().map(|h| of(h).map_or((0.0, MUTED), bar)).map(|(h, c)| (h.clamp(0.0, 1.0) as f64, c)).collect()
}

/// A graph: a plain line through the middle of its steps, with a light shade under it. None = not measured.
fn line(p: &mut Pixels, g: &Strip, s: f64, dots: &[Option<(f64, Rgb)>]) {
    let (bottom, thick) = ((g.y + g.h) * s, (1.4 * s).max(1.2));
    let at = |i: usize| (g.x + i as f64 * BAR + (BAR - 1.0) / 2.0) * s;
    // the whole line stays inside the strip
    let y = |h: f64| bottom - thick / 2.0 - h * (g.h * s - thick);
    let base = bottom.round() as i32;
    p.rect((g.x * s).round() as i32, base - 1, ((g.x + g.n as f64 * BAR - 1.0) * s).round() as i32, base, TEXT, 0.16);
    for (i, two) in dots.windows(2).enumerate() {
        let (Some(a), Some(b)) = (two[0], two[1]) else { continue };
        let (xa, xb, ya, yb) = (at(i), at(i + 1), y(a.0), y(b.0));
        // the way up to a hitch and down again has its colour
        let c = if a.1 == WARN { WARN } else { b.1 };
        let on = |x: f64| ya + (yb - ya) * ((x - xa) / (xb - xa)).clamp(0.0, 1.0);
        for x in xa.round() as i32..xb.round() as i32 {
            let (l, r) = (on(x as f64), on(x as f64 + 1.0));
            let (top, low) = (l.min(r) - thick / 2.0, l.max(r) + thick / 2.0);
            for row in top.floor() as i32..low.ceil() as i32 {
                p.over(x, row, c, (low.min(row as f64 + 1.0) - top.max(row as f64)).clamp(0.0, 1.0));
            }
            p.rect(x, low.ceil() as i32, x + 1, base, c, 0.14);
        }
    }
}

/// The graphs; nothing else is drawn where they stand.
fn graph(p: &mut Pixels, v: &View, s: f64) {
    for g in layout(v).graphs {
        let l = &v.lines[g.line];
        let dots: Vec<_> = if l.kind == Kind::Frames {
            let dot = |b: &Bar| b.hitch.map(|h| (h, WARN)).or((b.lit > 0.0).then_some((b.lit, ACC)));
            v.frames.get(g.line).map(|f| bars(f, l.fps)).unwrap_or_default().iter().take(g.n).map(dot).collect()
        } else {
            let all = history(l, &v.hist[v.hist.len().saturating_sub(g.n)..]);
            // what is not measured yet stays empty
            (0..g.n).map(|i| (i + all.len()).checked_sub(g.n).map(|k| all[k])).collect()
        };
        line(p, &g, s, &dots);
    }
}

/// The card and its texts: these change twice a second, the graph ten times (drawn onto it, as solid as they are).
fn base(v: &View, set: &Settings, s: f64) -> Option<Pixels> {
    let Plan { w: lw, h: lh, texts, seps, meters, cores, .. } = layout(v);
    let px = |x: f64| (x * s).round() as i32;
    let (w, h) = (px(lw), px(lh));
    let mut p = Pixels { v: vec![0; (w * h) as usize], w, h, ink: 1.0 };
    // numbers and bars are drawn on a sheet of their own: see-through letters must not show their own dark edge
    let mut card = p.clone();
    let solid = set.opacity as f64 / 100.0;
    card.back(9.0 * s, (v.shape == Shape::Bar).then_some(set.corner), BG, solid);
    for x in seps {
        p.rect(px(x), px(6.0), px(x) + px(1.0).max(1), px(lh - 6.0), TEXT, 0.18);
    }
    for m in &meters {
        let (seg, gap) = (px(4.0).max(1), px(2.0).max(1));
        let n = ((px(m.x1) - px(m.x0) + gap) / (seg + gap)).max(1);
        let (y0, y1) = (px(m.y - 3.0), px(m.y + 3.0));
        // half a segment counts: 3 % is not nothing, 97 % is not full
        let lit = |v: f64| if v <= 0.005 { 0 } else { ((v * n as f64).round() as i32).clamp(1, n) };
        for i in 0..n {
            let x = px(m.x0) + i * (seg + gap);
            // the empty part needs something to stand on when there is no card behind it
            p.rect(x, y0, x + seg, y1, (0, 0, 0), 0.35 * (1.0 - solid));
            let a = if i < lit(m.value) { 0.5 + 0.5 * (i + 1) as f64 / lit(m.value) as f64 } else if i < lit(m.peak) { 0.32 } else { 0.12 };
            p.rect(x, y0, x + seg, y1, if a > 0.2 { m.c } else { TEXT }, a);
        }
    }
    for (x0, x1, top, tall) in cores {
        let all = columns_of(&v.hw.cores);
        // as wide as there is room, but a few cores must not become a wall of blocks
        let step = ((x1 - x0) / all.len() as f64).min(12.0);
        let gap = px(if step > 5.0 { 2.0 } else { 1.0 }).max(1);
        for (i, l) in all.iter().enumerate() {
            let x = px(x0 + i as f64 * step);
            let bar = (px(x0 + (i + 1) as f64 * step) - x - gap).max(1);
            let (y0, y1) = (px(top), px(top + tall));
            let y = y1 - (((y1 - y0) as f32 * l / 100.0).round() as i32).clamp(1, y1 - y0);
            p.rect(x, y0, x + bar, y1, (0, 0, 0), 0.35 * (1.0 - solid));
            p.rect(x, y0, x + bar, y, TEXT, 0.10);
            p.rect(x, y, x + bar, y1, core_colour(*l), 0.55 + 0.45 * *l as f64 / 100.0);
        }
    }
    // The letters: drawn white on black four times as large, then averaged down. That gives smooth, evenly spaced shapes where
    // GDI alone bends every letter to the pixel grid.
    // Large letters need less of it, and four times a large overlay is a lot of memory.
    let fine = if s > 2.2 { 2 } else { 4 };
    let mut mask = Dib::new(w * fine, h * fine)?;
    unsafe {
        mask.slice().fill(0);
        SetBkMode(mask.dc, TRANSPARENT as i32);
        SetTextColor(mask.dc, 0xff_ffff);
        let big = |x: f64| (x * s * fine as f64).round() as i32;
        for t in &texts {
            let f = CreateFontW(-big(t.size), 0, 0, 0, if t.bold { 600 } else { 400 }, 0, 0, 0, 1, 0, 0, ANTIALIASED_QUALITY as u32, 0, wide(font()).as_ptr());
            let old = SelectObject(mask.dc, f);
            let mut r = RECT { left: if t.right { 0 } else { big(t.x) }, right: if t.right { big(t.x) } else { w * fine }, top: big(t.y), bottom: big(t.y + t.h) };
            DrawTextW(mask.dc, wide(&t.s).as_ptr(), -1, &mut r, (if t.right { DT_RIGHT } else { DT_LEFT }) | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX | DT_NOCLIP);
            SelectObject(mask.dc, old);
            DeleteObject(f);
        }
        GdiFlush();
    }
    let m = mask.slice();
    let cover = |x: i32, y: i32| {
        let mut sum = 0;
        for yy in y * fine..(y + 1) * fine {
            for xx in x * fine..(x + 1) * fine {
                sum += m[(yy * w * fine + xx) as usize] & 0xff;
            }
        }
        // a little fuller than the plain average, which makes light text on dark look thin
        (sum as f64 / (255 * fine * fine) as f64).powf(0.8)
    };
    // a dark edge keeps the numbers readable over snow; the darker the card, the less of it is needed
    let edge = 0.8 * (1.0 - solid);
    let off = px(1.0).max(1);
    for t in &texts {
        let (x0, x1) = t.span();
        // a letter is a whole number of px wide, so a long word ends up to a few px further than calculated
        let more = 1.0 + (x1 - x0) * 0.02;
        let (x0, x1) = (((x0 - more) * s).floor().max(0.0) as i32, (((x1 + more) * s).ceil() as i32).min(w));
        let cov: Vec<(i32, i32, f64)> = (px(t.y).max(0)..px(t.y + t.h).min(h)).flat_map(|y| (x0..x1).map(move |x| (x, y))).map(|(x, y)| (x, y, cover(x, y))).filter(|c| c.2 > 0.01).collect();
        if edge > 0.0 {
            for (dx, dy) in [(off, off), (-off, 0), (0, -off), (off, 0), (0, off)] {
                cov.iter().for_each(|(x, y, a)| p.over(x + dx, y + dy, (0, 0, 0), a * edge * 0.6));
            }
        }
        cov.iter().for_each(|(x, y, a)| p.over(*x, *y, t.c, *a));
    }
    card.ink = set.text as f64 / 100.0;
    card.lay(&p);
    Some(card)
}

/// Cascadia Mono comes with Windows 11; Consolas is always there.
fn font() -> &'static str {
    static F: std::sync::OnceLock<&'static str> = std::sync::OnceLock::new();
    F.get_or_init(|| {
        let dir = std::env::var_os("SystemRoot").map(std::path::PathBuf::from).unwrap_or_else(|| "C:/Windows".into()).join("Fonts");
        if ["CascadiaMono.ttf", "CascadiaCode.ttf"].iter().any(|f| dir.join(f).is_file()) { "Cascadia Mono" } else { "Consolas" }
    })
}

/// The window lives on the overlay's thread; Windows wants its messages taken even though it needs none.
pub fn pump() {
    unsafe {
        let mut m: MSG = std::mem::zeroed();
        while PeekMessageW(&mut m, std::ptr::null_mut(), 0, 0, PM_REMOVE) != 0 {
            DispatchMessageW(&m);
        }
    }
}

/// One step of the fade (a step every `HOVER` ms).
const FADE: u8 = 85;
pub const HOVER: u64 = 40;

fn inside(p: POINT, at: POINT, w: i32, h: i32) -> bool {
    (at.x..at.x + w).contains(&p.x) && (at.y..at.y + h).contains(&p.y)
}

pub struct Card {
    hwnd: HWND,
    /// what the window was last told about recordings
    in_clips: Option<bool>,
    dib: Option<Dib>,
    /// the last card without its graph, and what it was drawn from
    base: Option<(String, Pixels)>,
    raised: std::time::Instant,
    /// where the window is
    at: POINT,
    /// 255 = there, 0 = out of the way of the mouse pointer
    seen: u8,
}

impl Card {
    pub fn new() -> Card {
        unsafe {
            let class = wide("BufferFps");
            let mut wc: WNDCLASSW = std::mem::zeroed();
            wc.lpfnWndProc = Some(DefWindowProcW);
            wc.hInstance = GetModuleHandleW(std::ptr::null());
            wc.lpszClassName = class.as_ptr();
            RegisterClassW(&wc);
        }
        Card { hwnd: std::ptr::null_mut(), in_clips: None, dib: None, base: None, raised: std::time::Instant::now(), at: POINT { x: 0, y: 0 }, seen: 255 }
    }

    pub fn hide(&mut self) {
        if !self.hwnd.is_null() {
            unsafe { DestroyWindow(self.hwnd) };
            self.hwnd = std::ptr::null_mut();
            self.in_clips = None;
            self.dib = None;
            self.seen = 255;
        }
    }

    /// Gets out of the way while the mouse pointer is over it, so what is under it can be read and clicked. A game that hides
    /// the pointer does not count: there it is only a leftover in the middle of the screen. Called every few ms; fades.
    pub fn hover(&mut self) {
        let Some(d) = self.dib.as_ref().filter(|_| !self.hwnd.is_null()) else { return };
        let mut c: CURSORINFO = unsafe { std::mem::zeroed() };
        c.cbSize = std::mem::size_of::<CURSORINFO>() as u32;
        let over = unsafe { GetCursorInfo(&mut c) } != 0 && c.flags & CURSOR_SHOWING != 0 && inside(c.ptScreenPos, self.at, d.w, d.h);
        let seen = if over { self.seen.saturating_sub(FADE) } else { self.seen.saturating_add(FADE) };
        if seen != self.seen {
            self.seen = seen;
            self.put();
        }
    }

    /// The picture as it is, at its place.
    fn put(&self) -> bool {
        let Some(d) = &self.dib else { return false };
        let blend = BLENDFUNCTION { BlendOp: AC_SRC_OVER as u8, BlendFlags: 0, SourceConstantAlpha: self.seen, AlphaFormat: AC_SRC_ALPHA as u8 };
        unsafe { UpdateLayeredWindow(self.hwnd, std::ptr::null_mut(), &self.at, &SIZE { cx: d.w, cy: d.h }, d.dc, &POINT { x: 0, y: 0 }, 0, &blend, ULW_ALPHA) != 0 }
    }

    /// Draws `v` into the corner of the window in front, or of the main screen (`desktop`).
    pub fn show(&mut self, v: &View, set: &Settings, desktop: bool) {
        unsafe {
            let game = GetForegroundWindow();
            let mut r: RECT = std::mem::zeroed();
            let mut at = POINT { x: 0, y: 0 };
            let mut screen = MonitorFromWindow(game, MONITOR_DEFAULTTONEAREST);
            if desktop {
                // the main screen without the taskbar, always: following every window would make it jump about
                screen = MonitorFromPoint(at, MONITOR_DEFAULTTOPRIMARY);
                let mut m: MONITORINFO = std::mem::zeroed();
                m.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
                if GetMonitorInfoW(screen, &mut m) == 0 {
                    return;
                }
                at = POINT { x: m.rcWork.left, y: m.rcWork.top };
                r = RECT { left: 0, top: 0, right: m.rcWork.right - at.x, bottom: m.rcWork.bottom - at.y };
            } else if game.is_null() || GetClientRect(game, &mut r) == 0 || ClientToScreen(game, &mut at) == 0 || r.right < 200 || r.bottom < 120 {
                return;
            }
            let (mut dx, mut dy) = (96u32, 96u32);
            windows_sys::Win32::UI::HiDpi::GetDpiForMonitor(screen, 0, &mut dx, &mut dy);
            // what is larger than a small window gets smaller instead of being cut off
            let plan = layout(v);
            let s = (dx.max(96) as f64 / 96.0 * set.size as f64 / 100.0).min(r.right as f64 / plan.w).min(r.bottom as f64 / (plan.h + 24.0));
            let key = format!("{:?}", ((&v.lines, v.shape, &v.hw, v.limit, v.hot, &v.rec, v.peak), (v.fps, v.low, v.low01, v.ms, v.stutters, v.pace), set.corner, set.opacity, set.text, s));
            if self.base.as_ref().is_none_or(|b| b.0 != key) {
                self.base = base(v, set, s).map(|p| (key, p));
            }
            let Some((_, mut p)) = self.base.clone() else { return };
            graph(&mut p, v, s);
            let gap = if v.shape == Shape::Bar { 0 } else { (12.0 * s).round() as i32 };
            let (x0, x1) = (at.x + gap, at.x + r.right - p.w - gap);
            let xc = at.x + (r.right - p.w) / 2;
            let (y0, y1) = (at.y + gap, at.y + r.bottom - p.h - gap);
            let pos = match set.corner {
                Corner::Tl => POINT { x: x0, y: y0 },
                Corner::Tc => POINT { x: xc, y: y0 },
                Corner::Bc => POINT { x: xc, y: y1 },
                Corner::Tr => POINT { x: x1, y: y0 },
                Corner::Bl => POINT { x: x0, y: y1 },
                Corner::Br => POINT { x: x1, y: y1 },
            };
            if self.hwnd.is_null() {
                self.hwnd = CreateWindowExW(
                    WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_LAYERED | WS_EX_TRANSPARENT,
                    wide("BufferFps").as_ptr(), wide("Buffer FPS").as_ptr(), WS_POPUP, pos.x, pos.y, p.w, p.h,
                    std::ptr::null_mut(), std::ptr::null_mut(), GetModuleHandleW(std::ptr::null()), std::ptr::null(),
                );
                if self.hwnd.is_null() {
                    return;
                }
            }
            // before the first picture, so not even one frame of it gets into a clip
            if self.in_clips != Some(set.in_clips) {
                if SetWindowDisplayAffinity(self.hwnd, if set.in_clips { WDA_NONE } else { WDA_EXCLUDEFROMCAPTURE }) == 0 {
                    crate::session::log("fps: this Windows cannot keep the overlay out of recordings");
                }
                self.in_clips = Some(set.in_clips);
            }
            if self.dib.as_ref().is_none_or(|d| (d.w, d.h) != (p.w, p.h)) {
                self.dib = Dib::new(p.w, p.h);
            }
            let Some(d) = &mut self.dib else { return };
            d.slice().copy_from_slice(&p.v);
            self.at = pos;
            self.put();
            if IsWindowVisible(self.hwnd) == 0 {
                ShowWindow(self.hwnd, SW_SHOWNOACTIVATE);
            }
            // some games put themselves on top again now and then
            if self.raised.elapsed().as_millis() > 1000 {
                self.raised = std::time::Instant::now();
                SetWindowPos(self.hwnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE);
            }
        }
    }
}

impl Drop for Card {
    fn drop(&mut self) {
        self.hide();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ml_fps::model::own_presets;

    fn own(i: usize, shape: Shape) -> View {
        full(&Preset { shape, ..own_presets()[i].clone() })
    }

    /// The largest numbers there are.
    fn full(p: &Preset) -> View {
        let hw = Hardware { cores: vec![50.0; 16], cpu_power: Some(105.0), cpu_power_pct: Some(100.0), gpu_power: Some(349.0), gpu_power_pct: Some(100.0), cpu: Some(100.0), cpu_temp: Some(91.0), gpu: Some(97.0), gpu_temp: Some(66.0), vram: Some(16.1), vram_total: Some(24.0), ram: Some(24.2), ram_total: Some(63.9), cpu_peak: Some(100.0), cpu_clock: Some(4.5), gpu_clock: Some(1.9), gpu_hot: Some(true), cpu_hot: Some(true) };
        View { hot: Some((true, true)), rec: Some(("REC 1:02:33".into(), Tone::Bad)), hw, fps: Some(1144.0), low: Some(1112.0), low01: Some(1012.0), ms: Some(16.9), stutters: Some(120), pace: Some(12.4), ..sample(p) }
    }

    /// Nothing outside the box, no two things on top of each other.
    fn tidy(v: &View) {
        let p = layout(v);
        let mut all: Vec<(f64, f64, f64, f64, String)> = p.texts.iter().map(|t| {
            let mid = t.y + t.h / 2.0;
            (t.span().0, t.span().1, mid - t.size * 0.35, mid + t.size * 0.35, t.s.clone())
        }).collect();
        all.extend(p.cores.iter().map(|c| (c.0, c.1, c.2, c.2 + c.3, "cores".into())));
        all.extend(p.meters.iter().map(|m| (m.x0, m.x1, m.y - 3.0, m.y + 3.0, "meter".into())));
        all.extend(p.graphs.iter().map(|g| (g.x, g.x + g.n as f64 * BAR - 1.0, g.y, g.y + g.h, "graph".into())));
        for (i, a) in all.iter().enumerate() {
            assert!(a.0 >= 4.0 && a.1 <= p.w - 4.0 && a.2 >= 3.0 && a.3 <= p.h - 3.0, "{a:?} in {}x{} {:?}", p.w, p.h, v.lines);
            for b in &all[i + 1..] {
                assert!(a.1 <= b.0 + 0.6 || b.1 <= a.0 + 0.6 || a.3 <= b.2 || b.3 <= a.2, "{a:?} over {b:?} {:?} {:?}", v.shape, v.lines);
            }
        }
    }

    #[test]
    fn each_of_our_presets_shows_what_the_one_before_did_and_more() {
        for shape in [Shape::Bar, Shape::Card] {
            let mut last = 0.0;
            for i in 0..4 {
                let v = own(i, shape);
                let p = layout(&v);
                assert!(p.w * p.h > last && p.w <= if shape == Shape::Bar { 1860.0 } else { 330.0 }, "{shape:?} {i}: {} wide", p.w);
                tidy(&v);
                last = p.w * p.h;
            }
        }
    }

    #[test]
    fn the_box_keeps_its_size_while_the_numbers_move() {
        for shape in [Shape::Bar, Shape::Card] {
            let (mut a, mut b) = (own(3, shape), own(3, shape));
            (a.fps, a.low, a.ms, a.hw.gpu, a.hw.gpu_temp, a.hw.vram) = (Some(60.0), Some(9.0), Some(6.9), Some(5.0), Some(41.0), Some(2.5));
            (b.fps, b.low, b.ms, b.hw.gpu, b.hw.gpu_temp, b.hw.vram) = (Some(240.0), Some(144.0), Some(16.7), Some(97.0), Some(88.0), Some(16.1));
            let (a, b) = (layout(&a), layout(&b));
            assert_eq!((a.w, a.h), (b.w, b.h));
        }
    }

    #[test]
    fn missing_sensors_leave_gaps_not_zeros() {
        for shape in [Shape::Bar, Shape::Card] {
            let v = View { shape, ..View::of(&own_presets()[3]) };
            let t = layout(&v).texts;
            assert!(!t.iter().any(|t| t.s.starts_with('0')) && t.iter().any(|t| t.s == "–"));
            assert!(shape == Shape::Card || !t.iter().any(|t| ["GPU", "CPU", "RAM"].contains(&t.s.as_str())));
        }
    }

    #[test]
    fn a_processor_with_many_cores_still_fits() {
        assert_eq!(columns_of(&[10.0; 16]).len(), 16);
        let mut many = vec![5.0; 64];
        many[40] = 99.0;
        let c = columns_of(&many);
        assert!(c.len() <= 24 && c.iter().filter(|l| **l == 99.0).count() == 1);
        assert!(columns_of(&[]).is_empty());
    }

    #[test]
    fn a_hitch_is_marked_and_an_even_game_is_calm() {
        let mut graph: Vec<(f64, f64)> = (0..70).map(|i| 6.9 + (i as f64 * 0.9).sin()).map(|m| (m, m)).collect();
        graph[60] = (31.0, 9.0);
        for fps in [false, true] {
            assert_eq!(bars(&graph, fps).iter().filter(|b| b.hitch.is_some()).count(), 1);
            assert!(bars(&[(16.7, 16.7); 20], fps).iter().all(|b| b.hitch.is_none()));
            assert!(bars(&[(0.0, 0.0); 5], fps).iter().all(|b| *b == Bar::default()));
        }
        assert!((bars(&[(16.7, 16.7); 20], false)[0].lit - 1.0 / 3.0).abs() < 0.01);
        let b = bars(&graph, true)[60];
        assert!(b.hitch.unwrap() < b.lit, "the fall is drawn inside the average");
    }

    #[test]
    fn hardware_graphs_have_a_scale_that_means_something() {
        let h = |t: f32, w: f32| Hardware { gpu: Some(50.0), gpu_temp: Some(t), gpu_power: Some(w), gpu_power_pct: Some(w / 3.0), ram: Some(8.0), ram_total: Some(32.0), ..Hardware::default() };
        let hist = [h(40.0, 60.0), h(90.0, 150.0)];
        let of = |kind, of| history(&Line { of, ..Line::new(kind, Draw::Graph, &[]) }, &hist);
        assert_eq!(of(Kind::Gpu, Field::Load)[0], (0.5, GPU));
        assert!((of(Kind::Gpu, Field::Power)[1].0 - 0.5).abs() < 0.001, "half of the 300 W it may draw");
        assert_eq!((of(Kind::Gpu, Field::Temp)[0].1, of(Kind::Gpu, Field::Temp)[1].1), (GPU, BAD));
        assert_eq!(of(Kind::Ram, Field::Load)[1].0, 0.25);
        assert_eq!(of(Kind::Cpu, Field::Load)[1].0, 0.0, "not reported");
    }

    /// Whatever the numbers are, the line stays inside its strip, and what was not measured leaves a gap.
    #[test]
    fn a_line_graph_stays_in_its_place() {
        for s in [0.85, 1.0, 1.35, 2.5] {
            let g = Strip { line: 0, x: 10.0, y: 8.0, h: 16.0, n: 40 };
            let mut p = Pixels { v: vec![0; 400 * 100], w: 400, h: 100, ink: 1.0 };
            let dots: Vec<_> = (0..40).map(|i| (!(20..24).contains(&i)).then_some(([0.0, 1.0, 0.3][i % 3], ACC))).collect();
            line(&mut p, &g, s, &dots);
            let (x0, x1, y0, y1) = ((10.0 * s).round() as i32, (129.0 * s).round() as i32, (8.0 * s).floor() as i32, (24.0 * s).ceil() as i32);
            let lit = |x: i32, y: i32| p.v[(y * 400 + x) as usize] != 0;
            assert!((0..100).all(|y| (0..400).all(|x| !lit(x, y) || ((x0..x1).contains(&x) && (y0..y1).contains(&y)))), "outside at {s}");
            assert!(lit((40.0 * s) as i32, (16.0 * s) as i32) || lit((41.5 * s) as i32, (16.0 * s) as i32));
            assert!(!lit(((10.0 + 21.5 * BAR) * s) as i32, (16.0 * s) as i32), "a gap where nothing was measured");
        }
    }

    /// What one round costs: `cargo test --release -p ml-recorder fps_cost -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn fps_cost() {
        let (v, set) = (own(3, Shape::Card), Settings::default());
        let t = std::time::Instant::now();
        (0..100).for_each(|_| drop(base(&v, &set, 1.0)));
        println!("card + text {:.2} ms", t.elapsed().as_secs_f64() * 10.0);
        let mut p = base(&v, &set, 1.0).unwrap();
        let t = std::time::Instant::now();
        (0..1000).for_each(|_| graph(&mut p, &v, 1.0));
        println!("graph {:.3} ms", t.elapsed().as_secs_f64());
        let t = std::time::Instant::now();
        (0..10).for_each(|_| drop(base(&v, &set, 4.5)));
        println!("largest on a 150 % screen {:.2} ms", t.elapsed().as_secs_f64() * 100.0);
    }

    /// With a real window for a moment, brought to the mouse pointer: `cargo test -p ml-recorder fps_hover -- --ignored`.
    #[test]
    #[ignore]
    fn fps_hover() {
        let mut c = Card::new();
        c.show(&own(1, Shape::Card), &Settings { corner: Corner::Br, ..Settings::default() }, true);
        let mut p = POINT { x: 0, y: 0 };
        assert!(unsafe { GetCursorPos(&mut p) } != 0);
        c.at = POINT { x: p.x - 40, y: p.y - 15 };
        assert!(c.put());
        (0..3).for_each(|_| c.hover());
        assert_eq!(c.seen, 0, "out of the way");
        assert!(c.put(), "Windows takes an invisible picture");
        c.at = POINT { x: p.x + 500, y: p.y + 500 };
        (0..3).for_each(|_| c.hover());
        assert_eq!(c.seen, 255, "back again");
    }

    #[test]
    fn the_peak_only_goes_up_and_ignores_what_is_not_reported() {
        let h = |t: Option<f32>, w: f32| Hardware { gpu_temp: t, gpu_power: Some(w), ..Hardware::default() };
        let mut p = Peak::default();
        [h(None, 100.0), h(Some(70.0), 300.0), h(Some(60.0), 50.0), h(None, 10.0)].iter().for_each(|x| p.see(x));
        assert_eq!(p, Peak { gpu_temp: Some(70.0), gpu_power: Some(300.0), ..Peak::default() });
    }

    const KINDS: [Kind; 13] = [Kind::Fps, Kind::Frames, Kind::Gpu, Kind::Cpu, Kind::Cores, Kind::Ram, Kind::Vram, Kind::Limit, Kind::Stutters, Kind::Pace, Kind::Eff, Kind::Throttle, Kind::Rec];

    /// Whatever somebody puts together: every choice of numbers in one line, then many whole presets of any lines in any order.
    #[test]
    fn any_preset_makes_a_tidy_overlay() {
        let check = |lines: Vec<Line>| {
            for shape in [Shape::Card, Shape::Bar] {
                let set = Settings { active: 1, presets: vec![Preset { shape, lines: lines.clone(), ..Preset::default() }], ..Settings::default() }.sane();
                let p = set.shown().unwrap();
                tidy(&full(p));
                tidy(&sample(p));
            }
        };
        let pick = |kind: Kind, bits: u32| -> Vec<Field> { kind.fields().iter().enumerate().filter(|(i, _)| bits >> i & 1 == 1).map(|f| *f.1).collect() };
        let draws = [Draw::None, Draw::Meter, Draw::Graph];
        for kind in KINDS {
            for bits in 0..1 << kind.fields().len() {
                for draw in draws {
                    let l = Line::new(kind, draw, &pick(kind, bits));
                    check(vec![Line { rate: false, ..l.clone() }]);
                    check(vec![l]);
                }
            }
        }
        // the same "random" presets every time
        let mut seed = 7u32;
        let mut dice = |n: u32| {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            (seed >> 12) % n
        };
        for _ in 0..4000 {
            let lines = (0..1 + dice(9)).map(|_| {
                let kind = KINDS[dice(13) as usize];
                let of = [Field::Load, Field::Temp, Field::Clock, Field::Power][dice(4) as usize];
                Line { of, rate: dice(3) > 0, ..Line::new(kind, draws[dice(3) as usize], &pick(kind, dice(128))) }
            });
            check(lines.collect());
        }
    }

    #[test]
    fn the_single_value_has_even_margins() {
        for (fps, shape) in [(60.0, Shape::Card), (144.0, Shape::Card), (1144.0, Shape::Card), (60.0, Shape::Bar), (144.0, Shape::Bar)] {
            let v = View { fps: Some(fps), shape, ..View::of(&own_presets()[0]) };
            // no background: what is left is the letters with their shadow
            let p = paint(&v, &Settings { opacity: 0, ..Settings::default() }, 1.0).unwrap();
            let strong = |x: i32, y: i32| (p.v[(y * p.w + x) as usize] >> 8 & 0xff) > 90;
            let cols: Vec<i32> = (0..p.w).filter(|x| (0..p.h).any(|y| strong(*x, y))).collect();
            let rows: Vec<i32> = (0..p.h).filter(|y| (0..p.w).any(|x| strong(x, *y))).collect();
            let (l, r) = (cols[0], p.w - 1 - cols[cols.len() - 1]);
            let (t, b) = (rows[0], p.h - 1 - rows[rows.len() - 1]);
            assert!((l - r).abs() <= 2 && (t - b).abs() <= 2, "{shape:?} {fps}: {l} {r} {t} {b}");
        }
    }

    #[test]
    fn see_through_text_is_even_and_leaves_the_background_alone() {
        let v = View { shape: Shape::Card, ..own(3, Shape::Card) };
        let of = |text: u8, opacity: u8| paint(&v, &Settings { text, opacity, ..Settings::default() }, 1.0).unwrap();
        let (all, half, none) = (of(100, 0), of(50, 0), of(100, 70));
        for (a, b) in all.v.iter().zip(&half.v) {
            assert!((*b >> 24) as f64 <= (*a >> 24) as f64 * 0.75 + 2.0, "{a:x} {b:x}");
        }
        let faint = of(10, 70);
        // an empty spot between the lines
        assert_eq!(faint.v[(4 * faint.w + faint.w / 2) as usize], none.v[(4 * none.w + none.w / 2) as usize]);
        assert!(faint.v.iter().zip(&none.v).any(|(a, b)| a != b));
    }

    fn save(p: &Pixels, name: &str) {
        let mut out = format!("P6 {} {} 255\n", p.w, p.h).into_bytes();
        for v in &p.v {
            // over a light grey "game"
            let a = 1.0 - (v >> 24) as f64 / 255.0;
            out.extend([16, 8, 0].map(|sh| ((v >> sh & 0xff) as f64 + 150.0 * a) as u8));
        }
        std::fs::write(std::env::temp_dir().join(format!("{name}.ppm")), out).unwrap();
    }

    /// PCs unlike the one this was made on: few and very many cores, no sensors at all, only some, a lot of memory.
    fn other_pcs() -> Vec<(String, View)> {
        let p = own_presets()[3].clone();
        let mut all: Vec<(String, View)> = [2usize, 4, 6, 12, 16, 24, 32, 64].iter().map(|n| {
            let mut v = sample(&p);
            v.hw.cores = (0..*n).map(|i| 12.0 + (i * 37 % 80) as f32).collect();
            v.hw.cores[n / 2] = 100.0;
            (format!("cores{n}"), v)
        }).collect();
        let mut bare = sample(&p);
        bare.hw = Hardware { ram: Some(7.4), ram_total: Some(15.8), ..Hardware::default() };
        bare.hot = None;
        all.push(("nosensors".into(), bare));
        // built-in graphics: a load and nothing else
        let mut laptop = sample(&p);
        laptop.hw = Hardware { gpu_temp: None, gpu_clock: None, gpu_power: None, gpu_power_pct: None, cpu_power_pct: None, vram: Some(0.4), vram_total: None, ..laptop.hw };
        laptop.hot = Some((false, true));
        all.push(("laptop".into(), laptop));
        let mut big = sample(&p);
        big.hw = Hardware { ram: Some(187.5), ram_total: Some(256.0), vram: Some(27.3), vram_total: Some(32.0), gpu_power: Some(575.0), cpu_power: Some(253.0), gpu_clock: Some(3.1), cpu_clock: Some(6.2), cpu_temp: Some(100.0), ..big.hw };
        big.hot = Some((true, true));
        all.push(("big".into(), big));
        all
    }

    #[test]
    fn other_pcs_fit_too() {
        for (name, v) in other_pcs() {
            for shape in [Shape::Card, Shape::Bar] {
                let v = View { shape, ..v.clone() };
                tidy(&v);
                let set = Settings::default();
                assert!(paint(&v, &set, 1.0).is_some(), "{name}");
            }
        }
    }

    /// Writes presets as pictures to look at: `cargo test -p ml-recorder fps_pictures -- --ignored` (into %TEMP%).
    #[test]
    #[ignore]
    fn fps_pictures() {
        use Field::*;
        let l = Line::new;
        let mut all: Vec<(String, Vec<Line>)> = own_presets().into_iter().enumerate().map(|(i, p)| (format!("own-{i}"), p.lines)).collect();
        let temp = |k: Kind, show: &[Field]| Line { of: Temp, ..l(k, Draw::Graph, show) };
        all.extend([
            ("graphs".into(), vec![l(Kind::Fps, Draw::None, &[Low, Low01, Ms]), l(Kind::Frames, Draw::None, &[]), l(Kind::Gpu, Draw::Graph, &[Load, Temp, Clock, Power, Pct]), temp(Kind::Cpu, &[Load, Core, Temp, Clock, Power, Pct]), l(Kind::Cores, Draw::None, &[]), l(Kind::Ram, Draw::Graph, &[Full, Used]), l(Kind::Vram, Draw::Graph, &[Full])]),
            ("nexus".into(), vec![l(Kind::Fps, Draw::None, &[Low, Low01]), Line { fps: true, secs: 30, ..l(Kind::Frames, Draw::None, &[]) }, l(Kind::Limit, Draw::None, &[]), l(Kind::Stutters, Draw::None, &[]), l(Kind::Pace, Draw::None, &[]), l(Kind::Eff, Draw::None, &[]), l(Kind::Throttle, Draw::None, &[]), l(Kind::Rec, Draw::None, &[])]),
            ("desk".into(), vec![l(Kind::Gpu, Draw::None, &[Load, Temp]), l(Kind::Cpu, Draw::None, &[Load, Core, Temp]), l(Kind::Ram, Draw::None, &[])]),
            ("norate".into(), vec![Line { rate: false, ..l(Kind::Fps, Draw::None, &[Low, Ms]) }, l(Kind::Ram, Draw::Meter, &[Full]), l(Kind::Vram, Draw::Meter, &[Full, Used, Total])]),
            ("onlylow".into(), vec![Line { rate: false, ..l(Kind::Fps, Draw::None, &[Low]) }, l(Kind::Gpu, Draw::None, &[Load, Pct])]),
            ("peaks".into(), vec![l(Kind::Fps, Draw::None, &[Low]), l(Kind::Gpu, Draw::Meter, &[Load, Temp, Power, Peak]), l(Kind::Cpu, Draw::Meter, &[Load, Temp, Power, Peak])]),
            ("small".into(), vec![l(Kind::Limit, Draw::None, &[]), temp(Kind::Gpu, &[])]),
        ]);
        for (n, lines) in all {
            for shape in [Shape::Card, Shape::Bar] {
                let set = Settings { active: 1, presets: vec![Preset { shape, lines: lines.clone(), ..Preset::default() }], ..Settings::default() }.sane();
                save(&paint(&sample(set.shown().unwrap()), &set, 1.0).unwrap(), &format!("fps-{shape:?}-{n}"));
            }
        }
        for (n, v) in other_pcs() {
            save(&paint(&v, &Settings::default(), 1.0).unwrap(), &format!("fps-Card-pc-{n}"));
        }
    }
}
