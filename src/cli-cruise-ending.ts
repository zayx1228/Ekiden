import { featureReviewGap } from "./cruise-feature-map.js";
import type { LiveLease } from "./cruise-live.js";
import { noTaskMessage } from "./cruise-task.js";
import { activeCliLanguage, cliText } from "./cli-language.js";
import {
  emptyPlanReason,
  isNoWorkSuccess,
  isEmptyPlan,
  cruiseEnding,
  reachedCruiseDeadline,
  waitingForFirstPlan,
} from "./cruise-receipt.js";
import { cruiseStop, missingReviewVerdict } from "./cruise-results.js";
import { reviewedVersion } from "./cruise-review.js";
import type { Attempt, RunView } from "./run.js";
import { clean } from "./run-logs.js";
import {
  failedCorrection,
  invalidReviewReason,
  isFailureKind,
  reviewVerdict,
} from "./run-status.js";
import { cruiseCommits, skippedTasks } from "./run-history.js";
import type { Store } from "./store.js";

export interface CruiseRunContext {
  latest: boolean;
  live?: readonly LiveLease[] | undefined;
  active?: boolean;
  pendingNotes?: boolean;
  pendingTasks?: number;
  /** An attached receipt can point at concrete commits or earlier failures. */
  receiptNextStep?: string;
}

/** A terminal round may already have a live successor. Use the same
 * read-only checks after the CLI exits and when inspecting history. */
export function cruiseContext(store: Store, run: RunView): CruiseRunContext | undefined {
  const id = run.autopilot?.id;
  const live =
    run.status === "running" && !run.cancelRequested && !run.locked
      ? store.liveLeases([run.id]).get(run.id)
      : undefined;
  if (!id) return live?.length ? { latest: false, live } : undefined;
  const latest = store.latestCruiseRun(id);
  if (
    latest?.id !== run.id ||
    latest.status !== run.status ||
    latest.phase !== run.phase ||
    latest.cancelVersion !== run.cancelVersion ||
    latest.message !== run.message
  )
    return { latest: false };
  const pendingTasks = store.pendingTasks(id);
  return {
    latest: true,
    ...(pendingTasks && { pendingTasks }),
    live,
    active: latest.status === "running" || !!latest.locked || store.supervisorActive(id),
    pendingNotes: !!latest.autopilot?.noWork && store.pendingNotes(id),
  };
}

function deadlineMessage(run: RunView) {
  return (
    run.autopilot &&
    run.phase === "plan" &&
    run.status === "blocked" &&
    run.failureKind === "interrupted" &&
    (run.message === "Cruise deadline reached before first plan" ||
      run.message === "Cruise deadline reached before setup")
  );
}

// Only exact generated messages with matching persisted state are localized.
// Questions, reviewer prose and user/agent replies stay verbatim, even if a
// free-text reply happens to equal a system message.
export function messageDisplay(run: RunView, message: string, hasNotice = false) {
  const round = run.autopilot;
  if (!round || round.needsInput) return clean(message);
  // The notice already gives the reason and any action valid for this round.
  const gap = message === run.message && featureReviewGap(run);
  if (gap) return hasNotice ? undefined : cliText(gap);
  if (missingReviewVerdict(run)) return hasNotice ? undefined : cliText(invalidReviewReason);
  if (isEmptyPlan(run) && message === "No independently verifiable improvement was found.")
    return hasNotice ? undefined : cliText(message);
  if (isNoWorkSuccess(run) && message === "Review passed without a workspace change.") {
    return reviewedVersion(run)
      ? cliText(message)
      : cliText("The reviewed version could not be confirmed.");
  }
  if (run.locked && run.status === "blocked") {
    const prefix = "Could not confirm the current operation stopped. ";
    if (message.startsWith(prefix)) return cliText(prefix) + clean(message.slice(prefix.length));
    const exited =
      "The previous orchestrator process exited. Inspect its last attempt before resuming.";
    if (message === exited) return cliText(message);
  }
  if (message === "Run timed out" && run.failureKind === "timeout") return cliText(message);
  if (message === "Cancelled by user" && (run.status === "cancelled" || run.cancelRequested))
    return cliText(message);
  if (deadlineMessage(run)) return cliText(message);
  if (run.phase !== "done" || run.failureKind) return clean(message);
  if (run.status === "failed" && run.verification === "failed") {
    const task = run.subtasks?.find((item) => item.status === "failed");
    const template = round.correction?.failedFingerprint
      ? "Verification failed after the verification repair for subtask {0}"
      : "Verification failed after one repair for subtask {0}";
    if (task && message === template.replace("{0}", () => task.id))
      return cliText(template, clean(task.id));
    if (
      message === "Verification failed after exhausting the configured repair candidates" ||
      message === "Review evidence check failed" ||
      message === "Verification failed after the workspace changed"
    )
      return cliText(message);
  }
  if (run.status !== "blocked") return clean(message);
  const changedReview =
    "The read-only review changed the workspace. Inspect the changes before continuing.";
  if (
    message === "Workspace changed after verification" ||
    message === "No runnable subtask remains" ||
    message === changedReview
  )
    return cliText(message);
  if (message === "Review reported a blocking issue" && reviewVerdict(run.review) === "BLOCK")
    return cruiseStop(run)?.reason === "review-unavailable"
      ? cliText("The reviewer could not inspect the required files.")
      : cliText(message);
  if (message === run.message && failedCorrection(run)) return cliText(message);
  return clean(message);
}

function localCommits(count: string | number) {
  return String(count) === "1" ? cliText("1 local commit") : cliText("{0} local commits", count);
}

export function skippedSummary(run: RunView) {
  const label = skippedLabel(run);
  if (!label || !run.autopilot) return;
  const { id, commits } = run.autopilot;
  const count = cruiseCommits(run.autopilot);
  const known =
    commits !== undefined &&
    Number.isSafeInteger(commits) &&
    commits >= 0 &&
    Number.isSafeInteger(count);
  // A legacy identifier can be a valid lookup value but unsafe in a shell example.
  const command =
    typeof id === "string" &&
    /^[a-z0-9][a-z0-9._-]{0,127}$/i.test(id) &&
    "status --cruise-history " + id;
  return [cliText("Through this round"), known && localCommits(count), label, command]
    .filter(Boolean)
    .join(" · ");
}

export function skippedLabel(run: RunView) {
  const count = skippedTasks(run);
  if (count) return cliText("{0} skipped", count);
}

export function displayedState(run: RunView, execution = false) {
  if (run.autopilot && run.locked && run.status !== "blocked") return cliText("stop unconfirmed");
  if (!execution && isEmptyPlan(run))
    return cliText(run.status === "unverified" ? "goal unverified" : "no work");
  return cliText(run.status);
}

const displayedStopReasons = new Set([
  "feature map complete",
  "feature map blocked",
  "goal unverified",
  "priority unresolved",
  "no work",
  "deadline",
  "maxRounds",
  "cancelled",
  "needs input",
  "review blocked",
  "repair failed",
  "workspace changed",
  "round ended",
  "round not resumable",
  "stop unconfirmed",
  "decision changed",
  "already running",
  "worktree setup failed",
  "3 consecutive failures",
]);

/** Render only generated lifecycle lines. The same text can also be an agent
 * error or a question, so check the saved round before translating its body. */
export function formatCruiseResult(
  { event, message }: { event: string; message: string },
  current?: () => RunView | undefined,
): string {
  function latest() {
    try {
      return current?.();
    } catch {
      // Formatting must never interrupt execution or change the raw event.
      return undefined;
    }
  }
  if (event === "autopilot") {
    const pending = /^User tasks still queued · (\d+)$/u.exec(message);
    if (pending) return cliText("User tasks still queued · {0}", pending[1]);
    const match = /^Stopped after (\d+) rounds · (\d+) local commits \(([^)]*)\)$/u.exec(message);
    if (match) {
      let reason = match[3]!;
      const saved = reason === "review blocked" ? latest() : undefined;
      if (
        saved?.autopilot &&
        saved.autopilot.round === Number(match[1]) &&
        cruiseCommits(saved.autopilot) === Number(match[2]) &&
        failedCorrection(saved)
      )
        reason = "repair failed";
      const confirmed =
        reason === "no work" ||
        reason === "deadline" ||
        reason === "maxRounds" ||
        reason === "feature map complete";
      return cliText(
        confirmed ? "Stopped after {0} · {1} ({2})" : "Cruise · {0} · {1} ({2})",
        match[1] === "1" ? cliText("1 round") : cliText("{0} rounds", match[1]),
        localCommits(match[2]!),
        displayedStopReasons.has(reason) || isFailureKind(reason) || reason === "timeout"
          ? cliText(reason)
          : reason,
      );
    }
    if (message === "Uncommitted changes preserved. Inspect the workspace before restarting.")
      return cliText(message);
    if (!/^Round \d+ failed: /u.test(message) && !message.startsWith("Decision needed: "))
      return message;
  } else if (event !== "result") return message;
  const run = latest();
  if (!run?.autopilot || !run.message) return message;
  const round = run.autopilot.round;
  if (event === "result" && message === run.status + ": " + run.message) {
    const body = messageDisplay(run, run.message);
    return displayedState(run) + (body ? ": " + body : "");
  }
  if (
    event === "autopilot" &&
    run.autopilot.needsInput &&
    message === "Decision needed: " + run.message
  )
    return cliText("Decision needed: {0}", run.message);
  if (event === "autopilot" && message === "Round " + round + " failed: " + run.message)
    return cliText("Round {0} failed: {1}", round, messageDisplay(run, run.message));
  return message;
}

type Acceptance = "pending" | "unknown" | undefined;
function notice(reason: string, next: string) {
  return [cliText("Stop reason: ") + reason, cliText("Next step: ") + next].join("\n");
}

function noWorkNotice(
  run: RunView,
  context: CruiseRunContext | undefined,
  pending: Acceptance,
  closing: boolean,
) {
  const reason = isEmptyPlan(run)
    ? (noTaskMessage(emptyPlanReason(run), activeCliLanguage() ?? "en") ??
      cliText(
        "Empty plan · no independently verifiable improvement was found; no verification ran in this round.",
      ))
    : reviewedVersion(run)
      ? cliText(
          "Read-only recheck · the review passed without a workspace change; no new commit was created.",
        )
      : cliText("No-change round · this round ended without creating a new commit.");
  const summary = [reason];
  if (context?.pendingTasks)
    summary.push(cliText("User tasks still queued · {0}", context.pendingTasks));
  if (pending === "pending")
    summary.push(cliText("Open acceptance criteria remain; user acceptance is not confirmed."));
  if (pending === "unknown")
    summary.push(cliText("Earlier acceptance criteria could not be linked reliably."));
  const reasonText = summary.join(" ");
  if (!context?.latest)
    return notice(
      reasonText,
      cliText("Check the newest round of this cruise for its current state."),
    );
  if (context.active)
    return notice(
      reasonText,
      cliText("This cruise is still active; check the newest round instead of starting another."),
    );
  const round = run.autopilot!;
  if (context.pendingNotes && round.maxRounds && round.round >= round.maxRounds)
    return boundary("max-rounds", reasonText);
  if (reachedCruiseDeadline(run)) return boundary("deadline", reasonText);
  if (context.pendingNotes)
    return notice(reasonText, cliText("Queued notes remain. Check the newest round."));
  const steps = [cliText("The cruise stopped early; no need to wait.")];
  if (closing && context.receiptNextStep)
    return notice(reasonText, [...steps, context.receiptNextStep].join(" "));
  if (closing) steps.push(cliText("Run status {0} to check acceptance criteria.", run.id));
  else if (pending === "pending")
    steps.push(cliText("Review the open criteria shown above before accepting."));
  else if (pending) steps.push(cliText("Check the earlier round before accepting."));
  steps.push(startAgain());
  return notice(reasonText, steps.join(" "));
}

function boundary(kind: "max-rounds" | "deadline", detail?: string) {
  const deadline = kind === "deadline";
  const reason = deadline
    ? cliText("Deadline reached · no new rounds can start.")
    : cliText("Round limit reached · no further rounds will start.");
  const next = deadline
    ? cliText("Inspect the preserved result; the original deadline is not extended.")
    : cliText("Inspect the preserved result.");
  return notice(detail ? reason + " " + detail : reason, next + " " + startAgain());
}

function startAgain() {
  return cliText(
    'To continue, start a new cruise with autopilot --cwd <path> --for 1h --task "<goal>" (add --acceptance if needed).',
  );
}

/** No active operation, queued retry, historical question or unlocked stale
 * round can invite another writer. Check the current deadline only for actions. */
export function cruiseNotice(
  run: RunView,
  context: CruiseRunContext | undefined,
  attempts: readonly Attempt[],
  pending: Acceptance,
  closing: boolean,
) {
  const round = run.autopilot;
  if (!round || run.status === "running") return;
  if (run.locked)
    return notice(
      cliText("Stop unconfirmed: the workspace may still change."),
      cliText(
        "Inspect the workspace and stop any remaining processes before you consider --acknowledge-unknown.",
      ),
    );
  if ((isNoWorkSuccess(run) || isEmptyPlan(run)) && !run.cancelRequested && !round.featureMap)
    return noWorkNotice(run, context, pending, closing);
  if (!context?.latest || context.active) return;
  const ending = cruiseEnding(run);
  if (ending === "cancelled") {
    if (run.status !== "cancelled")
      return notice(
        cliText("Cancellation requested · the stop is not confirmed yet."),
        cliText("Wait for the cruise to stop and inspect the workspace before starting another."),
      );
    return notice(
      cliText("Cancelled · the cruise stopped before completing."),
      cliText("Inspect preserved work.") + " " + startAgain(),
    );
  }
  const queued =
    context.pendingTasks && cliText("User tasks still queued · {0}", context.pendingTasks);
  if (ending === "max-rounds" || ending === "deadline")
    return boundary(ending, queued || undefined);
  if (queued && run.status === "succeeded") {
    if (round.maxRounds && round.round >= round.maxRounds) return boundary("max-rounds", queued);
    if (reachedCruiseDeadline(run)) return boundary("deadline", queued);
    return notice(queued, cliText("Queued notes remain. Check the newest round."));
  }
  if (
    deadlineMessage(run) ||
    (run.status === "blocked" &&
      !round.needsInput &&
      reachedCruiseDeadline(run) &&
      waitingForFirstPlan(run, attempts))
  )
    return boundary("deadline");
  if (run.status !== "blocked" && run.status !== "failed") return;
  const reason = cruiseStop(run)?.reason;
  if (reason === "review-missing-verdict")
    return notice(
      cliText(invalidReviewReason),
      cliText("Inspect the preserved work, then run resume {0} to retry review.", run.id),
    );
  if (reason === "timeout")
    return notice(
      cliText("Round timed out · the active round exceeded its time limit."),
      run.status === "blocked" && run.phase !== "done" && round.deadline > Date.now()
        ? cliText("Inspect the last attempt and workspace before you run resume {0}.", run.id)
        : round.deadline <= Date.now()
          ? cliText(
              "The cruise window has closed. Inspect the preserved work. No new rounds can start.",
            )
          : cliText("Inspect the preserved result."),
    );
  if (round.needsInput && round.deadline <= Date.now())
    return notice(
      cliText("Waiting for your decision · the response window has closed."),
      cliText("Review the question and preserved work.") + " " + startAgain(),
    );
  if (reason === "repair-failed")
    return notice(
      cliText("Repair failed · the last edit did not produce a valid correction."),
      cliText("Inspect the last repair and the workspace before deciding what to keep."),
    );
  if (reason === "checks-failed")
    return notice(
      cliText("Verification failed · this round did not produce an accepted result."),
      cliText("Inspect the failed checks and preserved workspace."),
    );
  const gap = featureReviewGap(run);
  if (gap)
    return notice(
      cliText(gap),
      cliText("Inspect the preserved work, then run resume {0} to retry review.", run.id),
    );
  if (reason === "review-unavailable")
    return notice(
      cliText("The reviewer could not inspect the required files."),
      cliText("Check the preserved work and choose a reviewer with read access."),
    );
  if (reason === "review-blocked")
    return notice(
      cliText("Review blocked · this round was not approved."),
      cliText("Inspect the review and preserved workspace."),
    );
  return notice(
    run.status === "failed"
      ? cliText("Round failed · see the message above.")
      : cliText("Round blocked · see the message above."),
    cliText("Check the workspace and address the cause before continuing."),
  );
}
