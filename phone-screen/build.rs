use std::{env, process::Command};
fn main() {
    println!("cargo:rerun-if-changed=res");
    let out = env::var("OUT_DIR").unwrap() + "/app.o";
    let windres = if Command::new("x86_64-w64-mingw32-windres").arg("--version").output().is_ok() { "x86_64-w64-mingw32-windres" } else { "windres" };
    let ok = Command::new(windres).args(["-I", "res", "res/app.rc", "-O", "coff", "-o", &out]).status().map(|s| s.success()).unwrap_or(false);
    assert!(ok, "windres failed");
    println!("cargo:rustc-link-arg-bins={out}");
}
