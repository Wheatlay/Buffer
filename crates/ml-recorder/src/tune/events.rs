//! Two questions to the Windows event log: did the PC go down without shutting down, did the graphics driver hang?

use windows_sys::Win32::System::EventLog::{EvtClose, EvtNext, EvtQuery, EvtQueryChannelPath, EvtQueryReverseDirection};

/// How many events of the System log match, 16 at most; None if the log cannot be read.
fn count(xpath: &str) -> Option<usize> {
    let w = |s: &str| s.encode_utf16().chain([0]).collect::<Vec<u16>>();
    unsafe {
        let q = EvtQuery(0, w("System").as_ptr(), w(xpath).as_ptr(), EvtQueryChannelPath | EvtQueryReverseDirection);
        if q == 0 {
            return None;
        }
        let (mut found, mut n) = ([0isize; 16], 0u32);
        if EvtNext(q, 16, found.as_mut_ptr(), 1000, 0, &mut n) == 0 {
            n = 0;
        }
        found[..n as usize].iter().for_each(|e| {
            EvtClose(*e);
        });
        EvtClose(q);
        Some(n as usize)
    }
}

fn query(provider: &str, id: u32, ms: u64) -> String {
    format!("*[System[Provider[@Name='{provider}'] and (EventID={id}) and TimeCreated[timediff(@SystemTime) <= {ms}]]]")
}

/// This Windows was started after a freeze, a reset or a power cut (Kernel-Power 41 is written at the next start).
pub fn went_down_hard(uptime_ms: u64) -> bool {
    count(&query("Microsoft-Windows-Kernel-Power", 41, uptime_ms + 60_000)).is_some_and(|n| n > 0)
}

/// Windows had to restart the graphics driver ("stopped responding and has recovered") in the last `ms`.
pub fn driver_hung(ms: u64) -> bool {
    count(&query("Display", 4101, ms)).is_some_and(|n| n > 0)
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_log_answers() {
        // any PC has started at least once; the queries themselves must be valid
        assert!(super::count("*[System[(EventID=6005 or EventID=7036 or EventID=1)]]").is_some_and(|n| n > 0));
        assert!(super::count(&super::query("Display", 4101, 1000)).is_some());
        assert!(super::count(&super::query("Microsoft-Windows-Kernel-Power", 41, 1000)).is_some());
    }
}
