import { selectedSuggestion } from "../next-steps.js";
import { knownSpec, matchingSpec } from "../agents/registry.js";
import { setupRetryAt } from "../worktree-setup.js";
import { pendingReconnect } from "../autopilot-reconnect.js";
import { reviewVerdict } from "../autopilot-round.js";
import { accountLabel, projectAccounts, providerOf } from "../accounts.js";
import { cruiseListing, cruiseRoundListing, type CruiseRun } from "../run-history.js";
import { clean } from "../run-logs.js";
import type { Attempt, Store } from "../store.js";
import type { CruiseRoundOutcome, DesktopCruise, DesktopCruiseRound } from "./contracts.js";

/** Use the configuration captured by this round, even if the desktop now has
 * another project open. A project may replace a built-in with a custom ACP. */
export function identity(run: CruiseRun, id: string) {
  const config = run.options?.config;
  const name = config && accountLabel(config, id);
  if (name) return { label: name, mark: providerOf(config, id), quotaId: id };
  const declared = config?.agents?.[id];
  if (declared) {
    const catalog = matchingSpec(id, { kind: "acp", command: declared.command });
    return {
      label: clean(declared.label ?? "").trim() || catalog?.label || id,
      ...(catalog && { mark: id }),
    };
  }
  const account = config && projectAccounts(config).find((row) => row.id === id);
  if (account)
    return {
      label: (knownSpec(account.provider)?.label ?? account.provider) + " · " + account.label,
      mark: account.provider,
    };
  // Project ACP commands and cruise-only accounts above must never borrow
  // the subscription of a similarly named tool or their parent account.
  const spec = knownSpec(id);
  return spec ? { label: spec.label, mark: id, quotaId: id } : { label: id, quotaId: id };
}

/** Show a human label, never an undeclared raw agent id. */
export function agentLabel(run: CruiseRun, id: string): string | undefined {
  const declared = run.options?.config?.agents?.[id];
  if (declared?.label) return clean(declared.label).trim() || undefined;
  const info = identity(run, id);
  if (declared) return info.mark ? info.label : undefined;
  return info.mark || info.label !== id ? info.label : undefined;
}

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

/** Autopilot selects one task per round. The active pointer is cleared before
 * review, but the selected task remains available through the commit. */
function objectiveOf(run: CruiseRun) {
  const tasks = run.subtasks;
  if (!Array.isArray(tasks)) return;
  const task = tasks.length === 1 ? tasks[0] : tasks.find((item) => item?.id === run.activeSubtask);
  if (typeof task?.objective !== "string") return;
  const first = clean(task.objective).trim().split(/\r?\n/, 1)[0]!;
  return Array.from(first).slice(0, 160).join("");
}

/** Conservative handoff category from persisted checkpoint facts only.
 * Missing legacy fields fall back to an ended round instead of guessing. */
function roundOutcome(run: CruiseRun): CruiseRoundOutcome {
  if (run.status === "running") return "running";
  if (run.locked) return "stop-unconfirmed";
  const commit = run.autopilot?.commit;
  if (typeof commit === "string" && commit.trim() !== "") return "committed";
  if (run.status === "cancelled") return "cancelled";
  if (run.autopilot?.noWork === true && run.status === "succeeded")
    return Array.isArray(run.subtasks) && run.subtasks.length > 0 ? "no-change" : "no-task";
  if (run.status === "failed" && run.verification === "failed") return "verification-failed";
  if (
    run.status === "blocked" &&
    typeof run.review === "string" &&
    reviewVerdict(run.review) === "BLOCK"
  )
    return "review-blocked";
  return "ended";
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

export function desktopCruiseRound(run: CruiseRun): DesktopCruiseRound {
  const source = selectedSuggestion(run);
  const objective = objectiveOf(run);
  return {
    ...cruiseRoundListing(run),
    ...(source && { origin: { agent: source.agent, role: source.role, round: source.round } }),
    ...(objective && { objective }),
    outcome: roundOutcome(run),
    ...(roundUncommitted(run) && { uncommitted: true as const }),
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

/** One batched read for the page's rounds. Never probe a provider from the
 * history view, or send full probes, account paths or raw logs across IPC. */
export function desktopCruises(
  store: Pick<Store, "attemptsFor">,
  runs: CruiseRun[],
): DesktopCruise[] {
  const attempts = store.attemptsFor(runs.map((run) => run.id));
  const now = Date.now();
  return runs.map((run) => {
    const { branch, noWork } = run.autopilot;
    const stage: NonNullable<DesktopCruise["stage"]> = { phase: run.phase };
    if (typeof run.options?.cruiseTask === "string") {
      const task = clean(run.options.cruiseTask);
      stage.task = task.length > 240 ? task.slice(0, 239) + "…" : task;
    }
    if (run.options?.madRun) stage.madRun = true;
    if (typeof branch === "string" && branch.trim()) stage.branch = branch;
    if (noWork) stage.noWork = true;
    if (run.autopilot.prepareWorktree && run.phase === "plan") stage.preparing = true;
    if (run.failureKind) stage.failure = run.failureKind;
    const objective = objectiveOf(run);
    if (objective) stage.objective = objective;
    // Read-only collaborators run alongside a stage. They neither take the
    // sash from its writer nor split a single repair into multiple stages.
    const turns = attempts.get(run.id)?.filter((turn) => turn.phase !== "agent");
    const progress = repairProgress(turns);
    if (progress) stage.progress = progress;
    const active = run.status === "running" ? turns?.at(-1) : undefined;
    // A checkpoint can retain the previous agent during a retry or local test.
    // Only an actual, matching in-flight turn is carrying the sash.
    if (
      active?.state === "running" &&
      active.phase === run.phase &&
      active.agent &&
      active.agent === run.activeAgent &&
      !run.cancelRequested
    ) {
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
      }
    }
    return { ...cruiseListing(run, true), stage };
  });
}
