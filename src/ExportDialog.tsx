import { useEffect, useRef, useState } from 'react';

import { exportFormats, type ExportFormat, type ExportSettings } from './exportOptions';

type Props = {
  fileName: string;
  onClose: () => void;
  onExport: (settings: ExportSettings) => void;
  onCopy: (includeTimestamps: boolean) => void;
};

export default function ExportDialog({ fileName, onClose, onExport, onCopy }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [settings, setSettings] = useState<ExportSettings>({
    format: 'txt',
    includeTimestamps: false,
    includeTitle: true,
  });
  const documentFormat = settings.format === 'docx' || settings.format === 'pdf';

  useEffect(() => {
    if (dialog.current && !dialog.current.open) dialog.current.showModal();
  }, []);

  function close() {
    dialog.current?.close();
    onClose();
  }

  return (
    <dialog
      ref={dialog}
      className="export-dialog"
      aria-labelledby="export-title"
      onCancel={(event) => { event.preventDefault(); close(); }}
    >
      <form onSubmit={(event) => {
        event.preventDefault();
        dialog.current?.close();
        onExport(settings);
      }}>
        <header className="export-dialog-header">
          <h2 id="export-title">Export</h2>
          <p title={fileName}>{fileName}</p>
        </header>

        <fieldset className="export-format-fieldset">
          <legend>Format</legend>
          <div className="export-format-grid">
            {(Object.keys(exportFormats) as ExportFormat[]).map((format) => (
              <label className="export-format-option" key={format}>
                <input
                  type="radio"
                  name="export-format"
                  value={format}
                  checked={settings.format === format}
                  onChange={() => setSettings((current) => ({ ...current, format }))}
                />
                <span>{exportFormats[format].label}</span>
              </label>
            ))}
          </div>
        </fieldset>

        <div className="export-options">
          <label className="export-checkbox">
            <input type="checkbox" checked={settings.includeTimestamps} onChange={(event) => setSettings((current) => ({ ...current, includeTimestamps: event.target.checked }))} />
            Include timestamps
          </label>
          {documentFormat && (
            <label className="export-checkbox">
              <input type="checkbox" checked={settings.includeTitle} onChange={(event) => setSettings((current) => ({ ...current, includeTitle: event.target.checked }))} />
              Include document title
            </label>
          )}
          <p className="export-option-hint">{settings.format === 'txt' ? 'Plain text, easy to open and edit.' : settings.format === 'docx' ? 'An editable document for Microsoft Word and compatible editors.' : 'A formatted document for reading and sharing.'}</p>
        </div>

        <footer className="export-dialog-footer">
          <button type="button" className="export-copy" onClick={() => {
            dialog.current?.close();
            onCopy(settings.includeTimestamps);
          }}>Copy text</button>
          <button type="button" onClick={close}>Cancel</button>
          <button type="submit" className="primary">Export {exportFormats[settings.format].label}</button>
        </footer>
      </form>
    </dialog>
  );
}
