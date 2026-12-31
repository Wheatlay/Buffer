//! Which of the many sensors the overlay shows.

use ml_fans::client::SensorInfo;
use std::collections::HashMap;

type Values = HashMap<String, f32>;

#[derive(Default, Clone, PartialEq, Debug)]
pub struct Picks {
    cpu_load: Option<String>,
    /// the busiest core
    cpu_peak: Option<String>,
    cpu_clocks: Vec<String>,
    cpu_power: Option<String>,
    /// watts, where the helper could find it out
    cpu_limit: Option<f32>,
    gpu_power: Option<String>,
    gpu_power_pct: Option<String>,
    /// the load sensors of each core: one for every thread it runs
    cores: Vec<Vec<String>>,
    cpu_temp: Option<String>,
    /// the driver's own number and Windows' for the 3D part: some cards report too little in one of them
    gpu_load: Vec<String>,
    gpu_temp: Option<String>,
    vram: Option<String>,
    /// graphics memory that had to go to system memory
    vram_shared: Option<String>,
    vram_total: Option<String>,
    gpu_clock: Option<String>,
    /// the helper's answer about heat is about an NVIDIA card
    nvidia: bool,
    /// the models the numbers come from
    pub names: (String, String),
}

/// One moment's readings; None = this PC does not report it.
#[derive(Default, Clone, PartialEq, Debug, serde::Serialize)]
pub struct Hardware {
    pub cpu: Option<f32>,
    /// load of the busiest core: a game often waits for that one while the rest idle
    pub cpu_peak: Option<f32>,
    /// load of every core: of its busier thread
    pub cores: Vec<f32>,
    /// GHz of the fastest core
    pub cpu_clock: Option<f32>,
    /// watts
    pub cpu_power: Option<f32>,
    /// of the power limit
    pub cpu_power_pct: Option<f32>,
    pub gpu_power: Option<f32>,
    pub gpu_power_pct: Option<f32>,
    pub cpu_temp: Option<f32>,
    pub gpu: Option<f32>,
    pub gpu_temp: Option<f32>,
    pub gpu_clock: Option<f32>,
    /// GB in use, with what spilled over into system memory: more than there is means the game is short of it
    pub vram: Option<f32>,
    pub vram_total: Option<f32>,
    pub ram: Option<f32>,
    pub ram_total: Option<f32>,
    /// too hot to run at full speed right now; None = the hardware does not tell
    pub gpu_hot: Option<bool>,
    pub cpu_hot: Option<bool>,
}

/// What holds the frame rate back.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Limit {
    Gpu,
    Cpu,
    /// neither is full: a frame rate cap, or the game itself
    Neither,
}

impl Hardware {
    /// Graphics card and processor together; only when both are known, or the sum would mislead.
    pub fn watts(&self) -> Option<f32> {
        Some(self.gpu_power? + self.cpu_power?)
    }

    /// Frames per second for every watt.
    pub fn efficiency(&self, fps: f64) -> Option<f64> {
        self.watts().filter(|w| *w >= 1.0).map(|w| fps / w as f64)
    }
}

/// From the last few seconds: one reading alone would flicker between the answers.
pub fn limit(last: &[Hardware]) -> Option<Limit> {
    let mean = |f: fn(&Hardware) -> Option<f32>| {
        let v: Vec<f32> = last.iter().filter_map(f).collect();
        (!v.is_empty()).then(|| v.iter().sum::<f32>() / v.len() as f32)
    };
    let gpu = mean(|h| h.gpu)?;
    Some(if gpu >= 94.0 { Limit::Gpu } else if mean(|h| h.cpu_peak).is_some_and(|c| c >= 90.0) { Limit::Cpu } else { Limit::Neither })
}

/// What is slowed down by heat, (graphics card, processor), at any moment of the last few seconds; None = nobody can tell.
pub fn throttled(last: &[Hardware]) -> Option<(bool, bool)> {
    let any = |f: fn(&Hardware) -> Option<bool>| last.iter().filter_map(f).reduce(|a, b| a || b);
    let (gpu, cpu) = (any(|h| h.gpu_hot), any(|h| h.cpu_hot));
    (gpu.is_some() || cpu.is_some()).then(|| (gpu == Some(true), cpu == Some(true)))
}

fn find<'a>(list: &[&'a SensorInfo], kind: &str, names: &[&str]) -> Option<&'a SensorInfo> {
    names.iter().find_map(|n| list.iter().find(|s| s.kind == kind && s.name.eq_ignore_ascii_case(n)).copied())
}

fn id(s: Option<&SensorInfo>) -> Option<String> {
    s.map(|s| s.id.clone())
}

pub fn pick(all: &[SensorInfo]) -> Picks {
    let cpu: Vec<&SensorInfo> = all.iter().filter(|s| s.hw_type == "Cpu").collect();
    // the graphics card with the most memory: a processor's built-in graphics has none of its own, or little
    let mut cards: Vec<&str> = Vec::new();
    for s in all.iter().filter(|s| s.hw_type.starts_with("Gpu")) {
        let hw = card(&s.id);
        if !cards.contains(&hw) {
            cards.push(hw);
        }
    }
    let of = |c: &str| all.iter().filter(|s| card(&s.id) == c).collect::<Vec<_>>();
    let size = |c: &str| {
        let l = of(c);
        let mem = find(&l, "smalldata", &["GPU Memory Total", "D3D Dedicated Memory Total"]).and_then(|s| s.value).unwrap_or(0.0);
        (mem, l.iter().any(|s| s.kind == "fan"))
    };
    let gpu = cards.iter().max_by(|a, b| size(a).partial_cmp(&size(b)).unwrap_or(std::cmp::Ordering::Equal)).map(|c| of(c)).unwrap_or_default();
    Picks {
        cpu_load: id(find(&cpu, "load", &["CPU Total"])),
        cpu_peak: id(find(&cpu, "load", &["CPU Core Max"])),
        cpu_clocks: cpu.iter().filter(|s| s.kind == "clock" && s.name.contains("Core")).map(|s| s.id.clone()).collect(),
        cpu_temp: id(find(&cpu, "temperature", &["Core (Tctl/Tdie)", "CPU Package", "Core (Tctl)", "Core (Tdie)", "Core Max", "Core Average"])
            .or_else(|| cpu.iter().find(|s| s.kind == "temperature").copied())),
        cpu_power: id(find(&cpu, "power", &["Package", "CPU Package"])),
        cpu_limit: find(&cpu, "limit", &["Package"]).and_then(|s| s.value).filter(|w| *w > 0.0),
        gpu_power: id(find(&gpu, "power", &["GPU Package", "GPU PPT", "GPU Power", "GPU Core"]).or_else(|| gpu.iter().find(|s| s.kind == "power").copied())),
        gpu_power_pct: id(find(&gpu, "load", &["GPU Power", "GPU Board Power"])),
        cores: {
            let mut c: Vec<(u32, String)> = cpu.iter().filter(|s| s.kind == "load" && s.name.starts_with("CPU Core #")).map(|s| (s.id.rsplit('/').next().and_then(|n| n.parse().ok()).unwrap_or(0), s.id.clone())).collect();
            c.sort();
            // "CPU Core #1 Thread #2"
            let core = |id: &String| all.iter().find(|s| s.id == *id).map(|s| s.name.split(" Thread").next().unwrap_or("").to_string());
            let mut out: Vec<(Option<String>, Vec<String>)> = vec![];
            for (_, id) in c {
                let n = core(&id);
                match out.iter_mut().find(|o| o.0 == n) {
                    Some(o) => o.1.push(id),
                    None => out.push((n, vec![id])),
                }
            }
            out.into_iter().map(|o| o.1).collect()
        },
        gpu_load: ["GPU Core", "D3D 3D"].iter().filter_map(|n| id(find(&gpu, "load", &[n]))).collect(),
        vram_shared: id(find(&gpu, "smalldata", &["D3D Shared Memory Used"])),
        gpu_temp: id(find(&gpu, "temperature", &["GPU Core"]).or_else(|| gpu.iter().find(|s| s.kind == "temperature").copied())),
        vram: id(find(&gpu, "smalldata", &["GPU Memory Used", "D3D Dedicated Memory Used"])),
        vram_total: id(find(&gpu, "smalldata", &["GPU Memory Total", "D3D Dedicated Memory Total"])),
        gpu_clock: id(find(&gpu, "clock", &["GPU Core"])),
        names: (cpu.first().map(|s| s.hw.clone()).unwrap_or_default(), gpu.first().map(|s| s.hw.clone()).unwrap_or_default()),
        nvidia: gpu.iter().any(|s| s.hw_type == "GpuNvidia"),
    }
}

/// `/gpu-nvidia/0/load/1` -> `/gpu-nvidia/0`
fn card(id: &str) -> &str {
    id.match_indices('/').nth(2).map_or(id, |(i, _)| &id[..i])
}

impl Picks {
    /// What this PC has no sensor for, for a report.
    pub fn missing(&self) -> Vec<&'static str> {
        [("processor load", self.cpu_load.is_some()), ("busiest core", self.cpu_peak.is_some()), ("core loads", !self.cores.is_empty()), ("processor clock", !self.cpu_clocks.is_empty()),
            ("processor temperature", self.cpu_temp.is_some()), ("processor power", self.cpu_power.is_some()), ("processor power limit", self.cpu_limit.is_some()),
            ("graphics load", !self.gpu_load.is_empty()), ("graphics temperature", self.gpu_temp.is_some()), ("graphics clock", self.gpu_clock.is_some()), ("graphics power", self.gpu_power.is_some()),
            ("graphics power limit", self.gpu_power_pct.is_some()), ("graphics memory", self.vram.is_some()), ("graphics memory size", self.vram_total.is_some())]
            .into_iter().filter(|(_, there)| !there).map(|(n, _)| n).collect()
    }

    /// Some processors report every thread as a core of its own. `core_of` = which core each of Windows' processors belongs to.
    pub fn pair_threads(&mut self, core_of: &[usize]) {
        if self.cores.len() != core_of.len() || self.cores.iter().any(|c| c.len() != 1) {
            return;
        }
        let mut out = vec![vec![]; core_of.iter().max().map_or(0, |m| m + 1)];
        for (ids, core) in std::mem::take(&mut self.cores).into_iter().zip(core_of) {
            out[*core].extend(ids);
        }
        self.cores = out;
    }

    pub fn read(&self, v: &Values) -> Hardware {
        let get = |id: &Option<String>| id.as_ref().and_then(|i| v.get(i)).copied();
        // a temperature of 0 is a sensor without rights or a card asleep, not a reading
        let temp = |id| get(id).filter(|t| *t > 0.0);
        Hardware {
            cpu: get(&self.cpu_load),
            cpu_temp: temp(&self.cpu_temp),
            cores: self.cores.iter().filter_map(|c| c.iter().filter_map(|t| v.get(t)).copied().reduce(f32::max)).collect(),
            gpu: self.gpu_load.iter().filter_map(|g| v.get(g)).copied().reduce(f32::max),
            gpu_temp: temp(&self.gpu_temp),
            vram: get(&self.vram).map(|mb| (mb + get(&self.vram_shared).unwrap_or(0.0)) / 1024.0),
            vram_total: get(&self.vram_total).map(|mb| mb / 1024.0),
            ram: None,
            ram_total: None,
            cpu_peak: get(&self.cpu_peak),
            cpu_power: temp(&self.cpu_power),
            cpu_power_pct: temp(&self.cpu_power).zip(self.cpu_limit).map(|(w, l)| w / l * 100.0),
            gpu_power: temp(&self.gpu_power),
            gpu_power_pct: get(&self.gpu_power_pct),
            cpu_clock: self.cpu_clocks.iter().filter_map(|c| v.get(c)).copied().reduce(f32::max).filter(|m| *m > 0.0).map(|m| m / 1000.0),
            gpu_clock: temp(&self.gpu_clock).map(|m| m / 1000.0),
            gpu_hot: v.get("heat/gpu").filter(|_| self.nvidia).map(|x| *x > 0.5),
            cpu_hot: v.get("heat/cpu").map(|x| *x > 0.5),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(id: &str, name: &str, hw: &str, kind: &str, value: f32) -> SensorInfo {
        SensorInfo { id: id.into(), name: name.into(), hw: "x".into(), hw_type: hw.into(), kind: kind.into(), value: Some(value), control: false }
    }

    #[test]
    fn picks_the_real_card_and_the_package_temperature() {
        let all = [
            s("/amdcpu/0/load/2", "CPU Core #1", "Cpu", "load", 1.0),
            s("/amdcpu/0/load/0", "CPU Total", "Cpu", "load", 1.0),
            s("/amdcpu/0/temperature/3", "CCD1 (Tdie)", "Cpu", "temperature", 1.0),
            s("/amdcpu/0/temperature/2", "Core (Tctl/Tdie)", "Cpu", "temperature", 1.0),
            s("/gpu-amd/0/load/0", "GPU Core", "GpuAmd", "load", 1.0),
            s("/gpu-amd/0/smalldata/0", "GPU Memory Total", "GpuAmd", "smalldata", 512.0),
            s("/gpu-nvidia/0/load/0", "GPU Core", "GpuNvidia", "load", 1.0),
            s("/gpu-nvidia/0/smalldata/1", "GPU Memory Total", "GpuNvidia", "smalldata", 24576.0),
            s("/gpu-nvidia/0/smalldata/2", "GPU Memory Used", "GpuNvidia", "smalldata", 2048.0),
            s("/gpu-nvidia/0/clock/0", "GPU Core", "GpuNvidia", "clock", 1900.0),
            s("/amdcpu/0/clock/1", "Core #1", "Cpu", "clock", 3600.0),
            s("/amdcpu/0/clock/2", "Core #2", "Cpu", "clock", 4500.0),
            s("/amdcpu/0/power/0", "Package", "Cpu", "power", 71.0),
            s("limit/amdcpu/0", "Package", "Cpu", "limit", 142.0),
            s("/amdcpu/0/clock/0", "Bus Speed", "Cpu", "clock", 100.0),
        ];
        let v: Values = all.iter().map(|s| (s.id.clone(), s.value.unwrap())).collect();
        let p = pick(&all);
        assert_eq!(p.cpu_temp.as_deref(), Some("/amdcpu/0/temperature/2"));
        assert_eq!(p.gpu_load, ["/gpu-nvidia/0/load/0"]);
        assert_eq!(p.cores, [["/amdcpu/0/load/2"]]);
        let h = p.read(&v);
        assert_eq!((h.cpu_power, h.cpu_power_pct), (Some(71.0), Some(50.0)));
        assert_eq!((h.vram, h.vram_total, h.gpu_clock, h.cpu_clock, h.gpu_temp), (Some(2.0), Some(24.0), Some(1.9), Some(4.5), None));
    }

    #[test]
    fn two_threads_are_one_core() {
        let named = [s("/c/0/load/1", "CPU Core #1 Thread #1", "Cpu", "load", 10.0), s("/c/0/load/2", "CPU Core #1 Thread #2", "Cpu", "load", 60.0), s("/c/0/load/3", "CPU Core #2", "Cpu", "load", 5.0)];
        let v: Values = named.iter().map(|s| (s.id.clone(), s.value.unwrap())).collect();
        let mut p = pick(&named);
        p.pair_threads(&[0, 0, 1]);
        assert_eq!(p.read(&v).cores, [60.0, 5.0]);
        // every thread called a core: Windows knows better
        let flat: Vec<_> = (0..4).map(|i| s(&format!("/c/0/load/{i}"), &format!("CPU Core #{}", i + 1), "Cpu", "load", i as f32)).collect();
        let v: Values = flat.iter().map(|s| (s.id.clone(), s.value.unwrap())).collect();
        let mut p = pick(&flat);
        assert_eq!(p.read(&v).cores.len(), 4);
        p.pair_threads(&[0, 0, 1]);
        assert_eq!(p.read(&v).cores.len(), 4, "counts that do not fit are left alone");
        p.pair_threads(&[0, 0, 1, 1]);
        assert_eq!(p.read(&v).cores, [1.0, 3.0]);
    }

    #[test]
    fn what_limits_and_what_it_costs() {
        let h = |gpu: f32, core: f32| Hardware { gpu: Some(gpu), cpu_peak: Some(core), ..Hardware::default() };
        assert_eq!(limit(&[h(98.0, 99.0), h(97.0, 95.0)]), Some(Limit::Gpu));
        assert_eq!(limit(&[h(70.0, 97.0), h(99.0, 92.0)]), Some(Limit::Cpu));
        assert_eq!(limit(&[h(60.0, 50.0)]), Some(Limit::Neither));
        assert_eq!(limit(&[]), None);
        assert_eq!(limit(&[Hardware::default()]), None);
        let w = Hardware { gpu_power: Some(250.0), cpu_power: Some(50.0), ..Hardware::default() };
        assert_eq!((w.watts(), w.efficiency(150.0)), (Some(300.0), Some(0.5)));
        assert_eq!(Hardware { cpu_power: None, ..w }.efficiency(150.0), None);
    }

    #[test]
    fn heat_is_told_by_the_hardware_or_not_at_all() {
        let all = [s("/gpu-nvidia/0/smalldata/1", "GPU Memory Total", "GpuNvidia", "smalldata", 24576.0)];
        let of = |v: &[(&str, f32)]| pick(&all).read(&v.iter().map(|x| (x.0.to_string(), x.1)).collect());
        assert_eq!(throttled(&[of(&[])]), None);
        assert_eq!(throttled(&[of(&[("heat/gpu", 0.0)])]), Some((false, false)));
        assert_eq!(throttled(&[of(&[("heat/gpu", 1.0), ("heat/cpu", 0.0)]), of(&[("heat/gpu", 0.0), ("heat/cpu", 0.0)])]), Some((true, false)), "a moment ago counts");
        assert_eq!(throttled(&[of(&[("heat/cpu", 1.0)])]), Some((false, true)));
        assert_eq!(pick(&[]).read(&Values::from([("heat/gpu".into(), 1.0)])).gpu_hot, None, "about another card");
    }

    #[test]
    fn a_pc_without_sensors_shows_nothing_instead_of_zeros() {
        assert_eq!(pick(&[]).read(&Values::new()), Hardware::default());
        let p = pick(&[s("/intelcpu/0/temperature/0", "CPU Package", "Cpu", "temperature", 0.0)]);
        assert_eq!(p.read(&Values::from([("/intelcpu/0/temperature/0".into(), 0.0)])).cpu_temp, None);
    }
}
