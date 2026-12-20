#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod diarization;
mod export;
mod prepared_exports;
mod process;
mod projects;
mod transcription;

use prepared_exports::PreparedExports;
use process::ProcessingState;
use projects::ProjectStore;
use tauri::Manager;

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .manage(ProcessingState::default())
        .manage(PreparedExports::default())
        .manage(ProjectStore::default())
        .setup(|app| {
            if !cfg!(debug_assertions) {
                process::set_runtime_dir(app.path().app_data_dir()?.join("runtime"));
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            transcription::start_transcription,
            transcription::cancel_transcription,
            export::export_txt,
            export::export_srt,
            export::export_document,
            export::export_video,
            export::cancel_video_export,
            prepared_exports::prepare_video_exports,
            prepared_exports::clear_prepared_exports,
            prepared_exports::pause_prepared_exports,
            projects::import_project,
            projects::list_projects,
            projects::open_project,
            projects::restore_project,
            projects::save_project,
            projects::rename_project,
            projects::delete_project,
        ])
        .build(tauri::generate_context!())
        .expect("failed to build transcription app")
        .run(|app, event| match event {
            // Route an OS Quit request through the window's autosave handler.
            // Programmatic restarts retain their usual behavior.
            tauri::RunEvent::ExitRequested {
                code: None, api, ..
            } => {
                if let Some(window) = app.get_webview_window("main") {
                    if window.close().is_ok() {
                        api.prevent_exit();
                    }
                }
            }
            tauri::RunEvent::Exit => {
                let _ = app.state::<ProcessingState>().cancel();
                let _ = app.state::<PreparedExports>().clear();
            }
            _ => {}
        });
}
