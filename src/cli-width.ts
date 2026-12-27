import { stripVTControlCharacters } from "node:util";
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function terminalText(text: string): string {
  return stripVTControlCharacters(text).replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, " ");
}

function glyphWidth(glyph: string): number {
  if (/^[\p{Mark}\p{Cf}]+$/u.test(glyph)) return 0;
  return /[\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}\p{Emoji_Presentation}\uff01-\uff60\uffe0-\uffe6\u3000-\u303f]/u.test(
    glyph,
  ) || glyph.includes("\ufe0f")
    ? 2
    : 1;
}

export function fit(text: string, width: number, pad = false): string {
  const parts = Array.from(graphemes.segment(terminalText(text)), ({ segment }) => segment);
  const size = parts.reduce((sum, part) => sum + glyphWidth(part), 0);
  if (size <= width) return parts.join("") + (pad ? " ".repeat(width - size) : "");
  if (width <= 1) return width === 1 ? "…" : "";
  let used = 0;
  let prefix = "";
  for (const part of parts) {
    const size = glyphWidth(part);
    if (used + size >= width) break;
    prefix += part;
    used += size;
  }
  return prefix + "…" + (pad ? " ".repeat(width - used - 1) : "");
}

export function displayWidth(text: string) {
  if (!/[^\x20-\x7e]/u.test(text)) return text.length;
  return Array.from(graphemes.segment(terminalText(text)), ({ segment }) =>
    glyphWidth(segment),
  ).reduce((total, width) => total + width, 0);
}
