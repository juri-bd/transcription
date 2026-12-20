export type CaptionLayout = {
  x: number;
  y: number;
  fontSize: number;
};

// Coordinates and font size are relative to the actual video picture.
export const defaultCaptionLayout: CaptionLayout = { x: 0.5, y: 0.88, fontSize: 0.045 };

export function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}

export function captionWidth(x: number) {
  return clamp(2 * Math.min(x, 1 - x) - 0.02, 0.10, 0.90);
}
