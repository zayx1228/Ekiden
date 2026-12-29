import { basename } from "node:path";
import { agentIdentity as identity, agentLabel } from "../agent-identity.js";
import { workflowRoles } from "../agents/roles.js";
import { featureProgress } from "../cruise-feature-map.js";
import { emptyPlanReason } from "../cruise-receipt.js";
import { objectiveOf } from "../cruise-results.js";
import { setupRetryAt } from "../worktree-setup.js";
import { pendingReconnect } from "../autopilot-reconnect.js";
import { cruiseListing, skippedTasks, type CruiseRun } from "../run-history.js";
import { cruiseAttemptActive, type LiveLease } from "../cruise-live.js";
import { activeRoundExpiry } from "../run.js";
import { clean } from "../run-logs.js";
import type { Attempt, Store } from "../store.js";
import type { DesktopCruise } from "./contracts.js";

export { agentLabel, identity };
export { cruiseRound as desktopCruiseRound } from "../cruise-results.js";

/** Only a parked or resumed round with a confirmed retry checkpoint waits. */
function pendingRetry(
  run: CruiseRun,
  attempts: readonly Attempt[] | undefined,
  now: number,
): NonNullable<NonNullable<DesktopCruise["stage"]>["retry"]> | undefined {
  const setupAt = setupRetryAt(run, attempts ?? [], now);
  if (setupAt !== undefined)
    return {
      reason: "setup",
      readyAt: setupAt,
      deadline: Math.min(run.autopilot.deadline, run.autopilot.setup!.expires),
    };
  const retry = pendingReconnect(run, attempts ?? [], now);
  if (!retry) return;
  const { reason, readyAt, deadline, next } = retry;
  const label = next ? agentLabel(run, next) : undefined;
  return {
    readyAt,
    ...(reason && { reason }),
    ...(deadline !== undefined && { deadline }),
    ...(label && { agent: label }),
  };
}

/** An explicit marker or real turn evidence separates a dispatched worker
 * from legacy probe cleanup records that only kept the phase and reason. */
function dispatchedTurn(attempt: Attempt): boolean {
  return (
    attempt.beforeTurn !== true &&
    (attempt.state === "succeeded" ||
      attempt.probe !== undefined ||
      attempt.model !== undefined ||
      attempt.sessionId !== undefined ||
      attempt.usage !== undefined ||
      attempt.observation !== undefined)
  );
}

/** Count repair stages from persisted attempts. Consecutive repair attempts,
 * including quota relays and reconnect retries for the same work, stay one
 * stage until another phase resumes. Legacy probes and records without
 * enough execution evidence are ignored instead of guessed. */
function repairProgress(
  attempts: readonly Attempt[] | undefined,
): NonNullable<DesktopCruise["stage"]>["progress"] {
  if (!attempts?.length) return undefined;
  let repairs = 0;
  let repairing = false;
  let developed = false;
  for (const attempt of attempts) {
    if (attempt.phase === "repair") {
      // Probe cleanup can keep the repair phase without starting a turn.
      if (!dispatchedTurn(attempt)) continue;
      if (!repairing) repairs += 1;
      repairing = true;
    } else {
      repairing = false;
      if (attempt.phase === "implement" && dispatchedTurn(attempt)) developed = true;
    }
  }
  if (repairs > 0) return { repairs };
  return developed ? { repairs: 0 } : undefined;
}

export function featureCounts(run: CruiseRun) {
  const graph = featureProgress(run);
  if (!graph) return;
  const { verified, total, blocked, complete } = graph;
  return { verified, total, blocked, complete };
}

/** One batched read for the page's rounds. Never probe a provider from the
 * history view, or send full probes, account paths or raw logs across IPC. */
export function desktopCruises(
  store: Pick<Store, "attemptsFor"> & Partial<Pick<Store, "liveLeases">>,
  runs: CruiseRun[],
): DesktopCruise[] {
  const ids = runs.map((run) => run.id);
  const attempts = store.attemptsFor(ids);
  const now = Date.now();
  const leases = store.liveLeases?.(ids, now) ?? new Map<string, LiveLease[]>();
  return runs.map((run) => {
    const { branch, noWork } = run.autopilot;
    const stage: NonNullable<DesktopCruise["stage"]> = { phase: run.phase };
    const features = featureCounts(run);
    if (features) stage.features = features;
    if (typeof run.options?.cruiseTask === "string") {
      const task = clean(run.options.cruiseTask);
      stage.task = task.length > 240 ? task.slice(0, 239) + "…" : task;
    }
    if (run.initial?.worktree?.project)
      stage.projectName = clean(basename(run.initial.worktree.project));
    if (run.options?.madRun) stage.madRun = true;
    if (typeof branch === "string" && branch.trim()) stage.branch = branch;
    if (noWork) {
      stage.noWork = true;
      const reason = emptyPlanReason(run);
      if (reason) stage.noTaskReason = reason;
    }
    const skipped = skippedTasks(run);
    if (skipped !== undefined) stage.skipped = skipped;
    if (run.autopilot.needsInput && run.status === "blocked" && !run.locked && !run.cancelRequested)
      stage.needsInput = true;
    if (run.autopilot.prepareWorktree && run.phase === "plan") stage.preparing = true;
    if (run.failureKind) stage.failure = run.failureKind;
    const objective = objectiveOf(run);
    if (objective) stage.objective = objective;
    // Read-only collaborators run alongside a stage. They neither take the
    // sash from its writer nor split a single repair into multiple stages.
    const turns = attempts.get(run.id)?.filter((turn) => turn.phase !== "agent");
    const progress = repairProgress(turns);
    if (progress) stage.progress = progress;
    const active = turns?.at(-1);
    const until = activeRoundExpiry(run, active);
    if (until !== undefined) stage.roundExpiresAt = until;
    const team = leases.get(run.id) ?? [];
    if (active?.agent && cruiseAttemptActive(run, active, team)) {
      stage.agent = identity(run, active.agent);
      if (stage.agent.quotaId && active.startedAt !== undefined)
        stage.agent.startedAt = active.startedAt;
      const probe = active.probe;
      if (
        probe?.authenticated &&
        probe.quota?.status === "ok" &&
        Array.isArray(probe.quota.windows)
      )
        stage.agent.quota = probe.quota.windows
          .filter((window) => Number.isFinite(window?.usedPercent))
          .map(({ usedPercent, resetsAt }) => ({ usedPercent, resetsAt }));
      const previous = turns?.findLast((turn) => turn !== active && turn.agent && !turn.beforeTurn);
      if (previous?.agent && previous.agent !== active.agent)
        stage.previous = identity(run, previous.agent).label;
    } else {
      const retry = pendingRetry(run, turns, now);
      if (retry) {
        stage.waiting = true;
        stage.retry = retry;
      } else if (team.length && run.status === "running" && !run.cancelRequested && !run.locked) {
        const reader = team.find((lease) => lease.active && lease.role !== "implement");
        if (reader) stage.teamActivity = { readOnly: identity(run, reader.agent).label };
        else if (!team.some((lease) => lease.active)) stage.teamActivity = "offline";
      }
    }
    const roles = run.options?.config?.roles;
    if (roles && run.status === "running" && !run.cancelRequested) {
      stage.lineup = workflowRoles.map((phase) => {
        const matches = (step: string) =>
          phase === step || (phase === "implement" && step === "repair");
        const previous = turns?.findLast(
          (turn) => matches(turn.phase) && turn.state === "succeeded" && !turn.beforeTurn,
        );
        const live = !!stage.agent && matches(run.phase);
        const preferred =
          phase === "implement"
            ? run.options.agent
            : phase === "review"
              ? run.options.reviewer
              : undefined;
        const id = previous?.agent ?? preferred ?? roles[phase];
        const agent = live ? stage.agent!.label : (agentLabel(run, id) ?? "Agent");
        return {
          phase,
          agent,
          ...(live && { active: true as const }),
          ...(!live && previous && { responded: true as const }),
        };
      });
    }
    return { ...cruiseListing(run, true), stage };
  });
}
