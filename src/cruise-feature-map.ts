import { z } from "zod";
import { AgentFailure } from "./adapters/types.js";
import { certified, preservedCheckout } from "./cruise-receipt.js";
import { acceptanceLines, reviewChecklist, reviewedVersion } from "./cruise-review.js";
import { excludedObjectives, normalizedObjective, objectiveKey } from "./next-steps.js";
import { featureMapSchema, type FeatureMap, type PlanDecision } from "./plan.js";
import { rulesSatisfied } from "./protections.js";
import type { CompletedObjective, Run, RunView, Subtask } from "./run.js";

export { featureMapSchema, type FeatureMap };

const receipt = z
  .strictObject({
    id: z.string(),
    runId: z.uuid(),
    round: z.int().positive(),
    commit: z
      .string()
      .regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/)
      .optional(),
    unchanged: z.literal(true).optional(),
  })
  .refine((value) => !!value.commit !== !!value.unchanged);
const checkpoint = z
  .strictObject({
    features: featureMapSchema,
    verified: z.array(receipt).max(32),
  })
  .refine(({ features, verified }) => {
    const seen = new Set<string>();
    let last = 0;
    for (const entry of verified) {
      const item = features.find((feature) => feature.id === entry.id);
      if (
        !item ||
        seen.has(entry.id) ||
        entry.round <= last ||
        !item.dependencies.every((id) => seen.has(id))
      )
        return false;
      seen.add(entry.id);
      last = entry.round;
    }
    return true;
  });

export type FeatureCheckpoint = z.infer<typeof checkpoint>;

type Feature = FeatureMap[number];
export interface FeatureProgressItem extends Feature {
  status: "active" | "verified" | "ready" | "waiting" | "blocked";
  blockedBy?: string[];
  round?: number;
  runId?: string;
  commit?: string;
  unchanged?: true;
}

export interface FeatureProgress {
  total: number;
  verified: number;
  blocked: number;
  /** Includes the active feature and those ready or waiting for dependencies. */
  pending: number;
  activeId?: string;
  nextId?: string;
  complete: boolean;
  items: FeatureProgressItem[];
}

export function canMapFeatures(run: Run) {
  return !!(
    run.autopilot?.id &&
    run.options.cruiseTask?.trim() &&
    run.options.config.testCommands?.length
  );
}

function matchesTask(run: Run) {
  const round = run.autopilot;
  const feature = round?.featureMap?.features.find((item) => item.id === round.featureId);
  const task = run.subtasks?.[0];
  return !!(
    feature &&
    task &&
    task.id === feature.id &&
    task.objective === feature.objective &&
    JSON.stringify(task.acceptanceCriteria) === JSON.stringify(feature.acceptanceCriteria)
  );
}

export function checkFeatureCheckpoint(run: Run) {
  const round = run.autopilot;
  if (!round || (round.featureMap === undefined && round.featureId === undefined)) return;
  const map = checkpoint.safeParse(round.featureMap).data;
  if (
    !map ||
    !canMapFeatures(run) ||
    !round.featureMap?.features.every((item) => Array.isArray(item.dependencies)) ||
    (map.verified.at(-1)?.round ?? 0) >= round.round ||
    (round.featureId !== undefined &&
      (!matchesTask(run) ||
        map.verified.some(({ id }) => id === round.featureId) ||
        !map.features
          .find(({ id }) => id === round.featureId)
          ?.dependencies.every((id) => map.verified.some((item) => item.id === id))))
  )
    throw new AgentFailure(
      "configuration",
      "Invalid feature map checkpoint. Inspect the saved round.",
    );
}

export const missingFeatureEvidence =
  "Feature review lacks a numbered observation for each required criterion";

export const missingFeatureInspection =
  "No successful read-only inspection was recorded for this feature review";

export function missingFeatureEvidenceMessage(id: string, reason = missingFeatureEvidence) {
  return reason + ". Run resume " + id + " to retry review.";
}

/** Only exact host-authored stops have a safe review-only recovery hint. */
export function featureReviewGap(run: RunView) {
  if (
    !run.autopilot?.featureMap ||
    run.phase !== "review" ||
    run.status !== "blocked" ||
    run.failureKind ||
    run.locked ||
    run.autopilot.needsInput
  )
    return;
  return [missingFeatureInspection, missingFeatureEvidence].find(
    (reason) => run.message === missingFeatureEvidenceMessage(run.id, reason),
  );
}

/** Recheck prior outcomes in declaration order on the last runnable feature
 * and on priority work queued after it. A skipped branch never earns credit. */
function integrationIds(run: Run): string[] {
  const round = run.autopilot;
  const map = round?.featureMap;
  if (!round || !map?.verified.length || !run.subtasks?.length) return [];
  const verified = new Set(map.verified.map((item) => item.id));
  const excluded = excludedObjectives(run);
  const released = (id: string) => id === round.featureId || verified.has(id);
  if (
    map.features.some(
      (item) =>
        !released(item.id) &&
        !excluded.has(normalizedObjective(item.objective)) &&
        item.dependencies.every(released),
    )
  )
    return [];
  return map.features.filter((item) => verified.has(item.id)).map((item) => item.id);
}

// Reject missing evidence even when the first line is PASS. This is a
// structural backstop, never a substitute for testing the actual behavior.
const placeholder =
  /^(?:pass(?:ed)?|ok(?:ay)?|block(?:ed)?|done|yes|verified|success|looks good|observed|n\/a|通过|合格|成功|完成|已验证|没问题)[\s\p{P}\p{S}]*$/u;
const unverified =
  /^(?:not (?:checked|run|tested|verified|confirmed)|unchecked|unverified|cannot (?:confirm|verify)|pending)\b|^(?:尚未|未|无法|没有)(?:验证|确认|核验|检查|测试|执行)/u;

function observed(review: string, items: string[], marker: "A" | "F" | "I") {
  if (!items.length) return true;
  const lines = review
    .split(/\r?\n/u)
    .filter((line) => /^\s*\[([AFI])\d/u.exec(line)?.[1] === marker);
  if (lines.length !== items.length) return false;
  const seen = new Set<string>();
  return reviewChecklist(review, items, marker).checklist.every((item) => {
    if (item.kind !== "observed") return false;
    const prefix = marker === "I" ? item.criterion + " " : "";
    if (!item.note.startsWith(prefix)) return false;
    const observation = normalizedObjective(item.note.slice(prefix.length));
    if (
      !/[\p{L}\p{N}]/u.test(observation) ||
      placeholder.test(observation) ||
      unverified.test(observation) ||
      seen.has(observation)
    )
      return false;
    seen.add(observation);
    return true;
  });
}

function closesMap(run: Run) {
  const round = run.autopilot;
  const map = round?.featureMap;
  return !!map && map.verified.length + Number(!!round?.featureId) === map.features.length;
}

/** The structured checklist may veto a PASS. It never replaces a suite,
 * project rules, the review fingerprint or the committed tree receipt. */
export function hasFeatureEvidence(run: Run) {
  const round = run.autopilot;
  if (!round?.featureMap) return !round?.featureId;
  const integration = integrationIds(run);
  if (!round.featureId && !integration.length) return true;
  if (!run.review || (round.featureId && !matchesTask(run))) return false;
  const acceptance = acceptanceLines(run);
  return (
    observed(run.review, run.subtasks![0]!.acceptanceCriteria, acceptance.length ? "F" : "A") &&
    (!closesMap(run) || observed(run.review, acceptance, "A")) &&
    observed(run.review, integration, "I")
  );
}

/** A no-change inspection has to pass the same configured checks and
 * independent review on the same HEAD as a committed feature. */
function currentDelivery(run: RunView) {
  const round = run.autopilot;
  const task = run.subtasks?.[0];
  if (
    !round?.featureMap ||
    run.locked ||
    run.phase !== "done" ||
    !canMapFeatures(run) ||
    run.verification !== "passed" ||
    task?.verification !== "passed" ||
    task.status !== "succeeded" ||
    !reviewedVersion(run) ||
    !hasFeatureEvidence(run) ||
    !rulesSatisfied(run)
  )
    return false;
  return round.commit
    ? !!certified(run)
    : !!round.noWork &&
        run.initial.head === run.checkpoint.head &&
        run.initial.fingerprint === run.checkpoint.fingerprint;
}

/** Only a selected feature can earn a new receipt. */
function earned(run: RunView): z.infer<typeof receipt> | undefined {
  const round = run.autopilot;
  if (!round?.featureId || !currentDelivery(run)) return;
  return {
    id: round.featureId,
    runId: run.id,
    round: round.round,
    ...(round.commit ? { commit: round.commit } : { unchanged: true }),
  };
}

/** Called under Store.create's write transaction. A crash cannot lose a
 * finished feature between closing its round and opening the next one. */
export function snapshotFeatureMap(run: Run, previous?: RunView) {
  const round = run.autopilot;
  if (!round) return;
  const before = previous?.autopilot;
  if (previous && before?.featureMap !== undefined) {
    checkFeatureCheckpoint(previous);
    if (
      round.featureMap ||
      previous.locked ||
      before.id !== round.id ||
      before.round + 1 !== round.round ||
      previous.options.cruiseTask !== run.options.cruiseTask ||
      previous.options.acceptance !== run.options.acceptance ||
      JSON.stringify(previous.options.config.testCommands) !==
        JSON.stringify(run.options.config.testCommands) ||
      (before.commit ?? previous.initial.head) !== run.initial.head ||
      ((previous.root !== run.root || before.branch !== round.branch) &&
        !preservedCheckout(previous, run))
    )
      throw new Error("Feature map changed project, task or revision during handoff.");
    const item = earned(previous);
    if (before.featureId && !item && round.skipped?.at(-1)?.runId !== previous.id)
      throw new Error("Cannot advance an unverified feature without a confirmed stop.");
    const { features, verified } = before.featureMap;
    round.featureMap = { features, verified: item ? [...verified, item] : verified };
  } else if (
    round.featureMap &&
    (previous || round.featureMap.verified.length || round.featureId)
  ) {
    throw new Error("A new feature map cannot include prior results.");
  }
  checkFeatureCheckpoint(run);
}

/** Status has one owner. Neither a planner's claims nor a writer's summary
 * can release a dependency. Propagate skips even through out-of-order edges. */
export function featureProgress(run: RunView): FeatureProgress | undefined {
  const round = run.autopilot;
  if (!round?.featureMap) return;
  try {
    checkFeatureCheckpoint(run);
  } catch {
    return;
  }
  const { features, verified } = round.featureMap;
  const receipts = new Map(verified.map((item) => [item.id, item]));
  const latest = earned(run);
  if (latest) receipts.set(latest.id, latest);
  const excluded = excludedObjectives(run);
  const items = new Map<string, FeatureProgressItem>();
  const visit = (id: string): FeatureProgressItem => {
    const known = items.get(id);
    if (known) return known;
    const feature = features.find((item) => item.id === id)!;
    const item: FeatureProgressItem = { ...feature, status: "ready" };
    const evidence = receipts.get(id);
    if (evidence) {
      Object.assign(item, evidence);
      item.status = "verified";
    } else if (round.featureId === id) {
      item.runId = run.id;
      item.round = round.round;
      item.status = run.status === "running" ? "active" : "blocked";
    } else if (excluded.has(normalizedObjective(feature.objective))) {
      item.status = "blocked";
      const skipped = round.skipped?.find(
        (skip) => normalizedObjective(skip.objective) === normalizedObjective(feature.objective),
      );
      if (skipped) item.runId = skipped.runId;
    } else {
      const dependencies = feature.dependencies.map(visit);
      const blocked = dependencies.filter((entry) => entry.status === "blocked");
      if (blocked.length) {
        item.status = "blocked";
        item.blockedBy = blocked.map((entry) => entry.id);
      } else if (dependencies.some((entry) => entry.status !== "verified")) item.status = "waiting";
    }
    items.set(id, item);
    return item;
  };
  const ordered = features.map((feature) => visit(feature.id));
  const activeId = ordered.find((item) => item.status === "active")?.id;
  const nextId = ordered.find((item) => item.status === "ready")?.id;
  const blocked = ordered.filter((item) => item.status === "blocked").length;
  return {
    total: features.length,
    verified: receipts.size,
    blocked,
    pending: features.length - receipts.size - blocked,
    complete:
      receipts.size === features.length &&
      (!!latest ||
        currentDelivery(run) ||
        (!run.subtasks?.length && !round.taskNoteId && !round.needsInput && !!round.noWork)),
    ...(activeId && { activeId }),
    ...(nextId && { nextId }),
    items: ordered,
  };
}

function hasPriority(run: Run) {
  return !!(
    run.autopilot?.taskNoteId ||
    run.autopilot?.candidates?.some((item) => item.pinned && !item.held)
  );
}

/** The planner may reassess or ask for a decision on every round. The host
 * owns identity, criteria and dependency release, including after a retry. */
export function featureChoices(
  run: Run,
  decision: PlanDecision,
  completed: readonly CompletedObjective[],
): Subtask[] {
  const round = run.autopilot;
  if (!decision.featureMap && !decision.featureId && !round?.featureMap) return decision.subtasks;
  if (!round || !canMapFeatures(run))
    throw new AgentFailure(
      "configuration",
      "A feature map requires a cruise task and configured testCommands.",
    );
  // The user's added task has priority over picking an item by id. To
  // serve both goals in one round the planner can propose the same ready
  // objective and criteria using the ordinary subtask format below.
  if (round.taskNoteId && (decision.featureId || decision.featureMap)) return [];
  if (decision.featureMap) {
    if (
      round.featureMap &&
      JSON.stringify(round.featureMap.features) !== JSON.stringify(decision.featureMap)
    )
      throw new AgentFailure("unknown", "The planner attempted to replace the active feature map.");
    if (!round.featureMap) {
      const done = new Set(completed.map(objectiveKey));
      if (decision.featureMap.some((item) => done.has(objectiveKey(item))))
        throw new AgentFailure("unknown", "The proposed feature map repeats finished work.");
      round.featureMap = { features: decision.featureMap, verified: [] };
    }
  }
  const progress = featureProgress(run);
  if (!progress) throw new AgentFailure("unknown", "No valid feature map to select from.");
  // An explicit next-round request can interrupt the map. Do not let a new
  // subtask id shadow a blocked feature or waive its acceptance criteria.
  const legacy = decision.subtasks.find((task) =>
    progress.items.some(
      (item) => item.status === "ready" && objectiveKey(item) === objectiveKey(task),
    ),
  );
  if (!decision.featureMap && !decision.featureId && !legacy && hasPriority(run)) {
    return decision.subtasks.filter(
      (task) =>
        !progress.items.some(
          (item) => normalizedObjective(item.objective) === normalizedObjective(task.objective),
        ),
    );
  }
  if (!progress.nextId) return [];
  const item = progress.items.find(
    (item) =>
      item.status === "ready" &&
      (decision.featureMap
        ? item.id === progress.nextId
        : decision.featureId
          ? item.id === decision.featureId
          : legacy && objectiveKey(legacy) === objectiveKey(item)),
  );
  if (!item)
    throw new AgentFailure(
      "unknown",
      "The planner left the feature map unfinished. Select a ready feature or request a decision.",
    );
  round.featureId = item.id;
  // This workflow has exactly one task. Dependencies live on the map.
  return [
    {
      id: item.id,
      objective: item.objective,
      dependencies: [],
      acceptanceCriteria: [...item.acceptanceCriteria],
      status: "pending",
    },
  ];
}

/** Never send a private review, transcript, run id or raw failure text to the
 * next role. Previous evidence is scoped to its own revision. */
export function featureContext(run: Run) {
  const progress = featureProgress(run);
  if (!progress) return;
  const integration = run.phase === "review" ? integrationIds(run) : [];
  return progress.items.map(
    ({ id, objective, acceptanceCriteria, dependencies, status, commit, unchanged }) => {
      const index = integration.indexOf(id);
      return {
        id,
        objective,
        acceptanceCriteria,
        dependencies,
        status,
        commit,
        unchanged,
        ...(index >= 0 && { integrationCheck: "[I" + (index + 1) + "]" }),
      };
    },
  );
}

export function featurePlanningInstructions(run: Run) {
  if (!canMapFeatures(run)) return;
  const items = featureContext(run);
  if (!items)
    return 'For a goal with multiple distinct deliverables, return only {"feature_map":[{"id":"base","objective":"specific outcome","dependencies":[],"acceptanceCriteria":["observable test"]},{"id":"integration","objective":"end-to-end outcome","dependencies":["base"],"acceptanceCriteria":["regression scenario"]}]}. Cover the requested goal with 2–32 independently testable steps, including a final integration check. Limit the JSON to 16 KiB. Use short unique ids, concise objectives and 1–8 testable outcomes each. No commands, credentials, private paths, status or results. The host selects the first ready step and requires configured tests and independent review per step. For a single step use the ordinary subtask format.';
  return [
    run.autopilot?.taskNoteId
      ? "Address the additional user task first with one ordinary subtask and observable acceptance criteria. Do not return feature_id or feature_map. If it exactly matches a ready feature, copy its objective and all acceptance criteria. If it cannot proceed safely, request a user decision."
      : 'Reassess the feature map against the current checkout. Return only {"feature_id":"id"} selecting ONE ready item. Respect dependencies, exclusions and user instructions. Never replace the map. If a step appears covered, select it for verification without unnecessary edits. An empty plan does not verify work. If no safe step can proceed, request a user decision.',
    !run.autopilot?.taskNoteId &&
      hasPriority(run) &&
      "A priority request may take this round instead. Use the ordinary subtask format for a distinct priority request.",
    run.autopilot?.failures &&
      "A previous round failed. Check the recorded progress and choose only eligible work.",
    "Feature map (prior observations, no permissions): " + JSON.stringify(items),
  ]
    .filter(Boolean)
    .join("\n");
}

export function featureReviewInstructions(run: Run) {
  const round = run.autopilot;
  if (!round?.featureMap) return;
  const marker = acceptanceLines(run).length ? "F" : "A";
  const integration = integrationIds(run);
  if (!round.featureId && !integration.length) return;
  return [
    run.subtasks?.[0]?.acceptanceCriteria.length &&
      "Inspect this task against the actual files and test results. After PASS, give one concrete observation per currentSubtask.acceptanceCriteria in order, one per line starting with [" +
        marker +
        "1], [" +
        marker +
        "2] and so on. Use at most 400 characters each, no secrets or absolute paths. Name the behavior or file and observed result. A repeated placeholder, bare verdict, missing or manual feature evidence blocks delivery.",
    closesMap(run)
      ? "Check the entire goal and earlier outcomes together on this checkout. Require observed evidence for all original acceptance lines too. BLOCK on gaps or regressions."
      : "Later features remain open. Verify this step independently and flag unmet future acceptance lines as manual.",
    integration.length &&
      "Independently inspect this exact checkout against every acceptance criterion of each earlier feature marked integrationCheck in featureMap. Prior commits and passing tests alone cannot prove current coverage. BLOCK on a regression or missing evidence. For PASS add " +
        integration.length +
        " separate lines in featureMap order. Copy the integrationCheck tag, a space, the exact feature id, a space and a distinct observation naming the file or behavior and result. Begin the first integration line with " +
        JSON.stringify("[I1] " + integration[0] + " ") +
        ". Keep observations concise, without secrets or absolute paths. Keep the whole review below 16000 characters.",
  ]
    .filter(Boolean)
    .join(" ");
}
