import type { ClipBounds } from "./contracts.js";

export function overlap(a: ClipBounds, b: ClipBounds): ClipBounds | undefined {
  const x = Math.max(a.x, b.x),
    y = Math.max(a.y, b.y);
  const width = Math.min(a.x + a.width, b.x + b.width) - x;
  const height = Math.min(a.y + a.height, b.y + b.height) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : undefined;
}
export function pixelBounds(rect: ClipBounds) {
  const x = Math.ceil(rect.x),
    y = Math.ceil(rect.y);
  return {
    x,
    y,
    width: Math.floor(rect.x + rect.width) - x,
    height: Math.floor(rect.y + rect.height) - y,
  };
}

export function selectedRegion(
  view: ClipBounds,
  start: { x: number; y: number },
  end: { x: number; y: number },
) {
  const x = Math.min(start.x, end.x),
    y = Math.min(start.y, end.y);
  const width = Math.abs(start.x - end.x),
    height = Math.abs(start.y - end.y);
  const area = overlap(
    view,
    width < 5 && height < 5
      ? { x: start.x - 70, y: start.y - 38, width: 140, height: 76 }
      : { x, y, width, height },
  );
  if (!area) return;
  const rect = pixelBounds(area);
  if (rect.width < 6 || rect.height < 6) return;
  return rect;
}

export function relativeRegion(rect: ClipBounds, frame: ClipBounds) {
  const pct = (value: number, total: number) => Math.round((1e8 * value) / total) / 1e6;
  return {
    x: pct(rect.x - frame.x, frame.width),
    y: pct(rect.y - frame.y, frame.height),
    width: pct(rect.width, frame.width),
    height: pct(rect.height, frame.height),
  };
}
export function regionOnPage(region: ClipBounds, frame: ClipBounds) {
  return {
    x: frame.x + (frame.width * region.x) / 100,
    y: frame.y + (frame.height * region.y) / 100,
    width: (frame.width * region.width) / 100,
    height: (frame.height * region.height) / 100,
  };
}

/** Undo just the unchanged inserted block. If edited or ambiguous, the text
 * belongs to the user and only the attachment itself is removed. */
export function removeClipText(text: string, insertion?: string) {
  if (!insertion) return text;
  const index = text.indexOf(insertion);
  const end = index + insertion.length;
  if (
    index < 0 ||
    index !== text.lastIndexOf(insertion) ||
    (index > 0 && text[index - 1] !== "\n") ||
    (end < text.length && text[end] !== "\n")
  )
    return text;
  return index > 0 ? text.slice(0, index - 1) + text.slice(end) : text.slice(end + 1);
}
