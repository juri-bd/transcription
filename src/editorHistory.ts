import { useCallback, useState } from 'react';
import { defaultCaptionLayout, type CaptionLayout } from './captionLayout';
import type { Segment } from './transcript';

export type EditorSnapshot = {
  segments: Segment[];
  captionLayout: CaptionLayout;
};

type EditGroup = { key: string; time: number };
export type EditorHistory = {
  past: EditorSnapshot[];
  present: EditorSnapshot;
  future: EditorSnapshot[];
  group: EditGroup | null;
};

const historyLimit = 100;
const typingIntervalMs = 1500;

export function createEditorHistory(present: EditorSnapshot): EditorHistory {
  return { present, past: [], future: [], group: null };
}

function sameSnapshot(left: EditorSnapshot, right: EditorSnapshot) {
  return left.segments === right.segments && left.captionLayout.x === right.captionLayout.x
    && left.captionLayout.y === right.captionLayout.y && left.captionLayout.fontSize === right.captionLayout.fontSize;
}

export function commitEditorEdit(history: EditorHistory, present: EditorSnapshot, group: EditGroup | null = null): EditorHistory {
  if (sameSnapshot(history.present, present)) return history;
  const coalesce = group && history.group?.key === group.key && group.time - history.group.time <= typingIntervalMs && !history.future.length;
  return {
    past: coalesce ? history.past : [...history.past, history.present].slice(-historyLimit),
    present,
    future: [],
    group,
  };
}

export function undoEditorEdit(history: EditorHistory): EditorHistory {
  const previous = history.past.at(-1);
  if (!previous) return history;
  return { past: history.past.slice(0, -1), present: previous, future: [history.present, ...history.future], group: null };
}

export function redoEditorEdit(history: EditorHistory): EditorHistory {
  const next = history.future[0];
  if (!next) return history;
  return { past: [...history.past, history.present], present: next, future: history.future.slice(1), group: null };
}

export function useEditorHistory() {
  const [history, setHistory] = useState(() => createEditorHistory({ segments: [], captionLayout: defaultCaptionLayout }));
  const reset = useCallback((snapshot: EditorSnapshot) => setHistory(createEditorHistory(snapshot)), []);
  // Incoming transcription results are the editable baseline, not user edits.
  const updateBaseline = useCallback((update: (snapshot: EditorSnapshot) => EditorSnapshot) => {
    setHistory((current) => createEditorHistory(update(current.present)));
  }, []);
  const commit = useCallback((update: (snapshot: EditorSnapshot) => EditorSnapshot, groupKey?: string) => {
    const group = groupKey ? { key: groupKey, time: performance.now() } : null;
    setHistory((current) => commitEditorEdit(current, update(current.present), group));
  }, []);
  const endGroup = useCallback(() => setHistory((current) => current.group ? { ...current, group: null } : current), []);
  const undo = useCallback(() => setHistory(undoEditorEdit), []);
  const redo = useCallback(() => setHistory(redoEditorEdit), []);
  return { ...history.present, reset, updateBaseline, commit, endGroup, undo, redo, canUndo: history.past.length > 0, canRedo: history.future.length > 0 };
}
