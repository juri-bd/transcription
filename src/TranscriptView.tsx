import { useEffect, useRef } from 'react';

import { formatTimestamp, groupSpeakerTurns, speakerTurnText, type Segment } from './transcript';

type Props = {
  segments: Segment[];
  running: boolean;
  onEdit: (index: number, count: number, text: string, typing?: boolean) => void;
  onEditEnd: () => void;
  onSeek?: (milliseconds: number) => void;
};

export default function TranscriptView({ segments, running, onEdit, onEditEnd, onSeek }: Props) {
  const list = useRef<HTMLDivElement>(null);
  const following = useRef(true);

  useEffect(() => {
    if (!segments.length) following.current = true;
    if (running && following.current && list.current) {
      list.current.scrollTop = list.current.scrollHeight;
    }
  }, [segments, running]);

  return (
    <div
      className="transcript-list"
      ref={list}
      onScroll={(event) => {
        const { scrollHeight, scrollTop, clientHeight } = event.currentTarget;
        following.current = scrollHeight - scrollTop - clientHeight < 48;
      }}
    >
      {!segments.length && (
        <p className="empty-state">{running ? 'Waiting for the first transcript segments…' : 'Your transcript will appear here.'}</p>
      )}
      {!running && !!segments.length && (
        <p className="transcript-edit-hint">Click or select any text to make corrections.</p>
      )}
      {groupSpeakerTurns(segments).map((group) => {
        const timestamp = formatTimestamp(group.segments[0].startMs);
        const labelled = group.speaker != null;
        const text = speakerTurnText(group.segments);
        return (
          <div className={`segment-row${labelled ? ' speaker-turn' : ''}`} key={group.startIndex}>
            <div className="segment-meta">
              {labelled && <span className="speaker-label">Speaker {group.speaker}</span>}
              {onSeek ? (
                <button
                  className="segment-time"
                  type="button"
                  onClick={() => onSeek(group.segments[0].startMs)}
                  aria-label={`Open video at ${timestamp}`}
                  title={`Open video at ${timestamp}`}
                >
                  {timestamp}
                </button>
              ) : <span className="segment-time">{timestamp}</span>}
            </div>
            <div className="turn-text">
              <div className="segment-text">
                <div className="segment-measure" aria-hidden="true">{text + ' '}</div>
                <textarea
                  aria-label={`${labelled ? `Speaker ${group.speaker}` : 'Transcript'} at ${timestamp}`}
                  value={text}
                  onChange={(event) => onEdit(group.startIndex, group.segments.length, event.target.value, true)}
                  onBlur={onEditEnd}
                  readOnly={running}
                  spellCheck={false}
                  rows={1}
                />
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}
