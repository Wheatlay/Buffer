//! `buffer-fans-fps`: the helper's pipe for the overlay. Every call answers at once.

use ml_fans::client::{Client as Pipe, SensorInfo};
use serde_json::json;
use std::collections::HashMap;

pub const PIPE: &str = r"\\.\pipe\buffer-fans-fps";

pub struct Client(Pipe);

/// What was shown since the last call.
#[derive(Default, Debug)]
pub struct Frames {
    pub ms: Vec<f64>,
    /// `dxgi`, `d3d9` or `kernel` (Vulkan, OpenGL)
    pub api: String,
    /// ms since the last frame; negative = none yet
    pub age: f64,
}

impl Client {
    pub fn connect() -> Result<Client, String> {
        let mut c = Pipe::open(PIPE)?;
        c.hello()?;
        Ok(Client(c))
    }

    /// The program to measure; 0 = none.
    pub fn watch(&mut self, pid: u32) -> Result<(), String> {
        self.0.call(json!({ "cmd": "watch", "pid": pid })).map(|_| ())
    }

    pub fn frames(&mut self) -> Result<Frames, String> {
        let v = self.0.call(json!({ "cmd": "frames" }))?;
        Ok(Frames {
            ms: v["ms"].as_array().map(|a| a.iter().filter_map(|x| x.as_f64()).collect()).unwrap_or_default(),
            api: v["api"].as_str().unwrap_or("").into(),
            age: v["age"].as_f64().unwrap_or(-1.0),
        })
    }

    /// Empty while the helper is still opening the hardware.
    pub fn list(&mut self) -> Result<Vec<SensorInfo>, String> {
        self.0.list()
    }

    pub fn read(&mut self) -> Result<HashMap<String, f32>, String> {
        Ok(self.0.read()?.values)
    }

    /// Ends the helper unless the fans still use it.
    pub fn leave(mut self) {
        let _ = self.0.call(json!({ "cmd": "leave" }));
    }
}
