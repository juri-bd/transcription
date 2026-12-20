export const exportFormats = {
  txt: { label: 'TXT', name: 'Plain text' },
  docx: { label: 'Word', name: 'Word document' },
  pdf: { label: 'PDF', name: 'PDF document' },
  srt: { label: 'SRT', name: 'Subtitle file' },
  mp4: { label: 'MP4', name: 'Captioned video' },
};

export type ExportFormat = keyof typeof exportFormats;
export type ExportSettings = {
  format: ExportFormat;
  includeTimestamps: boolean;
  includeTitle: boolean;
  resolution: 'original' | '360' | '480' | '720' | '1080' | '1440' | '2160';
  quality: 'smaller' | 'standard' | 'high';
  captionSize: 'preview' | 'small' | 'standard' | 'large';
};

