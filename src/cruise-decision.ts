import { z } from "zod";
import { DECISION_MAX_LENGTH } from "./cruise-task.js";
import { safeFooterText } from "./agent-footer.js";
import { reviewTarget } from "./cruise-receipt.js";
import { reviewVerdict } from "./run-status.js";
import type { Run, RunView } from "./run.js";
import { t } from "./i18n.js";

// Bound the total context at ten explicit decisions of up to 400 characters.
// Never evict an earlier answer or silently shorten a constraint.
export const decisionText = z
  .string()
  .trim()
  .min(1)
  .max(DECISION_MAX_LENGTH)
  .refine(safeFooterText);
export const cruiseAnswer = z.strictObject({ index: z.int().min(0).max(9), text: decisionText });
export type CruiseAnswer = z.infer<typeof cruiseAnswer>;

export function reviewQuestion(answer: string) {
  if (reviewVerdict(answer) !== "BLOCK") return;
  const [, marker, question, ...extra] = answer
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (marker?.toUpperCase() !== "NEEDS_INPUT" || extra.length) return;
  return decisionText.safeParse(question).data;
}

/** Only a completed read-only stage can be asked again. Check this both
 * before displaying the action and inside the transaction claiming the run. */
export function pendingDecision(run: RunView) {
  const round = run.autopilot;
  const index = round?.decisions?.length ?? 0;
  if (
    !round?.needsInput ||
    !round.id ||
    round.commit ||
    round.noWork ||
    round.prepareWorktree ||
    !Number.isSafeInteger(round.deadline) ||
    round.deadline <= Date.now() ||
    index >= 10 ||
    run.locked ||
    run.cancelRequested ||
    run.status !== "blocked" ||
    run.phase !== "done" ||
    run.failureKind ||
    !run.initial?.head ||
    !run.checkpoint?.fingerprint
  )
    return;
  const question = decisionText.safeParse(run.message).data;
  if (!question) return;
  if (!run.subtasks?.length) {
    if (run.initial.fingerprint !== run.checkpoint.fingerprint || run.review) return;
    return { index, question, phase: "plan" as const };
  }
  if (
    !run.review ||
    reviewQuestion(run.review) !== question ||
    reviewTarget(run) !== run.checkpoint.fingerprint ||
    run.subtasks[0]?.implemented !== run.checkpoint.fingerprint
  )
    return;
  return { index, question, phase: "review" as const };
}

/** The question stays in the originating attempt. Only the user's explicit
 * choice travels with the task, including to subsequent rounds. */
export function applyDecision(run: Run, answer: CruiseAnswer) {
  const pending = pendingDecision(run);
  const value = cruiseAnswer.safeParse(answer);
  const round = run.autopilot;
  if (!round || !pending || !value.success || pending.index !== value.data.index)
    throw new Error(t("问题、时限或任务状态已变化，请刷新后核对。"));
  (round.decisions ??= []).push(value.data.text);
  delete round.needsInput;
  delete round.noTaskReason;
  delete run.review;
  run.phase = pending.phase;
}

export function inheritDecisions(run: Run, previous?: RunView) {
  const round = run.autopilot;
  const before = previous?.autopilot;
  if (
    !previous ||
    !before?.decisions?.length ||
    !round ||
    before.id !== round.id ||
    before.round + 1 !== round.round ||
    (previous.initial.worktree?.project ?? previous.root) !==
      (run.initial.worktree?.project ?? run.root) ||
    previous.options.cruiseTask !== run.options.cruiseTask
  )
    return;
  round.decisions = [...before.decisions];
}
