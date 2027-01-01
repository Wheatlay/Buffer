//! The FPS overlay's pure parts: its settings (`model`), the numbers made from frame times (`stats`), which hardware
//! sensors it shows (`sensors`) and the client for the helper's second pipe (`client`). The frames are measured by the
//! elevated helper it shares with the fans (`helpers/fans/Etw.cs`); hosting and drawing live in ml-recorder (`fps.rs`).

pub mod client;
pub mod model;
pub mod sensors;
pub mod stats;

/// The first helper version that can measure frames.
pub const HELPER: &str = "0.2.0";
/// ... and the one the page asks to update to: it keeps measuring while the processor is full (older ones run below normal
/// priority and the numbers turn into dashes). The overlay works with an older one until then.
pub const HELPER_GOOD: &str = "0.3.3";
