use std::{io::Write, path::Path};
use tempfile::NamedTempFile;

#[tauri::command(async)]
pub fn export_txt(path: String, text: String) -> Result<(), String> {
    write_file(Path::new(&path), text.as_bytes())
}

#[tauri::command(async)]
pub fn export_document(path: String, bytes: Vec<u8>) -> Result<(), String> {
    write_file(Path::new(&path), &bytes)
}

fn destination_dir(path: &Path) -> &Path {
    path.parent()
        .filter(|parent| !parent.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."))
}

fn write_file(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let mut temporary = NamedTempFile::new_in(destination_dir(path))
        .map_err(|error| format!("Couldn't create export: {error}"))?;
    temporary
        .write_all(bytes)
        .map_err(|error| format!("Couldn't write export: {error}"))?;
    temporary
        .persist(path)
        .map_err(|error| format!("Couldn't save export: {error}"))?;
    Ok(())
}
