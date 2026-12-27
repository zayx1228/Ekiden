/** Keep link positions and preview decoration on the same token boundaries.
 * Consume whole decimal and percentage literals, never numeric substrings. */
const amount =
  /(?<![A-Za-z0-9_.,+-])[-+]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?[%％]?(?![a-zA-Z_0-9%％]|[,.]\d)/g;
export function* dataLiterals(text: string) {
  for (const item of text.matchAll(amount)) {
    const value = item[0];
    if (value.length <= 32 && !/^[-+]?0\d/.test(value)) yield { value, start: item.index };
  }
}

export function literalValue(text: string) {
  return text.length <= 32 && dataLiterals(text).next().value?.value === text;
}
