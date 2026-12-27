import { reusableText } from "./run-logs.js";

export const replyMarker = "EKIDEN_REPLY ";

/** Reject suspect metadata instead of relaying even a redacted fragment. */
export function safeFooterText(text: string) {
  return (
    !/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]|\[redacted\]|EKIDEN_(?:NEXT|REPLY)|(?:github_pat_|gh[pousr]_)[a-z\d_]{12,}|(?:^|[\s"'(=])(?:\/(?:tmp|root|private|etc|var)\/|~\/|file:|data:)/iu.test(
      text,
    ) && reusableText(text, text.length) === text
  );
}

function footerValue(line: string, marker: string) {
  const name = marker.trimEnd();
  if (!line.startsWith(name)) return;
  // Some agents replace the draft separator with a colon. Keep action markers strict.
  if (marker === replyMarker) {
    const tail = line.slice(name.length);
    const colon = /^ *[:：]/.exec(tail);
    if (colon) return tail.slice(colon[0].length);
  }
  if (line.startsWith(marker) || line === name) return line.slice(marker.length);
}

/** Parse only a reserved final line. Earlier examples belong to the visible answer. */
export function splitFooter(answer: string, marker: string) {
  const end = answer.trimEnd();
  const index = end.lastIndexOf("\n") + 1;
  const value = footerValue(end.slice(index), marker);
  return { answer: value === undefined ? answer : end.slice(0, index).trimEnd(), value };
}

/** Delay only a possible footer, including split CRLF and incomplete prefixes.
 * Limit buffering even if an adapter never sends the terminating newline. */
export function visibleOutput(marker: string) {
  const prefix = "\n" + marker;
  const limit = 4096;
  let first = true;
  let pending = "";
  let oversized = false;
  function push(chunk: string) {
    if (!chunk) return "";
    if (oversized) {
      const next = chunk.indexOf("\n");
      if (next === -1) return "";
      chunk = chunk.slice(next);
      oversized = false;
    }
    const text = (first ? "\n" : "") + pending + chunk;
    const end = text.trimEnd();
    const at = end.lastIndexOf("\n");
    const footer = at >= 0 && footerValue(end.slice(at + 1), marker) !== undefined;
    const start = footer ? at : text.lastIndexOf("\n");
    const last = start >= 0 ? text.slice(start) : "";
    // Keep the separator (including blank lines) until we know whether the
    // next line belongs to the answer. Match splitFooter's trimEnd on a draft.
    let cutoff =
      footer || (last && prefix.startsWith(last))
        ? text.slice(0, start).trimEnd().length
        : end.length;
    if (!footer) cutoff = Math.max(cutoff, text.length - limit);
    const visible = text.slice(first ? 1 : 0, cutoff);
    pending = text.slice(Math.max(first ? 1 : 0, cutoff));
    if (visible) first = false;
    if (pending.length > limit) {
      oversized = true;
      pending = "";
    }
    return visible;
  }
  function finish() {
    const remainder = oversized || splitFooter(pending, marker).value !== undefined ? "" : pending;
    pending = "";
    return remainder;
  }
  return { push, finish };
}
