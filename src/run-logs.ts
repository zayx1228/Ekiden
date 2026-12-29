import {
  appendFileSync,
  closeSync,
  fstatSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
} from "node:fs";

const maxLogBytes = 1024 * 1024;
const chunkBytes = 64 * 1024;

// Renderer labels can hide the entire value on a short or malformed prefix.
// Prose needs a plausible token body and the canonical separator so paths
// like npm-install-troubleshooting and npm_config_user_agent stay readable.
const simplePrefix = "(?:gh[pousr]|hf|npm|gsk)";
const underscorePrefix = "github_pat";
const dashPrefix = "(?:sk|glpat|pypi|xox[baprs])";
const providerLabel = new RegExp(
  `(?:^|[^a-z0-9])(?:${simplePrefix}|${underscorePrefix}|${dashPrefix})[-_][a-z0-9_-]+`,
  "i",
);
const providerTokens = new RegExp(
  `(?<![a-z0-9])(?:${simplePrefix}_[a-z0-9]{16,}|(?:${underscorePrefix}_|${dashPrefix}-)[a-z0-9_-]{16,})`,
  "gi",
);
const cloudKey =
  /(?<![A-Za-z0-9])(?:(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[0-9A-Za-z_-]{20,})(?![A-Za-z0-9])/;
const cloudKeys = new RegExp(cloudKey.source, "g");
const jwt = /(?<![a-z0-9])eyj[a-z0-9_-]+\.[a-z0-9_-]+/i;
const signedTokens = new RegExp(jwt.source + "\\.[a-z0-9_-]{8,}", "gi");
const urlCredentials = /(\b[a-z][a-z0-9+.-]*:\/\/)([^\s/?#]*@)/gi;

export function resemblesProviderToken(value: string) {
  return providerLabel.test(value) || cloudKey.test(value) || jwt.test(value);
}

/** Sanitize a derived excerpt before truncation, never edit its source message. */
export function cleanExcerpt(text: string) {
  return clean(text)
    .replace(urlCredentials, "$1[redacted]@")
    .replace(providerTokens, "[redacted]")
    .replace(cloudKeys, "[redacted]")
    .replace(signedTokens, "[redacted]");
}

export function clean(text: string): string {
  return (
    text
      // Strip terminal controls and redact common bearer/API key representations.
      // eslint-disable-next-line no-control-regex
      .replace(/\u001b\[[0-?]*[ -/]*[@-~]|[\u0000-\u0008\u000b-\u001f\u007f]/g, "")
      .replace(
        /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
        "[redacted]",
      )
      .replace(/\b(Bearer\s+)[^\s"'\x60,;]+/gi, "$1[redacted]")
      .replace(
        /\b((?:[\w-]+[_-])?(?:api[_-]?key|(?:access|refresh)?token|(?:client)?secret|password)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s"'\x60,;]+)/gi,
        "$1[redacted]",
      )
      .replace(/\bsk-[a-z\d_-]{16,}/gi, "[redacted]")
  );
}

/** Reduce accidental carry-over when a short excerpt is reused in a tool
 * or an account handoff. Never infer that arbitrary free text is public. */
export function reusableText(text: string, max: number) {
  return cleanExcerpt(text)
    .replace(/https?:\/\/\S+/gi, "…")
    .replace(/(?:[a-z]:[\\/]|\/(?:Users|home)\/|\\\\)[^\s"']+/gi, "…")
    .replace(/(?:Inputs|Results)\/[^\s"']+/gi, "…")
    .replace(/\S+@\S+\.\S+/gi, "…")
    .slice(0, max);
}

export function appendLog(path: string, entry: { event: string; message: string }): void {
  if ((statSync(path, { throwIfNoEntry: false })?.size ?? 0) >= maxLogBytes) return;
  appendFileSync(
    path,
    JSON.stringify({
      at: new Date().toISOString(),
      ...entry,
      message: cleanExcerpt(entry.message).slice(0, 4096),
    }) + "\n",
    { mode: 0o600 },
  );
}

export interface LogTimestamp {
  seconds: bigint;
  fraction: string;
}

/** Parse an ISO 8601 date-time with an explicit timezone offset into an exact UTC instant. */
export function parseLogTimestamp(value: string): LogTimestamp | undefined {
  const match =
    /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?([Zz]|[+-]\d{2}:?\d{2})$/.exec(
      value,
    );
  if (!match) return undefined;
  const year = Number(match[1]!);
  const month = Number(match[2]!);
  const day = Number(match[3]!);
  const hour = Number(match[4]!);
  const minute = Number(match[5]!);
  const second = Number(match[6] ?? "0");
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  if (hour > 23 || minute > 59 || second > 59) return undefined;
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, 0);
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute ||
    date.getUTCSeconds() !== second
  )
    return undefined;
  const zone = match[8]!;
  let offsetMinutes = 0;
  if (zone !== "Z" && zone !== "z") {
    const sign = zone[0] === "-" ? -1 : 1;
    const digits = zone.slice(1).replace(":", "");
    const offsetHours = Number(digits.slice(0, 2));
    const offsetRemainder = Number(digits.slice(2, 4));
    if (offsetHours > 23 || offsetRemainder > 59) return undefined;
    offsetMinutes = sign * (offsetHours * 60 + offsetRemainder);
  }
  return {
    seconds: BigInt(date.getTime() / 1000) - BigInt(offsetMinutes * 60),
    fraction: (match[7] ?? "").replace(/0+$/, ""),
  };
}

export function compareLogTimestamps(a: LogTimestamp, b: LogTimestamp): number {
  if (a.seconds !== b.seconds) return a.seconds < b.seconds ? -1 : 1;
  const length = Math.max(a.fraction.length, b.fraction.length);
  if (length === 0) return 0;
  const left = a.fraction.padEnd(length, "0");
  const right = b.fraction.padEnd(length, "0");
  return left < right ? -1 : left > right ? 1 : 0;
}

interface LogTimeWindow {
  since: LogTimestamp | undefined;
  until: LogTimestamp | undefined;
}

function logRecordObject(record: Buffer): Record<string, unknown> | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(record.toString("utf8"));
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
  return parsed as Record<string, unknown>;
}

function persistedLogEvent(parsed: Record<string, unknown>): string | undefined {
  const type = parsed.event;
  return typeof type === "string" && type.trim() !== "" ? type : undefined;
}

function logRecordMessageMatches(parsed: Record<string, unknown>, message: string): boolean {
  const body = parsed.message;
  return typeof body === "string" && body.includes(message);
}

function logRecordTimeMatches(parsed: Record<string, unknown>, window: LogTimeWindow): boolean {
  const at = parsed.at;
  if (typeof at !== "string") return false;
  const timestamp = parseLogTimestamp(at);
  if (timestamp === undefined) return false;
  if (window.since !== undefined && compareLogTimestamps(timestamp, window.since) < 0) return false;
  if (window.until !== undefined && compareLogTimestamps(timestamp, window.until) > 0) return false;
  return true;
}

function logEventSet(
  event: string | readonly string[] | undefined,
): ReadonlySet<string> | undefined {
  if (event === undefined) return undefined;
  const requested: readonly string[] = typeof event === "string" ? [event] : event;
  const events = new Set<string>();
  for (const value of requested) {
    if (typeof value !== "string" || value.trim() === "")
      throw new Error("Log event must not be empty or whitespace");
    events.add(value);
  }
  return events.size === 0 ? undefined : events;
}

export function logTimeWindow(
  since: string | undefined,
  until: string | undefined,
  from = "Log since",
  to = "Log until",
): LogTimeWindow | undefined {
  const parseBound = (value: string | undefined, label: string): LogTimestamp | undefined => {
    if (value === undefined) return undefined;
    if (typeof value !== "string" || value.trim() === "")
      throw new Error(`${label} must not be empty or whitespace`);
    const parsed = parseLogTimestamp(value);
    if (parsed === undefined)
      throw new Error(`${label} must be a valid ISO 8601 timestamp with an explicit timezone`);
    return parsed;
  };
  const sinceTimestamp = parseBound(since, from);
  const untilTimestamp = parseBound(until, to);
  if (
    sinceTimestamp !== undefined &&
    untilTimestamp !== undefined &&
    compareLogTimestamps(sinceTimestamp, untilTimestamp) > 0
  )
    throw new Error(`${from} must not be later than ${to.toLowerCase()}`);

  return sinceTimestamp === undefined && untilTimestamp === undefined
    ? undefined
    : { since: sinceTimestamp, until: untilTimestamp };
}

export function logQuery(
  tail?: number,
  contains?: string,
  head?: number,
  event?: string | readonly string[],
  message?: string,
  since?: string,
  until?: string,
) {
  if (tail !== undefined && (!Number.isSafeInteger(tail) || tail < 1))
    throw new Error("Log tail must be a positive safe integer");
  if (head !== undefined && (!Number.isSafeInteger(head) || head < 1))
    throw new Error("Log head must be a positive safe integer");
  if (tail !== undefined && head !== undefined)
    throw new Error("Log head and tail cannot be used together");
  if (contains !== undefined && contains.trim() === "")
    throw new Error("Log contains must not be empty or whitespace");
  const events = logEventSet(event);
  if (message !== undefined && message.trim() === "")
    throw new Error("Log message must not be empty or whitespace");
  const window = logTimeWindow(since, until);
  return { tail, head, contains, events, message, window };
}
type LogQuery = ReturnType<typeof logQuery>;

/** Read only the blocks needed by head/tail. Leaving the iterator closes the file. */
function* logChunks(path: string, reverse: boolean) {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    for (let offset = 0; offset < size; offset += chunkBytes) {
      const length = Math.min(chunkBytes, size - offset);
      const start = reverse ? size - offset - length : offset;
      const chunk = Buffer.allocUnsafe(length);
      let filled = 0;
      while (filled < length) {
        const n = readSync(fd, chunk, filled, length - filled, start + filled);
        if (!n) break;
        filled += n;
      }
      if (!filled) break;
      yield chunk.subarray(0, filled);
    }
  } finally {
    closeSync(fd);
  }
}

/** Keep the original line endings and assemble a full record before decoding UTF-8.
 * In reverse, a newline belongs to the preceding record, including an empty one. */
function* logLines(path: string, reverse: boolean) {
  let parts: Buffer[] = [];
  const takeLine = () => {
    const line = parts.length === 1 ? parts[0]! : Buffer.concat(reverse ? parts.reverse() : parts);
    parts = [];
    return line;
  };
  for (const chunk of logChunks(path, reverse)) {
    if (reverse) {
      let end = chunk.length;
      for (let i = end - 1; i >= 0; i--) {
        if (chunk[i] !== 10) continue;
        if (i + 1 < end) parts.push(chunk.subarray(i + 1, end));
        if (parts.length) yield takeLine();
        end = i + 1;
      }
      parts.push(chunk.subarray(0, end));
    } else {
      let start = 0;
      for (let i = 0; i < chunk.length; i++) {
        if (chunk[i] !== 10) continue;
        parts.push(chunk.subarray(start, i + 1));
        yield takeLine();
        start = i + 1;
      }
      if (start < chunk.length) parts.push(chunk.subarray(start));
    }
  }
  if (parts.length) yield takeLine();
}

/** One persisted log record, reused unchanged by the history and message views. */
export interface RunActivityEntry {
  event: string;
  message: string;
  at?: string | undefined;
}

/** Preserve tool ordering and ignore malformed records or unrecognized fields. */
export function readActivity(path: string): RunActivityEntry[] {
  const activity: RunActivityEntry[] = [];
  if (!statSync(path, { throwIfNoEntry: false })) return activity;
  for (const line of logLines(path, false)) {
    const record = logRecordObject(line);
    if (!record) continue;
    const { event, message, at } = record;
    if (
      typeof event !== "string" ||
      typeof message !== "string" ||
      (at !== undefined && typeof at !== "string")
    )
      continue;
    activity.push(at === undefined ? { event, message } : { event, message, at });
  }
  return activity;
}

function* matchingLines(path: string, query: LogQuery, requireEvent = false) {
  if (!statSync(path, { throwIfNoEntry: false })) return;
  const { head, tail, contains, events, message, window } = query;
  const limit = head ?? tail;
  let count = 0;
  for (const line of logLines(path, tail !== undefined)) {
    const record = line.at(-1) === 10 ? line.subarray(0, -1) : line;
    if (contains !== undefined && !record.toString("utf8").includes(contains)) continue;
    let event: string | undefined;
    if (requireEvent || events || message !== undefined || window) {
      const parsed = logRecordObject(record);
      if (!parsed) continue;
      if (window && !logRecordTimeMatches(parsed, window)) continue;
      if (message !== undefined && !logRecordMessageMatches(parsed, message)) continue;
      event = persistedLogEvent(parsed);
      if (requireEvent && event === undefined) continue;
      if (events && (event === undefined || !events.has(event))) continue;
    }
    yield { line, event };
    if (++count === limit) return;
  }
}

export function readLogs(path: string, query: LogQuery): string {
  if (Object.values(query).every((value) => value === undefined))
    return statSync(path, { throwIfNoEntry: false }) ? readFileSync(path, "utf8") : "";
  const lines = Array.from(matchingLines(path, query), ({ line }) => line);
  return Buffer.concat(query.tail === undefined ? lines : lines.reverse()).toString("utf8");
}

export function countLogs(path: string, query: LogQuery): number {
  let count = 0;
  for (const _ of matchingLines(path, query)) count++;
  return count;
}

export function summarizeLogEvents(path: string, query: LogQuery): [string, number][] {
  const counts = new Map<string, number>();
  for (const { event } of matchingLines(path, query, true)) {
    if (event !== undefined) counts.set(event, (counts.get(event) ?? 0) + 1);
  }
  return [...counts.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}
