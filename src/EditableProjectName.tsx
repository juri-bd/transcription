import { useRef, useState } from 'react';

type Props = {
  name: string;
  disabled?: boolean;
  onRename: (name: string) => void | Promise<void>;
};

export default function EditableProjectName({ name, disabled, onRename }: Props) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(name);
  const [saving, setSaving] = useState(false);
  const cancelled = useRef(false);

  async function finish() {
    setEditing(false);
    const next = draft.trim();
    if (cancelled.current || !next || next === name) return;
    setSaving(true);
    try { await onRename(next); }
    finally { setSaving(false); }
  }

  return editing ? (
    <input
      className="editable-project-name"
      aria-label="Project name"
      value={draft}
      autoFocus
      onFocus={(event) => event.currentTarget.select()}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={finish}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          cancelled.current = event.key === 'Escape';
          event.currentTarget.blur();
        }
      }}
    />
  ) : (
    <button type="button" className="editable-project-name" title={`Rename ${name}`} aria-label={`Rename ${name}`} disabled={disabled || saving} onClick={() => {
      cancelled.current = false;
      setDraft(name);
      setEditing(true);
    }}>{name}</button>
  );
}
