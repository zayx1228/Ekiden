const milliseconds = { h: 3_600_000, m: 60_000, s: 1_000 };

/** Validate an absolute start window without rounding it to a relative timer. */
export function validDeadline(deadline: number, now: number) {
  return (
    Number.isSafeInteger(now) &&
    Number.isFinite(new Date(now).getTime()) &&
    Number.isSafeInteger(deadline) &&
    Number.isFinite(new Date(deadline).getTime()) &&
    deadline - now >= milliseconds.m
  );
}

/** One clock and one grammar for the desktop preview, launch and CLI. */
export function inspectDuration(value: string, now: number) {
  if (typeof value !== "string" || !value.trim()) return "blank";
  const match = /^(\d+)([hms])$/i.exec(value);
  if (!match) return "format";
  const amount = Number(match[1]);
  const unit = match[2]!.toLowerCase() as keyof typeof milliseconds;
  const ms = amount * milliseconds[unit];
  if (ms < milliseconds.m) return "short";
  const deadlineAt = now + ms;
  if (!Number.isSafeInteger(ms) || !validDeadline(deadlineAt, now)) return "unsafe";
  return { amount, unit, ms, deadlineAt };
}

export function parseDuration(value: string, now = Date.now()): number {
  const result = inspectDuration(value, now);
  if (typeof result !== "string") return result.ms;
  if (result === "short")
    throw new Error("Duration must be at least 1 minute, for example 1m or 5h.");
  throw new Error(
    'Invalid duration "' + value + '". Use whole hours, minutes or seconds, for example 5h.',
  );
}
