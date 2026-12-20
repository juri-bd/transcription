import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from 'react';
import { adjustCaptionTiming, formatTimestamp, type Segment, type TimingEdge, type TimingRange } from './transcript';
import { clamp } from './captionLayout';

type Props = {
  segments: Segment[];
  durationMs: number;
  currentMs: number;
  selected: number;
  onSelect: (index: number) => void;
  onSeek: (milliseconds: number) => void;
  onEdit: (index: number, range: TimingRange) => void;
};

type Drag = {
  index: number;
  edge: TimingEdge;
  pointerId: number;
  originX: number;
  originScroll: number;
  pixelsPerMs: number;
  range: TimingRange;
};

const initialScale = 0.08;
const maximumScale = 0.64;
const tickIntervals = [100, 200, 500, 1000, 2000, 5000, 10000, 15000, 30000, 60000, 120000, 300000, 600000, 1800000, 3600000];

function preciseTime(milliseconds: number) {
  return `${formatTimestamp(milliseconds)}.${String(Math.round(milliseconds) % 1000).padStart(3, '0')}`;
}

export default function CaptionTimeline({ segments, durationMs, currentMs, selected, onSelect, onSeek, onEdit }: Props) {
  const scroll = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  const [pixelsPerMs, setPixelsPerMs] = useState(initialScale);
  const scaleRef = useRef(initialScale);
  const pendingZoom = useRef<{ scale: number; left: number } | null>(null);
  const zoomingUntil = useRef(0);
  const [visibleArea, setVisibleArea] = useState({ left: 0, width: 0 });
  const [draft, setDraft] = useState<{ index: number; range: TimingRange } | null>(null);
  const trackDuration = Math.max(durationMs, segments.at(-1)?.endMs ?? 0);
  const tickMs = tickIntervals.find((interval) => interval * pixelsPerMs >= 60) ?? tickIntervals[tickIntervals.length - 1];
  const tickSpacing = tickMs * pixelsPerMs;
  const firstTick = Math.max(0, Math.floor(visibleArea.left / tickSpacing) - 1);
  const lastTick = Math.min(Math.floor(trackDuration / tickMs), Math.ceil((visibleArea.left + visibleArea.width) / tickSpacing) + 1);

  const updateVisibleArea = useCallback(() => {
    const viewport = scroll.current;
    if (!viewport) return;
    const left = viewport.scrollLeft;
    const width = viewport.clientWidth;
    setVisibleArea((current) => current.left === left && current.width === width ? current : { left, width });
  }, []);

  const zoomTo = useCallback((requestedScale: number, clientX: number) => {
    const viewport = scroll.current;
    if (!viewport || drag.current || !Number.isFinite(requestedScale)) return;
    const minimumScale = Math.min(initialScale, viewport.clientWidth / Math.max(1, trackDuration));
    const nextScale = clamp(requestedScale, minimumScale, maximumScale);
    const previousScale = scaleRef.current;
    if (nextScale === previousScale) return;
    const bounds = viewport.getBoundingClientRect();
    const offset = clamp(clientX - bounds.left - viewport.clientLeft, 0, viewport.clientWidth);
    const previousLeft = pendingZoom.current?.left ?? viewport.scrollLeft;
    const time = Math.min(trackDuration, (previousLeft + offset) / previousScale);
    const maximumLeft = Math.max(0, trackDuration * nextScale - viewport.clientWidth);
    pendingZoom.current = { scale: nextScale, left: clamp(time * nextScale - offset, 0, maximumLeft) };
    scaleRef.current = nextScale;
    zoomingUntil.current = performance.now() + 500;
    setPixelsPerMs(nextScale);
  }, [trackDuration]);

  // Apply the new scroll offset after React has resized the timeline, before
  // the next frame is painted, so the timestamp under the pointer stays put.
  useLayoutEffect(() => {
    const viewport = scroll.current;
    const pending = pendingZoom.current;
    if (viewport && pending?.scale === pixelsPerMs) {
      viewport.scrollLeft = pending.left;
      pendingZoom.current = null;
    }
    updateVisibleArea();
  }, [pixelsPerMs, updateVisibleArea]);

  useEffect(() => {
    const viewport = scroll.current;
    if (!viewport) return;
    const observer = new ResizeObserver(updateVisibleArea);
    observer.observe(viewport);
    let pinchScale: number | null = null;
    let pointerX: number | null = null;
    type PinchEvent = Event & { scale?: number; clientX?: number };
    const position = (event: PinchEvent) => {
      const bounds = viewport.getBoundingClientRect();
      const x = event.clientX;
      return typeof x === 'number' && x >= bounds.left && x <= bounds.right ? x : pointerX ?? bounds.left + bounds.width / 2;
    };
    const rememberPointer = (event: globalThis.PointerEvent) => { pointerX = event.clientX; };
    const wheel = (event: WheelEvent) => {
      const zoom = event.ctrlKey || event.metaKey || (!event.shiftKey && Math.abs(event.deltaY) > Math.abs(event.deltaX) * 1.5);
      if (!zoom) return;
      event.preventDefault();
      if (pinchScale !== null) return;
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? viewport.clientWidth : 1;
      const delta = clamp(event.deltaY * unit, -200, 200);
      zoomTo(scaleRef.current * Math.exp(-delta * 0.004), event.clientX);
    };
    const gestureStart = (event: Event) => {
      event.preventDefault();
      pinchScale = scaleRef.current;
      pointerX = position(event as PinchEvent);
    };
    const gestureChange = (event: Event) => {
      event.preventDefault();
      const gesture = event as PinchEvent;
      if (pinchScale !== null && typeof gesture.scale === 'number') zoomTo(pinchScale * gesture.scale, position(gesture));
    };
    const gestureEnd = (event: Event) => {
      event.preventDefault();
      pinchScale = null;
    };
    viewport.addEventListener('pointermove', rememberPointer);
    viewport.addEventListener('wheel', wheel, { passive: false });
    viewport.addEventListener('gesturestart', gestureStart, { passive: false });
    viewport.addEventListener('gesturechange', gestureChange, { passive: false });
    viewport.addEventListener('gestureend', gestureEnd, { passive: false });
    return () => {
      observer.disconnect();
      viewport.removeEventListener('pointermove', rememberPointer);
      viewport.removeEventListener('wheel', wheel);
      viewport.removeEventListener('gesturestart', gestureStart);
      viewport.removeEventListener('gesturechange', gestureChange);
      viewport.removeEventListener('gestureend', gestureEnd);
    };
  }, [zoomTo, updateVisibleArea]);

  useEffect(() => {
    const viewport = scroll.current;
    if (!viewport || drag.current || performance.now() < zoomingUntil.current) return;
    const x = currentMs * scaleRef.current;
    if (x < viewport.scrollLeft || x > viewport.scrollLeft + viewport.clientWidth - 8) {
      viewport.scrollLeft = Math.max(0, x - viewport.clientWidth * 0.25);
    }
  }, [currentMs]);

  function seekTrack(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return;
    const bounds = event.currentTarget.getBoundingClientRect();
    const milliseconds = (event.clientX - bounds.left) / pixelsPerMs;
    const time = Math.round(Math.min(durationMs, Math.max(0, milliseconds)));
    for (let index = segments.length - 1; index >= 0; index--) {
      if (segments[index].startMs <= time) {
        if (time < segments[index].endMs) onSelect(index);
        break;
      }
    }
    onSeek(time);
  }

  const startDrag = useCallback((event: PointerEvent<HTMLElement>, index: number) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    const clip = event.currentTarget;
    const bounds = clip.getBoundingClientRect();
    const edgeSize = Math.min(9, bounds.width / 3);
    const edge = event.clientX - bounds.left < edgeSize ? 'start' : bounds.right - event.clientX < edgeSize ? 'end' : 'move';
    const segment = segments[index];
    drag.current = {
      index, edge, pointerId: event.pointerId, originX: event.clientX,
      originScroll: scroll.current?.scrollLeft ?? 0,
      pixelsPerMs,
      range: { startMs: segment.startMs, endMs: segment.endMs },
    };
    clip.focus({ preventScroll: true });
    clip.setPointerCapture(event.pointerId);
    onSelect(index);
    onSeek(segment.startMs);
  }, [segments, onSelect, onSeek, pixelsPerMs]);

  const moveDrag = useCallback((event: PointerEvent<HTMLElement>) => {
    const current = drag.current;
    if (!current || current.pointerId !== event.pointerId) return;
    const delta = (event.clientX - current.originX + (scroll.current?.scrollLeft ?? 0) - current.originScroll) / current.pixelsPerMs;
    current.range = adjustCaptionTiming(segments, current.index, current.edge, delta, durationMs);
    setDraft({ index: current.index, range: current.range });
  }, [segments, durationMs]);

  const endDrag = useCallback((event: PointerEvent<HTMLElement>, commit: boolean) => {
    const current = drag.current;
    if (!current || current.pointerId !== event.pointerId) return;
    drag.current = null;
    setDraft(null);
    if (commit) {
      onEdit(current.index, current.range);
      onSeek(current.range.startMs);
    }
  }, [onEdit, onSeek]);

  const ticks = useMemo(() => Array.from({ length: Math.max(0, lastTick - firstTick + 1) }, (_, index) => {
    const time = (firstTick + index) * tickMs;
    return <span className="timeline-tick" key={time} style={{ left: time * pixelsPerMs }}>{tickMs < 1000 ? preciseTime(time) : formatTimestamp(time)}</span>;
  }), [firstTick, lastTick, tickMs, pixelsPerMs]);
  const clips = useMemo(() => segments.map((segment, index) => {
    const range = draft?.index === index ? draft.range : segment;
    return <button
      key={index}
      type="button"
      className={`timeline-clip${selected === index ? ' selected' : ''}`}
      style={{ left: range.startMs * pixelsPerMs, width: Math.max(2, (range.endMs - range.startMs) * pixelsPerMs) }}
      aria-label={`Caption ${index + 1}, ${preciseTime(range.startMs)} to ${preciseTime(range.endMs)}, ${segment.text}`}
      aria-pressed={selected === index}
      title={`${preciseTime(range.startMs)} – ${preciseTime(range.endMs)}\n${segment.text}`}
      onPointerDown={(event) => startDrag(event, index)}
      onPointerMove={moveDrag}
      onPointerUp={(event) => endDrag(event, true)}
      onPointerCancel={(event) => endDrag(event, false)}
      onLostPointerCapture={(event) => endDrag(event, false)}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onSelect(index);
          onSeek(segment.startMs);
        } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          event.preventDefault();
          const range = adjustCaptionTiming(segments, index, 'move', event.key === 'ArrowLeft' ? -100 : 100, durationMs);
          onSelect(index);
          onEdit(index, range);
          onSeek(range.startMs);
        }
      }}
    ><span className="timeline-clip-edge left" aria-hidden="true" /><span className="timeline-clip-text">{segment.text.trim() || 'Empty caption'}</span><span className="timeline-clip-edge right" aria-hidden="true" /></button>;
  }), [segments, draft, selected, durationMs, pixelsPerMs, startDrag, moveDrag, endDrag, onEdit, onSeek, onSelect]);

  return (
    <section className="caption-timeline" aria-label="Advanced caption timing">
      <div className="timeline-scroll" ref={scroll} onScroll={updateVisibleArea}>
        <div className="timeline-track" style={{ width: trackDuration * pixelsPerMs }} onPointerDown={seekTrack}>
          <div className="timeline-ruler" aria-hidden="true">
            {ticks}
          </div>
          <div className="timeline-lane">
            {clips}
          </div>
          <div className="timeline-playhead" style={{ left: currentMs * pixelsPerMs }} aria-hidden="true" />
        </div>
      </div>
    </section>
  );
}
