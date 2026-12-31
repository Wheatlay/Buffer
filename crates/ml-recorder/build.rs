//! What Windows shows about the program: Task Manager and "Startup apps" take the name from here. Without it they show
//! "buffer-recorder.exe", although it runs everything in the background, also with recording off.
fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=../../src-tauri/icons/icon.ico");
    if std::env::var("CARGO_CFG_WINDOWS").is_ok() {
        let mut r = tauri_winres::WindowsResource::new();
        r.set_icon("../../src-tauri/icons/icon.ico").set("ProductName", "Buffer").set("FileDescription", "Buffer background service").set("OriginalFilename", "buffer-recorder.exe");
        r.compile().expect("the program's version information");
    }
}
