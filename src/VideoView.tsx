import { useCallback, useEffect, useRef, useState } from 'react';
import { convertFileSrc } from '@tauri-apps/api/core';
import { canMergeCaption, canSplitCaption, formatTimestamp, visibleCharacterCount, type Segment, type TimingRange } from './transcript';
import CaptionOverlay, { type VideoFrame } from './CaptionOverlay';
import CaptionTimeline from './CaptionTimeline';
import { defaultCaptionLayout, type CaptionLayout } from './captionLayout';

type Props = {
  filePath: string;
  segments: Segment[];
  initialTime: number;
  running: boolean;
  suspended: boolean;
  following: boolean;
  captionLayout: CaptionLayout;
  captionsVisible: boolean;
  onCaptionLayoutChange: (layout: CaptionLayout) => void;
  onEdit: (index: number, count: number, text: string) => void;
  onTimingEdit: (index: number, range: TimingRange) => void;
  onSplit: (index: number, milliseconds: number) => void;
  onMerge: (index: number) => void;
  onToggleCaptions: () => void;
  onToggleFollow: () => void;
  onTimeChange: (seconds: number) => void;
};

export default function VideoView({ filePath, segments, initialTime, running, suspended, following, captionLayout, captionsVisible, onCaptionLayoutChange, onEdit, onTimingEdit, onSplit, onMerge, onToggleCaptions, onToggleFollow, onTimeChange }: Props) {
  const video = useRef<HTMLVideoElement>(null);
  const seekOnLoad = useRef(initialTime);
  const previewTime = useRef<number | null>(null);
  const wasFollowing = useRef(false);
  const [playbackError, setPlaybackError] = useState(false);
  const [frame, setFrame] = useState<VideoFrame | null>(null);
  const [currentTime, setCurrentTime] = useState(initialTime);
  const [paused, setPaused] = useState(true);
  const [durationMs, setDurationMs] = useState(0);
  const [showTiming, setShowTiming] = useState(false);
  const [selectedCaption, setSelectedCaption] = useState(0);
  const [editing, setEditing] = useState<{ index: number; text: string } | null>(null);
  const latest = segments.at(-1);
  const currentMs = currentTime * 1000;
  let activeIndex = -1;
  for (let index = segments.length - 1; index >= 0; index--) {
    if (segments[index].startMs <= currentMs) {
      if (currentMs < segments[index].endMs) activeIndex = index;
      break;
    }
  }
  const activeText = segments[activeIndex]?.text ?? '';
  const selectedIndex = Math.max(0, Math.min(segments.length - 1, selectedCaption));
  const caption = activeText.trim() || (!running && paused && segments.length ? 'Caption preview' : '');
  const active = segments[activeIndex];
  const visibleCharacters = active && activeText.trim() && !following
    ? visibleCharacterCount(active, currentMs, Math.min(active.endMs, segments[activeIndex + 1]?.startMs ?? active.endMs))
    : undefined;

  function beginEdit() {
    if (running || activeIndex < 0) return;
    video.current?.pause();
    setEditing({ index: activeIndex, text: activeText });
  }

  function finishEdit() {
    if (!editing) return;
    onEdit(editing.index, 1, editing.text);
    setEditing(null);
  }

  const measureVideo = useCallback(() => {
    const player = video.current;
    if (!player?.videoWidth || !player.videoHeight || !player.clientWidth || !player.clientHeight) return;
    const ratio = player.videoWidth / player.videoHeight;
    const width = Math.min(player.clientWidth, player.clientHeight * ratio);
    const height = width / ratio;
    setFrame({ left: (player.clientWidth - width) / 2, top: (player.clientHeight - height) / 2, width, height });
  }, []);

  useEffect(() => {
    if (!video.current) return;
    const player = video.current;
    const observer = new ResizeObserver(measureVideo);
    const disableNativeCaptions = () => {
      for (const track of Array.from(player.textTracks)) {
        if (track.mode !== 'disabled') track.mode = 'disabled';
      }
    };
    observer.observe(player);
    player.textTracks.addEventListener('addtrack', disableNativeCaptions);
    player.textTracks.addEventListener('change', disableNativeCaptions);
    disableNativeCaptions();
    return () => {
      observer.disconnect();
      player.textTracks.removeEventListener('addtrack', disableNativeCaptions);
      player.textTracks.removeEventListener('change', disableNativeCaptions);
    };
  }, [measureVideo]);

  useEffect(() => {
    previewTime.current = latest ? (latest.startMs + latest.endMs) / 2000 : null;
  }, [latest]);

  useEffect(() => {
    if (suspended) video.current?.pause();
  }, [suspended]);

  useEffect(() => {
    if (!following || !video.current) return;
    const player = video.current;
    player.pause();
    let lastPreview: number | null = null;

    function advancePreview() {
      const time = previewTime.current;
      if (time === null || time === lastPreview || player.readyState < 1 || player.seeking) return;
      player.currentTime = Math.min(time, player.duration);
      lastPreview = time;
    }

    advancePreview();
    const timer = window.setInterval(advancePreview, 500);
    return () => window.clearInterval(timer);
  }, [following]);

  useEffect(() => {
    if (!running && wasFollowing.current && video.current && video.current.readyState >= 1) {
      video.current.currentTime = 0;
    }
    wasFollowing.current = following;
  }, [running, following]);

  // timeupdate is too infrequent for individual letters. Follow the playback
  // clock at display refresh rate while the video is playing.
  useEffect(() => {
    if (paused || following) return;
    let frameId: number;
    const tick = () => {
      if (video.current) setCurrentTime(video.current.currentTime);
      frameId = window.requestAnimationFrame(tick);
    };
    frameId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(frameId);
  }, [paused, following]);

  function updateTime(player: HTMLVideoElement) {
    setCurrentTime(player.currentTime);
    onTimeChange(player.currentTime);
  }

  const seekTimeline = useCallback((milliseconds: number) => {
    const player = video.current;
    if (!player || player.readyState < 1) return;
    player.pause();
    player.currentTime = Math.max(0, Math.min(milliseconds / 1000, player.duration));
    setCurrentTime(player.currentTime);
    onTimeChange(player.currentTime);
  }, [onTimeChange]);

  function splitAtPlayhead() {
    if (!canSplitCaption(segments, activeIndex, currentMs)) return;
    seekTimeline(Math.round(currentMs));
    onSplit(activeIndex, currentMs);
    setSelectedCaption(activeIndex + 1);
  }

  function mergeNext() {
    if (!canMergeCaption(segments, selectedIndex)) return;
    onMerge(selectedIndex);
    seekTimeline(segments[selectedIndex].startMs);
    setSelectedCaption(selectedIndex);
  }

  return (
    <div className="video-view">
      <div className="video-stage">
        <video
          ref={video}
          src={convertFileSrc(filePath)}
          controls={!following}
          playsInline
          preload="metadata"
          controlsList="nofullscreen"
          onLoadedMetadata={(event) => {
            const player = event.currentTarget;
            if (Number.isFinite(player.duration)) setDurationMs(Math.round(player.duration * 1000));
            if (seekOnLoad.current > 0) player.currentTime = Math.min(seekOnLoad.current, player.duration);
            measureVideo();
          }}
          onResize={measureVideo}
          onDurationChange={(event) => {
            if (Number.isFinite(event.currentTarget.duration)) setDurationMs(Math.round(event.currentTarget.duration * 1000));
          }}
          onTimeUpdate={(event) => updateTime(event.currentTarget)}
          onSeeked={(event) => updateTime(event.currentTarget)}
          onPlay={() => setPaused(false)}
          onPause={() => setPaused(true)}
          onError={() => setPlaybackError(true)}
        />
        {captionsVisible && frame && (caption || editing) && !playbackError && (
          <CaptionOverlay
            frame={frame}
            text={caption}
            visibleCharacters={visibleCharacters}
            layout={captionLayout}
            onChange={onCaptionLayoutChange}
            onEditStart={!running && activeIndex >= 0 ? beginEdit : undefined}
            editor={editing ? {
              text: editing.text,
              onChange: (text) => setEditing((current) => current && { ...current, text }),
              onSave: finishEdit,
              onCancel: () => setEditing(null),
            } : undefined}
            onInteractionStart={() => {
              video.current?.pause();
              if (following) onToggleFollow();
            }}
          />
        )}
        {playbackError && (
          <p className="video-error" role="alert">This video format cannot be played in the app. You can still use the transcript view.</p>
        )}
      </div>
      {!playbackError && (
        <div className="video-preview-footer">
          {!showTiming && <span className="video-hint">
            {running && following
              ? latest ? `Following latest segment · ${formatTimestamp(latest.startMs)}` : 'Waiting for the first caption…'
              : captionsVisible ? `Drag captions to move · Drag corners to resize${running ? '' : ' · Double-click text to edit'}` : 'Caption overlay hidden'}
          </span>}
          <div className="video-preview-actions">
            {!!segments.length && <button type="button" onClick={onToggleCaptions}>{captionsVisible ? 'Hide overlay' : 'Show overlay'}</button>}
            {!!segments.length && captionsVisible && <button type="button" onClick={() => onCaptionLayoutChange(defaultCaptionLayout)}>Reset captions</button>}
            {!running && showTiming && <>
              <button type="button" onClick={splitAtPlayhead} disabled={!canSplitCaption(segments, activeIndex, currentMs)} title="Split at the playhead, between words">Split</button>
              <button type="button" onClick={mergeNext} disabled={!canMergeCaption(segments, selectedIndex)} title="Merge the selected caption with the next caption from the same speaker">Merge next</button>
            </>}
            {!running && !!segments.length && durationMs > 0 && <button type="button" aria-expanded={showTiming} onClick={() => {
              if (!showTiming && activeIndex >= 0) setSelectedCaption(activeIndex);
              setShowTiming((current) => !current);
            }}>{showTiming ? 'Hide timing editor' : 'Advanced timing'}</button>}
            {running && <button type="button" onClick={onToggleFollow}>{following ? 'Review video' : 'Follow live'}</button>}
          </div>
        </div>
      )}
      {!playbackError && !running && showTiming && durationMs > 0 && (
        <CaptionTimeline segments={segments} durationMs={durationMs} currentMs={currentMs} selected={selectedIndex} onSelect={setSelectedCaption} onSeek={seekTimeline} onEdit={onTimingEdit} />
      )}
    </div>
  );
}
