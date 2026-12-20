use crate::{
    export::{render_video, CaptionLayout, ExportUpdate, Segment, VideoOptions},
    process::ProcessingState,
};
use serde::Serialize;
use std::{
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    thread,
    time::{Duration, SystemTime},
};
use tauri::{ipc::Channel, State};
use tempfile::TempPath;

#[derive(Clone, PartialEq)]
pub(crate) struct VideoRequest {
    pub source: PathBuf,
    pub segments: Arc<Vec<Segment>>,
    pub options: VideoOptions,
    source_size: u64,
    source_modified: Option<SystemTime>,
}

impl VideoRequest {
    pub fn new(
        source: &Path,
        segments: Vec<Segment>,
        options: VideoOptions,
    ) -> Result<Self, String> {
        options.validate()?;
        let source = source.canonicalize().map_err(|error| error.to_string())?;
        let metadata = fs::metadata(&source).map_err(|error| error.to_string())?;
        Ok(Self {
            source,
            segments: Arc::new(segments),
            options,
            source_size: metadata.len(),
            source_modified: metadata.modified().ok(),
        })
    }
}

struct ActiveRender {
    request: VideoRequest,
    processing: ProcessingState,
    percent: u8,
}

#[derive(Default)]
struct Cache {
    generation: u64,
    started: bool,
    foreground: bool,
    active: Option<ActiveRender>,
    ready: Vec<(VideoRequest, Arc<TempPath>)>,
}

#[derive(Clone, Default)]
pub struct PreparedExports(Arc<Mutex<Cache>>);

impl PreparedExports {
    pub fn clear(&self) -> Result<u64, String> {
        Ok(self.reset(true)?.generation)
    }

    fn reset(&self, discard_ready: bool) -> Result<PreparationState, String> {
        let mut cache = self.0.lock().unwrap();
        cache.generation += 1;
        cache.started = false;
        if discard_ready {
            cache.ready.clear();
        }
        if let Some(active) = &cache.active {
            active.processing.cancel()?;
        }
        Ok(PreparationState {
            generation: cache.generation,
            ready: cache
                .ready
                .iter()
                .filter_map(|(request, _)| request.options.resolution)
                .collect(),
        })
    }

    pub(crate) fn set_foreground(&self, active: bool) {
        self.0.lock().unwrap().foreground = active;
    }

    // A project may be deleted while its cancelled encoder is still exiting.
    // Wait for that process to release its managed media file on all platforms.
    pub(crate) fn release_project(&self, directory: &Path) -> Result<(), String> {
        let directory = directory
            .canonicalize()
            .map_err(|error| error.to_string())?;
        {
            let mut cache = self.0.lock().unwrap();
            cache
                .ready
                .retain(|(request, _)| !request.source.starts_with(&directory));
            if let Some(active) = &cache.active {
                if active.request.source.starts_with(&directory) {
                    active.processing.cancel()?;
                    cache.generation += 1;
                    cache.started = false;
                }
            }
        }
        while self
            .0
            .lock()
            .unwrap()
            .active
            .as_ref()
            .is_some_and(|active| active.request.source.starts_with(&directory))
        {
            thread::sleep(Duration::from_millis(25));
        }
        Ok(())
    }

    fn begin(&self, generation: u64, request: &VideoRequest, processing: &ProcessingState) -> bool {
        loop {
            {
                let mut cache = self.0.lock().unwrap();
                if cache.generation != generation {
                    return false;
                }
                if cache.active.is_none() && !cache.foreground {
                    cache.active = Some(ActiveRender {
                        request: request.clone(),
                        processing: processing.clone(),
                        percent: 0,
                    });
                    return true;
                }
            }
            thread::sleep(Duration::from_millis(25));
        }
    }

    // Reuse a completed render, or wait for the requested render if it is
    // already running. A different request cancels the speculative queue.
    pub(crate) fn find_or_cancel(
        &self,
        request: &VideoRequest,
        foreground: &ProcessingState,
        mut emit: impl FnMut(ExportUpdate),
    ) -> Result<Option<Arc<TempPath>>, String> {
        let mut last_percent = None;
        loop {
            let percent = {
                let cache = self.0.lock().unwrap();
                if foreground.is_cancelled() {
                    break;
                }
                if let Some((_, file)) = cache.ready.iter().find(|(key, _)| key == request) {
                    return Ok(Some(file.clone()));
                }
                match &cache.active {
                    Some(active)
                        if active.request == *request && !active.processing.is_cancelled() =>
                    {
                        active.percent
                    }
                    _ => break,
                }
            };
            if last_percent != Some(percent) {
                if last_percent.is_some_and(|last| percent < last) {
                    emit(ExportUpdate::CpuFallback);
                }
                emit(ExportUpdate::Progress { percent });
                last_percent = Some(percent);
            }
            thread::sleep(Duration::from_millis(100));
        }
        self.clear()?;
        while self.0.lock().unwrap().active.is_some() {
            thread::sleep(Duration::from_millis(25));
        }
        Ok(None)
    }

    fn prepare(
        &self,
        generation: u64,
        mut request: VideoRequest,
        mut emit: impl FnMut(PreparationUpdate),
    ) -> Result<bool, String> {
        {
            let mut cache = self.0.lock().unwrap();
            if cache.generation != generation || cache.started {
                return Ok(false);
            }
            cache.started = true;
            // A re-enabled optimizer can reuse either existing preset. Only
            // retain files matching the current source, text, and layout.
            cache.ready.retain(|(existing, _)| {
                let mut expected = request.clone();
                expected.options.resolution = existing.options.resolution;
                existing == &expected
            });
        }
        // The destination is only used to choose a temporary output directory.
        let placeholder = tempfile::NamedTempFile::new().map_err(|error| error.to_string())?;
        for resolution in [1080, 720] {
            request.options.resolution = Some(resolution);
            {
                let cache = self.0.lock().unwrap();
                if cache.generation != generation {
                    return Ok(false);
                }
                if cache.ready.iter().any(|(existing, _)| existing == &request) {
                    emit(PreparationUpdate {
                        resolution,
                        percent: 100,
                    });
                    continue;
                }
            }
            let processing = ProcessingState::default();
            processing.start()?;
            if !self.begin(generation, &request, &processing) {
                return Ok(false);
            }
            emit(PreparationUpdate {
                resolution,
                percent: 0,
            });
            let rendered = render_video(
                &request.source,
                placeholder.path(),
                &request.segments,
                &request.options,
                &processing,
                |update| {
                    let percent = match update {
                        ExportUpdate::Progress { percent } => percent,
                        ExportUpdate::CpuFallback => 0,
                        _ => return,
                    };
                    let mut cache = self.0.lock().unwrap();
                    if let Some(active) = &mut cache.active {
                        active.percent = percent;
                    }
                    if cache.generation == generation {
                        emit(PreparationUpdate {
                            resolution,
                            percent,
                        });
                    }
                },
            );
            let cancelled = processing.finish();
            {
                let mut cache = self.0.lock().unwrap();
                cache.active = None;
                if cancelled || cache.generation != generation {
                    return Ok(false);
                }
                cache.ready.push((request.clone(), Arc::new(rendered?)));
            }
            emit(PreparationUpdate {
                resolution,
                percent: 100,
            });
        }
        Ok(true)
    }
}

#[derive(Serialize)]
pub struct PreparationUpdate {
    resolution: u32,
    percent: u8,
}

#[derive(Serialize)]
pub struct PreparationState {
    generation: u64,
    ready: Vec<u32>,
}

#[tauri::command]
pub fn clear_prepared_exports(cache: State<'_, PreparedExports>) -> Result<u64, String> {
    cache.clear()
}

#[tauri::command]
pub fn pause_prepared_exports(
    cache: State<'_, PreparedExports>,
) -> Result<PreparationState, String> {
    cache.reset(false)
}

#[tauri::command]
pub async fn prepare_video_exports(
    file_path: String,
    segments: Vec<Segment>,
    caption_layout: CaptionLayout,
    generation: u64,
    on_event: Channel<PreparationUpdate>,
    cache: State<'_, PreparedExports>,
) -> Result<bool, String> {
    let cache = cache.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let options = VideoOptions::for_preparation(caption_layout);
        let request = VideoRequest::new(Path::new(&file_path), segments, options)?;
        cache.prepare(generation, request, |update| {
            let _ = on_event.send(update);
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::process::command;
    use std::sync::mpsc;

    #[test]
    #[ignore = "requires FFmpeg with libass and benchmark recording"]
    fn prepares_both_resolutions_reuses_active_render_and_invalidates() {
        let directory = tempfile::tempdir().unwrap();
        let sample = directory.path().join("sample.mp4");
        let recording = Path::new(env!("CARGO_MANIFEST_DIR")).join("../benchmarks/interview.mp4");
        assert!(command("ffmpeg")
            .args(["-nostdin", "-loglevel", "error", "-i"])
            .arg(recording)
            .args(["-t", "18", "-c", "copy"])
            .arg(&sample)
            .status()
            .unwrap()
            .success());
        let segments = serde_json::from_value(serde_json::json!([
            {"startMs": 0, "endMs": 18000, "text": "Test caption"}
        ]))
        .unwrap();
        let request = VideoRequest::new(&sample, segments, VideoOptions::default()).unwrap();
        let cache = PreparedExports::default();
        let generation = cache.clear().unwrap();
        let (sender, receiver) = mpsc::channel();
        let worker = {
            let cache = cache.clone();
            let request = request.clone();
            thread::spawn(move || {
                cache.prepare(generation, request, |update| {
                    let _ = sender.send(update);
                })
            })
        };
        assert_eq!(
            receiver
                .recv_timeout(Duration::from_secs(10))
                .unwrap()
                .resolution,
            1080
        );
        let foreground = ProcessingState::default();
        foreground.start().unwrap();
        cache.set_foreground(true);
        let full_hd = cache
            .find_or_cancel(&request, &foreground, |_| {})
            .unwrap()
            .unwrap();
        assert!(full_hd.exists());
        // Turning the optimizer off keeps the completed 1080p file and
        // cancels the queued 720p preparation, even before it starts.
        let paused = cache.reset(false).unwrap();
        assert_eq!(paused.ready, vec![1080]);
        cache.set_foreground(false);
        assert!(!worker.join().unwrap().unwrap());
        assert_eq!(
            cache
                .find_or_cancel(&request, &foreground, |_| {})
                .unwrap()
                .unwrap()
                .to_path_buf(),
            full_hd.to_path_buf()
        );

        let mut prepared_updates = Vec::new();
        assert!(cache
            .prepare(paused.generation, request.clone(), |update| {
                prepared_updates.push((update.resolution, update.percent));
            })
            .unwrap());
        assert!(prepared_updates.contains(&(1080, 100)));
        assert!(!prepared_updates
            .iter()
            .any(|&(resolution, percent)| resolution == 1080 && percent < 100));
        let mut hd_request = request.clone();
        hd_request.options.resolution = Some(720);
        let hd = cache
            .find_or_cancel(&hd_request, &foreground, |_| {})
            .unwrap()
            .unwrap();
        assert!(hd.exists());
        // Pausing after both presets finish preserves both files.
        let paused = cache.reset(false).unwrap();
        assert_eq!(paused.ready, vec![1080, 720]);
        assert!(full_hd.exists() && hd.exists());
        let full_hd_path = full_hd.to_path_buf();
        let hd_path = hd.to_path_buf();
        drop(full_hd);
        drop(hd);

        // A custom resolution must not reuse either prepared output.
        let mut custom = request.clone();
        custom.options.resolution = Some(480);
        assert!(cache
            .find_or_cancel(&custom, &foreground, |_| {})
            .unwrap()
            .is_none());
        assert!(!full_hd_path.exists());
        assert!(!hd_path.exists());
        foreground.finish();

        // Changing the transcript cancels the current generation.
        let generation = cache.clear().unwrap();
        let (sender, receiver) = mpsc::channel();
        let worker = {
            let cache = cache.clone();
            thread::spawn(move || {
                cache.prepare(generation, request, |update| {
                    let _ = sender.send(update);
                })
            })
        };
        receiver.recv_timeout(Duration::from_secs(10)).unwrap();
        let replacement = cache.clear().unwrap();
        assert_ne!(replacement, generation);
        assert!(!worker.join().unwrap().unwrap());
        assert!(cache.0.lock().unwrap().ready.is_empty());
        assert!(cache.0.lock().unwrap().active.is_none());
    }
}
