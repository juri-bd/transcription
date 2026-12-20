import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { captionWidth, clamp, type CaptionLayout } from './captionLayout';

export type VideoFrame = { left: number; top: number; width: number; height: number };

type Props = {
  frame: VideoFrame;
  text: string;
  visibleCharacters?: number;
  layout: CaptionLayout;
  onChange: (layout: CaptionLayout) => void;
  onInteractionStart: () => void;
  onEditStart?: () => void;
  editor?: { text: string; onChange: (text: string) => void; onSave: () => void; onCancel: () => void };
};

type Drag = {
  kind: 'move' | 'resize';
  pointerId: number;
  startX: number;
  startY: number;
  width: number;
  height: number;
  layout: CaptionLayout;
  cornerX: number;
  cornerY: number;
  moved: boolean;
  result: CaptionLayout;
};

const corners = [
  { className: 'top-left', x: -1, y: -1, label: 'top left' },
  { className: 'top-right', x: 1, y: -1, label: 'top right' },
  { className: 'bottom-left', x: -1, y: 1, label: 'bottom left' },
  { className: 'bottom-right', x: 1, y: 1, label: 'bottom right' },
];

export default function CaptionOverlay({ frame, text, visibleCharacters, layout, onChange, onInteractionStart, onEditStart, editor }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const [draftLayout, setDraftLayout] = useState<CaptionLayout | null>(null);
  const displayedLayout = draftLayout ?? layout;
  const editing = editor !== undefined;
  const characters = Array.from(text);
  const visibleCount = visibleCharacters ?? characters.length;

  useEffect(() => {
    if (editing) input.current?.focus();
  }, [editing]);

  function begin(event: PointerEvent<HTMLElement>, kind: Drag['kind'], cornerX = 1, cornerY = 1) {
    if (editing || drag.current || event.button !== 0 || !box.current) return;
    event.stopPropagation();
    const bounds = box.current.getBoundingClientRect();
    drag.current = {
      kind, pointerId: event.pointerId, startX: event.clientX, startY: event.clientY,
      width: bounds.width, height: bounds.height, layout, cornerX, cornerY, moved: false, result: layout,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
    onInteractionStart();
  }

  function move(event: PointerEvent<HTMLElement>) {
    const current = drag.current;
    if (!current || event.pointerId !== current.pointerId) return;
    const dx = event.clientX - current.startX;
    const dy = event.clientY - current.startY;
    if (!current.moved && Math.hypot(dx, dy) < 3) return;
    current.moved = true;
    const initial = current.layout;
    if (current.kind === 'move') {
      const marginX = clamp(current.width / (2 * frame.width) + 0.01, 0.06, 0.49);
      const marginY = clamp(current.height / (2 * frame.height) + 0.01, 0.06, 0.49);
      current.result = {
        ...initial,
        x: clamp(initial.x + dx / frame.width, marginX, 1 - marginX),
        y: clamp(initial.y + dy / frame.height, marginY, 1 - marginY),
      };
    } else {
      const halfWidth = current.width / 2;
      const halfHeight = current.height / 2;
      const factor = 1 + (dx * halfWidth * current.cornerX + dy * halfHeight * current.cornerY) / (halfWidth ** 2 + halfHeight ** 2);
      const availableHeight = 2 * Math.min(initial.y, 1 - initial.y) * frame.height;
      const maxSize = clamp(initial.fontSize * availableHeight / current.height, 0.018, 0.10);
      current.result = { ...initial, fontSize: clamp(initial.fontSize * factor, 0.018, maxSize) };
    }
    setDraftLayout(current.result);
  }

  function end(event: PointerEvent<HTMLElement>, commit: boolean) {
    const current = drag.current;
    if (!current || current.pointerId !== event.pointerId) return;
    drag.current = null;
    setDraftLayout(null);
    if (commit && current.moved) onChange(current.result);
  }

  return (
    <div className="caption-frame" style={frame}>
      <div
        ref={box}
        className={`caption-box${editing ? ' editing' : ''}`}
        style={{
          left: `${displayedLayout.x * 100}%`,
          top: `${(editing ? clamp(displayedLayout.y, 0.18, 0.82) : displayedLayout.y) * 100}%`,
          fontSize: editing ? Math.max(14, frame.height * displayedLayout.fontSize) : frame.height * displayedLayout.fontSize,
          maxWidth: frame.width * captionWidth(displayedLayout.x),
          width: editing ? frame.width * captionWidth(displayedLayout.x) : undefined,
        }}
        onPointerDown={(event) => begin(event, 'move')}
        onPointerMove={move}
        onPointerUp={(event) => end(event, true)}
        onPointerCancel={(event) => end(event, false)}
        onLostPointerCapture={(event) => end(event, false)}
        onDoubleClick={(event) => {
          if (!editing && !(event.target as HTMLElement).closest('.caption-resize')) onEditStart?.();
        }}
      >
        {editor ? (
          <div className="caption-editor">
            <div className="caption-editor-measure" aria-hidden="true" style={{ maxHeight: frame.height * 0.28 }}>{editor.text + ' '}</div>
            <textarea
              ref={input}
              aria-label="Edit video caption"
              value={editor.text}
              onChange={(event) => editor.onChange(event.target.value)}
              onBlur={editor.onSave}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return;
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault();
                  editor.onSave();
                } else if (event.key === 'Escape') {
                  event.preventDefault();
                  editor.onCancel();
                }
              }}
              style={{ maxHeight: frame.height * 0.28 }}
              rows={1}
              spellCheck={false}
            />
          </div>
        ) : (
          <span className="caption-text" role={onEditStart ? 'button' : undefined} tabIndex={onEditStart ? 0 : undefined} onKeyDown={(event) => {
            if (event.key === 'Enter' && onEditStart) {
              event.preventDefault();
              onEditStart();
            }
          }} title={onEditStart ? 'Double-click to edit caption' : undefined}>
            {characters.slice(0, visibleCount).join('')}<span className="caption-unrevealed" aria-hidden="true">{characters.slice(visibleCount).join('')}</span>
          </span>
        )}
        {!editing && corners.map((corner) => <button
          key={corner.className}
          type="button"
          className={`caption-resize ${corner.className}`}
          aria-label={`Resize captions from ${corner.label}`}
          onPointerDown={(event) => begin(event, 'resize', corner.x, corner.y)}
          onKeyDown={(event) => {
            if (['ArrowRight', 'ArrowUp', 'ArrowLeft', 'ArrowDown'].includes(event.key)) {
              event.preventDefault();
              const direction = event.key === 'ArrowRight' || event.key === 'ArrowUp' ? 1 : -1;
              onChange({ ...layout, fontSize: clamp(layout.fontSize + direction * 0.003, 0.018, 0.10) });
            }
          }}
        />)}
      </div>
    </div>
  );
}
