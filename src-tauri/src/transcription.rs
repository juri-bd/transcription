use crate::diarization::{align_transcript, detect_speakers, speaker_at, TimedSegment};
use crate::process::{command, run_process, runtime_dir, ProcessingState};
use serde::Serialize;
use std::{fs::File, io::Read, path::Path};
use tauri::{ipc::Channel, State};

#[derive(Clone, Debug, Serialize)]
#[serde(
    tag = "type",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum Update {
    Preparing,
    Transcribing,
    IdentifyingSpeakers,
    Segment {
        start_ms: u64,
        end_ms: u64,
        text: String,
        speaker: Option<u32>,
    },
    Progress {
        percent: u8,
    },
    SpeakerProgress {
        percent: u8,
    },
    TimedSegments {
        segments: Vec<TimedSegment>,
    },
    Warning {
        message: String,
    },
}

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    Completed,
    Cancelled,
}

#[tauri::command]
pub async fn start_transcription(
    file_path: String,
    language: String,
    separate_speakers: Option<bool>,
    speaker_count: Option<u32>,
    on_event: Channel<Update>,
    state: State<'_, ProcessingState>,
) -> Result<Outcome, String> {
    if !matches!(language.as_str(), "nl" | "en" | "auto") {
        return Err("Unsupported language.".into());
    }
    if speaker_count.is_some_and(|count| !(1..=20).contains(&count)) {
        return Err("Speaker count must be between 1 and 20.".into());
    }

    let state = state.inner().clone();
    state.start()?;
    let _ = on_event.send(Update::Preparing);
    tauri::async_runtime::spawn_blocking(move || {
        let result = transcribe(
            Path::new(&file_path),
            &language,
            separate_speakers.unwrap_or(false),
            speaker_count,
            &state,
            |update| {
                let _ = on_event.send(update);
            },
        );
        if state.finish() {
            Ok(Outcome::Cancelled)
        } else {
            result.map(|_| Outcome::Completed)
        }
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub fn cancel_transcription(state: State<'_, ProcessingState>) -> Result<(), String> {
    state.cancel()
}

fn transcribe(
    input: &Path,
    language: &str,
    separate_speakers: bool,
    speaker_count: Option<u32>,
    state: &ProcessingState,
    mut emit: impl FnMut(Update),
) -> Result<(), String> {
    let input = input
        .canonicalize()
        .map_err(|error| format!("Couldn't open media file: {error}"))?;
    if !input.is_file() {
        return Err("Select an audio or video file.".into());
    }

    let model = runtime_dir().join("models/ggml-large-v3-turbo-q5_0.bin");
    // Reading the header also materializes cloud-backed macOS files before
    // Whisper opens the model, avoiding invalid data from an evicted file.
    let mut magic = [0; 4];
    File::open(&model)
        .and_then(|mut file| file.read_exact(&mut magic))
        .map_err(|error| {
            format!(
                "Couldn't read Whisper model at {}: {error}",
                model.display()
            )
        })?;
    if u32::from_le_bytes(magic) != 0x67676d6c {
        return Err(format!(
            "Invalid Whisper model at {}. Download the model file again.",
            model.display()
        ));
    }
    if state.is_cancelled() {
        return Ok(());
    }

    let temp = tempfile::tempdir().map_err(|error| error.to_string())?;
    let wav = temp.path().join("audio.wav");
    let mut ffmpeg = command("ffmpeg");
    ffmpeg
        .args([
            "-nostdin",
            "-hide_banner",
            "-loglevel",
            "error",
            "-protocol_whitelist",
            "file,pipe",
            "-i",
        ])
        .arg(&input)
        .args([
            "-map",
            "0:a:0",
            "-vn",
            "-ac",
            "1",
            "-ar",
            "16000",
            "-c:a",
            "pcm_s16le",
            "-y",
        ])
        .arg(&wav);
    run_process(ffmpeg, "FFmpeg", state, |_, _| {})?;

    if state.is_cancelled() {
        return Ok(());
    }

    let turns = if separate_speakers {
        emit(Update::IdentifyingSpeakers);
        match detect_speakers(&wav, state, speaker_count, |percent| {
            emit(Update::SpeakerProgress { percent })
        }) {
            Ok(turns) if !turns.is_empty() => Some(turns),
            Err(message) if !state.is_cancelled() => {
                emit(Update::Warning {
                    message: format!("Speaker separation unavailable: {message}"),
                });
                None
            }
            _ => None,
        }
    } else {
        None
    };
    if state.is_cancelled() {
        return Ok(());
    }

    emit(Update::Transcribing);
    let tokens = temp.path().join("tokens");
    let mut whisper = command("whisper-cli");
    whisper
        .arg("-m")
        .arg(model)
        .arg("-f")
        .arg(&wav)
        .args(["-l", language, "-pp", "-ojf", "-of"])
        .arg(&tokens);
    run_process(whisper, "Whisper", state, |stderr, line| {
        if stderr {
            if let Some(percent) = parse_progress(line) {
                emit(Update::Progress { percent });
            }
        } else if let Some((start_ms, end_ms, text)) = parse_segment(line) {
            emit(Update::Segment {
                start_ms,
                end_ms,
                text: text.to_owned(),
                speaker: turns
                    .as_ref()
                    .and_then(|turns| speaker_at(start_ms, end_ms, turns)),
            });
        }
    })?;

    if !state.is_cancelled() {
        match align_transcript(
            &tokens.with_extension("json"),
            turns.as_deref().unwrap_or(&[]),
        ) {
            Ok(segments) if !segments.is_empty() => emit(Update::TimedSegments { segments }),
            Err(message) => emit(Update::Warning {
                message: format!("Couldn't refine word timing: {message}"),
            }),
            _ => {}
        }
    }
    Ok(())
}

fn parse_progress(line: &str) -> Option<u8> {
    let (_, value) = line.split_once("progress =")?;
    let value = value.trim().strip_suffix('%')?.trim();
    value.parse::<u8>().ok().filter(|percent| *percent <= 100)
}

fn parse_segment(line: &str) -> Option<(u64, u64, &str)> {
    let (timestamp, text) = line.trim().strip_prefix('[')?.split_once(']')?;
    let (start, end) = timestamp.split_once(" --> ")?;
    let start_ms = parse_timestamp(start)?;
    let end_ms = parse_timestamp(end)?;
    let text = text.trim();
    (end_ms >= start_ms && !text.is_empty()).then_some((start_ms, end_ms, text))
}

fn parse_timestamp(timestamp: &str) -> Option<u64> {
    let (hours, rest) = timestamp.split_once(':')?;
    let (minutes, rest) = rest.split_once(':')?;
    let (seconds, millis) = rest.split_once('.')?;
    let hours: u64 = hours.parse().ok()?;
    let minutes: u64 = minutes.parse().ok()?;
    let seconds: u64 = seconds.parse().ok()?;
    let milliseconds: u64 = millis.parse().ok()?;
    if minutes >= 60 || seconds >= 60 || millis.len() != 3 || milliseconds >= 1000 {
        return None;
    }
    hours
        .checked_mul(3_600_000)?
        .checked_add(minutes * 60_000 + seconds * 1_000 + milliseconds)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn extracts_segment_timing() {
        assert_eq!(
            parse_segment("[01:02:03.450 --> 01:02:05.120]  Hello world!\n"),
            Some((3_723_450, 3_725_120, "Hello world!"))
        );
        assert!(parse_segment("[00:00:02.000 --> 00:00:01.000] Invalid").is_none());
        assert!(parse_segment("[malformed --> timestamp] Invalid").is_none());
    }

    fn recording(name: &str) -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../benchmarks")
            .join(name)
    }

    #[test]
    #[ignore = "requires local speaker models, Whisper, FFmpeg and benchmark recording"]
    fn transcribes_interview_with_optional_two_speaker_separation() {
        let directory = tempfile::tempdir().unwrap();
        let sample = directory.path().join("interview.wav");
        let status = command("ffmpeg")
            .args(["-nostdin", "-loglevel", "error", "-ss", "95", "-i"])
            .arg(recording("interview.mp4"))
            .args(["-t", "45", "-vn", "-ac", "1", "-ar", "16000"])
            .arg(&sample)
            .status()
            .unwrap();
        assert!(status.success());

        for enabled in [true, false] {
            let state = ProcessingState::default();
            let mut identified = false;
            let mut segments = 0;
            let mut speakers = std::collections::BTreeSet::new();
            let mut timed_captions = 0;
            state.start().unwrap();
            transcribe(
                &sample,
                "nl",
                enabled,
                enabled.then_some(2),
                &state,
                |update| match update {
                    Update::IdentifyingSpeakers => identified = true,
                    Update::Segment { speaker, .. } => {
                        segments += 1;
                        assert_eq!(speaker.is_some(), enabled);
                    }
                    Update::TimedSegments { segments } => {
                        for segment in segments {
                            let value = serde_json::to_value(segment).unwrap();
                            let timings = value["characterStartsMs"].as_array().unwrap();
                            if !timings.is_empty() {
                                assert_eq!(
                                    timings.len(),
                                    value["text"].as_str().unwrap().chars().count()
                                );
                                assert!(timings
                                    .windows(2)
                                    .all(|pair| pair[0].as_u64() <= pair[1].as_u64()));
                                timed_captions += 1;
                            }
                            if let Some(speaker) = value["speaker"].as_u64() {
                                speakers.insert(speaker);
                            }
                        }
                    }
                    Update::Warning { message } => panic!("{message}"),
                    _ => {}
                },
            )
            .unwrap();
            assert!(!state.finish());
            assert!(segments > 0);
            assert!(timed_captions > 0);
            assert_eq!(identified, enabled);
            if enabled {
                assert!((1..=3).contains(&speakers.len()));
            } else {
                assert!(speakers.is_empty());
            }
        }
    }

    #[test]
    #[ignore = "requires local Whisper, FFmpeg, model and benchmark recording"]
    fn transcribes_existing_recording() {
        let state = ProcessingState::default();
        let mut segments = 0;
        let mut progress = Vec::new();
        state.start().unwrap();
        transcribe(
            &recording("dutch.wav"),
            "nl",
            false,
            None,
            &state,
            |update| match update {
                Update::Segment {
                    start_ms,
                    end_ms,
                    speaker,
                    ..
                } => {
                    assert!(end_ms >= start_ms && end_ms <= 774_000);
                    assert_eq!(speaker, None);
                    segments += 1;
                }
                Update::IdentifyingSpeakers => {
                    panic!("Diarization must be skipped when disabled");
                }
                Update::Progress { percent } => progress.push(percent),
                _ => {}
            },
        )
        .unwrap();
        assert!(!state.finish());
        assert!(segments > 10, "expected incremental transcript segments");
        assert!(progress.iter().any(|&percent| percent > 0 && percent < 100));
        assert_eq!(progress.last(), Some(&100));
        println!(
            "Received {segments} segments and {} progress updates",
            progress.len()
        );
    }

    #[test]
    #[ignore = "requires local Whisper, FFmpeg, model and benchmark recording"]
    fn cancels_transcription_of_video() {
        let state = ProcessingState::default();
        let mut received_segment = false;
        state.start().unwrap();
        transcribe(
            &recording("interview.mp4"),
            "auto",
            false,
            None,
            &state,
            |update| {
                if matches!(update, Update::Segment { .. }) && !received_segment {
                    received_segment = true;
                    state.cancel().unwrap();
                }
            },
        )
        .unwrap();
        assert!(received_segment);
        assert!(state.finish());
        state.start().unwrap();
        assert!(!state.finish());
    }
}
