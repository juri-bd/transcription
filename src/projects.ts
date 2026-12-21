import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';
import type { Segment } from './transcript';

export type Language = 'nl' | 'en' | 'auto';
export type Status = 'ready' | 'starting' | 'preparing' | 'transcribing' | 'identifying_speakers' | 'cancelling' | 'completed' | 'cancelled' | 'error';
export type ProjectData = {
  language: Language;
  separateSpeakers: boolean;
  speakerCount: number | null;
  segments: Segment[];
  status: Status;
  progress: number;
  elapsed: number;
};

export type Project = {
  id: string;
  name: string;
  filePath: string;
  updatedAt: number;
  mediaSize: number;
  state: ProjectData;
};

export type ProjectSummary = {
  id: string;
  name: string;
  updatedAt: number;
  mediaSize: number;
  status: Status;
  segmentCount: number;
  preview: string;
};

// Keep saves in order. A failed write never replaces a good file.
export function useProjectAutosave(id: string | null, data: ProjectData, suspended: boolean) {
  const latest = useRef({ id, data, suspended });
  latest.current = { id, data, suspended };
  const queue = useRef<Promise<void>>(Promise.resolve());
  const timer = useRef<number | null>(null);
  const [saveError, setSaveError] = useState('');

  useEffect(() => {
    setSaveError('');
  }, [id]);

  const flush = useCallback(async () => {
    if (timer.current !== null) {
      window.clearTimeout(timer.current);
      timer.current = null;
    }
    const snapshot = latest.current;
    if (!snapshot.id) return;
    const request = queue.current.catch(() => undefined).then(() => invoke<void>('save_project', {
      id: snapshot.id,
      data: snapshot.data,
    }));
    queue.current = request;
    try {
      await request;
      setSaveError('');
    } catch (reason) {
      setSaveError(`Couldn't autosave project: ${String(reason)}`);
      throw reason;
    }
  }, []);

  const schedule = useCallback(() => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      timer.current = null;
      void flush().catch(() => undefined);
    }, 200);
  }, [flush]);

  useEffect(() => {
    if (!id || suspended) return;
    schedule();
    return () => {
      if (timer.current !== null) {
        window.clearTimeout(timer.current);
        timer.current = null;
      }
    };
  }, [id, data, schedule, suspended]);

  useEffect(() => {
    let disposed = false;
    const listener = getCurrentWindow().onCloseRequested(async (event) => {
      if (disposed) return;
      try { await flush(); }
      catch { event.preventDefault(); }
    });
    listener.catch((reason) => { if (!disposed) setSaveError(`Couldn't enable save on close: ${String(reason)}`); });
    return () => {
      disposed = true;
      void listener.then((unlisten) => unlisten()).catch(() => undefined);
    };
  }, [flush]);

  return { flush, saveError };
}
