//! Tuning's pure parts: what can be set (`model`) and the client for the helper's third pipe (`client`). The elevated helper
//! (`helpers/fans/Tune.cs`) does the writing and checks every value again; when to apply, try out and take back is decided in
//! ml-recorder (`tune.rs`).

pub mod client;
pub mod model;

/// The first helper version that can tune.
pub const HELPER: &str = "0.3.1";
