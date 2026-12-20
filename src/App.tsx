import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Channel, invoke } from '@tauri-apps/api/core';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { open, save } from '@tauri-apps/plugin-dialog';
import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import TranscriptView from './TranscriptView';
import { editCaptionTiming, editSpeakerTurn, formatTimestamp, groupSpeakerTurns, mergeCaptionWithNext, speakerTurnText, splitCaption, type Segment, type TimingRange } from './transcript';
import VideoView from './VideoView';
import { createDocument } from './documentExport';
import ExportDialog from './ExportDialog';
import ProjectLibrary from './ProjectLibrary';
import EditableProjectName from './EditableProjectName';
import { useProjectAutosave, type Language, type Status, type Project, type ProjectData } from './projects';
import { exportFormats, type ExportFormat, type ExportSettings } from './exportOptions';
import { defaultCaptionLayout, type CaptionLayout } from './captionLayout';
import { useEditorHistory } from './editorHistory';

type TranscriptionEvent =
  | { type: 'preparing' | 'transcribing' | 'identifying_speakers' }
  | ({ type: 'segment' } & Segment)
  | { type: 'progress' | 'speaker_progress'; percent: number }
  | { type: 'timed_segments'; segments: Segment[] }
  | { type: 'warning'; message: string };

type ExportJob = {
  format: ExportFormat;
  stage: 'choosing' | 'writing' | 'starting' | 'encoding' | 'cancelling';
  percent: number | null;
  cpuFallback?: boolean;
  savingPrepared?: boolean;
};
type ExportEvent = { type: 'encoding' } | { type: 'cpu_fallback' } | { type: 'saving_prepared' } | { type: 'cache_miss' } | { type: 'progress'; percent: number };
type PreparationEvent = { resolution: number; percent: number };
type PreparationStatus = { ready: number[]; active: PreparationEvent | null; failed?: boolean };
const performanceKey = 'optimize-performance';

const videoExtensions = ['mp4', 'mov', 'mkv', 'webm', 'avi', 'mpeg', 'mpg', 'm4v', '3gp'];
const mediaExtensions = ['wav', 'mp3', 'm4a', 'aac', 'flac', 'ogg', 'opus', 'aiff', 'wma', ...videoExtensions];

function isVideoFile(path: string) {
  const extension = path.split('.').pop()?.toLowerCase();
  return extension !== undefined && videoExtensions.includes(extension);
}

const statusLabels: Record<Status, string> = {
  ready: 'Ready to transcribe',
  starting: 'Starting…',
  preparing: 'Preparing audio…',
  transcribing: 'Transcribing…',
  identifying_speakers: 'Identifying speakers…',
  cancelling: 'Cancelling…',
  completed: 'Transcription complete',
  cancelled: 'Transcription cancelled',
  error: 'Transcription failed',
};

function fileName(path: string) {
  return path.split(/[\\/]/).pop() || path;
}

function formatElapsed(seconds: number) {
  const minutes = Math.floor(seconds / 60);
  return `${String(minutes).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}

function exportLines(segments: Segment[], includeTimestamps: boolean) {
  return groupSpeakerTurns(segments).map((group) => {
    const text = speakerTurnText(group.segments);
    if (!text.trim()) return text;
    const timestamp = includeTimestamps ? `[${formatTimestamp(group.segments[0].startMs)}] ` : '';
    return `${timestamp}${group.speaker != null ? `Speaker ${group.speaker}: ` : ''}${text}`;
  });
}

export default function App() {
  const [projectTitle, setProjectTitle] = useState<{ id: string; name: string } | null>(null);
  const projectId = projectTitle?.id ?? null;
  const [projectBusy, setProjectBusy] = useState(true);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [filePath, setFilePath] = useState('');
  const [language, setLanguage] = useState<Language>('nl');
  const [separateSpeakers, setSeparateSpeakers] = useState(false);
  const [speakerCount, setSpeakerCount] = useState<number | null>(null);
  const [optimizePerformance, setOptimizePerformance] = useState(() => {
    try { return localStorage.getItem(performanceKey) !== 'false'; }
    catch { return true; }
  });
  const [preparation, setPreparation] = useState<PreparationStatus | null>(null);
  const { segments, captionLayout, reset: resetEditor, updateBaseline, commit: commitEditor, endGroup, undo, redo, canUndo, canRedo } = useEditorHistory();
  const [mode, setMode] = useState<'transcript' | 'video'>('transcript');
  const [followLive, setFollowLive] = useState(true);
  const [captionsVisible, setCaptionsVisible] = useState(true);
  const [status, setStatus] = useState<Status>('ready');
  const [progress, setProgress] = useState(0);
  const [elapsed, setElapsed] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [exportJob, setExportJob] = useState<ExportJob | null>(null);
  const [exportDialogOpen, setExportDialogOpen] = useState(false);
  const runningRef = useRef(false);
  const projectBusyRef = useRef(true);
  const exportingRef = useRef(false);
  const manualVideoExportRef = useRef(false);
  const exportId = useRef(0);
  const startedAt = useRef(0);
  const runId = useRef(0);
  const playbackPosition = useRef(0);
  const projectData = useMemo(() => ({
    language, separateSpeakers, speakerCount, segments, mode, captionLayout,
    captionsVisible, status, progress, elapsed,
  }), [language, separateSpeakers, speakerCount, segments, mode, captionLayout, captionsVisible, status, progress, elapsed]);
  const { flush: flushProject, recordPlayback, saveError } = useProjectAutosave(projectId, projectData, playbackPosition, projectBusy);
  const previousPreparation = useRef<{ file: string; segments: Segment[] | null; layout: CaptionLayout | null } | null>(null);
  const videoAvailable = isVideoFile(filePath);
  const transcript = segments.map((segment) => segment.text).join('\n');
  const running = status === 'starting' || status === 'preparing' || status === 'transcribing' || status === 'identifying_speakers' || status === 'cancelling';
  const preparing = status === 'starting' || status === 'preparing';
  const exporting = exportJob !== null || exportDialogOpen;
  const workspace = running || segments.length > 0 || exporting;
  const historyEnabled = workspace && !running && !projectBusy && !libraryOpen && !exportDialogOpen;
  const preparationSegments = status === 'completed' && videoAvailable && transcript.trim() ? segments : null;
  const preparationFile = preparationSegments ? filePath : '';
  const preparationLayout = preparationSegments ? captionLayout : null;
  const preparationLabel = preparation && (optimizePerformance || preparation.ready.length > 0) ? [
    preparation.ready.length > 0 ? `${preparation.ready.map((resolution) => `${resolution}p`).join(' / ')} ready` : '',
    optimizePerformance && preparation.active ? `Preparing ${preparation.active.resolution}p · ${preparation.active.percent}%` : '',
    optimizePerformance && preparation.failed && !preparation.ready.length ? 'Background export unavailable' : '',
  ].filter(Boolean).join(' · ') : '';

  useEffect(() => {
    let disposed = false;
    const previous = previousPreparation.current;
    const sameProject = previous?.file === preparationFile && previous?.segments === preparationSegments && previous?.layout === preparationLayout;
    previousPreparation.current = { file: preparationFile, segments: preparationSegments, layout: preparationLayout };
    if (!sameProject) setPreparation(null);
    else setPreparation((current) => current && { ready: current.ready, active: null });
    const reset = (sameProject
      ? invoke<{ generation: number; ready: number[] }>('pause_prepared_exports')
      : invoke<number>('clear_prepared_exports').then((generation) => ({ generation, ready: [] as number[] })))
      .then((result) => {
        if (!disposed) setPreparation(result.ready.length ? { ready: result.ready, active: null } : null);
        return result.generation;
      }).catch(() => null);
    const timer = window.setTimeout(async () => {
      const generation = await reset;
      if (disposed || !optimizePerformance || generation === null || !preparationSegments || !preparationLayout || manualVideoExportRef.current) return;
      const onEvent = new Channel<PreparationEvent>();
      onEvent.onmessage = ({ resolution, percent }) => {
        if (disposed) return;
        setPreparation((current) => ({
          ready: percent === 100 ? [...new Set([...(current?.ready ?? []), resolution])] : current?.ready ?? [],
          active: percent === 100 ? null : { resolution, percent },
        }));
      };
      try {
        const completed = await invoke<boolean>('prepare_video_exports', {
          filePath: preparationFile, segments: preparationSegments, captionLayout: preparationLayout, generation, onEvent,
        });
        if (!disposed && !completed) setPreparation(null);
      } catch {
        if (!disposed) setPreparation((current) => ({ ready: current?.ready ?? [], active: null, failed: true }));
      }
    }, 750);
    return () => {
      disposed = true;
      window.clearTimeout(timer);
    };
  }, [preparationFile, preparationSegments, preparationLayout, optimizePerformance]);

  function togglePerformance(enabled: boolean) {
    setOptimizePerformance(enabled);
    try { localStorage.setItem(performanceKey, String(enabled)); }
    catch { /* Continue with the current session preference. */ }
  }

  const applyProject = useCallback((project: Project | null) => {
    runId.current += 1;
    setProjectTitle(project ? { id: project.id, name: project.name } : null);
    setFilePath(project?.filePath ?? '');
    const data = project?.state;
    if (data) {
      setLanguage(data.language);
      setSeparateSpeakers(data.separateSpeakers);
      setSpeakerCount(data.speakerCount);
    }
    resetEditor({ segments: data?.segments ?? [], captionLayout: data?.captionLayout ?? defaultCaptionLayout });
    playbackPosition.current = data?.playbackPosition ?? 0;
    setMode(project && isVideoFile(project.filePath) ? data?.mode ?? 'video' : 'transcript');
    setFollowLive(false);
    setCaptionsVisible(data?.captionsVisible ?? true);
    setDragging(false);
    const restored = data?.status ?? 'ready';
    setStatus(restored === 'ready' || restored === 'completed' || restored === 'cancelled' || restored === 'error' ? restored : 'cancelled');
    setProgress(data?.progress ?? 0);
    setElapsed(data?.elapsed ?? 0);
    setNotice('');
    setError('');
  }, [resetEditor]);

  useEffect(() => {
    if (!historyEnabled) return;
    const keydown = (event: KeyboardEvent) => {
      if (event.isComposing || !(event.metaKey || event.ctrlKey) || event.altKey) return;
      const key = event.key.toLowerCase();
      if (key !== 'z' && !(key === 'y' && event.ctrlKey)) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      // The inline video text editor has a native draft undo until it is saved.
      // Transcript rows edit the shared project directly, including timings.
      if (target?.closest('input, textarea, select, [contenteditable="true"]') && !target.closest('.segment-text textarea')) return;
      event.preventDefault();
      if (key === 'y' || event.shiftKey) redo();
      else undo();
    };
    const beforeInput = (event: InputEvent) => {
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (!target?.closest('.segment-text textarea')) return;
      if (event.inputType !== 'historyUndo' && event.inputType !== 'historyRedo') return;
      if (!event.cancelable) return;
      event.preventDefault();
      if (event.inputType === 'historyRedo') redo();
      else undo();
    };
    window.addEventListener('keydown', keydown);
    window.addEventListener('beforeinput', beforeInput);
    return () => {
      window.removeEventListener('keydown', keydown);
      window.removeEventListener('beforeinput', beforeInput);
    };
  }, [historyEnabled, undo, redo]);

  useEffect(() => {
    let disposed = false;
    invoke<Project | null>('restore_project').then((project) => {
      if (!disposed && project) applyProject(project);
    }).catch((reason) => {
      if (!disposed) setError(`Couldn't restore saved project: ${String(reason)}`);
    }).finally(() => {
      if (!disposed) {
        projectBusyRef.current = false;
        setProjectBusy(false);
      }
    });
    return () => { disposed = true; };
  }, [applyProject]);

  const selectFile = useCallback(async (path: string) => {
    if (runningRef.current || exportingRef.current || projectBusyRef.current) return;
    projectBusyRef.current = true;
    setProjectBusy(true);
    setDragging(false);
    try {
      await flushProject();
      await invoke('clear_prepared_exports');
      if (path) {
        const data: ProjectData = {
          language, separateSpeakers, speakerCount, segments: [],
          mode: isVideoFile(path) ? 'video' : 'transcript',
          captionLayout: defaultCaptionLayout,
          captionsVisible: !/-captioned(?:[-_ ]?\d+| \(\d+\))?\.mp4$/i.test(fileName(path)),
          status: 'ready', progress: 0, elapsed: 0, playbackPosition: 0,
        };
        const project = await invoke<Project>('import_project', { filePath: path, data });
        applyProject(project);
      } else {
        applyProject(null);
      }
    } catch (reason) {
      setError(String(reason));
    } finally {
      projectBusyRef.current = false;
      setProjectBusy(false);
    }
  }, [flushProject, language, separateSpeakers, speakerCount, applyProject]);

  async function showLibrary() {
    try { await flushProject(); }
    catch { /* The autosave error remains visible in the workspace. */ }
    setLibraryOpen(true);
  }

  async function openSavedProject(id: string) {
    if (runningRef.current || exportingRef.current || projectBusyRef.current) return;
    if (id === projectId) {
      setLibraryOpen(false);
      return;
    }
    projectBusyRef.current = true;
    setProjectBusy(true);
    try {
      await flushProject();
      await invoke('clear_prepared_exports');
      applyProject(await invoke<Project>('open_project', { id }));
      setLibraryOpen(false);
    } finally {
      projectBusyRef.current = false;
      setProjectBusy(false);
    }
  }

  async function renameSavedProject(id: string, name: string) {
    const savedName = await invoke<string>('rename_project', { id, name });
    setProjectTitle((current) => current?.id === id ? { id, name: savedName } : current);
    return savedName;
  }

  async function renameActiveProject(name: string) {
    if (!projectId) return;
    try { await renameSavedProject(projectId, name); }
    catch (reason) { setError(String(reason)); }
  }

  async function deleteSavedProject(id: string) {
    if (runningRef.current || exportingRef.current || projectBusyRef.current) return;
    projectBusyRef.current = true;
    setProjectBusy(true);
    try {
      if (id === projectId) {
        await flushProject().catch(() => undefined);
        await invoke('clear_prepared_exports');
      }
      await invoke('delete_project', { id });
      if (id === projectId) applyProject(null);
    } finally {
      projectBusyRef.current = false;
      setProjectBusy(false);
    }
  }

  useEffect(() => {
    let disposed = false;
    const listener = getCurrentWebview().onDragDropEvent(({ payload }) => {
      if (disposed || runningRef.current || exportingRef.current || projectBusyRef.current) return;
      if (payload.type === 'enter' || payload.type === 'over') {
        setDragging(true);
      } else {
        setDragging(false);
        if (payload.type === 'drop') {
          if (payload.paths.length === 1) {
            void selectFile(payload.paths[0]);
          } else {
            setError('Please choose one audio or video file at a time.');
          }
        }
      }
    });
    listener.catch((reason) => {
      if (!disposed) setError(`Could not enable file drop: ${String(reason)}`);
    });
    return () => {
      disposed = true;
      void listener.then((unlisten) => unlisten()).catch(() => undefined);
    };
  }, [selectFile]);

  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => {
      setElapsed(Math.floor((Date.now() - startedAt.current) / 1000));
    }, 250);
    return () => window.clearInterval(timer);
  }, [running]);

  async function browse() {
    if (projectBusyRef.current || runningRef.current || exportingRef.current) return;
    try {
      const path = await open({
        multiple: false,
        directory: false,
        filters: [{ name: 'Audio and video', extensions: mediaExtensions }],
      });
      if (typeof path === 'string') await selectFile(path);
    } catch (reason) {
      setError(String(reason));
    }
  }

  async function start() {
    if (!filePath || runningRef.current || exportingRef.current || projectBusyRef.current) return;
    runningRef.current = true;
    const id = ++runId.current;
    startedAt.current = Date.now();
    setStatus('starting');
    setMode(videoAvailable ? 'video' : 'transcript');
    setFollowLive(true);
    playbackPosition.current = 0;
    setDragging(false);
    setProgress(0);
    setElapsed(0);
    resetEditor({ segments: [], captionLayout });
    setNotice('');
    setError('');

    const onEvent = new Channel<TranscriptionEvent>();
    onEvent.onmessage = (event) => {
      if (id !== runId.current) return;
      if (event.type === 'preparing' || event.type === 'transcribing') {
        setStatus((current) => current === 'starting' || current === 'preparing' || current === 'identifying_speakers' ? event.type : current);
        if (event.type === 'transcribing') setProgress(0);
      } else if (event.type === 'identifying_speakers') {
        setStatus((current) => current === 'cancelling' ? current : 'identifying_speakers');
        setProgress(0);
      } else if (event.type === 'progress' || event.type === 'speaker_progress') {
        setProgress((current) => Math.max(current, event.percent));
      } else if (event.type === 'segment') {
        const { startMs, endMs, text, speaker } = event;
        updateBaseline((current) => ({ ...current, segments: [...current.segments, { startMs, endMs, text, speaker }] }));
      } else if (event.type === 'timed_segments') {
        updateBaseline((current) => ({ ...current, segments: event.segments }));
      } else if (event.type === 'warning') {
        setNotice(event.message);
      }
    };

    try {
      await invoke('clear_prepared_exports');
      const result = await invoke<'completed' | 'cancelled'>('start_transcription', {
        filePath, language, separateSpeakers, speakerCount: separateSpeakers ? speakerCount : null, onEvent,
      });
      setStatus(result);
      if (result === 'completed') setProgress(100);
    } catch (reason) {
      setStatus('error');
      setError(String(reason));
    } finally {
      runningRef.current = false;
      setElapsed(Math.floor((Date.now() - startedAt.current) / 1000));
    }
  }

  async function cancel() {
    setStatus('cancelling');
    try {
      await invoke('cancel_transcription');
    } catch (reason) {
      setStatus('transcribing');
      setError(String(reason));
    }
  }

  async function copy(includeTimestamps = false) {
    try {
      await writeText(exportLines(segments, includeTimestamps).join('\n'));
      setNotice('Copied to clipboard.');
      setError('');
    } catch (reason) {
      setError(String(reason));
    }
  }

  function openExportDialog() {
    if (exportingRef.current) return;
    exportingRef.current = true;
    setExportDialogOpen(true);
  }

  function closeExportDialog() {
    exportingRef.current = false;
    setExportDialogOpen(false);
  }

  async function exportTranscript(settings: ExportSettings) {
    closeExportDialog();
    const { format, includeTimestamps, includeTitle, resolution, quality, captionSize } = settings;
    if (exportingRef.current || (format === 'mp4' && runningRef.current)) return;
    exportingRef.current = true;
    const id = ++exportId.current;
    setExportJob({ format, stage: 'choosing', percent: null });
    setNotice('');
    setError('');
    try {
      const name = fileName(filePath).replace(/\.[^.]+$/, '') || 'transcript';
      const path = await save({
        defaultPath: `${name}${format === 'mp4' ? '-captioned' : ''}.${format}`,
        filters: [{ name: exportFormats[format].name, extensions: [format] }],
      });
      if (!path) return;
      if (format === 'mp4') {
        manualVideoExportRef.current = true;
        setExportJob({ format, stage: 'starting', percent: null });
        const onEvent = new Channel<ExportEvent>();
        onEvent.onmessage = (event) => {
          if (id !== exportId.current) return;
          if (event.type === 'cache_miss') setPreparation(null);
          setExportJob((current) => {
            if (!current) return current;
            if (event.type === 'encoding') {
              return current.stage === 'starting' ? { ...current, stage: 'encoding' } : current;
            }
            if (event.type === 'cpu_fallback') {
              return { ...current, cpuFallback: true, percent: 0 };
            }
            if (event.type === 'saving_prepared') {
              return { ...current, savingPrepared: true, percent: 0 };
            }
            if (event.type === 'cache_miss') {
              return { ...current, percent: 0 };
            }
            return { ...current, percent: Math.max(current.percent ?? 0, event.percent) };
          });
        };
        const result = await invoke<'completed' | 'cancelled'>('export_video', {
          filePath, path, segments, onEvent,
          options: { resolution: resolution === 'original' ? null : Number(resolution), quality, captionSize, captionLayout },
        });
        setNotice(result === 'cancelled' ? 'Video export cancelled.' : `Saved ${fileName(path)}.`);
      } else {
        setExportJob({ format, stage: 'writing', percent: null });
        if (format === 'txt') {
          await invoke('export_txt', { path, text: exportLines(segments, includeTimestamps).join('\n') });
        } else if (format === 'srt') {
          await invoke('export_srt', { path, segments });
        } else {
          const bytes = await createDocument(format, includeTitle ? name : null, exportLines(segments, includeTimestamps));
          await invoke('export_document', { path, bytes: Array.from(bytes) });
        }
        setNotice(`Saved ${fileName(path)}.`);
      }
    } catch (reason) {
      setError(String(reason));
    } finally {
      manualVideoExportRef.current = false;
      exportingRef.current = false;
      setExportJob(null);
    }
  }

  async function cancelExport() {
    setExportJob((current) => current && { ...current, stage: 'cancelling' });
    try {
      await invoke('cancel_video_export');
    } catch (reason) {
      setExportJob((current) => current && { ...current, stage: 'encoding' });
      setError(String(reason));
    }
  }

  const editSegment = useCallback((index: number, count: number, text: string, typing = false) => {
    commitEditor((current) => ({ ...current, segments: editSpeakerTurn(current.segments, index, count, text) }), typing ? `transcript-${index}` : undefined);
  }, [commitEditor]);

  const editTiming = useCallback((index: number, range: TimingRange) => {
    commitEditor((current) => ({ ...current, segments: editCaptionTiming(current.segments, index, range) }));
  }, [commitEditor]);

  const editLayout = useCallback((layout: CaptionLayout) => {
    const update = (current: { segments: Segment[]; captionLayout: CaptionLayout }) => ({ ...current, captionLayout: layout });
    if (runningRef.current) updateBaseline(update);
    else commitEditor(update);
  }, [commitEditor, updateBaseline]);

  const splitSegment = useCallback((index: number, milliseconds: number) => {
    commitEditor((current) => ({ ...current, segments: splitCaption(current.segments, index, milliseconds) }));
  }, [commitEditor]);

  const mergeSegment = useCallback((index: number) => {
    commitEditor((current) => ({ ...current, segments: mergeCaptionWithNext(current.segments, index) }));
  }, [commitEditor]);

  function seekToSegment(milliseconds: number) {
    recordPlayback(milliseconds / 1000);
    setFollowLive(false);
    setMode('video');
  }

  return (
    <main className={workspace ? 'workspace' : 'setup-screen'}>
      <header className="app-toolbar">
        <div className="toolbar-title">
          <h1>{projectTitle ? <EditableProjectName key={projectTitle.id} name={projectTitle.name} disabled={projectBusy} onRename={renameActiveProject} /> : 'Transcription'}</h1>
          {workspace && <span className="toolbar-language">{language === 'nl' ? 'Dutch' : language === 'en' ? 'English' : 'Auto'}</span>}
          {workspace && <div className="history-actions" role="group" aria-label="Edit history">
            <button type="button" aria-label="Undo" title="Undo (⌘Z / Ctrl+Z)" disabled={!historyEnabled || !canUndo} onClick={undo}>↶</button>
            <button type="button" aria-label="Redo" title="Redo (⌘⇧Z / Ctrl+Shift+Z)" disabled={!historyEnabled || !canRedo} onClick={redo}>↷</button>
          </div>}
        </div>
        {workspace && videoAvailable && (
          <div className="view-switch" role="group" aria-label="Output view">
            <button type="button" aria-pressed={mode === 'transcript'} onClick={() => setMode('transcript')}>Transcript</button>
            <button type="button" aria-pressed={mode === 'video'} onClick={() => setMode('video')} title="Watch video with captions">Video captions</button>
          </div>
        )}
        {!workspace && <button type="button" className="toolbar-file-button" onClick={browse} disabled={projectBusy}>{filePath ? 'Change file' : 'Choose file'}</button>}
        <div className="toolbar-actions">
          <label className="speaker-option toolbar-optimizer" title="Optimize performance by preparing common video exports after transcription.">
            <input type="checkbox" aria-label="Optimize performance" checked={optimizePerformance} onChange={(event) => togglePerformance(event.target.checked)} />
            Optimize
          </label>
          {workspace && <>
            <button type="button" onClick={() => void copy()} disabled={!transcript.trim() || projectBusy}>Copy</button>
            <button type="button" onClick={openExportDialog} disabled={!transcript.trim() || exporting || projectBusy}>Export…</button>
            {running ? (
              <button type="button" className="cancel-transcription" aria-label="Cancel transcription" onClick={cancel} disabled={status === 'starting' || status === 'cancelling'}>
                {status === 'cancelling' ? 'Cancelling…' : 'Cancel'}
              </button>
            ) : (
              <>
                {(status === 'cancelled' || status === 'error') && (
                  <button type="button" onClick={start} disabled={exporting || projectBusy}>Retry</button>
                )}
                <button type="button" title="New transcription" aria-label="New transcription" onClick={() => void selectFile('')} disabled={exporting || projectBusy}>New</button>
              </>
            )}
          </>}
          <button type="button" className="project-library-button" aria-label="Recent projects" title="Recent projects" onClick={() => void showLibrary()} disabled={projectBusy || exportDialogOpen}><span aria-hidden="true" /></button>
        </div>
      </header>
      {!workspace && (
        <section className="setup-area" aria-label="Transcription setup" inert={projectBusy}>
          {filePath ? (
            <div className={`drop-zone has-file${dragging ? ' dragging' : ''}`}>
              <span className="file-icon" aria-hidden="true">✓</span>
              <h2 className="drop-title" title={filePath}>{projectTitle?.name ?? fileName(filePath)}</h2>
              <p className="drop-description">
                {status === 'cancelled' ? 'Transcription cancelled. You can try again.' : status === 'completed' ? 'No speech was transcribed.' : 'Choose the spoken language to get started.'}
              </p>
              <div className="setup-controls">
                <label htmlFor="language">Language</label>
                <select id="language" value={language} onChange={(event) => setLanguage(event.target.value as Language)}>
                  <option value="nl">Dutch</option>
                  <option value="en">English</option>
                  <option value="auto">Auto-detect</option>
                </select>
                <button type="button" className="primary" onClick={start}>Transcribe</button>
              </div>
              <div className="speaker-settings">
                <label className="speaker-option">
                  <input type="checkbox" checked={separateSpeakers} onChange={(event) => setSeparateSpeakers(event.target.checked)} />
                  Separate speakers (diarization)
                </label>
                {separateSpeakers && (
                  <select aria-label="Estimated speaker count" value={speakerCount ?? ''} onChange={(event) => setSpeakerCount(event.target.value ? Number(event.target.value) : null)}>
                    <option value="">Auto-detect speakers</option>
                    {Array.from({ length: 10 }, (_, index) => index + 1).map((count) => (
                      <option key={count} value={count}>About {count} {count === 1 ? 'speaker' : 'speakers'}</option>
                    ))}
                  </select>
                )}
              </div>
              {separateSpeakers && speakerCount !== null && (
                <p className="speaker-range">Allows {Math.max(1, speakerCount - Math.ceil(speakerCount / 5))}–{speakerCount + Math.ceil(speakerCount / 5)} speakers based on the detected voices.</p>
              )}
            </div>
          ) : (
            <button type="button" className={`drop-zone empty-drop${dragging ? ' dragging' : ''}`} onClick={browse}>
              <span className="file-icon" aria-hidden="true">↑</span>
              <span className="drop-title">{projectBusy ? 'Opening project…' : 'Drop an audio or video file here'}</span>
              <span className="drop-description">WAV, MP3, MP4, MOV and more</span>
            </button>
          )}
        </section>
      )}

      {workspace && status !== 'ready' && (
        <section className="progress-panel" aria-label="Transcription progress">
          <span className="progress-label" role="status">{statusLabels[status]}</span>
          <progress max={100} value={preparing ? undefined : progress} aria-label="Transcription progress" />
          <span className="metrics">{!preparing && `${progress}% · `}{formatElapsed(elapsed)}</span>
          {preparationLabel && <span className="preparation-status" role="status" title={preparationLabel}>{preparationLabel}</span>}
        </section>
      )}

      {exportJob && exportJob.stage !== 'choosing' && (
        <section className="progress-panel" aria-label="Export progress">
          <span className="progress-label" role="status">{exportJob.stage === 'cancelling' ? 'Cancelling video export…' : exportJob.savingPrepared ? 'Saving prepared video…' : exportJob.cpuFallback ? 'Exporting video with CPU encoder…' : `Exporting ${exportFormats[exportJob.format].name.toLowerCase()}…`}</span>
          <progress max={100} value={exportJob.percent ?? undefined} aria-label="Export progress" />
          <div className="export-progress-actions">
            {exportJob.percent !== null && <span className="metrics">{exportJob.percent}%</span>}
            {exportJob.format === 'mp4' && (
              <button type="button" className="cancel" onClick={cancelExport} disabled={exportJob.stage !== 'encoding'}>Cancel</button>
            )}
          </div>
        </section>
      )}

      {workspace && <section className="transcript-panel" aria-label="Transcription output" inert={projectBusy}>
        {mode === 'video' && videoAvailable ? (
          <VideoView
            key={`${filePath}:${runId.current}`}
            filePath={filePath}
            segments={segments}
            initialTime={playbackPosition.current}
            running={running}
            suspended={projectBusy || libraryOpen}
            following={running && followLive}
            captionLayout={captionLayout}
            captionsVisible={captionsVisible}
            onCaptionLayoutChange={editLayout}
            onEdit={editSegment}
            onTimingEdit={editTiming}
            onSplit={splitSegment}
            onMerge={mergeSegment}
            onToggleCaptions={() => setCaptionsVisible((current) => !current)}
            onToggleFollow={() => setFollowLive((current) => !current)}
            onTimeChange={recordPlayback}
          />
        ) : (
          <TranscriptView
            segments={segments}
            running={running}
            onEdit={editSegment}
            onEditEnd={endGroup}
            onSeek={videoAvailable ? seekToSegment : undefined}
          />
        )}
      </section>}
      {error && <p className="message error" role="alert">{error}</p>}
      {saveError && <p className="message error" role="alert">{saveError}</p>}
      {notice && <p className="message" role="status">{notice}</p>}
      {libraryOpen && <ProjectLibrary activeId={projectId} busy={running || exporting || projectBusy} onClose={() => setLibraryOpen(false)} onOpen={openSavedProject} onDelete={deleteSavedProject} onRename={renameSavedProject} />}
      {exportDialogOpen && (
        <ExportDialog
          fileName={fileName(filePath)}
          initialFormat={mode === 'video' && videoAvailable && !running ? 'mp4' : 'txt'}
          videoAvailable={videoAvailable && !running}
          onClose={closeExportDialog}
          onExport={exportTranscript}
          onCopy={(includeTimestamps) => {
            closeExportDialog();
            void copy(includeTimestamps);
          }}
        />
      )}
    </main>
  );
}
