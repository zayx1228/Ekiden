import { noTaskReasons } from "./cruise-task.js";
import { rulesSatisfied } from "./protections.js";
import { hasPlanAttempt, type Attempt, type Run, type RunView } from "./run.js";
import { isQuotaFailure, reviewVerdict } from "./run-status.js";
import { workspaceKey } from "./workspace.js";

export function isNoWorkSuccess(run: RunView) {
  return run.autopilot?.noWork === true && run.status === "succeeded" && run.phase === "done";
}

/** An empty plan selected no task and ran no verification or review. */
export function isEmptyPlan(run: RunView) {
  return (
    run.autopilot?.noWork === true &&
    run.phase === "done" &&
    (run.status === "succeeded" || run.status === "unverified") &&
    !run.subtasks?.length &&
    !run.review
  );
}

export function emptyPlanReason(run: RunView) {
  const reason = run.autopilot?.noTaskReason;
  if (
    reason &&
    noTaskReasons.includes(reason) &&
    isEmptyPlan(run) &&
    !run.locked &&
    !run.cancelRequested
  )
    return reason;
}

/** A probe that never dispatched does not count as a planning turn. */
export function waitingForFirstPlan(run: Run, attempts: readonly Attempt[]) {
  return (
    run.phase === "plan" &&
    !run.autopilot?.prepareWorktree &&
    !hasPlanAttempt(attempts) &&
    (run.failureKind === "interrupted" ||
      isQuotaFailure(run.failureKind) ||
      run.failureKind === "transport")
  );
}

/** A stop describes the saved checkpoint, even when it is read days later.
 * Running supervisors and queued follow-ups are checked by the caller. */
export function reachedCruiseDeadline(run: RunView, deadline = run.autopilot?.deadline) {
  const stop = run.autopilot?.journey?.stoppedAt;
  return (
    typeof deadline === "number" &&
    deadline > 0 &&
    Number.isSafeInteger(deadline) &&
    typeof stop === "number" &&
    Number.isFinite(new Date(stop).getTime()) &&
    stop >= deadline
  );
}

export function cruiseEnding(run: RunView, deadline = run.autopilot?.deadline) {
  const round = run.autopilot;
  if (run.locked || !round) return "unfinished";
  if (run.status === "cancelled" || run.cancelRequested) return "cancelled";
  if (isEmptyPlan(run)) return "no-work";
  if (run.status !== "succeeded") return "unfinished";
  if (round.noWork) return "no-work";
  if (round.maxRounds && round.round >= round.maxRounds) return "max-rounds";
  return reachedCruiseDeadline(run, deadline) ? "deadline" : "ended";
}

/** Skipped work can stay on an unchanged checkout. Only the next round
 * records whether the supervisor actually switched to a different worktree.
 * This describes the handoff, not the directory's present contents. */
export function preservedCheckout(previous: RunView, next: RunView): boolean {
  const round = next.autopilot;
  const tree = next.initial?.worktree;
  return !!(
    tree &&
    round?.id &&
    previous.autopilot?.id === round.id &&
    previous.autopilot.round + 1 === round.round &&
    round.skipped?.at(-1)?.runId === previous.id &&
    (previous.status === "blocked" || previous.status === "failed") &&
    !previous.locked &&
    previous.initial?.fingerprint &&
    previous.checkpoint?.fingerprint &&
    previous.initial.fingerprint !== previous.checkpoint.fingerprint &&
    tree.project === (previous.initial.worktree?.project ?? previous.root) &&
    // Git keeps the original path casing. Run roots are workspace keys.
    typeof tree.root === "string" &&
    workspaceKey(tree.root) === next.root &&
    next.root !== previous.root &&
    tree.base &&
    tree.base === previous.initial.head &&
    tree.base === next.initial.head
  );
}

export interface Delivery {
  runId: string;
  round: number;
  commit: string;
  at: number;
  retained: boolean;
  checks: "agent" | "passed";
  late: boolean;
}

/** A per-cruise requirement, a project rule and an earlier request all bind
 * the next edit. No agent can release this condition during repair or resume. */
export function requiresProjectChecks(run: Run) {
  return !!(
    run.options?.requireChecks ||
    run.autopilot?.featureMap ||
    run.autopilot?.projectChecks ||
    run.protections?.some((rule) => rule.kind === "suite" && rule.enabled)
  );
}

/** The review must cover the actual edit. Only an executed command suite can
 * supply a verified fingerprint. Agent-directed work keeps the two distinct. */
export function reviewTarget(run: Run) {
  if (run.verification === "passed") return run.verifiedFingerprint;
  if (run.autopilot && run.verification === "agent" && !requiresProjectChecks(run))
    return run.subtasks?.[0]?.implemented;
  return undefined;
}

export function certified(run: Run): Delivery | undefined {
  const round = run.autopilot;
  const receipt = round?.delivery;
  const target = reviewTarget(run);
  if (
    !receipt ||
    !rulesSatisfied(run) ||
    !round?.id ||
    !round.commit ||
    run.status !== "succeeded" ||
    !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(round.commit) ||
    !Number.isSafeInteger(receipt.at) ||
    !Number.isSafeInteger(round.deadline) ||
    !target ||
    target !== run.checkpoint?.fingerprint ||
    target !== round.reviewedFingerprint ||
    target !== run.subtasks?.[0]?.implemented ||
    reviewVerdict(run.review) !== "PASS" ||
    (run.verification !== "agent" && run.verification !== "passed")
  )
    return;
  return {
    runId: run.id,
    round: round.round,
    commit: round.commit,
    at: receipt.at,
    retained: receipt.retained,
    checks: run.verification,
    late: receipt.at > round.deadline,
  };
}
