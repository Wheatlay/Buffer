//! `fps.json`: the presets, what each shows line by line, and how the overlay looks.

use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Debug, Default)]
#[serde(rename_all = "lowercase")]
pub enum Corner {
    #[default]
    Tl,
    /// top, in the middle
    Tc,
    Tr,
    Bl,
    Bc,
    Br,
}

/// Percent of the normal size; up to 0.6.0 it was one of three letters.
fn size<'de, D: serde::Deserializer<'de>>(d: D) -> Result<u16, D::Error> {
    let v = serde_json::Value::deserialize(d)?;
    Ok(match v.as_str() {
        Some("s") => 85,
        Some("l") => 135,
        _ => v.as_f64().map_or(100, |n| n.round() as u16),
    })
}

/// A block with a row for each part, or one slim line along the edge of the screen.
#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Debug, Default)]
#[serde(rename_all = "lowercase")]
pub enum Shape {
    #[default]
    Card,
    Bar,
}

/// What a line of the overlay is about.
#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    /// the frame rate, with details beside it
    Fps,
    /// the graph of the frames
    Frames,
    Gpu,
    Cpu,
    /// a small bar for every core
    Cores,
    Ram,
    Vram,
    /// calculated: what holds the frame rate back
    Limit,
    /// calculated: hitches in the last minute
    Stutters,
    /// calculated: how much one frame differs from the next
    Pace,
    /// calculated: frames per second for every watt
    Eff,
    /// is heat holding something back: yes (what) or no
    Throttle,
    /// what Buffer's recording does right now
    Rec,
}

impl Kind {
    /// Means something only while a game shows frames.
    pub fn of_game(self) -> bool {
        matches!(self, Kind::Fps | Kind::Frames | Kind::Limit | Kind::Stutters | Kind::Pace | Kind::Eff)
    }

    /// Needs the sensors.
    pub fn hardware(self) -> bool {
        !matches!(self, Kind::Fps | Kind::Frames | Kind::Stutters | Kind::Pace | Kind::Rec)
    }

    /// Can be drawn as a meter or a graph.
    pub fn drawable(self) -> bool {
        matches!(self, Kind::Gpu | Kind::Cpu | Kind::Ram | Kind::Vram)
    }

    /// The numbers a line of this kind can show, in the order they stand in.
    pub fn fields(self) -> &'static [Field] {
        use Field::*;
        match self {
            Kind::Fps => &[Low, Low01, Ms],
            Kind::Gpu => &[Load, Temp, Clock, Power, Pct, Peak],
            Kind::Cpu => &[Load, Core, Temp, Clock, Power, Pct, Peak],
            Kind::Cores => &[Core],
            Kind::Ram | Kind::Vram => &[Full, Used, Total],
            _ => &[],
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum Field {
    Low,
    Low01,
    Ms,
    Load,
    /// load of the busiest core
    Core,
    Temp,
    Clock,
    Power,
    /// of the power limit
    Pct,
    /// the highest temperature and power of this game, beside the ones of now
    Peak,
    /// memory: how full, in percent
    Full,
    /// memory: GB in use
    Used,
    /// memory: GB there are
    Total,
}

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Debug, Default)]
#[serde(rename_all = "lowercase")]
pub enum Draw {
    /// numbers only
    #[default]
    None,
    Meter,
    Graph,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
pub struct Line {
    pub kind: Kind,
    #[serde(default, deserialize_with = "known_fields")]
    pub show: Vec<Field>,
    #[serde(default)]
    pub draw: Draw,
    /// what the graph of a processor or card shows
    #[serde(default = "load", deserialize_with = "field_or_load")]
    pub of: Field,
    /// graph of the frames: frames per second instead of milliseconds per frame
    #[serde(default)]
    pub fps: bool,
    /// graph of the frames: how far back
    #[serde(default = "ten")]
    pub secs: u32,
    /// the frame rate itself; false = only the details picked in `show`
    #[serde(default = "yes")]
    pub rate: bool,
}

fn yes() -> bool {
    true
}

/// The numbers this version knows: one that is gone (the average, up to 0.6.0) must not cost the whole line.
fn known_fields<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Vec<Field>, D::Error> {
    Ok(Vec::<serde_json::Value>::deserialize(d)?.into_iter().filter_map(|f| serde_json::from_value(f).ok()).collect())
}

fn field_or_load<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Field, D::Error> {
    Ok(serde_json::from_value(serde_json::Value::deserialize(d)?).unwrap_or(Field::Load))
}

fn load() -> Field {
    Field::Load
}

fn ten() -> u32 {
    10
}

impl Line {
    pub fn new(kind: Kind, draw: Draw, show: &[Field]) -> Line {
        Line { kind, show: show.to_vec(), draw, of: Field::Load, fps: false, secs: 10, rate: true }
    }

    pub fn has(&self, f: Field) -> bool {
        self.show.contains(&f)
    }

    fn sane(mut self) -> Line {
        self.secs = self.secs.clamp(5, 90);
        if !self.kind.drawable() {
            self.draw = Draw::None;
        }
        if !matches!(self.of, Field::Load | Field::Temp | Field::Clock | Field::Power) {
            self.of = Field::Load;
        }
        // a graph without its number would not say what it shows
        if self.draw == Draw::Graph {
            self.show.push(self.of);
        }
        let had = std::mem::take(&mut self.show);
        self.show = self.kind.fields().iter().copied().filter(|f| had.contains(f)).collect();
        if self.show.is_empty() {
            // nothing at all would look broken (and memory had no choice up to 0.6.0)
            self.rate = true;
            if matches!(self.kind, Kind::Ram | Kind::Vram) {
                self.show = vec![Field::Used, Field::Total];
            }
        }
        self
    }
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Debug, Default)]
#[serde(default)]
pub struct Preset {
    pub id: String,
    /// empty: one of Buffer's own, named by its id in the user's language
    pub name: String,
    pub shape: Shape,
    #[serde(deserialize_with = "known")]
    pub lines: Vec<Line>,
}

/// The lines this version knows: one from another version must not cost somebody all their presets.
fn known<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Vec<Line>, D::Error> {
    Ok(Vec::<serde_json::Value>::deserialize(d)?.into_iter().filter_map(|l| serde_json::from_value(l).ok()).collect())
}

impl Preset {
    pub fn hardware(&self) -> bool {
        self.lines.iter().any(|l| l.kind.hardware())
    }

    /// What is left of it where no game runs.
    pub fn on_desktop(&self) -> Preset {
        let mut p = self.clone();
        p.lines.retain(|l| !l.kind.of_game());
        p
    }
}

/// What everybody starts with, from little to all.
pub fn own_presets() -> Vec<Preset> {
    use Field::*;
    let fps = |show: &[Field]| Line::new(Kind::Fps, Draw::None, show);
    let frames = || Line::new(Kind::Frames, Draw::None, &[]);
    // all but the peaks: they make it wide, and are one click away
    let hw = |kind: Kind| Line::new(kind, Draw::Meter, &kind.fields().iter().copied().filter(|f| *f != Peak).collect::<Vec<_>>());
    let memory = |kind: Kind| Line::new(kind, Draw::Meter, &[Used, Total]);
    let p = |id: &str, lines| Preset { id: id.into(), name: String::new(), shape: Shape::Card, lines };
    vec![
        // one number is a slim strip at the edge, not a box
        Preset { shape: Shape::Bar, ..p("fps", vec![fps(&[])]) },
        p("low", vec![fps(&[Low])]),
        p("graph", vec![fps(&[Low, Ms]), frames()]),
        p("all", vec![fps(&[Low, Ms]), frames(), hw(Kind::Gpu), hw(Kind::Cpu), Line::new(Kind::Cores, Draw::None, &[Core]), memory(Kind::Ram), memory(Kind::Vram), Line::new(Kind::Throttle, Draw::None, &[]), Line::new(Kind::Rec, Draw::None, &[])]),
    ]
}

/// More than anybody steps through, and more lines than a screen is tall.
/// The page stops at 12; the rest is room for Buffer's own coming back beside them.
const MAX_PRESETS: usize = 16;
const MAX_LINES: usize = 16;

#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
#[serde(default)]
pub struct Settings {
    /// the module was turned on (the helper may run)
    pub enabled: bool,
    /// 0 = off, 1 = the first preset
    pub active: usize,
    pub presets: Vec<Preset>,
    pub corner: Corner,
    /// percent of the normal size
    #[serde(deserialize_with = "size")]
    pub size: u16,
    /// how dark the card behind the numbers is, 0-100 %
    pub opacity: u8,
    /// how solid everything on it is (numbers, bars, graphs), 10-100 %
    pub text: u8,
    /// the overlay is part of clips and screenshots
    pub in_clips: bool,
    /// the hardware lines are shown without a game too
    pub desktop: bool,
    /// how often the numbers change, in ms (every frame is measured whatever this says)
    pub every: u32,
}

impl Default for Settings {
    fn default() -> Self {
        Settings { enabled: false, active: 0, presets: own_presets(), corner: Corner::Tl, size: 100, opacity: 70, text: 100, in_clips: false, desktop: false, every: 500 }
    }
}

impl Settings {
    /// Whatever a hand-edited file holds, in range.
    pub fn sane(mut self) -> Settings {
        if self.presets.is_empty() {
            self.presets = own_presets();
        }
        self.presets.truncate(MAX_PRESETS);
        for p in &mut self.presets {
            p.name = p.name.trim().chars().take(24).collect();
            p.lines.truncate(MAX_LINES);
            p.lines = std::mem::take(&mut p.lines).into_iter().map(Line::sane).collect();
        }
        self.active = self.active.min(self.presets.len());
        self.opacity = self.opacity.min(100);
        self.text = self.text.clamp(10, 100);
        self.size = self.size.clamp(50, 300);
        self.every = self.every.clamp(250, 2000);
        self
    }

    /// None = off.
    pub fn shown(&self) -> Option<&Preset> {
        self.active.checked_sub(1).and_then(|i| self.presets.get(i))
    }

    /// The shortcut: off, then one preset after the other, then off again. One without lines would look like a broken
    /// overlay: it is passed over.
    pub fn next(&self) -> usize {
        (self.active + 1..=self.presets.len()).find(|i| !self.presets[i - 1].lines.is_empty()).unwrap_or(0)
    }

    /// Buffer's own presets as they were at first; the user's stay, after them. What is shown stays shown.
    pub fn restore(&mut self) {
        let shown = self.shown().map(|p| p.id.clone());
        let mut all = own_presets();
        let mine = std::mem::take(&mut self.presets).into_iter().filter(|p| all.iter().all(|o| o.id != p.id)).collect::<Vec<_>>();
        all.extend(mine);
        self.presets = all;
        self.active = shown.and_then(|id| self.presets.iter().position(|p| p.id == id)).map_or(0, |i| i + 1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn off_at_first_and_the_shortcut_goes_round() {
        let mut s: Settings = serde_json::from_str("{}").unwrap();
        assert_eq!((s.enabled, s.active, s.in_clips, s.desktop), (false, 0, false, false));
        assert!(s.shown().is_none());
        let seen: Vec<usize> = (0..6).map(|_| { s.active = s.next(); s.active }).collect();
        assert_eq!(seen, [1, 2, 3, 4, 0, 1]);
        assert_eq!(s.clone().sane(), s, "Buffer's own presets are already tidy");
    }

    #[test]
    fn the_shortcut_passes_over_empty_presets() {
        let mut s = Settings::default();
        s.presets[1].lines.clear();
        s.presets[3].lines.clear();
        let seen: Vec<usize> = (0..4).map(|_| { s.active = s.next(); s.active }).collect();
        assert_eq!(seen, [1, 3, 0, 1]);
        s.presets.iter_mut().for_each(|p| p.lines.clear());
        s.active = 0;
        assert_eq!(s.next(), 0);
    }

    #[test]
    fn restoring_ours_keeps_the_users() {
        let mut s = Settings { active: 2, ..Settings::default() };
        let mine = Preset { id: "c1".into(), name: "Mine".into(), lines: vec![Line::new(Kind::Ram, Draw::None, &[])], ..Preset::default() };
        s.presets = vec![s.presets[3].clone(), mine.clone()];
        s.presets[0].lines.clear();
        s.restore();
        assert_eq!(s.presets[..4], own_presets()[..]);
        assert_eq!((s.presets.len(), s.active, s.shown()), (5, 5, Some(&mine)));
    }

    #[test]
    fn a_hand_edited_file_is_put_right() {
        let s: Settings = serde_json::from_str(r#"{"active":9,"opacity":255,"presets":[{"name":" Mine ","lines":[
            {"kind":"gpu","draw":"graph","of":"temp","show":["pct","load","low"]},{"kind":"frames","draw":"meter","secs":900},{"kind":"cpu","of":"avg"}]}]}"#).unwrap();
        let s = s.sane();
        let p = s.shown().unwrap();
        assert_eq!((s.active, s.opacity, p.name.as_str()), (1, 100, "Mine"));
        assert_eq!(p.lines[0].show, [Field::Load, Field::Temp, Field::Pct], "in their order, with what the graph shows, without what is not a card's");
        assert_eq!((p.lines[1].draw, p.lines[1].secs, p.lines[2].of), (Draw::None, 90, Field::Load));
        assert_eq!(Settings { presets: vec![], ..s }.sane().presets.len(), 4);
    }

    #[test]
    fn settings_of_0_6_0_keep_their_look() {
        let of = |s: &str| serde_json::from_str::<Settings>(s).unwrap().sane();
        let old = of(r#"{"size":"l","graphs":"bars","presets":[{"lines":[{"kind":"fps","show":["low","avg"]},{"kind":"ram","show":[]}]}]}"#);
        assert_eq!((old.size, old.text), (135, 100));
        assert!(old.presets[0].lines[0].rate);
        assert_eq!(old.presets[0].lines[0].show, [Field::Low], "the average is gone, the line is not");
        assert_eq!(old.presets[0].lines[1].show, [Field::Used, Field::Total]);
        assert_eq!([of(r#"{"size":"s"}"#).size, of(r#"{"size":"m"}"#).size, of(r#"{"size":999}"#).size, of(r#"{"size":180}"#).size], [85, 100, 300, 180]);
        assert_eq!(of(r#"{"text":0}"#).text, 10, "never invisible");
    }

    #[test]
    fn the_frame_rate_can_be_left_out_beside_other_numbers() {
        let of = |show: &[Field]| Line { rate: false, ..Line::new(Kind::Fps, Draw::None, show) }.sane().rate;
        assert!(!of(&[Field::Low]) && of(&[]));
    }

    #[test]
    fn a_line_of_another_version_is_left_out_and_the_rest_stays() {
        let p: Preset = serde_json::from_str(r#"{"id":"x","lines":[{"kind":"watts"},{"kind":"gpu","show":["load"]},7]}"#).unwrap();
        assert_eq!(p.lines, [Line::new(Kind::Gpu, Draw::None, &[Field::Load])]);
    }

    #[test]
    fn the_desktop_keeps_what_needs_no_game() {
        let own = own_presets();
        assert!(own[2].on_desktop().lines.is_empty() && !own[2].hardware());
        assert_eq!(own[3].on_desktop().lines.len(), 7);
    }
}
