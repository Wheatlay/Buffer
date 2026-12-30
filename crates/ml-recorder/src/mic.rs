//! Loudness from a microphone, for the fan tuning: A-weighted level in dB, eight values a second. Only these numbers are
//! kept, never the sound. The stream is asked for "raw" (no noise suppression, which would hide the fans). The levels are
//! relative: nothing here is calibrated, only differences mean something.

use std::{
    collections::VecDeque,
    sync::{Arc, Mutex},
    thread,
    time::{Duration, Instant},
};
use wasapi::{AudioClientProperties, DeviceEnumerator, Direction, SampleType, StreamCategory, StreamMode, StreamOption, WaveFormat};

const RATE: usize = 48_000;
/// samples per level value (125 ms)
const FRAME: usize = RATE / 8;

/// The IEC 61672 A curve as a digital filter for 48 kHz.
struct AWeight {
    x: [f64; 7],
    y: [f64; 7],
}

const B: [f64; 7] = [0.234301792299513, -0.468603584599026, -0.234301792299513, 0.937207169198054, -0.234301792299515, -0.468603584599025, 0.234301792299513];
const A: [f64; 7] = [1.0, -4.113043408775872, 6.553121752655046, -4.990849294163381, 1.785737302937573, -0.246190595319487, 0.011224250033231];

impl AWeight {
    fn new() -> AWeight {
        AWeight { x: [0.0; 7], y: [0.0; 7] }
    }

    fn step(&mut self, s: f64) -> f64 {
        self.x.rotate_right(1);
        self.y.rotate_right(1);
        self.x[0] = s;
        let v = (0..7).map(|i| B[i] * self.x[i]).sum::<f64>() - (1..7).map(|i| A[i] * self.y[i]).sum::<f64>();
        self.y[0] = v;
        v
    }
}

struct State {
    /// the capture ends by itself after this moment unless it is asked for again
    until: Instant,
    /// (when, dB)
    levels: VecDeque<(Instant, f32)>,
    error: String,
    done: bool,
}

#[derive(Clone)]
pub struct Mic {
    pub id: String,
    st: Arc<Mutex<State>>,
}

/// One measurement: the steady level, and how much it moved about (speech, a door).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Level {
    pub db: f32,
    pub spread: f32,
}

/// The quieter part of the values is the fans; what sticks out above it is somebody talking or typing.
fn steady(mut v: Vec<f32>) -> Option<Level> {
    if v.len() < 6 {
        return None;
    }
    v.sort_by(f32::total_cmp);
    let at = |q: f32| v[((v.len() - 1) as f32 * q).round() as usize];
    Some(Level { db: at(0.3), spread: at(0.9) - at(0.1) })
}

impl Mic {
    pub fn open(id: &str) -> Mic {
        let st = Arc::new(Mutex::new(State { until: Instant::now() + Duration::from_secs(5), levels: VecDeque::new(), error: String::new(), done: false }));
        let (s, dev) = (st.clone(), id.to_string());
        let _ = thread::Builder::new().name("fans-mic".into()).spawn(move || {
            let r = capture(&s, &dev);
            let mut g = s.lock().unwrap();
            if let Err(e) = r {
                g.error = e;
            }
            g.done = true;
        });
        Mic { id: id.into(), st }
    }

    /// Keeps the capture going for this much longer.
    pub fn keep(&self, secs: u64) {
        self.st.lock().unwrap().until = Instant::now() + Duration::from_secs(secs);
    }

    pub fn close(&self) {
        self.st.lock().unwrap().until = Instant::now();
    }

    pub fn alive(&self) -> bool {
        !self.st.lock().unwrap().done
    }

    pub fn error(&self) -> String {
        self.st.lock().unwrap().error.clone()
    }

    /// The latest value.
    pub fn now(&self) -> Option<f32> {
        self.st.lock().unwrap().levels.back().map(|l| l.1)
    }

    /// The steady level since `from`.
    pub fn since(&self, from: Instant) -> Option<Level> {
        steady(self.st.lock().unwrap().levels.iter().filter(|l| l.0 >= from).map(|l| l.1).collect())
    }
}

fn capture(st: &Mutex<State>, id: &str) -> Result<(), String> {
    let e = |e: wasapi::WasapiError| e.to_string();
    let _ = wasapi::initialize_mta();
    let en = DeviceEnumerator::new().map_err(e)?;
    let device = en.get_device(id).map_err(e)?;
    let mut client = device.get_iaudioclient().map_err(e)?;
    // a device without raw support refuses this; the normal stream is then the best there is
    let _ = client.set_properties(AudioClientProperties::new().set_category(StreamCategory::Other).set_option(StreamOption::Raw));
    let fmt = WaveFormat::new(32, 32, &SampleType::Float, RATE, 1, None);
    let mode = StreamMode::EventsShared { autoconvert: true, buffer_duration_hns: 2_000_000 };
    if client.initialize_client(&fmt, &Direction::Capture, &mode).is_err() {
        client = device.get_iaudioclient().map_err(e)?;
        client.initialize_client(&fmt, &Direction::Capture, &mode).map_err(e)?;
    }
    let event = client.set_get_eventhandle().map_err(e)?;
    let cap = client.get_audiocaptureclient().map_err(e)?;
    client.start_stream().map_err(e)?;
    let mut raw: VecDeque<u8> = VecDeque::new();
    let (mut filter, mut sum, mut n, mut skip) = (AWeight::new(), 0.0f64, 0usize, 2);
    while Instant::now() < st.lock().unwrap().until {
        let _ = event.wait_for_event(50);
        while cap.get_next_packet_size().map_err(e)?.unwrap_or(0) > 0 {
            cap.read_from_device_to_deque(&mut raw).map_err(e)?;
        }
        while raw.len() >= 4 {
            let b = [raw.pop_front().unwrap(), raw.pop_front().unwrap(), raw.pop_front().unwrap(), raw.pop_front().unwrap()];
            let v = filter.step(f32::from_le_bytes(b) as f64);
            sum += v * v;
            n += 1;
            if n == FRAME {
                // the first values carry the filter's and the driver's start-up
                if skip > 0 {
                    skip -= 1;
                } else {
                    let mut g = st.lock().unwrap();
                    g.levels.push_back((Instant::now(), (10.0 * (sum / n as f64).max(1e-14).log10()) as f32));
                    if g.levels.len() > 400 {
                        g.levels.pop_front();
                    }
                }
                (sum, n) = (0.0, 0);
            }
        }
    }
    let _ = client.stop_stream();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn gain(hz: f64) -> f64 {
        let (mut f, mut i, mut o) = (AWeight::new(), 0.0, 0.0);
        for k in 0..RATE {
            let s = (k as f64 * hz * std::f64::consts::TAU / RATE as f64).sin();
            let v = f.step(s);
            if k > RATE / 2 {
                i += s * s;
                o += v * v;
            }
        }
        10.0 * (o / i).log10()
    }

    #[test]
    fn follows_the_a_curve() {
        for (hz, want) in [(100.0, -19.1), (250.0, -8.6), (1000.0, 0.0), (4000.0, 1.0)] {
            let g = gain(hz);
            assert!((g - want).abs() < 0.5, "{hz} Hz: {g}");
        }
    }

    #[test]
    fn a_short_noise_does_not_move_the_level_but_shows() {
        let mut v = vec![-50.0; 20];
        v.extend([-20.0; 4]);
        let l = steady(v).unwrap();
        assert_eq!(l.db, -50.0);
        assert!(l.spread > 20.0);
        assert!(steady(vec![-50.0; 3]).is_none());
    }
}
