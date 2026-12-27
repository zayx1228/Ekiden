/** Shared by the SQLite store and the browser-only desktop renderer. */
export const runStatuses = [
  "running",
  "succeeded",
  "unverified",
  "failed",
  "blocked",
  "cancelled",
] as const;
export type Status = (typeof runStatuses)[number];

const failureKinds = [
  "configuration",
  "auth",
  "quota",
  "rate_limit",
  "transport",
  "unavailable",
  "permission",
  "session",
  "session_missing",
  "interrupted",
  "unknown",
] as const;
export type FailureKind = (typeof failureKinds)[number];

export function isFailureKind(value: unknown): value is FailureKind {
  return failureKinds.some((kind) => kind === value);
}

export type QuotaFailureKind = "quota" | "rate_limit";

export function isQuotaFailure(kind: unknown): kind is QuotaFailureKind {
  return kind === "quota" || kind === "rate_limit";
}

export function isReconnectFailure(kind: unknown): kind is "transport" | "session_missing" {
  return kind === "transport" || kind === "session_missing";
}

/** Provider availability is distinct from the quality of a task result. */
export function isServiceFailure(kind: FailureKind | undefined) {
  return isQuotaFailure(kind) || kind === "auth" || kind === "unavailable" || kind === "transport";
}
