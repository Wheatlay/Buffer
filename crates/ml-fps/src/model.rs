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

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Debug, Default)]
#[serde(rename_all = "lowercase")]
pub enum Size {
    S,
    #[default]
    M,
    L,
}

impl Size {
    pub fn scale(self) -> f64 {
        match self {
            Size::S => 0.85,
            Size::M => 1.0,
            Size::L => 1.35,
        }
    }
}

/// A block with a row for each part, or one slim line along the edge of the screen.
#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Debug, Default)]
#[serde(rename_all = "lowercase")]
pub enum Shape {
    #[default]
    Card,
    Bar,
}

/// How every graph of the overlay is drawn: bars that fade into the past (Buffer's own look), or a plain line.
#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Debug, Default)]
#[serde(rename_all = "lowercase")]
pub enum Graphs {
    #[default]
    Bars,
    Line,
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
}

impl Kind {
    /// Means something only while a game shows frames.
    pub fn of_game(self) -> bool {
        matches!(self, Kind::Fps | Kind::Frames | Kind::Limit | Kind::Stutters | Kind::Pace | Kind::Eff)
    }

    /// Needs the sensors.
    pub fn hardware(self) -> bool {
        !matches!(self, Kind::Fps | Kind::Frames | Kind::Stutters | Kind::Pace)
    }

    /// Can be drawn as a meter or a graph.
    pub fn drawable(self) -> bool {
        matches!(self, Kind::Gpu | Kind::Cpu | Kind::Ram | Kind::Vram)
    }

    /// The numbers a line of this kind can show, in the order they stand in.
    pub fn fields(self) -> &'static [Field] {
        use Field::*;
        match self {
            Kind::Fps => &[Low, Low01, Avg, Ms],
            Kind::Gpu => &[Load, Temp, Clock, Power, Pct],
            Kind::Cpu => &[Load, Core, Temp, Clock, Power, Pct],
            _ => &[],
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum Field {
    Low,
    Low01,
    /// since the game started
    Avg,
    Ms,
    Load,
    /// load of the busiest core
    Core,
    Temp,
    Clock,
    Power,
    /// of the power limit
    Pct,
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
    #[serde(default)]
    pub show: Vec<Field>,
    #[serde(default)]
    pub draw: Draw,
    /// what the graph of a processor or card shows
    #[serde(default = "load")]
    pub of: Field,
    /// graph of the frames: frames per second instead of milliseconds per frame
    #[serde(default)]
    pub fps: bool,
    /// graph of the frames: how far back
    #[serde(default = "ten")]
    pub secs: u32,
}

fn load() -> Field {
    Field::Load
}

fn ten() -> u32 {
    10
}

impl Line {
    pub fn new(kind: Kind, draw: Draw, show: &[Field]) -> Line {
        Line { kind, show: show.to_vec(), draw, of: Field::Load, fps: false, secs: 10 }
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
    let hw = |kind: Kind| Line::new(kind, Draw::Meter, kind.fields());
    let p = |id: &str, lines| Preset { id: id.into(), name: String::new(), shape: Shape::Card, lines };
    vec![
        p("fps", vec![fps(&[])]),
        p("low", vec![fps(&[Low])]),
        p("graph", vec![fps(&[Low, Ms]), frames()]),
        p("all", vec![fps(&[Low, Ms]), frames(), hw(Kind::Gpu), hw(Kind::Cpu), Line::new(Kind::Cores, Draw::None, &[]), hw(Kind::Ram), hw(Kind::Vram)]),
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
    pub size: Size,
    /// how dark the card behind the numbers is, 0-100 %
    pub opacity: u8,
    /// the overlay is part of clips and screenshots
    pub in_clips: bool,
    /// the hardware lines are shown without a game too
    pub desktop: bool,
    pub graphs: Graphs,
    /// how often the numbers change, in ms (every frame is measured whatever this says)
    pub every: u32,
}

impl Default for Settings {
    fn default() -> Self {
        Settings { enabled: false, active: 0, presets: own_presets(), corner: Corner::Tl, size: Size::M, opacity: 70, in_clips: false, desktop: false, graphs: Graphs::Bars, every: 500 }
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
    fn a_line_of_another_version_is_left_out_and_the_rest_stays() {
        let p: Preset = serde_json::from_str(r#"{"id":"x","lines":[{"kind":"watts"},{"kind":"gpu","show":["load"]},7]}"#).unwrap();
        assert_eq!(p.lines, [Line::new(Kind::Gpu, Draw::None, &[Field::Load])]);
    }

    #[test]
    fn the_desktop_keeps_what_needs_no_game() {
        let own = own_presets();
        assert!(own[2].on_desktop().lines.is_empty() && !own[2].hardware());
        assert_eq!(own[3].on_desktop().lines.len(), 5);
    }
}
