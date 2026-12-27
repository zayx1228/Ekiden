import type { Quota } from "../adapters/types.js";

/** Providers specify how many windows constitute a complete sample. A known
 * exhausted window takes precedence even when the rest are missing. */
export function quotaFromWindows(windows: Quota["windows"], required: number): Quota {
  const status = windows.some((window) => window.usedPercent >= 100)
    ? "exhausted"
    : windows.length >= required
      ? "ok"
      : "unknown";
  return { status, windows };
}

/** A reset invalidates the sample. It does not imply a full window. */
export function quotaRemaining(
  window: { usedPercent: number; resetsAt?: string | undefined },
  now: number,
) {
  if (!Number.isFinite(window.usedPercent)) return undefined;
  if (window.resetsAt !== undefined && !(Date.parse(window.resetsAt) > now)) return undefined;
  return Math.max(0, Math.min(100, 100 - window.usedPercent));
}

/** Read the same sample for account choice, display and dispatch. An explicit
 * provider limit remains in effect until a fresh probe clears it. */
export function quotaSnapshot(quota: Quota, now: number) {
  const windows: Quota["windows"] = [];
  let remaining: number | undefined;
  for (const window of quota.windows) {
    const value = quotaRemaining(window, now);
    if (value === undefined) continue;
    windows.push(window);
    remaining = Math.min(remaining ?? 100, value);
  }
  return {
    windows,
    remaining,
    exhausted: quota.status === "exhausted" || remaining === 0,
    unknown: quota.status === "unknown" || windows.length !== quota.windows.length,
  };
}
