export const exportFormats = {
  txt: { label: 'TXT', name: 'Plain text' },
  docx: { label: 'Word', name: 'Word document' },
  pdf: { label: 'PDF', name: 'PDF document' },
};

export type ExportFormat = keyof typeof exportFormats;
export type ExportSettings = {
  format: ExportFormat;
  includeTimestamps: boolean;
  includeTitle: boolean;
};
