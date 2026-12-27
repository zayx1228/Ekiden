/** Stable, readable heading fragment derived from rendered display text. */
export function markdownHeadingSlug(text: string): string {
  const cleaned = text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}_\-\s]/gu, "")
    .replace(/\s+/g, "-");
  let start = 0;
  let end = cleaned.length;
  while (start < end && cleaned[start] === "-") start++;
  while (end > start && cleaned[end - 1] === "-") end--;
  return cleaned.slice(start, end);
}
