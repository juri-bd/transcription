export type Segment = {
  startMs: number;
  endMs: number;
  text: string;
  speaker?: number | null;
  joiner?: string;
  characterStartsMs?: number[];
};

function characterStarts(segment: Segment) {
  const count = Array.from(segment.text).length;
  const times = segment.characterStartsMs;
  if (times?.length === count && times.every((time, index) => Number.isFinite(time) && (index === 0 || time >= times[index - 1]))) {
    return times;
  }
  const duration = Math.max(0, segment.endMs - segment.startMs);
  return Array.from({ length: count }, (_, index) => segment.startMs + Math.floor(duration * index / count));
}

export function visibleCharacterCount(segment: Segment, milliseconds: number, endMs = segment.endMs) {
  const leading = Array.from(segment.text.match(/^\s*/u)?.[0] ?? '').length;
  const length = Array.from(segment.text.trim()).length;
  const times = characterStarts(segment).slice(leading, leading + length);
  const duration = Math.max(0, endMs - segment.startMs);
  const lead = Math.min(300, Math.floor(duration * 0.20));
  // About 250 ms to read the last word, 500 ms extra, and a frame margin.
  const hold = Math.min(800, duration);
  const shifted = (time: number) => Math.max(0, Math.min(duration, time - segment.startMs) - lead);
  const span = Math.max(1, shifted(times.at(-1) ?? endMs));
  const available = Math.min(span, duration - hold);
  const next = times.findIndex((time) => segment.startMs + Math.floor(shifted(time) * available / span) > milliseconds);
  return next < 0 ? length : next;
}

export type TimingRange = { startMs: number; endMs: number };
export type TimingEdge = 'move' | 'start' | 'end';

// Keep a single subtitle track ordered, without increasing any existing
// overlap in Whisper's timings. Trim an adjacent clip first to make space.
export function adjustCaptionTiming(segments: Segment[], index: number, edge: TimingEdge, delta: number, durationMs: number): TimingRange {
  const segment = segments[index];
  const start = segment.startMs;
  const end = segment.endMs;
  const minimum = Math.min(100, Math.max(1, end - start));
  const lower = Math.max(0, Math.min(start, segments[index - 1]?.endMs ?? 0));
  const upper = Math.max(end, Math.min(durationMs, segments[index + 1]?.startMs ?? durationMs));
  const change = Math.round(delta);
  const limit = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));
  if (edge === 'move') {
    const shift = limit(change, lower - start, upper - end);
    return { startMs: start + shift, endMs: end + shift };
  }
  if (edge === 'start') {
    return { startMs: limit(start + change, lower, Math.max(lower, end - minimum)), endMs: end };
  }
  return { startMs: start, endMs: limit(end + change, Math.min(upper, start + minimum), upper) };
}

export function editCaptionTiming(segments: Segment[], index: number, range: TimingRange): Segment[] {
  const previous = segments[index];
  if (!previous || range.endMs <= range.startMs || (previous.startMs === range.startMs && previous.endMs === range.endMs)) return segments;
  const times = characterStarts(previous);
  const duration = previous.endMs - previous.startMs;
  const newDuration = range.endMs - range.startMs;
  let adjusted = times;
  if (duration === newDuration) {
    adjusted = times.map((time) => time + range.startMs - previous.startMs);
  } else if (times.some((time) => time < range.startMs || time >= range.endMs)) {
    adjusted = times.map((time) => range.startMs + Math.floor(Math.max(0, Math.min(duration, time - previous.startMs)) * newDuration / Math.max(1, duration)));
  }
  return segments.map((segment, position) => position === index ? {
    ...segment, ...range, characterStartsMs: adjusted.map((time) => Math.max(range.startMs, Math.min(range.endMs - 1, time))),
  } : segment);
}

export function canSplitCaption(segments: Segment[], index: number, milliseconds: number) {
  const segment = segments[index];
  if (!segment || !Number.isFinite(milliseconds)) return false;
  const at = Math.round(milliseconds);
  const end = Math.min(segment.endMs, segments[index + 1]?.startMs ?? segment.endMs);
  return at > segment.startMs && at < end && /\S\s+\S/u.test(segment.text);
}

export function splitCaption(segments: Segment[], index: number, milliseconds: number): Segment[] {
  if (!canSplitCaption(segments, index, milliseconds)) return segments;
  const segment = segments[index];
  const at = Math.round(milliseconds);
  const characters = Array.from(segment.text);
  const times = characterStarts(segment);
  const leading = Array.from(segment.text.match(/^\s*/u)?.[0] ?? '').length;
  let boundary = -1;
  let closest = Infinity;
  for (let i = leading + 1; i < characters.length; i++) {
    if (!/\s/u.test(characters[i - 1]) || /\s/u.test(characters[i])) continue;
    const distance = Math.abs(times[i] - at);
    if (distance < closest) {
      closest = distance;
      boundary = i;
    }
  }
  if (boundary < 0) return segments;
  const left: Segment = {
    ...segment,
    endMs: at,
    text: characters.slice(0, boundary).join(''),
    characterStartsMs: times.slice(0, boundary).map((time) => Math.max(segment.startMs, Math.min(at - 1, time))),
  };
  const right: Segment = {
    ...segment,
    startMs: at,
    text: characters.slice(boundary).join(''),
    joiner: '',
    characterStartsMs: times.slice(boundary).map((time) => Math.max(at, Math.min(segment.endMs - 1, time))),
  };
  return [...segments.slice(0, index), left, right, ...segments.slice(index + 1)];
}

export function canMergeCaption(segments: Segment[], index: number) {
  const first = segments[index];
  const second = segments[index + 1];
  return !!first && !!second && (first.speaker ?? null) === (second.speaker ?? null);
}

export function mergeCaptionWithNext(segments: Segment[], index: number): Segment[] {
  if (!canMergeCaption(segments, index)) return segments;
  const first = segments[index];
  const second = segments[index + 1];
  const joiner = second.joiner ?? ' ';
  const endMs = Math.max(first.endMs, second.endMs);
  const firstEnd = Math.max(first.startMs, Math.min(first.endMs, second.startMs) - 1);
  const firstTimes = characterStarts(first).map((time) => Math.max(first.startMs, Math.min(firstEnd, time)));
  const secondTimes = characterStarts(second).map((time) => Math.max(second.startMs, Math.min(endMs - 1, time)));
  const joinerTime = Math.max(firstTimes.at(-1) ?? first.startMs, secondTimes[0] ?? second.startMs);
  const merged: Segment = {
    ...first,
    endMs,
    text: first.text + joiner + second.text,
    characterStartsMs: [...firstTimes, ...Array.from(joiner, () => joinerTime), ...secondTimes],
  };
  return [...segments.slice(0, index), merged, ...segments.slice(index + 2)];
}

function editCaptionText(segment: Segment, text: string): Segment {
  if (segment.text === text) return segment;
  const before = Array.from(segment.text);
  const after = Array.from(text);
  const times = characterStarts(segment);
  let prefix = 0;
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix++;
  let suffix = 0;
  while (suffix < before.length - prefix && suffix < after.length - prefix && before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) suffix++;
  const oldEnd = before.length - suffix;
  const newEnd = after.length - suffix;
  const count = newEnd - prefix;
  const oldCount = oldEnd - prefix;
  let replacement = times.slice(prefix, oldEnd);
  if (count !== oldCount) {
    const end = times[oldEnd] ?? segment.endMs;
    const start = oldCount > 0 ? times[prefix] : prefix > 0 ? Math.floor((times[prefix - 1] + end) / 2) : segment.startMs;
    replacement = Array.from({ length: count }, (_, index) => start + Math.floor(Math.max(0, end - start) * index / count));
  }
  return { ...segment, text, characterStartsMs: [...times.slice(0, prefix), ...replacement, ...times.slice(oldEnd)] };
}

export function groupSpeakerTurns(segments: Segment[]) {
  const groups: { startIndex: number; speaker?: number | null; segments: Segment[] }[] = [];
  segments.forEach((segment, index) => {
    const previous = groups.at(-1);
    if (segment.speaker != null && previous?.speaker === segment.speaker) {
      previous.segments.push(segment);
    } else {
      groups.push({ startIndex: index, speaker: segment.speaker, segments: [segment] });
    }
  });
  return groups;
}

export function speakerTurnText(segments: Segment[]) {
  return segments.map((segment, index) => `${index === 0 ? '' : segment.joiner ?? ' '}${segment.text}`).join('');
}

// Keep the timed caption boundaries inside a single editable speaker paragraph.
// Unchanged text retains its original cue; replacement text is distributed across
// affected cues, so editing a turn doesn't collapse it into one long video caption.
export function editSpeakerTurn(segments: Segment[], start: number, count: number, text: string): Segment[] {
  if (count === 1) {
    if (!segments[start] || segments[start].text === text) return segments;
    return segments.map((segment, index) => index === start ? editCaptionText(segment, text) : segment);
  }
  const turn = segments.slice(start, start + count);
  const original = speakerTurnText(turn);
  if (original === text) return segments;

  let prefix = 0;
  while (prefix < original.length && prefix < text.length && original[prefix] === text[prefix]) prefix++;
  let suffix = 0;
  while (suffix < original.length - prefix && suffix < text.length - prefix && original[original.length - 1 - suffix] === text[text.length - 1 - suffix]) suffix++;
  const oldEnd = original.length - suffix;
  const newEnd = text.length - suffix;
  const delta = text.length - original.length;
  let oldOffset = 0;
  let newOffset = 0;

  const updated = turn.map((segment, index) => {
    oldOffset += (index === 0 ? 0 : (segment.joiner ?? ' ').length) + segment.text.length;
    let boundary: number;
    if (index === turn.length - 1) {
      boundary = text.length;
    } else if (oldOffset <= prefix) {
      boundary = oldOffset;
    } else if (oldOffset >= oldEnd) {
      boundary = oldOffset + delta;
    } else {
      const desired = prefix + Math.round((oldOffset - prefix) / (oldEnd - prefix) * (newEnd - prefix));
      boundary = desired;
      // Prefer a nearby word boundary in replacement text rather than splitting a word across captions.
      for (let distance = 0; distance <= 20; distance++) {
        const left = desired - distance;
        const right = desired + distance;
        if (left >= Math.max(prefix, newOffset) && /\s/.test(text[left] ?? '')) { boundary = left; break; }
        if (right < newEnd && /\s/.test(text[right] ?? '')) { boundary = right; break; }
      }
    }
    boundary = Math.max(newOffset, Math.min(text.length, boundary));
    if (boundary < text.length && /[\uDC00-\uDFFF]/.test(text[boundary])) boundary++;
    const fragment = text.slice(newOffset, boundary);
    newOffset = boundary;
    return { ...editCaptionText(segment, fragment), joiner: '' };
  });
  return [...segments.slice(0, start), ...updated, ...segments.slice(start + count)];
}

export function formatTimestamp(milliseconds: number) {
  const seconds = Math.floor(milliseconds / 1000);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  const time = `${String(minutes).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
  return hours ? `${hours}:${time}` : time;
}

