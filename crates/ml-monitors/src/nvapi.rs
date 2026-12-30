//! Raw access to a monitor's cable through NVIDIA's driver. Layouts and ids from NVIDIA's public nvapi.h; checked on an RTX 3090.

use crate::ddc::Bus;
use std::{ffi::c_void, sync::OnceLock};
use windows_sys::Win32::System::LibraryLoader::{GetProcAddress, LoadLibraryExW, LOAD_LIBRARY_SEARCH_SYSTEM32};

type Gpu = *mut c_void;

#[repr(C)]
struct I2c {
    version: u32,
    display_mask: u32,
    ddc_port: u8,
    addr: u8,
    reg: *const u8,
    reg_size: u32,
    data: *mut u8,
    size: u32,
    speed: u32,
    speed_khz: u32,
    port: u8,
    port_set: u32,
}

#[repr(C)]
struct Edid {
    version: u32,
    data: [u8; 256],
    size: u32,
    id: u32,
    offset: u32,
}

struct Api {
    gpus: Vec<usize>,
    connected: unsafe extern "C" fn(Gpu, *mut u32) -> i32,
    edid: unsafe extern "C" fn(Gpu, u32, *mut Edid) -> i32,
    write: unsafe extern "C" fn(Gpu, *mut I2c, *mut [u32; 4]) -> i32,
    read: unsafe extern "C" fn(Gpu, *mut I2c, *mut [u32; 4]) -> i32,
}

/// None on a PC without an NVIDIA card. Loaded once, from the system folder only.
fn api() -> Option<&'static Api> {
    static API: OnceLock<Option<Api>> = OnceLock::new();
    API.get_or_init(|| unsafe {
        let name: Vec<u16> = "nvapi64.dll\0".encode_utf16().collect();
        let dll = LoadLibraryExW(name.as_ptr(), std::ptr::null_mut(), LOAD_LIBRARY_SEARCH_SYSTEM32);
        if dll.is_null() {
            return None;
        }
        let query: unsafe extern "C" fn(u32) -> *const c_void = std::mem::transmute(GetProcAddress(dll, c"nvapi_QueryInterface".as_ptr() as *const u8)?);
        let f = |id: u32| Some(query(id)).filter(|p| !p.is_null());
        let init: unsafe extern "C" fn() -> i32 = std::mem::transmute(f(0x0150_e828)?);
        let list: unsafe extern "C" fn(*mut Gpu, *mut u32) -> i32 = std::mem::transmute(f(0xe5ac_921f)?);
        let (mut gpus, mut n) = ([std::ptr::null_mut(); 64], 0u32);
        if init() != 0 || list(gpus.as_mut_ptr(), &mut n) != 0 {
            return None;
        }
        Some(Api {
            gpus: gpus[..(n as usize).min(64)].iter().map(|g| *g as usize).collect(),
            connected: std::mem::transmute::<*const c_void, unsafe extern "C" fn(Gpu, *mut u32) -> i32>(f(0x1730_bfc9)?),
            edid: std::mem::transmute::<*const c_void, unsafe extern "C" fn(Gpu, u32, *mut Edid) -> i32>(f(0x37d3_2e69)?),
            write: std::mem::transmute::<*const c_void, unsafe extern "C" fn(Gpu, *mut I2c, *mut [u32; 4]) -> i32>(f(0x283a_c65a)?),
            read: std::mem::transmute::<*const c_void, unsafe extern "C" fn(Gpu, *mut I2c, *mut [u32; 4]) -> i32>(f(0x4d7b_0709)?),
        })
    })
    .as_ref()
}

/// One connected output.
pub struct Output {
    gpu: usize,
    mask: u32,
    pub edid: Vec<u8>,
}

fn version<T>() -> u32 {
    std::mem::size_of::<T>() as u32 | 3 << 16
}

pub fn outputs() -> Vec<Output> {
    let Some(a) = api() else { return vec![] };
    let mut out = Vec::new();
    for &gpu in &a.gpus {
        let mut on = 0u32;
        if unsafe { (a.connected)(gpu as Gpu, &mut on) } != 0 {
            continue;
        }
        for mask in (0..32).map(|b| 1u32 << b).filter(|m| on & m != 0) {
            let mut e = Edid { version: version::<Edid>(), data: [0; 256], size: 0, id: 0, offset: 0 };
            if unsafe { (a.edid)(gpu as Gpu, mask, &mut e) } == 0 {
                out.push(Output { gpu, mask, edid: e.data[..128].to_vec() });
            }
        }
    }
    out
}

impl Output {
    fn call(&self, addr: u8, reg: Option<&u8>, data: *mut u8, size: usize, write: bool) -> Result<(), String> {
        let a = api().ok_or("no NVIDIA driver")?;
        let mut i = I2c {
            version: version::<I2c>(), display_mask: self.mask, ddc_port: 1, addr, reg: reg.map_or(std::ptr::null(), |r| r), reg_size: reg.is_some() as u32,
            data, size: size as u32, speed: 0xffff, speed_khz: 0, port: 0, port_set: 0,
        };
        let mut extra = [0u32; 4];
        // SAFETY: `data` has `size` bytes and both live until the call returns
        let r = unsafe { (if write { a.write } else { a.read })(self.gpu as Gpu, &mut i, &mut extra) };
        if r == 0 { Ok(()) } else { Err(format!("no answer (NVAPI {r})")) }
    }
}

impl Bus for Output {
    fn write(&self, addr: u8, data: &[u8]) -> Result<(), String> {
        let (reg, rest) = data.split_first().ok_or("nothing to send")?;
        let mut rest = rest.to_vec();
        self.call(addr & 0xfe, Some(reg), rest.as_mut_ptr(), rest.len(), true)
    }

    fn read(&self, addr: u8, n: usize) -> Result<Vec<u8>, String> {
        let mut v = vec![0u8; n];
        self.call(addr | 1, None, v.as_mut_ptr(), n, false)?;
        Ok(v)
    }
}
