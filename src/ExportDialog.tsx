import { useEffect, useRef, useState } from 'react';

import { exportFormats, type ExportFormat, type ExportSettings } from './exportOptions';

type Props = {
  fileName: string;
  initialFormat: ExportFormat;
  videoAvailable: boolean;
  onClose: () => void;
  onExport: (settings: ExportSettings) => void;
  onCopy: (includeTimestamps: boolean) => void;
};

export default function ExportDialog({ fileName, initialFormat, videoAvailable, onClose, onExport, onCopy }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [settings, setSettings] = useState<ExportSettings>({
    format: initialFormat,
    includeTimestamps: false,
    includeTitle: true,
    resolution: '1080',
    quality: 'standard',
    captionSize: 'preview',
  });
  const textFormat = settings.format === 'txt' || settings.format === 'docx' || settings.format === 'pdf';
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
                  disabled={format === 'mp4' && !videoAvailable}
                  onChange={() => setSettings((current) => ({ ...current, format }))}
                />
                <span>{exportFormats[format].label}</span>
              </label>
            ))}
          </div>
        </fieldset>

        <div className="export-options">
          {settings.format === 'mp4' ? (
            <>
              <label className="export-field" htmlFor="export-resolution">
                <span>Resolution</span>
                <select id="export-resolution" value={settings.resolution} onChange={(event) => setSettings((current) => ({ ...current, resolution: event.target.value as ExportSettings['resolution'] }))}>
                  <option value="original">Original resolution</option>
                  <option value="360">360p</option>
                  <option value="480">480p</option>
                  <option value="720">720p</option>
                  <option value="1080">1080p (Full HD)</option>
                  <option value="1440">1440p (QHD)</option>
                  <option value="2160">2160p (4K)</option>
                </select>
              </label>
              <label className="export-field" htmlFor="export-quality">
                <span>Video quality</span>
                <select id="export-quality" value={settings.quality} onChange={(event) => setSettings((current) => ({ ...current, quality: event.target.value as ExportSettings['quality'] }))}>
                  <option value="smaller">Smaller file</option>
                  <option value="standard">Standard</option>
                  <option value="high">High quality</option>
                </select>
              </label>
              <label className="export-field" htmlFor="export-caption-size">
                <span>Caption size</span>
                <select id="export-caption-size" value={settings.captionSize} onChange={(event) => setSettings((current) => ({ ...current, captionSize: event.target.value as ExportSettings['captionSize'] }))}>
                  <option value="preview">Use preview size</option>
                  <option value="small">Small</option>
                  <option value="standard">Standard</option>
                  <option value="large">Large</option>
                </select>
              </label>
              <p className="export-option-hint">{settings.captionSize === 'preview' ? 'Uses the caption position and size set in the preview.' : 'Uses the preview position and the caption size selected above.'} Captions are rendered at the selected resolution.</p>
            </>
          ) : textFormat ? (
            <>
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
            </>
          ) : (
            <p className="export-option-hint">Includes the edited captions and their start and end timestamps.</p>
          )}
        </div>

        <footer className="export-dialog-footer">
          <button type="button" className="export-copy" onClick={() => {
            dialog.current?.close();
            onCopy(textFormat && settings.includeTimestamps);
          }}>Copy text</button>
          <button type="button" onClick={close}>Cancel</button>
          <button type="submit" className="primary">Export {exportFormats[settings.format].label}</button>
        </footer>
      </form>
    </dialog>
  );
}
