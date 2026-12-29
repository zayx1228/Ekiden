import type { RunView } from "./run.js";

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

/** Persisted verbatim. Only this exact diagnosis can be reused as a review hint. */
export const invalidReviewReason = "Review returned no standalone PASS or BLOCK verdict";

export function invalidReviewMessage(id: string) {
  return invalidReviewReason + ". Run resume " + id + " to retry review.";
}

// The failed correction restores the previous review. That BLOCK and the
// earlier test output are history, even when the repair discarded all changes.
export function failedCorrection(run: RunView) {
  const task = run.subtasks?.[0];
  return (
    run.status === "blocked" &&
    run.phase === "done" &&
    !run.failureKind &&
    !run.locked &&
    !run.autopilot?.needsInput &&
    !run.autopilot?.commit &&
    (!task || task.status === "blocked") &&
    typeof run.review === "string" &&
    run.autopilot?.correction?.feedback === run.review &&
    !run.autopilot.correction.verificationOnly &&
    reviewVerdict(run.review) === "BLOCK" &&
    (run.message === "No changes after blocking review" ||
      run.message === "No changes after failed verification" ||
      run.message === "The correction discarded the entire implementation" ||
      run.message === "The correction reverted to the workspace that failed review")
  );
}

/** The reviewer's first standalone line decides a round. Workflow review and
 * the commit gate share this parser so a stored PASS cannot drift from a
 * displayed verdict. */
export function reviewVerdict(answer: string | undefined): "PASS" | "BLOCK" | undefined {
  const first = answer
    ?.replace(/^\uFEFF/, "")
    .trimStart()
    .split(/\r?\n/, 1)[0]
    ?.trim()
    .toUpperCase();
  return first === "PASS" || first === "BLOCK" ? first : undefined;
}

/** A decision marker only stops work. Never interpret it as instructions,
 * or expose a multiline or sensitive question in the decision prompt. */
const decisionMarker = /^NEEDS_INPUT\b/i;

/** Hints can request trusted checks. They never supply a command or a verdict. */
export function reviewBlockKind(
  answer: string | undefined,
): "code-defect" | "missing-verification" | "inspection-unavailable" | "human" {
  if (!answer || reviewVerdict(answer) !== "BLOCK") return "human";
  const [, first, ...rest] = answer
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (first?.toUpperCase() === "CANNOT_INSPECT")
    return rest.length ? "inspection-unavailable" : "human";
  const explicit = first?.toUpperCase() === "VERIFY_ONLY";
  if (!first || decisionMarker.test(first) || (explicit && !rest.length)) return "human";
  if (/\bmissing\b[^\n.]{0,60}\bcoverage\b|缺少.{0,16}覆盖/i.test(answer)) return "code-defect";
  // Older reviewers describe absent test records in prose. A missing application
  // output, for instance, is a defect rather than a request to rerun the suite.
  const missingCheck =
    /\bmissing\b[^\n]{0,80}\b(?:tests?|verification|command)\b[^\n]{0,40}\b(?:result|record|evidence|output)s?\b|\bverification\b[^\n]{0,80}\bnot recorded\b|(?:缺少|缺失|未记录).{0,32}(?:验证|测试|执行)(?:记录|结果|证据)|(?:验证|测试)(?:记录|结果|证据)(?:缺失|未记录)/i;
  const missingBuild =
    /\bmissing\b[^\n.]{0,50}\bbuild\b[^\n.]{0,32}\b(?:evidence|record|result)s?\b|(?:尚缺|缺少|缺失|未记录).{0,24}构建(?:通过)?的?(?:记录|结果|证据)/i;
  return explicit || missingCheck.test(answer) || missingBuild.test(answer)
    ? "missing-verification"
    : "code-defect";
}
