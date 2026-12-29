import { safeFooterText } from "./agent-footer.js";
import { certified, reviewTarget, type Delivery } from "./cruise-receipt.js";
import { cleanExcerpt } from "./run-logs.js";
import { reviewVerdict } from "./run-status.js";
import type { Run, RunView } from "./run.js";

export type ReviewItem = { criterion: string } & (
  { kind: "missing" } | { kind: "observed" | "manual"; note: string }
);

// A line boundary is the user's choice. Do not split prose on punctuation
// or replace the original requirements with a planner's shorter paraphrase.
export function acceptanceLines(run: Run) {
  const text = run.options?.acceptance;
  if (typeof text !== "string" || !text.trim()) return [];
  return text
    .split(/\r\n?|\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
}

function criteria(run: Run) {
  const acceptance = acceptanceLines(run);
  if (acceptance.length) return acceptance;
  return run.subtasks?.[0]?.acceptanceCriteria ?? [];
}

export function reviewInstructions(run: Run) {
  const count = criteria(run).length;
  if (!count) return;
  const source = run.options.acceptance?.trim()
    ? "nonempty line of acceptance"
    : "entry of currentSubtask.acceptanceCriteria";
  return `A required condition that fails or lacks essential evidence requires BLOCK. Never infer coverage from a passing suite alone. Put only PASS or BLOCK on line 1. For PASS, start the checklist on line 2, never in place of the verdict. Address each ${source} in order (1 to ${count}), one line per item. Use [A1] for what you observed and where, or [A1?] for a remaining manual check. Use the actual item number.`;
}

/** The reviewer approved this exact version. Independent of acceptance lines:
 * callers that only need version trust must not fall back to a bare PASS. */
export function reviewedVersion(run: Run) {
  const fingerprint = run.autopilot?.reviewedFingerprint;
  if (
    !fingerprint ||
    typeof run.review !== "string" ||
    run.status !== "succeeded" ||
    reviewVerdict(run.review) !== "PASS" ||
    reviewTarget(run) !== fingerprint ||
    run.checkpoint?.fingerprint !== fingerprint ||
    run.subtasks?.[0]?.implemented !== fingerprint
  )
    return;
  return fingerprint;
}

/** Display-only observations from the independent review of this version.
 * They never satisfy a project rule, release a commit or authorize a retry. */
export function reviewedCriteria(run: Run) {
  const reviewText = run.review;
  if (!reviewedVersion(run) || typeof reviewText !== "string") return;
  const items = criteria(run);
  if (!items.length) return;
  return reviewChecklist(reviewText, items);
}

/** Parse the exact numbered observations. A feature can have its own outcome
 * checks alongside the user's original, independently numbered criteria. */
export function reviewChecklist(
  reviewText: string,
  items: string[],
  marker: "A" | "F" | "I" = "A",
) {
  const notes = new Map<number, ReviewItem>();
  const prose: string[] = [];
  const review = cleanExcerpt(reviewText);
  for (const line of review.split(/\r?\n/u)) {
    const match = /^\[([AFI])([1-9]\d{0,2})(\??)\]\s+(.+)$/u.exec(line.trim());
    if (
      !match ||
      match[1] !== marker ||
      Number(match[2]) > items.length ||
      reviewText.length >= 16_000
    ) {
      prose.push(line);
      continue;
    }
    const index = Number(match[2]) - 1;
    const note = match[4]!.trim();
    const criterion = cleanExcerpt(items[index]!);
    // A conflicting or unsafe observation never gets partial credit.
    if (notes.has(index) || !note || note.length > 400 || !safeFooterText(note)) {
      notes.set(index, { criterion, kind: "missing" });
      continue;
    }
    notes.set(index, { criterion, kind: match[3] ? "manual" : "observed", note });
  }
  const checklist = items.map(
    (item, i): ReviewItem => notes.get(i) ?? { criterion: cleanExcerpt(item), kind: "missing" },
  );
  return { checklist, review: prose.join("\n").trim() };
}

function follows(run: Run, previous: RunView) {
  const round = run.autopilot;
  const last = previous.autopilot;
  return (
    !!round?.id &&
    !!last &&
    !previous.locked &&
    !previous.cancelRequested &&
    round.id === last.id &&
    round.round === last.round + 1 &&
    typeof round.branch === "string" &&
    !!round.branch.trim() &&
    round.branch === last.branch &&
    run.root === previous.root
  );
}

/** Carry a certified receipt only across an immediate handoff at that commit. */
function precedingDelivery(run: Run, previous: RunView) {
  if (follows(run, previous) && run.initial?.head === previous.autopilot?.commit)
    return certified(previous);
}

// Compare the original text. Redaction can make two different requirements look alike.
function sameAcceptance(run: Run, previous: Run) {
  const goal = run.options?.cruiseTask;
  const acceptance = run.options?.acceptance;
  return (
    typeof goal === "string" &&
    !!goal.trim() &&
    goal === previous.options?.cruiseTask &&
    typeof acceptance === "string" &&
    !!acceptance.trim() &&
    acceptance === previous.options?.acceptance
  );
}

// Record and compare the same numbered checks. Matching a commit alone cannot
// settle an item when its number or kind changed during the handoff.
function reviewNumbers(run: Run) {
  const manualChecks: number[] = [];
  const missingEvidence: number[] = [];
  reviewedCriteria(run)?.checklist.forEach(({ kind }, index) => {
    if (kind === "manual") manualChecks.push(index + 1);
    if (kind === "missing") missingEvidence.push(index + 1);
  });
  return { manualChecks, missingEvidence };
}

function sameNumbers(saved: unknown, expected: number[]) {
  if (saved === undefined) return expected.length === 0;
  return (
    Array.isArray(saved) &&
    saved.length === expected.length &&
    expected.every((number, index) => saved[index] === number)
  );
}

export function linkedDelivery(run: Run, previous: RunView) {
  const prior = run.autopilot?.priorDelivery;
  const receipt = precedingDelivery(run, previous);
  if (
    prior &&
    receipt &&
    prior.round === receipt.round &&
    prior.commit === receipt.commit &&
    prior.checks === receipt.checks &&
    sameAcceptance(run, previous)
  ) {
    const expected = reviewNumbers(previous);
    if (
      sameNumbers(prior.manualChecks, expected.manualChecks) &&
      sameNumbers(prior.missingEvidence, expected.missingEvidence)
    )
      return receipt;
  }
}

/** A read-only recheck (or its final empty plan) can follow a delivery or
 * another verified recheck. The caller carries the link only for reviewed rows.
 * A commit changes the fingerprint. After that first hop it must stay fixed. */
export function readOnlyDelivery(run: RunView, previous: RunView, carried?: Delivery) {
  const round = run.autopilot;
  if (
    round?.noWork !== true ||
    round.commit !== undefined ||
    run.locked ||
    run.cancelRequested ||
    run.status !== "succeeded" ||
    !run.initial?.fingerprint ||
    run.initial.fingerprint !== run.checkpoint?.fingerprint ||
    run.initial.head !== run.checkpoint.head
  )
    return;
  if (previous.autopilot?.commit !== undefined) return linkedDelivery(run, previous);
  if (
    carried &&
    round.priorDelivery === undefined &&
    run.initial.head === carried.commit &&
    run.initial.fingerprint === previous.checkpoint?.fingerprint &&
    follows(run, previous) &&
    sameAcceptance(run, previous)
  )
    return carried;
}

export function snapshotPriorDelivery(run: Run, previous?: RunView) {
  const round = run.autopilot;
  if (!round || !previous) return;
  const receipt = precedingDelivery(run, previous);
  if (!receipt) return;
  // Open-ended cruises may switch to an unrelated issue. Only carry the text
  // of a finished objective when both steps serve the same explicit goal.
  const goal = run.options.cruiseTask;
  const sameGoal = goal && goal === previous.options.cruiseTask;
  const objective = sameGoal ? previous.subtasks?.[0]?.objective : undefined;
  // The planner can re-evaluate the same numbered conditions. It must not
  // turn a manual check or an absent note into a new task on its own.
  const { manualChecks, missingEvidence } = sameAcceptance(run, previous)
    ? reviewNumbers(previous)
    : { manualChecks: [], missingEvidence: [] };
  round.priorDelivery = {
    round: receipt.round,
    commit: receipt.commit,
    checks: receipt.checks,
    ...(manualChecks.length && { manualChecks }),
    ...(missingEvidence.length && { missingEvidence }),
    ...(objective && objective.length <= 300 && safeFooterText(objective) && { objective }),
  };
}
