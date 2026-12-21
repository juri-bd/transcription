import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import type { ProjectSummary } from './projects';
import EditableProjectName from './EditableProjectName';

type Props = {
  activeId: string | null;
  busy: boolean;
  onClose: () => void;
  onOpen: (id: string) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  onRename: (id: string, name: string) => Promise<string>;
  onUninstall: () => void;
};

function mediaSize(bytes: number) {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(2)} GB`;
  if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1000))} KB`;
}

function projectStatus(project: ProjectSummary) {
  if (project.status === 'completed') return 'Completed';
  if (project.segmentCount > 0) return 'Partial transcript';
  return 'Ready';
}

export default function ProjectLibrary({ activeId, busy, onClose, onOpen, onDelete, onRename, onUninstall }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [projects, setProjects] = useState<ProjectSummary[] | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (dialog.current && !dialog.current.open) dialog.current.showModal();
    let disposed = false;
    invoke<ProjectSummary[]>('list_projects').then((items) => {
      if (!disposed) setProjects(items);
    }).catch((reason) => {
      if (!disposed) setError(String(reason));
    });
    return () => { disposed = true; };
  }, []);

  function close() {
    if (working) return;
    dialog.current?.close();
    onClose();
  }

  async function open(id: string) {
    setWorking(true);
    setError('');
    try {
      await onOpen(id);
    } catch (reason) {
      setError(String(reason));
    } finally {
      setWorking(false);
    }
  }

  async function rename(id: string, name: string) {
    setWorking(true);
    setError('');
    try {
      const savedName = await onRename(id, name);
      setProjects((current) => current?.map((project) => project.id === id ? { ...project, name: savedName, updatedAt: Date.now() } : project) ?? []);
    } catch (reason) {
      setError(String(reason));
    } finally {
      setWorking(false);
    }
  }

  async function remove(id: string) {
    setWorking(true);
    setError('');
    try {
      await onDelete(id);
      setProjects((current) => current?.filter((project) => project.id !== id) ?? []);
      setConfirmId(null);
    } catch (reason) {
      setError(String(reason));
    } finally {
      setWorking(false);
    }
  }

  return (
    <dialog ref={dialog} className="project-dialog" aria-labelledby="project-library-title" onCancel={(event) => { event.preventDefault(); close(); }}>
      <header className="project-dialog-header">
        <div>
          <h2 id="project-library-title">Files</h2>
          <p>Transcriptions are saved automatically on this device</p>
        </div>
        <button type="button" className="project-close" onClick={close} disabled={working} aria-label="Close files">×</button>
      </header>
      <div className="project-list">
        {projects === null && !error && <p className="project-empty">Loading files…</p>}
        {projects?.length === 0 && <p className="project-empty">Your saved transcriptions will appear here.</p>}
        {projects?.map((project) => (
          <div className={`project-row${project.id === activeId ? ' active' : ''}`} key={project.id}>
            <div className="project-info">
              <EditableProjectName name={project.name} disabled={working} onRename={(name) => rename(project.id, name)} />
              {project.preview && <p className="project-preview">{project.preview}</p>}
              {confirmId === project.id ? (
                <span className="project-details confirming" title="Delete transcription and local media copy?">Delete transcription and local media copy?</span>
              ) : (
                <span className="project-details">{project.id === activeId ? 'Open' : projectStatus(project)} · {mediaSize(project.mediaSize)} · {new Date(project.updatedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}</span>
              )}
            </div>
            <button type="button" className="project-open" disabled={working || busy} onClick={() => {
              if (confirmId === project.id) setConfirmId(null);
              else void open(project.id);
            }}>{confirmId === project.id ? 'Cancel' : 'Open'}</button>
            <button type="button" className={`project-delete${confirmId === project.id ? ' confirming' : ''}`} disabled={working || busy}
              aria-label={confirmId === project.id ? `Confirm deletion of ${project.name} and its local media copy` : `Delete ${project.name}`}
              onClick={() => {
                if (confirmId === project.id) void remove(project.id);
                else setConfirmId(project.id);
              }}>Delete</button>
          </div>
        ))}
      </div>
      {error && <p className="message error" role="alert">{error}</p>}
      {busy && <p className="project-empty">Finish the current operation to open another file.</p>}
      <footer className="project-library-footer">
        <button type="button" className="cancel" disabled={working || busy} onClick={() => { dialog.current?.close(); onUninstall(); }}>Uninstall…</button>
      </footer>
    </dialog>
  );
}
