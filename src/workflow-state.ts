import { invalidReviewMessage, invalidReviewReason } from "./run-status.js";
import { t } from "./i18n.js";
import { reviewQuestion } from "./cruise-decision.js";
import {
  featureProgress,
  hasFeatureEvidence,
  missingFeatureEvidence,
  missingFeatureEvidenceMessage,
  missingFeatureInspection,
} from "./cruise-feature-map.js";
import { protectionFailure } from "./protections.js";
import { AgentFailure } from "./adapters/types.js";
import {
  requestCorrection,
  requiresProjectChecks,
  reviewTarget,
  reviewVerdict,
  selectImprovement,
} from "./autopilot-round.js";
import {
  allSucceeded,
  currentSubtask,
  invalidateVerification,
  nextRunnable,
  parseSubtaskPlan,
  resetVerification,
  singleSubtask,
} from "./plan.js";
import type { CompletedObjective, Run, Subtask } from "./run.js";

// These decisions update the current Run synchronously. The caller persists
// the next phase together with the attempt that produced it.
type Log = (event: string, message: string) => void;
type RetryRepair = (unchanged?: boolean) => boolean;

function reviewWanted(run: Run): boolean {
  // Every autopilot round is reviewed, including an older interrupted round
  // whose stored options predate the review requirement.
  return (
    !!run.autopilot ||
    run.options.review === "always" ||
    (run.options.review === "auto" && run.options.difficulty === "complex")
  );
}

function finish(run: Run): void {
  if (
    run.verifiedFingerprint !== undefined &&
    run.verifiedFingerprint !== run.checkpoint.fingerprint
  ) {
    run.status = "blocked";
    run.phase = "done";
    run.message = "Workspace changed after verification";
    return;
  }
  if (run.autopilot) {
    if (
      reviewTarget(run) !== run.checkpoint.fingerprint ||
      run.autopilot.reviewedFingerprint !== run.checkpoint.fingerprint
    ) {
      throw new AgentFailure("permission", "Review does not match the current workspace.");
    }
    if (
      run.checkpoint.fingerprint !== run.initial.fingerprint ||
      run.subtasks?.[0]?.implemented !== run.initial.fingerprint
    ) {
      run.phase = "commit";
      return;
    }
    run.autopilot.noWork = true;
    run.message = "Review passed without a workspace change.";
  }
  run.status = run.autopilot || run.verification === "passed" ? "succeeded" : "unverified";
  run.phase = "done";
}

// Planning, verification and checkpoint recovery use the same transition.
export function advance(run: Run, log: Log): void {
  delete run.activeSubtask;
  delete run.activeAgent;
  const next = nextRunnable(run);
  if (next) {
    resetVerification(run);
    next.status = "running";
    next.baseline = run.checkpoint.fingerprint;
    run.activeSubtask = next.id;
    run.phase = "implement";
    log("subtask", "Subtask " + next.id + " started: " + next.objective);
  } else if (!allSucceeded(run)) {
    run.phase = "done";
    run.status = "blocked";
    run.message = "No runnable subtask remains";
  } else if (run.verification === "pending") {
    run.phase = "retest";
  } else if (reviewWanted(run)) {
    run.phase = "review";
  } else finish(run);
}

function stopSubtasks(run: Run, log: Log, status: "blocked" | "failed", message: string) {
  const task = currentSubtask(run);
  if (task) {
    task.status = status;
    log("subtask", "Subtask " + task.id + " " + status + ": " + message);
  }
  for (const remaining of run.subtasks ?? []) {
    if (remaining.status === "pending") remaining.status = "blocked";
  }
  delete run.activeSubtask;
  run.phase = "done";
  run.status = status;
  run.message = message;
}

export function applyPlan(
  run: Run,
  answer: string,
  log: Log,
  completed?: readonly CompletedObjective[],
): void {
  if (!answer.trim()) throw new AgentFailure("unknown", "Planner finished without a plan");
  if (run.autopilot) {
    if (run.checkpoint.fingerprint !== run.initial.fingerprint)
      throw new AgentFailure("permission", "Workspace changed during read-only evaluation.");
    if (!selectImprovement(run, answer, completed)) {
      run.phase = "done";
      delete run.activeAgent;
      if (run.autopilot.needsInput) {
        run.status = "blocked";
        return;
      }
      // The inbox receipt means that a request reached this planner. Only
      // a selected task can address it, even after the last feature passed.
      if (run.autopilot.taskNoteId) {
        run.autopilot.needsInput = true;
        run.status = "blocked";
        run.message = t("追加任务还没有可执行的步骤。请补充复现方式或验收条件，继续本轮。");
        return;
      }
      const features = featureProgress(run);
      if (features && !features.complete && !features.nextId) {
        run.status = "blocked";
        run.message = "No unblocked feature is ready. Inspect the unfinished dependencies.";
        return;
      }
      run.autopilot.noWork = true;
      const outstanding =
        !!(run.options.cruiseTask || run.options.acceptance) && !completed?.length;
      run.status = outstanding ? "unverified" : "succeeded";
      if (outstanding) run.verification = "unverified";
      run.message = "No independently verifiable improvement was found.";
      return;
    }
  } else {
    run.plan = answer.slice(0, 16_000);
    const parsed = parseSubtaskPlan(answer);
    run.subtasks = parsed ?? [singleSubtask(run)];
    if (!parsed) log("warning", "Planner returned no valid subtask list; running as a single task");
  }
  advance(run, log);
}

/** A stale or interrupted review must be resolved before another reviewer runs. */
export function prepareReview(run: Run, log: Log): boolean {
  if (run.autopilot && reviewTarget(run) !== run.checkpoint.fingerprint) {
    throw new AgentFailure("permission", "Review does not match the current implementation.");
  }
  if (
    run.verification === "pending" ||
    (run.verification === "passed" && run.verifiedFingerprint !== run.checkpoint.fingerprint)
  ) {
    log("warning", "Verification does not match this workspace; re-running tests before review");
    invalidateVerification(run);
    run.phase = "retest";
  } else if (run.autopilot?.verificationQuery) {
    // Old checkpoints paused before clarification. Honor the original BLOCK
    // without an extra model turn or accepting a PASS on stale evidence.
    run.review = run.autopilot.verificationQuery;
    if (!requestCorrection(run))
      throw new AgentFailure("permission", "Inspect the outstanding review block before resuming.");
    delete run.autopilot.verificationQuery;
  } else return true;
  delete run.activeAgent;
  return false;
}

/** Autopilot reviews must be read-only. An ordinary workflow gets one
 * retest if a reviewer changed files, then stops for inspection. */
export function retryChangedReview(run: Run, alreadyRetried: boolean, log: Log): boolean {
  invalidateVerification(run);
  delete run.activeAgent;
  run.phase = run.autopilot ? "done" : "retest";
  if (!run.autopilot && !alreadyRetried) {
    log("warning", "Workspace changed during review; re-running tests");
    return true;
  }
  run.status = "blocked";
  run.message = run.autopilot
    ? "The read-only review changed the workspace. Inspect the changes before continuing."
    : "Workspace changed again during review. Inspect the changes before resuming.";
  return false;
}

/** A valid BLOCK is a completed review. Only an invalid reply fails the attempt. */
export function applyReview(
  run: Run,
  answer: string,
  log: Log,
  retryRepair?: RetryRepair,
  inspected?: boolean,
): string | undefined {
  run.review = answer.slice(0, 16_000);
  const verdict = reviewVerdict(run.review);
  if (verdict === "PASS" && (inspected === false || !hasFeatureEvidence(run))) {
    const reason = inspected === false ? missingFeatureInspection : missingFeatureEvidence;
    if (inspected === false) delete run.review;
    run.status = "blocked";
    run.message = missingFeatureEvidenceMessage(run.id, reason);
    return reason;
  }
  if (!verdict) {
    run.status = "blocked";
    run.message = invalidReviewMessage(run.id);
    return invalidReviewReason;
  }
  const followUp = verdict === "BLOCK" ? requestCorrection(run, retryRepair) : undefined;
  if (verdict === "PASS") {
    if (run.autopilot) run.autopilot.reviewedFingerprint = run.checkpoint.fingerprint;
    finish(run);
  } else if (followUp === "verify") {
    log(
      "verification",
      "Review requested evidence. Re-running configured checks before a fresh review.",
    );
  } else if (followUp === "edit") {
    log("repair", "Review blocked the change. One correction will be reviewed again.");
  } else {
    run.phase = "done";
    run.status = "blocked";
    const question = run.autopilot && reviewQuestion(run.review);
    if (run.autopilot && question) run.autopilot.needsInput = true;
    run.message = question ?? "Review reported a blocking issue";
  }
  delete run.activeAgent;
}

export function afterChecks(run: Run, log: Log, retryRepair: RetryRepair): "succeeded" | "failed" {
  const { phase, verification } = run;
  const task = currentSubtask(run);
  const correction = run.autopilot?.correction;
  if (verification === "failed") {
    const retry =
      task?.implemented === run.checkpoint.fingerprint &&
      run.checkpoint.fingerprint !== run.initial.fingerprint &&
      retryRepair();
    if (phase === "test" || retry) {
      run.phase = "repair";
      if (retry) log("repair", "Verification failed. Retrying with the latest test evidence.");
    } else if (run.autopilot?.repairs?.exhausted) {
      stopSubtasks(
        run,
        log,
        "failed",
        "Verification failed after exhausting the configured repair candidates",
      );
    } else if (correction?.verificationOnly) {
      stopSubtasks(run, log, "failed", "Review evidence check failed");
    } else if (task) {
      const step = correction?.failedFingerprint ? "the verification repair" : "one repair";
      stopSubtasks(run, log, "failed", `Verification failed after ${step} for subtask ${task.id}`);
    } else stopSubtasks(run, log, "failed", "Verification failed after the workspace changed");
    return "failed";
  }

  // Keep the audit trail, but a successful check ends the failure streak.
  // A later review can change the task and expose a genuinely new defect.
  for (const entry of run.autopilot?.repairs?.history ?? []) delete entry.digest;
  // A test-generated file cannot release dependent work.
  const required = task && run.subtasks?.some((other) => other.dependencies.includes(task.id));
  const changed =
    task?.implemented &&
    task.implemented !== task.baseline &&
    run.checkpoint.fingerprint !== task.baseline;
  if (required && (verification === "unverified" || !changed)) {
    const reason =
      verification === "unverified"
        ? "has dependent tasks but no verification command is configured"
        : "produced no workspace changes; dependent tasks were not released";
    stopSubtasks(run, log, "blocked", `Subtask ${task.id} ${reason}`);
  } else {
    if (task) {
      task.status = "succeeded";
      if (run.implementation !== undefined) task.result = run.implementation;
      log(
        "subtask",
        "Subtask " +
          task.id +
          " " +
          (verification === "agent"
            ? "ready for review"
            : verification === "passed"
              ? "verified"
              : "unverified"),
      );
    }
    advance(run, log);
  }
  return "succeeded";
}

export function afterEdit(
  run: Run,
  task: Subtask,
  beforeEdit: string,
  log: Log,
  retryRepair: RetryRepair,
): "succeeded" | "failed" {
  const { phase } = run;
  if (run.autopilot) delete run.autopilot.repairBaseline;
  const correction = run.autopilot?.correction;
  if (phase === "repair" && correction) {
    const repaired = run.checkpoint.fingerprint;
    const firstRepair = correction.failedFingerprint === undefined;
    const discarded = repaired === run.initial.fingerprint;
    const rejected = repaired === correction.fingerprint;
    if (!discarded && repaired === beforeEdit && retryRepair(true)) {
      delete run.activeAgent;
      log("repair", "No corrective edit. Trying the next eligible executor.");
      return "failed";
    }
    if (
      discarded ||
      rejected ||
      repaired === correction.failedFingerprint ||
      repaired === beforeEdit
    ) {
      task.status = "blocked";
      run.status = "blocked";
      run.phase = "done";
      run.review = correction.feedback;
      if (discarded) run.message = "The correction discarded the entire implementation";
      else if (!firstRepair && rejected)
        run.message = "The correction reverted to the workspace that failed review";
      else
        run.message = firstRepair
          ? "No changes after blocking review"
          : "No changes after failed verification";
      return "failed";
    }
  }
  // Failed tests can create files. A no-op repair must not claim those as a delivery.
  if (phase === "implement" || beforeEdit !== run.checkpoint.fingerprint)
    task.implemented = run.checkpoint.fingerprint;
  run.phase = phase === "repair" ? "retest" : "test";
  delete run.activeAgent;
  const failure = protectionFailure(run);
  if (failure) {
    task.verification = run.verification = "failed";
    task.tests = run.tests = failure;
    delete run.verifiedFingerprint;
    delete run.verificationFailure;
    log("verification", failure);
    return afterChecks(run, log, retryRepair);
  }
  if (run.autopilot) {
    // Only a standalone directive can request checks, never shell text from a reply.
    const first = run.implementation?.trimStart().split(/\r?\n/, 1)[0]?.trim();
    if (first === "CHECK_FAILED") {
      task.verification = run.verification = "failed";
      task.tests = run.tests = "Agent reported a failed check.\n" + run.implementation;
      delete run.verifiedFingerprint;
      return afterChecks(run, log, retryRepair);
    }
    if (first === "RUN_CHECKS" && run.options.config.testCommands?.length) {
      run.autopilot.projectChecks = true;
      if (run.autopilot.collaborationEvidence)
        run.autopilot.collaborationEvidence.requestedProjectChecks = true;
      task.result = run.implementation = run
        .implementation!.trimStart()
        .replace(/^RUN_CHECKS\s*/, "");
    }
    if (!requiresProjectChecks(run)) {
      task.verification = run.verification = "agent";
      delete task.tests;
      delete run.tests;
      delete run.verifiedFingerprint;
      delete run.verificationFailure;
      return afterChecks(run, log, retryRepair);
    }
  }
  return "succeeded";
}
