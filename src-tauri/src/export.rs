use crate::{
    prepared_exports::{PreparedExports, VideoRequest},
    process::{command, run_process, ProcessingState},
};
use serde::{Deserialize, Serialize};
use std::{
    fmt::Write as _,
    io::{Read, Write as _},
    path::{Path, PathBuf},
    process::Command,
};
use tauri::{ipc::Channel, State};
use tempfile::{NamedTempFile, TempPath};

#[derive(Clone, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Segment {
    start_ms: u64,
    end_ms: u64,
    text: String,
    #[serde(default)]
    character_starts_ms: Vec<u64>,
}

#[derive(Clone, Default, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum VideoQuality {
    Smaller,
    #[default]
    Standard,
    High,
}

#[derive(Clone, Default, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum CaptionSize {
    #[default]
    Preview,
    Small,
    Standard,
    Large,
}

#[derive(Clone, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct CaptionLayout {
    x: f64,
    y: f64,
    font_size: f64,
}

impl Default for CaptionLayout {
    fn default() -> Self {
        Self {
            x: 0.5,
            y: 0.88,
            font_size: 0.045,
        }
    }
}

#[derive(Clone, Deserialize, PartialEq)]
#[serde(default, rename_all = "camelCase")]
pub struct VideoOptions {
    pub(crate) resolution: Option<u32>,
    quality: VideoQuality,
    caption_size: CaptionSize,
    caption_layout: CaptionLayout,
}

impl Default for VideoOptions {
    fn default() -> Self {
        Self {
            resolution: Some(1080),
            quality: VideoQuality::Standard,
            caption_size: CaptionSize::Preview,
            caption_layout: CaptionLayout::default(),
        }
    }
}

impl VideoOptions {
    pub(crate) fn for_preparation(caption_layout: CaptionLayout) -> Self {
        Self {
            caption_layout,
            ..Self::default()
        }
    }

    pub(crate) fn validate(&self) -> Result<(), String> {
        if !matches!(
            self.resolution,
            None | Some(360 | 480 | 720 | 1080 | 1440 | 2160)
        ) {
            return Err("Unsupported video resolution.".into());
        }
        let layout = &self.caption_layout;
        if !(0.06..=0.94).contains(&layout.x)
            || !(0.06..=0.94).contains(&layout.y)
            || !(0.018..=0.10).contains(&layout.font_size)
        {
            return Err("Invalid caption position or size.".into());
        }
        Ok(())
    }

    fn filter(&self) -> String {
        let resize = match self.resolution {
            Some(size) => format!("scale={size}:{size}:force_original_aspect_ratio=increase:force_divisible_by=2:reset_sar=1:flags=lanczos"),
            None => "pad=ceil(iw/2)*2:ceil(ih/2)*2".into(),
        };
        // Scale the footage first so the subtitle renderer works at the final resolution.
        format!("{resize},ass=captions.ass")
    }

    fn font_size(&self) -> f64 {
        match self.caption_size {
            CaptionSize::Preview => self.caption_layout.font_size,
            CaptionSize::Small => 0.036,
            CaptionSize::Standard => 0.045,
            CaptionSize::Large => 0.058,
        }
    }

    fn crf(&self) -> &'static str {
        match self.quality {
            VideoQuality::Smaller => "26",
            VideoQuality::Standard => "20",
            VideoQuality::High => "17",
        }
    }

    fn hardware_quality(&self) -> &'static str {
        match self.quality {
            VideoQuality::Smaller => "50",
            VideoQuality::Standard => "65",
            VideoQuality::High => "80",
        }
    }
}

#[derive(Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ExportUpdate {
    Encoding,
    CpuFallback,
    SavingPrepared,
    CacheMiss,
    Progress { percent: u8 },
}

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ExportOutcome {
    Completed,
    Cancelled,
}

#[tauri::command(async)]
pub fn export_txt(path: String, text: String) -> Result<(), String> {
    write_file(Path::new(&path), text.as_bytes())
}

#[tauri::command(async)]
pub fn export_srt(path: String, segments: Vec<Segment>) -> Result<(), String> {
    write_file(Path::new(&path), subtitles(&segments).as_bytes())
}

#[tauri::command(async)]
pub fn export_document(path: String, bytes: Vec<u8>) -> Result<(), String> {
    write_file(Path::new(&path), &bytes)
}

#[tauri::command]
pub async fn export_video(
    file_path: String,
    path: String,
    segments: Vec<Segment>,
    options: Option<VideoOptions>,
    on_event: Channel<ExportUpdate>,
    state: State<'_, ProcessingState>,
    cache: State<'_, PreparedExports>,
) -> Result<ExportOutcome, String> {
    let options = options.unwrap_or_default();
    options.validate()?;
    let state = state.inner().clone();
    let cache = cache.inner().clone();
    state.start()?;
    cache.set_foreground(true);
    let _ = on_event.send(ExportUpdate::Encoding);
    tauri::async_runtime::spawn_blocking(move || {
        let destination = PathBuf::from(path);
        let result = (|| {
            let request = VideoRequest::new(Path::new(&file_path), segments, options)?;
            if destination.canonicalize().ok().as_ref() == Some(&request.source) {
                return Err(
                    "Choose a different filename so the original video is preserved.".into(),
                );
            }
            let mut emit = |update| {
                let _ = on_event.send(update);
            };
            if let Some(file) = cache.find_or_cancel(&request, &state, &mut emit)? {
                emit(ExportUpdate::SavingPrepared);
                return copy_prepared(file.as_ref(), &destination, &state, &mut emit);
            }
            if state.is_cancelled() {
                return Err("Export cancelled.".into());
            }
            emit(ExportUpdate::CacheMiss);
            render_video(
                &request.source,
                &destination,
                &request.segments,
                &request.options,
                &state,
                emit,
            )
        })();
        let cancelled = state.finish();
        cache.set_foreground(false);
        if cancelled {
            return Ok(ExportOutcome::Cancelled);
        }
        result?
            .persist(&destination)
            .map_err(|error| format!("Couldn't save video: {error}"))?;
        Ok(ExportOutcome::Completed)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub fn cancel_video_export(state: State<'_, ProcessingState>) -> Result<(), String> {
    state.cancel()
}

fn copy_prepared(
    source: &Path,
    destination: &Path,
    state: &ProcessingState,
    mut emit: impl FnMut(ExportUpdate),
) -> Result<TempPath, String> {
    let mut input = std::fs::File::open(source).map_err(|error| error.to_string())?;
    let size = input.metadata().map_err(|error| error.to_string())?.len();
    let mut output =
        NamedTempFile::new_in(destination_dir(destination)).map_err(|error| error.to_string())?;
    let mut buffer = vec![0; 1024 * 1024];
    let mut copied = 0u64;
    let mut last_percent = 0;
    while !state.is_cancelled() {
        let count = input.read(&mut buffer).map_err(|error| error.to_string())?;
        if count == 0 {
            break;
        }
        output
            .write_all(&buffer[..count])
            .map_err(|error| error.to_string())?;
        copied += count as u64;
        let percent = (copied.saturating_mul(100) / size.max(1)).min(99) as u8;
        if percent > last_percent {
            last_percent = percent;
            emit(ExportUpdate::Progress { percent });
        }
    }
    Ok(output.into_temp_path())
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

fn timestamp(milliseconds: u64) -> String {
    let hours = milliseconds / 3_600_000;
    let minutes = (milliseconds / 60_000) % 60;
    let seconds = (milliseconds / 1_000) % 60;
    let millis = milliseconds % 1_000;
    format!("{hours:02}:{minutes:02}:{seconds:02},{millis:03}")
}

fn subtitles(segments: &[Segment]) -> String {
    let mut srt = String::new();
    let mut index = 1;
    for segment in segments {
        let text = segment
            .text
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .collect::<Vec<_>>()
            .join("\n");
        if text.is_empty() {
            continue;
        }
        let end_ms = segment.end_ms.max(segment.start_ms.saturating_add(1));
        writeln!(
            srt,
            "{index}\n{} --> {}\n{text}\n",
            timestamp(segment.start_ms),
            timestamp(end_ms)
        )
        .unwrap();
        index += 1;
    }
    srt
}

fn ass_timestamp(centiseconds: u64) -> String {
    format!(
        "{}:{:02}:{:02}.{:02}",
        centiseconds / 360_000,
        (centiseconds / 6_000) % 60,
        (centiseconds / 100) % 60,
        centiseconds % 100
    )
}

fn typed_ass_text(segment: &Segment, end_ms: u64) -> String {
    let count = segment.text.chars().count();
    let leading = segment
        .text
        .chars()
        .take_while(|character| character.is_whitespace())
        .count();
    let timings = &segment.character_starts_ms;
    let valid_timings = timings.len() == count && timings.windows(2).all(|pair| pair[0] <= pair[1]);
    let duration = segment.end_ms.saturating_sub(segment.start_ms);
    let display_duration = end_ms.saturating_sub(segment.start_ms);
    // About 250 ms to read the final word, 500 ms extra, and a frame margin.
    // Short cues reveal immediately if their full duration is needed.
    let lead = 300.min(display_duration * 20 / 100);
    let hold = 800.min(display_duration);
    let raw_time = |index: usize| {
        if valid_timings {
            timings[index]
        } else {
            segment.start_ms + duration * index as u64 / count.max(1) as u64
        }
    };
    let shifted = |time: u64| {
        time.saturating_sub(segment.start_ms)
            .min(display_duration)
            .saturating_sub(lead)
    };
    let last_index = leading + segment.text.trim().chars().count().saturating_sub(1);
    let span = shifted(raw_time(last_index)).max(1);
    let available = span.min(display_duration.saturating_sub(hold));
    let start_cs = segment.start_ms / 10;
    let mut text = String::new();
    for (index, character) in segment.text.trim().chars().enumerate() {
        let index = leading + index;
        let time = segment.start_ms + shifted(raw_time(index)).saturating_mul(available) / span;
        // ASS karaoke keeps all glyphs laid out with a transparent secondary
        // colour until their specified onset. The black box stays in place.
        let onset = time.div_ceil(10).saturating_sub(start_cs);
        write!(text, "{{\\kt{onset}\\k1}}").unwrap();
        match character {
            '\\' => text.push_str("\\\u{2060}"),
            '{' => text.push_str("\\{"),
            '}' => text.push_str("\\}"),
            '\n' => text.push_str("\\N"),
            '\r' => {}
            character => text.push(character),
        }
    }
    text
}

fn positioned_subtitles(segments: &[Segment], options: &VideoOptions, aspect: f64) -> String {
    let layout = &options.caption_layout;
    let height = 1000.0;
    let width = (height * aspect).round();
    let x = layout.x * width;
    let y = layout.y * height;
    let max_width = (2.0 * layout.x.min(1.0 - layout.x) - 0.02).clamp(0.10, 0.90);
    let left = ((layout.x - max_width / 2.0) * width).round();
    let right = ((1.0 - layout.x - max_width / 2.0) * width).round();
    // Arial's ASS font size includes its ascender/descender metrics, so convert from CSS em size.
    let font_size = options.font_size() * height * 1.12;
    let padding = font_size * 0.10;
    let mut ass = format!("[Script Info]\nScriptType: v4.00+\nPlayResX: {width:.0}\nPlayResY: {height:.0}\nWrapStyle: 0\nScaledBorderAndShadow: yes\n\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\nStyle: Caption,Arial,{font_size:.2},&H00FFFFFF,&HFFFFFFFF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,3,{padding:.2},0,5,{left:.0},{right:.0},0,1\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n");
    for (index, segment) in segments.iter().enumerate() {
        if segment.text.trim().is_empty() {
            continue;
        }
        // The newest cue takes precedence if Whisper produces overlapping timestamps.
        let end_ms = segments
            .get(index + 1)
            .map_or(segment.end_ms, |next| segment.end_ms.min(next.start_ms));
        if end_ms <= segment.start_ms {
            continue;
        }
        let start = ass_timestamp(segment.start_ms / 10);
        let end = ass_timestamp(end_ms.saturating_add(9) / 10);
        let text = typed_ass_text(segment, end_ms);
        writeln!(
            ass,
            "Dialogue: 0,{start},{end},Caption,,0,0,0,,{{\\an5\\pos({x:.0},{y:.0})}}{text}"
        )
        .unwrap();
    }
    ass
}

fn ratio(value: &str) -> Option<f64> {
    let (a, b) = value.split_once(':')?;
    let ratio = a.parse::<f64>().ok()? / b.parse::<f64>().ok()?;
    (ratio.is_finite() && ratio > 0.0).then_some(ratio)
}

fn subtitle_ffmpeg() -> Command {
    #[cfg(target_os = "macos")]
    for candidate in [
        "/opt/homebrew/opt/ffmpeg-full/bin/ffmpeg",
        "/usr/local/opt/ffmpeg-full/bin/ffmpeg",
    ] {
        if Path::new(candidate).is_file() {
            return command(candidate);
        }
    }
    command("ffmpeg")
}

pub(crate) fn render_video(
    source: &Path,
    destination: &Path,
    segments: &[Segment],
    options: &VideoOptions,
    state: &ProcessingState,
    mut emit: impl FnMut(ExportUpdate),
) -> Result<TempPath, String> {
    let source = source
        .canonicalize()
        .map_err(|error| format!("Couldn't open video: {error}"))?;
    if destination.canonicalize().ok().as_ref() == Some(&source) {
        return Err("Choose a different filename so the original video is preserved.".into());
    }
    if !segments
        .iter()
        .any(|segment| !segment.text.trim().is_empty())
    {
        return Err("There are no captions to export.".into());
    }
    let directory = destination_dir(destination)
        .canonicalize()
        .map_err(|error| format!("Couldn't open export folder: {error}"))?;
    let temp = tempfile::tempdir().map_err(|error| error.to_string())?;
    let output = tempfile::Builder::new()
        .prefix(".captioned-")
        .suffix(".mp4")
        .tempfile_in(directory)
        .map_err(|error| format!("Couldn't create video export: {error}"))?
        .into_temp_path();

    let mut duration = None;
    let mut width = 0.0;
    let mut height = 0.0;
    let mut aspect = None;
    let mut rotation = 0.0_f64;
    let mut probe = command("ffprobe");
    probe
        .args([
            "-v",
            "error",
            "-protocol_whitelist",
            "file,pipe",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=width,height,display_aspect_ratio:stream_side_data=rotation:format=duration",
            "-of",
            "default=noprint_wrappers=1",
        ])
        .arg(&source);
    run_process(probe, "FFprobe", state, |stderr, line| {
        if !stderr {
            if let Some((key, value)) = line.trim().split_once('=') {
                match key {
                    "duration" => {
                        duration = value
                            .parse::<f64>()
                            .ok()
                            .filter(|value| value.is_finite() && *value > 0.0)
                    }
                    "width" => width = value.parse::<f64>().unwrap_or(0.0),
                    "height" => height = value.parse::<f64>().unwrap_or(0.0),
                    "display_aspect_ratio" => aspect = ratio(value),
                    "rotation" => rotation = value.parse::<f64>().unwrap_or(0.0),
                    _ => {}
                }
            }
        }
    })?;
    if state.is_cancelled() {
        return Ok(output);
    }
    let mut aspect = aspect.unwrap_or(width / height);
    if !aspect.is_finite() || aspect <= 0.0 {
        return Err("Couldn't determine the video aspect ratio.".into());
    }
    if (rotation.abs() % 180.0 - 90.0).abs() < 1.0 {
        aspect = 1.0 / aspect;
    }
    std::fs::write(
        temp.path().join("captions.ass"),
        positioned_subtitles(segments, options, aspect),
    )
    .map_err(|error| error.to_string())?;

    // A fixed relative subtitle filename avoids platform-specific filter escaping.
    let filter = options.filter();
    let encode = |hardware: bool, emit: &mut dyn FnMut(ExportUpdate)| {
        let mut ffmpeg = subtitle_ffmpeg();
        ffmpeg
            .current_dir(temp.path())
            .args([
                "-nostdin",
                "-hide_banner",
                "-loglevel",
                "error",
                "-protocol_whitelist",
                "file,pipe",
                "-i",
            ])
            .arg(&source)
            .args(["-map", "0:v:0", "-map", "0:a?", "-vf", &filter]);
        if hardware {
            ffmpeg.args([
                "-c:v",
                "h264_videotoolbox",
                "-allow_sw",
                "0",
                "-q:v",
                options.hardware_quality(),
                "-profile:v",
                "high",
            ]);
        } else {
            ffmpeg.args(["-c:v", "libx264", "-preset", "fast", "-crf", options.crf()]);
        }
        ffmpeg
            .args([
                "-pix_fmt",
                "yuv420p",
                "-c:a",
                "aac",
                "-b:a",
                "160k",
                "-movflags",
                "+faststart",
                "-progress",
                "pipe:1",
                "-nostats",
                "-y",
                "-f",
                "mp4",
            ])
            .arg(&output);
        let mut last_percent = 0;
        run_process(ffmpeg, "FFmpeg video export", state, |stderr, line| {
            if stderr {
                return;
            }
            if let (Some(duration), Some(time)) =
                (duration, line.trim().strip_prefix("out_time_us="))
            {
                if let Ok(microseconds) = time.parse::<i64>() {
                    let percent = ((microseconds as f64 / 1_000_000.0 / duration) * 100.0)
                        .clamp(0.0, 99.0) as u8;
                    if percent > last_percent {
                        last_percent = percent;
                        emit(ExportUpdate::Progress { percent });
                    }
                }
            }
        })
    };

    let result = if cfg!(target_os = "macos") {
        match encode(true, &mut emit) {
            Err(_) if !state.is_cancelled() => {
                emit(ExportUpdate::CpuFallback);
                encode(false, &mut emit)
            }
            result => result,
        }
    } else {
        encode(false, &mut emit)
    };
    result.map_err(|error| {
        if error.contains("No such filter") && error.contains("ass") {
            format!("Video export requires FFmpeg with the ASS subtitle filter (libass). On macOS, install ffmpeg-full.\n{error}")
        } else { error }
    })?;
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn typing_uses_character_onsets_and_transparent_future_text() {
        let segment = Segment {
            start_ms: 1000,
            end_ms: 3000,
            text: "Hé!".into(),
            character_starts_ms: vec![1050, 1500, 2950],
        };
        assert_eq!(
            typed_ass_text(&segment, 3000),
            "{\\kt0\\k1}H{\\kt15\\k1}é{\\kt120\\k1}!"
        );
        let ass = positioned_subtitles(&[segment], &VideoOptions::default(), 16.0 / 9.0);
        assert!(ass.contains("&H00FFFFFF,&HFFFFFFFF,&H00000000,&H00000000"));
    }

    #[test]
    fn short_captions_use_their_entire_duration_for_reading() {
        let segment = Segment {
            start_ms: 1000,
            end_ms: 1600,
            text: "Yes".into(),
            character_starts_ms: vec![1050, 1200, 1500],
        };
        assert_eq!(
            typed_ass_text(&segment, 1600),
            "{\\kt0\\k1}Y{\\kt0\\k1}e{\\kt0\\k1}s"
        );
    }

    #[test]
    #[ignore = "requires FFmpeg with libass and benchmark recording"]
    fn exports_captioned_interview_sample() {
        let directory = tempfile::tempdir().unwrap();
        let recording = Path::new(env!("CARGO_MANIFEST_DIR")).join("../benchmarks/interview.mp4");
        let sample = directory.path().join("sample.mp4");
        let destination = directory.path().join("captioned.mp4");
        assert!(command("ffmpeg")
            .args(["-nostdin", "-loglevel", "error", "-i"])
            .arg(recording)
            .args(["-t", "15", "-c", "copy"])
            .arg(&sample)
            .status()
            .unwrap()
            .success());
        let state = ProcessingState::default();
        let segments = [Segment {
            start_ms: 0,
            end_ms: 15_000,
            text: "Edited subtitle".into(),
            character_starts_ms: Vec::new(),
        }];
        state.start().unwrap();
        let mut fallback = false;
        let mut progressed = false;
        let output = render_video(
            &sample,
            &destination,
            &segments,
            &VideoOptions::default(),
            &state,
            |update| match update {
                ExportUpdate::CpuFallback => fallback = true,
                ExportUpdate::Progress { percent } if percent > 0 => progressed = true,
                _ => {}
            },
        )
        .unwrap();
        assert!(!state.finish());
        assert!(progressed);
        output.persist(&destination).unwrap();
        let probe = command("ffprobe")
            .args([
                "-v",
                "error",
                "-show_entries",
                "stream=codec_name,width,height,pix_fmt",
                "-of",
                "json",
            ])
            .arg(&destination)
            .output()
            .unwrap();
        assert!(probe.status.success());
        let probe: serde_json::Value = serde_json::from_slice(&probe.stdout).unwrap();
        let streams = probe["streams"].as_array().unwrap();
        assert!(streams.iter().any(|stream| stream["codec_name"] == "h264"
            && stream["width"] == 1920
            && stream["height"] == 1080
            && stream["pix_fmt"] == "yuv420p"));
        assert!(streams.iter().any(|stream| stream["codec_name"] == "aac"));
        println!("Captioned MP4 exported successfully; CPU fallback: {fallback}");
    }

    #[test]
    fn scales_before_rendering_captions() {
        let options = VideoOptions::default();
        assert!(options.filter().starts_with("scale=1080:1080:"));
        assert!(options.filter().contains("flags=lanczos,ass=captions.ass"));
        assert_eq!(options.font_size(), CaptionLayout::default().font_size);
        assert_eq!(options.crf(), "20");
        assert_eq!(options.hardware_quality(), "65");
        let custom = VideoOptions {
            resolution: Some(480),
            quality: VideoQuality::High,
            caption_size: CaptionSize::Large,
            ..VideoOptions::default()
        };
        assert!(custom.filter().starts_with("scale=480:480:"));
        assert_eq!(custom.font_size(), 0.058);
        assert_eq!(custom.crf(), "17");
        assert_eq!(custom.hardware_quality(), "80");
    }

    #[test]
    fn exports_preview_position_and_size_in_ass() {
        let options = VideoOptions {
            caption_layout: CaptionLayout {
                x: 0.4,
                y: 0.3,
                font_size: 0.06,
            },
            ..VideoOptions::default()
        };
        let segments = [Segment {
            start_ms: 0,
            end_ms: 1_500,
            text: "Edited {caption}\nSecond line".into(),
            character_starts_ms: Vec::new(),
        }];
        let ass = positioned_subtitles(&segments, &options, 16.0 / 9.0);
        assert!(ass.contains("PlayResX: 1778\nPlayResY: 1000"));
        assert!(ass.contains("Style: Caption,Arial,67.20,"));
        assert!(ass.contains("{\\an5\\pos(711,300)}{\\kt0\\k1}E"));
        assert!(ass.contains("\\{"));
        assert!(ass.contains("\\}"));
        assert!(ass.contains("\\N"));
    }

    #[test]
    fn creates_srt_from_edited_segments() {
        let segments = [
            Segment {
                start_ms: 0,
                end_ms: 1_275,
                text: "Goedemorgen!\nEdited caption.".into(),
                character_starts_ms: Vec::new(),
            },
            Segment {
                start_ms: 1_275,
                end_ms: 2_000,
                text: " ".into(),
                character_starts_ms: Vec::new(),
            },
            Segment {
                start_ms: 3_723_450,
                end_ms: 3_725_120,
                text: "Een café in Nederland".into(),
                character_starts_ms: Vec::new(),
            },
        ];
        assert_eq!(subtitles(&segments), "1\n00:00:00,000 --> 00:00:01,275\nGoedemorgen!\nEdited caption.\n\n2\n01:02:03,450 --> 01:02:05,120\nEen café in Nederland\n\n");
    }
}
