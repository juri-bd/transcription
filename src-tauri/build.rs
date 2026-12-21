fn main() {
    // The icons are embedded by generate_context!, so rebuild the executable
    // when an icon changes even if the Tauri configuration stays the same.
    println!("cargo:rerun-if-changed=icons/icon.png");
    println!("cargo:rerun-if-changed=icons/icon.ico");
    println!("cargo:rerun-if-changed=icons/icon.icns");
    tauri_build::build();
}
