import { isReconnectFailure } from "./run-status.js";
import type { AgentId } from "./adapters/types.js";
import { isWorkflowPhase } from "./agents/roles.js";
import {
  hasPlanAttempt,
  type Attempt,
  type AutopilotRunSeed,
  type Run,
  type RunView,
} from "./run.js";

type Reconnect = NonNullable<AutopilotRunSeed["reconnect"]>;

// A retry is per candidate and per stage. Never charge transport faults to
// the code repair limit, or mark an account as out of quota.
const delays = [2_000, 5_000];

export function canTryAgent(state: Pick<Reconnect, "failures"> | undefined, agent: AgentId) {
  return !state || state.failures.filter((id) => id === agent).length <= delays.length;
}

function checkpoint(run: RunView) {
  const round = run.autopilot;
  const state = round?.reconnect;
  const readyAt = state?.readyAt;
  if (!round?.id || !run.options?.madRun || !state || round.commit || round.prepareWorktree) return;
  if (state.phase !== run.phase || !isWorkflowPhase(run.phase)) return;
  if (run.cancelRequested || run.locked) return;
  if (
    typeof readyAt !== "number" ||
    !Number.isFinite(new Date(readyAt).getTime()) ||
    !Number.isFinite(state.expires)
  )
    return;
  return { state, readyAt, deadline: round.deadline };
}

/** Only a confirmed stop can authorize automatic resume. A running or partial
 * record can still describe a wait without authorizing another dispatch. */
export function canReconnect(run: RunView) {
  if (run.status !== "blocked" || !isReconnectFailure(run.failureKind)) return false;
  const state = checkpoint(run)?.state;
  return (
    !!state &&
    Array.isArray(state.failures) &&
    Array.isArray(state.rebuilt) &&
    Number.isSafeInteger(state.sweeps) &&
    state.sweeps >= 0
  );
}

function recordedAgents(value: unknown) {
  if (!Array.isArray(value)) return undefined;
  return value.filter((id): id is string => typeof id === "string" && !!id.trim());
}

/** Read-only projection shared by status and desktop. A resumed run clears
 * failureKind before the wait ends. Older records may omit the last probe. */
export function pendingReconnect(run: RunView, attempts: readonly Attempt[], now: number) {
  if (run.status !== "blocked" && run.status !== "running") return;
  if (run.failureKind !== undefined && !isReconnectFailure(run.failureKind)) return;
  const saved = checkpoint(run);
  if (!saved) return;
  const { state, readyAt, deadline } = saved;
  const firstPlan = run.phase === "plan" && !hasPlanAttempt(attempts);
  if (firstPlan && Math.max(now, readyAt) >= deadline) return;
  // A parked wait is credited to the round timeout during the cruise.
  if (now >= Math.max(state.expires, Math.min(readyAt, deadline))) return;
  const failures = recordedAgents(state.failures);
  const rebuilt = recordedAgents(state.rebuilt);
  const reason = isReconnectFailure(state.last?.kind) ? state.last.kind : run.failureKind;
  const last = state.last?.agent;
  const candidate =
    typeof last === "string" && last.trim()
      ? last
      : (reason === "session_missing" ? rebuilt : failures)?.at(-1);
  // The last candidate is known even when the next one is undecided.
  const next =
    reason === "session_missing" ||
    (reason === "transport" &&
      candidate &&
      failures?.includes(candidate) &&
      canTryAgent({ failures }, candidate))
      ? candidate
      : undefined;
  const retries =
    failures || rebuilt ? (failures?.length ?? 0) + (rebuilt?.length ?? 0) : undefined;
  return {
    readyAt,
    reason,
    candidate,
    next,
    retries,
    sweeps: state.sweeps,
    message: state.last ? state.last.message : run.message,
    ...(firstPlan && { deadline }),
  } as const;
}

/** Called after the adapter confirmed the stop and the checkout was verified.
 * Persist the new schedule together with the interrupted attempt. */
export function scheduleReconnect(
  run: Run,
  agent: AgentId,
  rebuild: boolean,
  available: AgentId[],
  expires: number,
  message?: string,
): string {
  const round = run.autopilot!;
  const state: Reconnect = round.reconnect ?? {
    phase: run.phase,
    failures: [],
    rebuilt: [],
    sweeps: 0,
    expires,
  };
  const now = Date.now();
  state.expires = expires;
  state.last = {
    agent,
    kind: rebuild ? "session_missing" : "transport",
    ...(message && { message }),
  };
  round.reconnect = state;
  state.readyAt = now;
  if (rebuild) {
    state.rebuilt.push(agent);
    return agent + " saved session unavailable. Rebuilding from the stage handoff.";
  }
  state.failures.push(agent);
  const count = state.failures.filter((id) => id === agent).length;
  const delay = delays[count - 1];
  if (delay !== undefined) {
    state.readyAt += delay;
    return agent + " transport failure " + count + ". Retrying in " + delay / 1000 + "s.";
  }
  const next = available.find((id) => canTryAgent(state, id));
  if (next) return agent + " transport retries exhausted. Escalating to " + next + ".";
  // After a complete sweep, re-probe from the first choice. Keep limitedPools:
  // a previously limited account must still prove its quota recovered.
  // Spread retries across projects if a shared provider goes offline.
  const ceiling = Math.min(60_000, 15_000 * 2 ** state.sweeps++);
  const wait = Math.round(ceiling * (0.9 + Math.random() * 0.1));
  state.readyAt += wait;
  state.failures = [];
  delete round.triedPools;
  return "All candidates temporarily unavailable. Retrying in " + Math.ceil(wait / 1000) + "s.";
}
