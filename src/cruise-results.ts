import { pendingReconnect } from "./autopilot-reconnect.js";
import { featureReviewGap, missingFeatureInspection } from "./cruise-feature-map.js";
import { setupRetryAt } from "./worktree-setup.js";
import { selectedSuggestion } from "./next-steps.js";
import { certified, isEmptyPlan, preservedCheckout, type Delivery } from "./cruise-receipt.js";
import {
  acceptanceLines,
  linkedDelivery,
  readOnlyDelivery,
  reviewedCriteria,
  type ReviewItem,
} from "./cruise-review.js";
import { cruiseRoundListing, type CruiseRun } from "./run-history.js";
import type { Store } from "./store.js";
import type { Attempt, RunView } from "./run.js";
import { clean } from "./run-logs.js";
import {
  failedCorrection,
  invalidReviewMessage,
  reviewBlockKind,
  reviewVerdict,
} from "./run-status.js";
import type {
  CruiseResult,
  CruiseRoundOutcome,
  CruiseStop,
  CruiseUsage,
  DesktopCruiseRound,
} from "./desktop/contracts.js";

/** Autopilot selects one task per round. The active pointer is cleared before
 * review, but the selected task remains available through the commit. */
export function selectedCruiseTask(run: CruiseRun) {
  const tasks = run.subtasks;
  if (!Array.isArray(tasks)) return;
  return tasks.length === 1 ? tasks[0] : tasks.find((item) => item?.id === run.activeSubtask);
}

export function objectiveOf(run: CruiseRun) {
  const task = selectedCruiseTask(run);
  if (typeof task?.objective !== "string") return;
  const first = clean(task.objective).trim().split(/\r?\n/, 1)[0]!;
  return Array.from(first).slice(0, 160).join("");
}

/** Conservative handoff category from persisted checkpoint facts only.
 * Missing legacy fields fall back to an ended round instead of guessing. */
function roundOutcome(run: CruiseRun, stop: CruiseStop | undefined): CruiseRoundOutcome {
  if (run.status === "running") return "running";
  if (run.locked) return "stop-unconfirmed";
  const commit = run.autopilot?.commit;
  if (typeof commit === "string" && commit.trim() !== "") return "committed";
  if (run.status === "cancelled") return "cancelled";
  if (isEmptyPlan(run)) return "no-task";
  if (run.autopilot?.noWork === true && run.status === "succeeded")
    return Array.isArray(run.subtasks) && run.subtasks.length > 0 ? "no-change" : "no-task";
  if (run.status === "blocked" && run.autopilot?.needsInput && !run.cancelRequested)
    return "needs-input";
  if (stop?.reason === "checks-failed") return "verification-failed";
  if (stop?.reason === "review-blocked" || stop?.reason === "review-unavailable")
    return "review-blocked";
  return "ended";
}

/** A review stopped before returning a standalone verdict. Only the exact
 * generated checkpoint message qualifies; free text and questions stay intact. */
export function missingReviewVerdict(run: RunView) {
  return (
    run.phase === "review" &&
    run.status === "blocked" &&
    !run.failureKind &&
    !(typeof run.review === "string" && reviewVerdict(run.review)) &&
    run.message === invalidReviewMessage(run.id)
  );
}

/** Shared by CLI and desktop. A confirmed timeout supersedes earlier review
 * and check records. An uncertain stop always takes priority. */
export function cruiseStop(run: RunView): CruiseStop | undefined {
  if (run.locked) return { reason: "stop-unconfirmed" };
  if (run.status !== "blocked" && run.status !== "failed") return;
  const commit = run.autopilot?.commit;
  if (typeof commit === "string" && commit.trim() !== "") return;
  if (run.status === "blocked" && run.autopilot?.needsInput) return;
  if (run.failureKind === "timeout") {
    const phase = run.autopilot?.prepareWorktree
      ? "setup"
      : run.phase === "done"
        ? undefined
        : run.phase;
    return { reason: "timeout", ...(phase && { phase }) };
  }
  if (run.failureKind) return;
  if (run.status === "failed" && run.verification === "failed")
    return { reason: "checks-failed", phase: run.phase === "retest" ? "retest" : "test" };
  if (failedCorrection(run)) return { reason: "repair-failed", phase: "repair" };
  const gap = featureReviewGap(run);
  if (gap)
    return {
      reason: gap === missingFeatureInspection ? "review-unavailable" : "review-blocked",
      phase: "review",
    };
  if (
    run.status === "blocked" &&
    typeof run.review === "string" &&
    reviewVerdict(run.review) === "BLOCK"
  )
    return {
      reason:
        reviewBlockKind(run.review) === "inspection-unavailable"
          ? "review-unavailable"
          : "review-blocked",
      phase: "review",
    };
  if (missingReviewVerdict(run)) return { reason: "review-missing-verdict", phase: "review" };
}

function recordedPaths(value: unknown): Set<string> | undefined {
  if (!Array.isArray(value)) return undefined;
  return new Set(
    value.filter((entry): entry is string => typeof entry === "string" && entry.trim() !== ""),
  );
}

/** Only recorded uncommitted paths in the checkpoint beyond the round's start
 * are evidence; a fingerprint alone can also change with HEAD. */
function roundUncommitted(run: CruiseRun) {
  if (run.status === "running") return false;
  const commit = run.autopilot?.commit;
  if (typeof commit === "string" && commit.trim() !== "") return false;
  const initial = recordedPaths(run.initial?.changes);
  const checkpoint = recordedPaths(run.checkpoint?.changes);
  if (!initial || !checkpoint || checkpoint.size === 0) return false;
  for (const path of checkpoint) if (!initial.has(path)) return true;
  return false;
}

export function cruiseRound(run: CruiseRun): DesktopCruiseRound {
  const source = selectedSuggestion(run);
  const objective = objectiveOf(run);
  const stop = cruiseStop(run);
  return {
    ...cruiseRoundListing(run),
    ...(source && { origin: { agent: source.agent, role: source.role, round: source.round } }),
    ...(objective && { objective }),
    outcome: roundOutcome(run, stop),
    ...(stop && { stop }),
    ...(roundUncommitted(run) && { uncommitted: true as const }),
  };
}

// Keep the checklist outside the public desktop record. A count is enough
// there. Terminal output needs the number and text but never review prose.
interface CommitReview {
  item: CruiseResult;
  open: { number: number; kind: "manual" | "missing"; criterion: string }[] | undefined;
}

function openItems(items: ReviewItem[] | undefined): CommitReview["open"] {
  return items?.flatMap(({ kind, criterion }, i) =>
    kind === "observed" ? [] : [{ number: i + 1, kind, criterion }],
  );
}

function tokenCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Local verification and Git actions share the journal with model calls.
 * Cached reads are part of the total. A missing or inconsistent ledger
 * makes confirmed counts partial, never evidence of zero consumption. */
function reportedUsage(
  totals: Map<string, number>,
  partial: boolean,
  journal: ReadonlyMap<string, readonly Attempt[]>,
): CruiseUsage {
  let totalComplete = !partial;
  let cacheComplete = !partial;
  let reported: number | undefined;
  let cachedInput: number | undefined;
  for (const [id, saved] of totals) {
    let sum: number | undefined;
    for (const { agent, beforeTurn, usage } of journal.get(id) ?? []) {
      if (!usage && (!agent || beforeTurn)) continue;
      if (!tokenCount(usage?.total)) {
        totalComplete = false;
        continue;
      }
      sum = (sum ?? 0) + usage.total;
      reported = (reported ?? 0) + usage.total;
      if (tokenCount(usage.cachedInput) && usage.cachedInput <= usage.total)
        cachedInput = (cachedInput ?? 0) + usage.cachedInput;
      else cacheComplete = false;
    }
    if (sum === undefined || sum !== saved) totalComplete = false;
  }
  if (!tokenCount(reported)) totalComplete = false;
  cacheComplete &&= totalComplete && tokenCount(cachedInput);
  return {
    ...(tokenCount(reported) && (totalComplete || reported > 0) && { reported }),
    ...(tokenCount(cachedInput) && (cacheComplete || cachedInput > 0) && { cachedInput }),
    totalComplete,
    cacheComplete,
  };
}

/** An automatic retry is still part of this cruise, even with no live worker. */
export function waitingForRetry(run: RunView, attempts: readonly Attempt[], now = Date.now()) {
  return !!pendingReconnect(run, attempts, now) || setupRetryAt(run, attempts, now) !== undefined;
}

/** Keep only round ids and counts while the caller reads the history. */
export function cruiseHistory(records: Iterable<CruiseRun>, root: string | undefined) {
  const totals = new Map<string, number>();
  let partial = false;
  let active = false;
  let last: CruiseRun | undefined;
  function* rounds() {
    for (const run of records) {
      const currentProject = (run.initial?.worktree?.project ?? run.root) === root;
      const gap = run.autopilot.round !== (last?.autopilot.round ?? 0) + 1;
      if (currentProject) totals.set(run.id, run.tokenSum);
      if (gap || !currentProject) partial = true;
      if (run.locked || run.status === "running") active = true;
      last = run;
      yield { run, currentProject, gap };
    }
  }
  return {
    rounds: rounds(),
    readUsage(store: Pick<Store, "attemptsFor">) {
      const attempts = store.attemptsFor([...totals.keys()]);
      const counts =
        !active && last && !waitingForRetry(last, attempts.get(last.id) ?? [])
          ? reportedUsage(totals, partial, attempts)
          : undefined;
      return { counts, attempts };
    },
  };
}

/** Read a cruise once, in chronological order. A later round can update a
 * prior summary, never its original counts. Only adjacent rounds with
 * verified matching receipts can transfer open criteria or confirm isolation. */
export function cruiseResults(records: Iterable<CruiseRun>, root: string | undefined) {
  const commits = new Map<string, CommitReview>();
  const history = cruiseHistory(records, root);
  function* rounds() {
    let previous: CruiseRun | undefined;
    let priorItem: CruiseResult | undefined;
    let chain: Delivery | undefined;
    for (const { run, currentProject, gap } of history.rounds) {
      const verdict = typeof run.review === "string" && reviewVerdict(run.review);
      const receipt = currentProject && run.autopilot.commit ? certified(run) : undefined;
      // A missing receipt cannot invalidate an outstanding observation from the
      // original review. It does prevent later rounds from clearing that check.
      const reviewed = currentProject ? reviewedCriteria(run) : undefined;
      const checklist = reviewed?.checklist ?? (receipt ? [] : undefined);
      const item: CruiseResult = {
        ...(currentProject && run.autopilot.commit && !receipt && { unverifiedCommit: true }),
        ...(checklist && {
          reviewItems: {
            total: checklist.length,
            observed: checklist.filter((row) => row.kind === "observed").length,
          },
        }),
        ...cruiseRound(run),
        verification: run.verification,
        editable: currentProject && !run.locked && run.status !== "running",
        ...(verdict && { verdict }),
        ...(run.autopilot.repairs?.history?.some((entry) => entry.issue) && { stalled: true }),
      };
      if (previous && priorItem && preservedCheckout(previous, run)) priorItem.isolated = true;
      const prior = run.autopilot.priorDelivery;
      let independent: CommitReview["open"];
      let conflict = false;
      if (item.commit && item.outcome === "committed") {
        chain = undefined;
        if (
          item.reviewItems &&
          previous &&
          prior &&
          (prior.manualChecks?.length || prior.missingEvidence?.length) &&
          receipt &&
          linkedDelivery(run, previous)
        ) {
          const earlier = commits.get(prior.commit);
          if (earlier?.item.reviewItems?.total === item.reviewItems.total)
            earlier.item.reviewContinued = true;
        }
        commits.set(item.commit, { item, open: openItems(checklist) });
      } else if (item.outcome === "no-task") {
        if (
          currentProject &&
          previous &&
          acceptanceLines(run).length &&
          (prior !== undefined || previous.autopilot.commit || chain)
        ) {
          conflict = !readOnlyDelivery(run, previous, chain);
        }
        chain = undefined;
      } else {
        chain =
          item.outcome === "no-change" && item.reviewItems && previous
            ? readOnlyDelivery(run, previous, chain)
            : undefined;
        const earlier = chain && commits.get(chain.commit);
        if (item.reviewItems && earlier?.item.reviewItems?.total === item.reviewItems.total) {
          earlier.item.latestReviewItems = item.reviewItems;
          earlier.open = openItems(checklist);
        } else {
          chain = undefined;
          // Even if a read-only review cannot update a particular commit,
          // the reviewer's own outstanding observations remain actionable.
          if (item.outcome === "no-change") independent = openItems(checklist);
        }
      }
      yield { run, item, currentProject, gap, independent, conflict };
      previous = run;
      priorItem = item;
    }
  }
  return {
    rounds: rounds(),
    commits,
    readUsage: history.readUsage,
  };
}
