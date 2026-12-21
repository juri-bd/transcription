use crate::{
    process::{command, ProcessingState},
    projects::ProjectStore,
};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
};
use tauri::{AppHandle, Manager, State};

const RECEIPT: &str = "runtime/installed-formulas.txt";
const MODEL: &str = "runtime/models/ggml-large-v3-turbo-q5_0.bin";
const SPEAKER_MODELS: &str = "runtime/models/diarization";
const SPEAKER_RUNTIME: &str = "runtime/tools/sherpa-onnx";

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UninstallItems {
    application: bool,
    projects: bool,
    whisper_model: bool,
    speaker_tools: bool,
    whisper_tool: bool,
    ffmpeg_tool: bool,
}

#[derive(Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UninstallResult {
    projects_removed: bool,
    errors: Vec<String>,
}

// Only the app installed by our installer, or its copy in /Applications,
// can remove itself. Development builds are never treated as installed apps.
#[cfg(target_os = "macos")]
fn installed_app(app: &AppHandle) -> Option<PathBuf> {
    let executable = std::env::current_exe().ok()?;
    let bundle = executable.parent()?.parent()?.parent()?;
    let user_app = app
        .path()
        .home_dir()
        .ok()?
        .join("Applications/Transcription.app");
    if bundle != user_app && bundle != Path::new("/Applications/Transcription.app") {
        return None;
    }
    if !fs::symlink_metadata(bundle).ok()?.is_dir() {
        return None;
    }
    Some(bundle.to_owned())
}

#[cfg(not(target_os = "macos"))]
fn installed_app(_: &AppHandle) -> Option<PathBuf> {
    None
}

fn owned_formula(root: &Path, formula: &str) -> bool {
    if !fs::symlink_metadata(root).is_ok_and(|metadata| metadata.is_dir())
        || !fs::symlink_metadata(root.join("runtime")).is_ok_and(|metadata| metadata.is_dir())
        || !fs::symlink_metadata(root.join(RECEIPT)).is_ok_and(|metadata| metadata.is_file())
    {
        return false;
    }
    fs::read_to_string(root.join(RECEIPT))
        .is_ok_and(|text| text.lines().any(|line| line == formula))
}

// Every path is supplied by the backend, relative to the app data directory.
// Refuse symlinks along the path so even a redirected folder cannot erase
// recordings or other files outside the application's own storage.
pub(crate) fn remove_managed(root: &Path, relative: &str) -> Result<(), String> {
    let mut path = root.to_path_buf();
    match fs::symlink_metadata(&path) {
        Ok(metadata) if metadata.is_dir() => {}
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(()),
        _ => return Err("The application data directory is not a regular directory.".into()),
    }
    for component in Path::new(relative).components() {
        if !matches!(component, std::path::Component::Normal(_)) {
            return Err("Invalid application data path.".into());
        }
        path.push(component);
        match fs::symlink_metadata(&path) {
            Ok(metadata) if metadata.file_type().is_symlink() => {
                return Err(format!(
                    "Refusing to remove a redirected path: {}",
                    path.display()
                ))
            }
            Ok(_) => {}
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(()),
            Err(error) => return Err(error.to_string()),
        }
    }
    if path.is_dir() {
        fs::remove_dir_all(path)
    } else {
        fs::remove_file(path)
    }
    .map_err(|error| error.to_string())
}

#[tauri::command]
pub fn uninstall_items(app: AppHandle) -> Result<UninstallItems, String> {
    let root = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?;
    Ok(UninstallItems {
        application: installed_app(&app).is_some(),
        projects: root.join("projects").is_dir(),
        whisper_model: root.join(MODEL).is_file(),
        speaker_tools: root.join(SPEAKER_MODELS).exists() || root.join(SPEAKER_RUNTIME).exists(),
        whisper_tool: cfg!(target_os = "macos") && owned_formula(&root, "whisper.cpp"),
        ffmpeg_tool: cfg!(target_os = "macos") && owned_formula(&root, "ffmpeg"),
    })
}

fn uninstall_formula(root: &Path, formula: &str) -> Result<(), String> {
    if !cfg!(target_os = "macos") || !owned_formula(root, formula) {
        return Err(format!(
            "{formula} was not recorded as installed by Transcription."
        ));
    }
    let installed = command("brew")
        .env("HOMEBREW_NO_AUTO_UPDATE", "1")
        .args(["list", "--formula"])
        .output()
        .map_err(|error| error.to_string())?;
    if !installed.status.success() {
        return Err(String::from_utf8_lossy(&installed.stderr).trim().to_owned());
    }
    if String::from_utf8_lossy(&installed.stdout)
        .lines()
        .any(|line| line.trim() == formula)
    {
        let output = command("brew")
            .env("HOMEBREW_NO_AUTO_UPDATE", "1")
            .env("HOMEBREW_NO_AUTOREMOVE", "1")
            .args(["uninstall", formula])
            .output()
            .map_err(|error| error.to_string())?;
        if !output.status.success() {
            return Err(String::from_utf8_lossy(&output.stderr).trim().to_owned());
        }
    }
    // Retain receipts for other packages, including when a later removal fails.
    let receipt = root.join(RECEIPT);
    let remaining = fs::read_to_string(&receipt).map_err(|error| error.to_string())?;
    let remaining = remaining
        .lines()
        .filter(|line| !line.is_empty() && *line != formula)
        .collect::<Vec<_>>()
        .join("\n");
    if remaining.is_empty() {
        remove_managed(root, RECEIPT)
    } else {
        use std::io::Write;
        let mut temporary = tempfile::NamedTempFile::new_in(root.join("runtime"))
            .map_err(|error| error.to_string())?;
        writeln!(temporary, "{remaining}").map_err(|error| error.to_string())?;
        temporary
            .persist(receipt)
            .map_err(|error| error.to_string())?;
        Ok(())
    }
}

#[tauri::command]
pub async fn uninstall_selected(
    items: UninstallItems,
    app: AppHandle,
    store: State<'_, ProjectStore>,
    processing: State<'_, ProcessingState>,
) -> Result<UninstallResult, String> {
    let root = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?;
    let bundle = if items.application {
        Some(installed_app(&app).ok_or("The running application is not an installed copy.")?)
    } else {
        None
    };
    let store = store.inner().clone();
    let processing = processing.inner().clone();
    processing.start()?;
    let result = tauri::async_runtime::spawn_blocking(move || {
        let mut report = UninstallResult::default();
        if items.projects {
            match store.clear_saved_projects(&root) {
                Ok(()) => report.projects_removed = true,
                Err(error) => report.errors.push(format!("Saved transcriptions: {error}")),
            }
        }
        for (selected, path, label) in [
            (items.whisper_model, MODEL, "Whisper model"),
            (items.speaker_tools, SPEAKER_MODELS, "Speaker models"),
            (items.speaker_tools, SPEAKER_RUNTIME, "Speaker tools"),
        ] {
            if selected {
                if let Err(error) = remove_managed(&root, path) {
                    report.errors.push(format!("{label}: {error}"));
                }
            }
        }
        // FFmpeg can depend on Whisper, so remove it first. Homebrew checks
        // for installed dependents and will refuse to break them.
        for (selected, formula) in [
            (items.ffmpeg_tool, "ffmpeg"),
            (items.whisper_tool, "whisper.cpp"),
        ] {
            if selected {
                if let Err(error) = uninstall_formula(&root, formula) {
                    report.errors.push(format!("{formula}: {error}"));
                }
            }
        }
        let mut app_removed = false;
        if let Some(bundle) = bundle {
            if report.errors.is_empty() {
                match fs::remove_dir_all(bundle) {
                    Ok(()) => app_removed = true,
                    Err(error) => report.errors.push(format!("Application: {error}")),
                }
            } else {
                report
                    .errors
                    .push("Application kept so you can retry the remaining items.".into());
            }
        }
        (report, app_removed)
    })
    .await;
    processing.finish();
    let (report, app_removed) = result.map_err(|error| error.to_string())?;
    if app_removed {
        app.exit(0);
    }
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn removes_only_application_copies() {
        let temp = tempfile::tempdir().unwrap();
        let original = temp.path().join("recording.wav");
        fs::write(&original, b"original recording").unwrap();
        let root = temp.path().join("app-data");
        let projects = root.join("projects");
        fs::create_dir_all(&projects).unwrap();
        fs::copy(&original, projects.join("copy.wav")).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&original, projects.join("linked.wav")).unwrap();
        remove_managed(&root, "projects").unwrap();
        assert!(!projects.exists());
        assert_eq!(fs::read(&original).unwrap(), b"original recording");
        remove_managed(&root, "projects").unwrap();
        assert!(remove_managed(&root, "../recording.wav").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn refuses_redirected_project_directory() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("app-data");
        fs::create_dir(&root).unwrap();
        let originals = temp.path().join("originals");
        fs::create_dir(&originals).unwrap();
        fs::write(originals.join("recording.wav"), b"original").unwrap();
        std::os::unix::fs::symlink(&originals, root.join("projects")).unwrap();
        assert!(remove_managed(&root, "projects").is_err());
        assert!(originals.join("recording.wav").exists());
    }
}
