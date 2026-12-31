//! `buffer-fans-tune`: the helper's pipe for tuning.

use crate::model::{Cpu, Gpu};
use ml_fans::client::Client as Pipe;
use serde_json::{json, Value};

pub const PIPE: &str = r"\\.\pipe\buffer-fans-tune";

pub struct Client(Pipe);

impl Client {
    pub fn connect() -> Result<Client, String> {
        let mut c = Pipe::open(PIPE)?;
        c.hello()?;
        Ok(Client(c))
    }

    /// `{ready, gpu, cpu}`: what there is and what it allows. `ready` = the hardware has been opened (takes a few seconds).
    pub fn info(&mut self) -> Result<Value, String> {
        self.0.call(json!({ "cmd": "info" }))
    }

    /// Clocks, watts, temperatures, and what is set now.
    /// `quiet` = leave the graphics card asleep.
    pub fn read(&mut self, quiet: bool) -> Result<Value, String> {
        self.0.call(json!({ "cmd": "read", "quiet": quiet }))
    }

    /// Sets the whole card; `points` = how many offsets its curve takes (1 = only one for all). Returns what the driver has now.
    pub fn gpu(&mut self, g: &Gpu, points: usize) -> Result<Value, String> {
        let r = self.0.call(json!({ "cmd": "gpu", "power": g.power, "cap": g.cap, "mem": g.mem, "deltas": g.deltas(points), "set": g.set }))?;
        Ok(r["gpu"].clone())
    }

    pub fn gpu_stock(&mut self) -> Result<Value, String> {
        Ok(self.0.call(json!({ "cmd": "gpu-stock" }))?["gpu"].clone())
    }

    pub fn cpu(&mut self, c: &Cpu, first: &Value) -> Result<Value, String> {
        let mut q = json!({ "cmd": "cpu", "set": c.set, "first": first });
        if !c.co.is_empty() {
            q["co"] = json!(c.co);
        }
        Ok(self.0.call(q)?["cpu"].clone())
    }

    pub fn cpu_read(&mut self) -> Result<Value, String> {
        Ok(self.0.call(json!({ "cmd": "cpu-read" }))?["cpu"].clone())
    }

    /// What the memory sticks say about themselves: `[{at, chips, made, part}]`. Helper 0.3.2.
    pub fn ram(&mut self) -> Result<Value, String> {
        Ok(self.0.call(json!({ "cmd": "ram" }))?["sticks"].clone())
    }

    /// The health of the SATA drives. Helper 0.3.2.
    pub fn drives(&mut self) -> Result<Value, String> {
        Ok(self.0.call(json!({ "cmd": "drives" }))?["drives"].clone())
    }

    /// Ends the helper unless somebody else uses it. What was set stays set.
    pub fn leave(mut self) {
        let _ = self.0.call(json!({ "cmd": "leave" }));
    }
}
