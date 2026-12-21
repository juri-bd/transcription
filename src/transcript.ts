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

