import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';

export type UninstallItems = {
  application: boolean;
  projects: boolean;
  whisperModel: boolean;
  speakerTools: boolean;
  whisperTool: boolean;
  ffmpegTool: boolean;
};

export type UninstallResult = { projectsRemoved: boolean; errors: string[] };

const options: { key: keyof UninstallItems; label: string; detail: string; unavailable: string }[] = [
  { key: 'application', label: 'Transcription application', detail: 'Remove the installed app and close it.', unavailable: 'Available when running the installed Mac application.' },
  { key: 'projects', label: 'Saved transcriptions and recordings', detail: 'Delete the files saved inside Transcription. Your original recordings and exported documents stay on your device.', unavailable: 'No saved projects found.' },
  { key: 'whisperModel', label: 'Whisper model', detail: 'Remove the downloaded speech recognition model (about 550 MB).', unavailable: 'No installed model found.' },
  { key: 'speakerTools', label: 'Speaker identification', detail: 'Remove the installed speaker models and runtime.', unavailable: 'No installed speaker tools found.' },
  { key: 'whisperTool', label: 'Whisper.cpp', detail: 'Uninstall the Whisper command-line tool installed by Transcription.', unavailable: 'Shared or not installed by Transcription.' },
  { key: 'ffmpegTool', label: 'FFmpeg', detail: 'Uninstall the audio conversion tool installed by Transcription.', unavailable: 'Shared or not installed by Transcription.' },
];

const empty: UninstallItems = { application: false, projects: false, whisperModel: false, speakerTools: false, whisperTool: false, ffmpegTool: false };

type Props = {
  onClose: () => void;
  onUninstall: (items: UninstallItems) => Promise<UninstallResult>;
};

export default function UninstallDialog({ onClose, onUninstall }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [available, setAvailable] = useState<UninstallItems | null>(null);
  const [selected, setSelected] = useState<UninstallItems>(empty);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (dialog.current && !dialog.current.open) dialog.current.showModal();
    let disposed = false;
    invoke<UninstallItems>('uninstall_items').then((items) => {
      if (disposed) return;
      setAvailable(items);
      setSelected({ ...empty, application: items.application });
    }).catch((reason) => { if (!disposed) setError(String(reason)); });
    return () => { disposed = true; };
  }, []);

  function close() {
    if (working) return;
    dialog.current?.close();
    onClose();
  }

  async function remove() {
    setWorking(true);
    setError('');
    try {
      const report = await onUninstall(selected);
      if (!report.errors.length) {
        dialog.current?.close();
        onClose();
        return;
      }
      setError(report.errors.join('\n'));
      const items = await invoke<UninstallItems>('uninstall_items');
      setAvailable(items);
      setSelected((current) => Object.fromEntries(options.map(({ key }) => [key, current[key] && items[key]])) as UninstallItems);
    } catch (reason) {
      setError(String(reason));
    } finally {
      setWorking(false);
    }
  }

  return (
    <dialog ref={dialog} className="project-dialog uninstall-dialog" aria-labelledby="uninstall-title" onCancel={(event) => { event.preventDefault(); close(); }}>
      <header className="project-dialog-header">
        <div>
          <h2 id="uninstall-title">Uninstall Transcription</h2>
          <p>Choose the items you want to permanently remove.</p>
        </div>
      </header>
      {available ? <div className="uninstall-options">
        {options.map(({ key, label, detail, unavailable }) => (
          <label className="uninstall-option" key={key}>
            <input type="checkbox" checked={selected[key]} disabled={working || !available[key]} onChange={(event) => setSelected((current) => ({ ...current, [key]: event.target.checked }))} />
            <span><strong>{label}</strong><small>{available[key] ? detail : unavailable}</small></span>
          </label>
        ))}
        <label className="uninstall-option">
          <input type="checkbox" disabled />
          <span><strong>Homebrew</strong><small>Shared package manager and dependencies, retained for other applications.</small></span>
        </label>
      </div> : !error && <p className="project-empty">Checking installed items…</p>}
      {error && <p className="message error" role="alert">{error}</p>}
      <footer className="uninstall-actions">
        <button type="button" disabled={working} onClick={close}>Cancel</button>
        <button type="button" className="destructive" disabled={working || !available || !Object.values(selected).some(Boolean)} onClick={() => void remove()}>{working ? 'Removing…' : 'Remove selected'}</button>
      </footer>
    </dialog>
  );
}
