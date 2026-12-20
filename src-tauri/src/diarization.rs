use crate::process::{command, run_process, ProcessingState};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
};

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TimedSegment {
    start_ms: u64,
    end_ms: u64,
    text: String,
    speaker: Option<u32>,
    character_starts_ms: Vec<u64>,
}

#[derive(Debug)]
pub struct Turn {
    start_ms: u64,
    end_ms: u64,
    speaker: u32,
}

#[derive(Deserialize)]
struct WhisperJson {
    transcription: Vec<WhisperSegment>,
}

#[derive(Deserialize)]
struct WhisperSegment {
    offsets: Timing,
    text: String,
    #[serde(default)]
    tokens: Vec<Token>,
}

#[derive(Deserialize)]
struct Timing {
    from: i64,
    to: i64,
}

#[derive(Deserialize)]
struct Token {
    id: u32,
    text: String,
    offsets: Timing,
}

struct Word {
    start_ms: u64,
    end_ms: u64,
    text: String,
}

fn project_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("..")
}

fn diarizer() -> PathBuf {
    let name = if cfg!(windows) {
        "sherpa-onnx-offline-speaker-diarization.exe"
    } else {
        "sherpa-onnx-offline-speaker-diarization"
    };
    let local = project_root().join("tools/sherpa-onnx/bin").join(name);
    if local.is_file() {
        local
    } else {
        PathBuf::from(name)
    }
}

pub fn detect_speakers(
    audio: &Path,
    state: &ProcessingState,
    speaker_count: Option<u32>,
    mut progress: impl FnMut(u8),
) -> Result<Vec<Turn>, String> {
    let Some(estimate) = speaker_count else {
        return diarize(audio, state, None, progress);
    };

    let automatic = diarize(audio, state, None, |percent| progress(percent / 2))?;
    if state.is_cancelled() {
        return Ok(Vec::new());
    }
    let detected = automatic.iter().map(|turn| turn.speaker).max().unwrap_or(0);
    let count = bounded_speaker_count(estimate, detected);
    if detected == count {
        progress(100);
        return Ok(automatic);
    }

    // The CLI accepts either automatic clustering or a fixed count. Only
    // repeat clustering when the automatic result falls outside the estimate.
    let turns = diarize(audio, state, Some(count), |percent| {
        progress(50 + percent / 2)
    })?;
    if !state.is_cancelled() {
        progress(100);
    }
    Ok(turns)
}

fn bounded_speaker_count(estimate: u32, detected: u32) -> u32 {
    let margin = estimate.div_ceil(5);
    detected.clamp(estimate.saturating_sub(margin).max(1), estimate + margin)
}

fn diarize(
    audio: &Path,
    state: &ProcessingState,
    speaker_count: Option<u32>,
    mut progress: impl FnMut(u8),
) -> Result<Vec<Turn>, String> {
    let models = project_root().join("models/diarization");
    let segmentation = models.join("model.int8.onnx");
    let embedding = models.join("nemo_en_titanet_small.onnx");
    if !segmentation.is_file() || !embedding.is_file() {
        return Err("Local speaker models are missing from models/diarization.".into());
    }
    let mut turns = Vec::new();
    let mut last_percent = 0;
    let mut diarizer = command(
        diarizer()
            .to_str()
            .ok_or("Invalid diarization executable path")?,
    );
    diarizer
        .arg(format!(
            "--segmentation.pyannote-model={}",
            segmentation.display()
        ))
        .arg(format!("--embedding.model={}", embedding.display()))
        .args(["--segmentation.num-threads=4", "--embedding.num-threads=4"]);
    match speaker_count {
        Some(count) => diarizer.arg(format!("--clustering.num-clusters={count}")),
        None => diarizer.arg("--clustering.cluster-threshold=0.90"),
    };
    diarizer.arg(audio);
    run_process(diarizer, "Speaker identification", state, |stderr, line| {
        if stderr {
            if let Some(value) = line
                .trim()
                .strip_prefix("progress ")
                .and_then(|value| value.strip_suffix('%'))
                .and_then(|value| value.parse::<f64>().ok())
            {
                let percent = value.clamp(0.0, 100.0) as u8;
                if percent > last_percent {
                    last_percent = percent;
                    progress(percent);
                }
            }
        } else if let Some(turn) = parse_turn(line) {
            turns.push(turn);
        }
    })?;
    if state.is_cancelled() {
        return Ok(Vec::new());
    }
    if turns.is_empty() {
        return Err("No speaker turns were detected.".into());
    }
    turns.sort_by_key(|turn| turn.start_ms);
    let mut labels = HashMap::new();
    let mut next = 1;
    for turn in &mut turns {
        turn.speaker = *labels.entry(turn.speaker).or_insert_with(|| {
            let label = next;
            next += 1;
            label
        });
    }
    Ok(turns)
}

pub fn align_transcript(json: &Path, turns: &[Turn]) -> Result<Vec<TimedSegment>, String> {
    let whisper: WhisperJson =
        serde_json::from_slice(&std::fs::read(json).map_err(|error| error.to_string())?)
            .map_err(|error| format!("Couldn't read Whisper word timings: {error}"))?;
    Ok(whisper
        .transcription
        .into_iter()
        .flat_map(|segment| align_segment(segment, turns))
        .collect())
}

fn parse_turn(line: &str) -> Option<Turn> {
    let mut parts = line.split_whitespace();
    let start = parts.next()?.parse::<f64>().ok()?;
    if parts.next()? != "--" {
        return None;
    }
    let end = parts.next()?.parse::<f64>().ok()?;
    let speaker = parts.next()?.strip_prefix("speaker_")?.parse().ok()?;
    if !start.is_finite() || !end.is_finite() || start < 0.0 || end <= start {
        return None;
    }
    Some(Turn {
        start_ms: (start * 1000.0).round() as u64,
        end_ms: (end * 1000.0).round() as u64,
        speaker,
    })
}

pub fn speaker_at(start_ms: u64, end_ms: u64, turns: &[Turn]) -> Option<u32> {
    let end_ms = end_ms.max(start_ms.saturating_add(1));
    let mut overlaps = HashMap::<u32, u64>::new();
    let mut best = None;
    let mut best_overlap = 0;
    let mut closest = None;
    let mut closest_gap = 751;
    for turn in turns {
        if turn.start_ms >= end_ms {
            let gap = turn.start_ms - end_ms;
            if gap < closest_gap {
                closest = Some(turn.speaker);
            }
            break;
        }
        if turn.end_ms <= start_ms {
            let gap = start_ms - turn.end_ms;
            if gap < closest_gap {
                closest_gap = gap;
                closest = Some(turn.speaker);
            }
            continue;
        }
        let overlap = end_ms
            .min(turn.end_ms)
            .saturating_sub(start_ms.max(turn.start_ms));
        let total = overlaps.entry(turn.speaker).or_default();
        *total += overlap;
        if *total > best_overlap {
            best_overlap = *total;
            best = Some(turn.speaker);
        }
    }
    best.or(closest)
}

fn words(segment: &WhisperSegment, start_ms: u64, end_ms: u64) -> Option<Vec<Word>> {
    let mut words: Vec<Word> = Vec::new();
    // The multilingual Whisper tokenizer's special tokens start at EOT (50257).
    for token in &segment.tokens {
        if token.id >= 50257 || token.text.is_empty() {
            continue;
        }
        let from = (token.offsets.from.max(0) as u64).clamp(start_ms, end_ms);
        let to = (token.offsets.to.max(0) as u64).clamp(from, end_ms);
        let new_word = token.text.chars().next().is_some_and(char::is_whitespace);
        if new_word || words.is_empty() {
            words.push(Word {
                start_ms: from,
                end_ms: to,
                text: token.text.clone(),
            });
        } else if let Some(word) = words.last_mut() {
            word.text.push_str(&token.text);
            word.end_ms = word.end_ms.max(to);
        }
    }
    let reconstructed = words
        .iter()
        .map(|word| word.text.as_str())
        .collect::<String>();
    (reconstructed.trim() == segment.text.trim() && !words.is_empty()).then_some(words)
}

// Spread characters across each spoken word. Tokens with identical start times
// share the available interval so they do not all reveal in the same frame.
fn timed_part(start_ms: u64, end_ms: u64, speaker: Option<u32>, words: &[Word]) -> TimedSegment {
    let text = words
        .iter()
        .map(|word| word.text.as_str())
        .collect::<String>();
    let mut starts = Vec::new();
    let mut index = 0;
    while index < words.len() {
        let first = index;
        let start = words[index].start_ms.clamp(start_ms, end_ms);
        index += 1;
        while index < words.len() && words[index].start_ms <= start {
            index += 1;
        }
        let next = words
            .get(index)
            .map_or(end_ms, |word| word.start_ms.clamp(start, end_ms));
        let group = &words[first..index];
        let spoken_end = group
            .iter()
            .map(|word| word.end_ms)
            .max()
            .unwrap_or(start)
            .clamp(start, next);
        let finish = if spoken_end > start { spoken_end } else { next };
        let characters = group.iter().flat_map(|word| word.text.chars());
        let count = characters
            .clone()
            .filter(|character| !character.is_whitespace())
            .count()
            .max(1) as u64;
        let mut position = 0;
        for character in characters {
            let time = start + (finish - start) * position / count;
            starts.push(time.min(end_ms.saturating_sub(1).max(start_ms)));
            if !character.is_whitespace() {
                position += 1;
            }
        }
    }
    let leading = text
        .chars()
        .take_while(|character| character.is_whitespace())
        .count();
    let text = text.trim().to_owned();
    let count = text.chars().count();
    TimedSegment {
        start_ms,
        end_ms,
        text,
        speaker,
        character_starts_ms: starts[leading..leading + count].to_vec(),
    }
}

fn align_segment(segment: WhisperSegment, turns: &[Turn]) -> Vec<TimedSegment> {
    let start_ms = segment.offsets.from.max(0) as u64;
    let end_ms = (segment.offsets.to.max(0) as u64).max(start_ms);
    let majority = speaker_at(start_ms, end_ms, turns);
    if segment.text.trim().is_empty() {
        return Vec::new();
    }
    let Some(words) = words(&segment, start_ms, end_ms) else {
        return vec![TimedSegment {
            start_ms,
            end_ms,
            text: segment.text.trim().to_owned(),
            speaker: majority,
            character_starts_ms: Vec::new(),
        }];
    };
    if turns.is_empty() {
        return vec![timed_part(start_ms, end_ms, None, &words)];
    }
    let mut parts = Vec::new();
    let mut from = start_ms;
    let mut speaker = None;
    let mut part_start = 0;
    for (index, word) in words.iter().enumerate() {
        let label = speaker_at(word.start_ms, word.end_ms, turns)
            .or(speaker)
            .or(majority);
        if index == part_start {
            speaker = label;
        } else if label != speaker && word.start_ms > from && word.start_ms < end_ms {
            parts.push(timed_part(
                from,
                word.start_ms,
                speaker,
                &words[part_start..index],
            ));
            from = word.start_ms;
            speaker = label;
            part_start = index;
        }
    }
    parts.push(timed_part(from, end_ms, speaker, &words[part_start..]));
    parts
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn characters_follow_word_timings_even_without_diarization() {
        let segment: WhisperSegment = serde_json::from_str(r#"{"offsets":{"from":0,"to":2000},"text":" Hi there","tokens":[{"id":1,"text":" Hi","offsets":{"from":100,"to":300}},{"id":2,"text":" there","offsets":{"from":1000,"to":1500}}]}"#).unwrap();
        let segments = align_segment(segment, &[]);
        assert_eq!(segments.len(), 1);
        assert_eq!(segments[0].text, "Hi there");
        assert_eq!(segments[0].speaker, None);
        assert_eq!(
            segments[0].character_starts_ms,
            vec![100, 200, 1000, 1000, 1100, 1200, 1300, 1400]
        );
    }

    #[test]
    fn identical_word_starts_share_the_spoken_interval() {
        let words = [
            Word {
                start_ms: 0,
                end_ms: 0,
                text: " Hi".into(),
            },
            Word {
                start_ms: 0,
                end_ms: 500,
                text: " you".into(),
            },
        ];
        let segment = timed_part(0, 1000, None, &words);
        assert_eq!(
            segment.character_starts_ms,
            vec![0, 100, 200, 200, 300, 400]
        );
    }

    #[test]
    fn speaker_estimate_allows_twenty_percent_rounded_up() {
        assert_eq!(bounded_speaker_count(2, 1), 1);
        assert_eq!(bounded_speaker_count(2, 2), 2);
        assert_eq!(bounded_speaker_count(2, 3), 3);
        assert_eq!(bounded_speaker_count(2, 7), 3);
        assert_eq!(bounded_speaker_count(10, 4), 8);
        assert_eq!(bounded_speaker_count(10, 20), 12);
        assert_eq!(bounded_speaker_count(1, 0), 1);
    }

    #[test]
    fn combines_overlap_from_the_same_speaker_and_fills_short_gaps() {
        let turns = [
            Turn {
                start_ms: 0,
                end_ms: 400,
                speaker: 1,
            },
            Turn {
                start_ms: 400,
                end_ms: 1000,
                speaker: 2,
            },
            Turn {
                start_ms: 1000,
                end_ms: 1400,
                speaker: 1,
            },
        ];
        assert_eq!(speaker_at(0, 1400, &turns), Some(1));
        assert_eq!(speaker_at(1500, 1600, &turns), Some(1));
        assert_eq!(speaker_at(2200, 2300, &turns), None);
    }

    #[test]
    fn splits_a_whisper_segment_at_speaker_change_without_losing_text() {
        let segment: WhisperSegment = serde_json::from_str(r#"{"offsets":{"from":0,"to":2000},"text":" Hello world","tokens":[{"id":1,"text":" Hello","offsets":{"from":0,"to":1000}},{"id":2,"text":" world","offsets":{"from":1000,"to":2000}}]}"#).unwrap();
        let turns = [
            Turn {
                start_ms: 0,
                end_ms: 1000,
                speaker: 1,
            },
            Turn {
                start_ms: 1000,
                end_ms: 2000,
                speaker: 2,
            },
        ];
        let parts = align_segment(segment, &turns);
        assert_eq!(parts.len(), 2);
        assert_eq!(
            (parts[0].speaker, parts[0].text.as_str(), parts[0].end_ms),
            (Some(1), "Hello", 1000)
        );
        assert_eq!(
            (parts[1].speaker, parts[1].text.as_str(), parts[1].start_ms),
            (Some(2), "world", 1000)
        );
    }
}
