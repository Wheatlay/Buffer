//! Monitors: brightness, input, picture mode, off, and the makers' own settings, over the video cable (DDC/CI).
//!
//! Nothing is tried out: a monitor says itself which codes it knows (`caps`), what they mean comes from a bundled copy of the
//! open database monitor-vcp-codes (`db`). Standard codes go through Windows (`display`, any graphics card), the makers' longer
//! codes need raw access to the cable, which only NVIDIA's driver gives us here (`nvapi`).
//! Everything blocks: one value takes about 50 ms. Call it from a thread that may wait.

pub mod caps;
pub mod db;
pub mod ddc;
pub mod desktop;
pub mod display;
pub mod model;
mod nvapi;
