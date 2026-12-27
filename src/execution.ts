import { setTimeout as delay } from "node:timers/promises";

import {
  AgentFailure,
  type AgentEvent,
  type AgentId,
  type AgentStatus,
  type FailureKind,
  type Role,
} from "./adapters/types.js";
import { discoveryMarker } from "./next-steps.js";
import { visibleOutput } from "./agent-footer.js";
import { clean, cleanExcerpt } from "./run-logs.js";
import type { Attempt, Run } from "./run.js";
import type { Store } from "./store.js";
import { snapshot } from "./workspace.js";

export const probeCleanupReason = "Probe cleanup unconfirmed";

export type Publish = (entry: { event: string; message: string }) => void;

/** One cancellation policy for chat, workers and workflows. Polling interrupts
 * long operations. A synchronous read also closes the gap between operations. */
export function controlRun(run: Run, store: Store, publish: Publish, external: AbortSignal) {
  const requested = new AbortController();
  const local = new AbortController();
  const user = AbortSignal.any([external, requested.signal]);
  const timeout = new AbortController();
  const deadline = timeout.signal;
  const timeoutMs = run.options.config.timeoutSeconds * 1000;
  const resumeUntil = run.autopilot?.reconnect?.expires ?? run.autopilot?.setup?.expires;
  let expires =
    performance.now() +
    (resumeUntil === undefined
      ? timeoutMs
      : Math.min(timeoutMs, Math.max(0, resumeUntil - Date.now())));
  const arm = () =>
    setTimeout(
      () => timeout.abort(new Error("Run timed out")),
      Math.max(0, expires - performance.now()),
    ).unref();
  let alarm = arm();
  const signal = AbortSignal.any([user, deadline, local.signal]);

  function poll() {
    if (signal.aborted) return;
    try {
      if (store.cancelRequested(run.id)) requested.abort(new Error("Cancelled by user"));
    } catch (error) {
      local.abort(error);
    }
  }
  const timer = setInterval(poll, 200);
  timer.unref();

  function message(error: unknown) {
    if (user.aborted) return "Cancelled by user";
    if (deadline.aborted) return "Run timed out";
    const cause: unknown = signal.aborted ? signal.reason : error;
    return clean(cause instanceof Error ? cause.message : String(cause));
  }

  function beforeStart() {
    poll();
    if (signal.aborted) throw new AgentFailure("interrupted", message(signal.reason), true, true);
  }

  function log(event: string, text: string) {
    const entry = { event, message: cleanExcerpt(text) };
    store.log(run.id, entry);
    publish(entry);
  }

  /** Publish the new total only once the run and its attempt commit together.
   * A rolled-back attempt is still outstanding for recovery or acknowledgement. */
  function settleAttempt(attempt: Attempt) {
    const tokenSum = run.tokenSum + (attempt.usage?.total ?? 0);
    store.checkpoint({ ...run, tokenSum }, attempt);
    run.tokenSum = tokenSum;
  }

  // A parked cruise consumes no agent time. Extend by the wait only while
  // the cruise window is open, so a never-resetting pool still has a bound.
  async function waitForQuota(ms: number, cruiseDeadline: number) {
    const credit = Math.max(0, Math.min(ms, cruiseDeadline - Date.now()));
    if (credit > 0) {
      clearTimeout(alarm);
      expires += credit;
      alarm = arm();
    }
    await delay(ms, undefined, { signal });
  }

  function close() {
    clearTimeout(alarm);
    clearInterval(timer);
    local.abort(new Error("Run finished"));
  }

  return {
    signal,
    user,
    deadline,
    local,
    poll,
    beforeStart,
    log,
    settleAttempt,
    // A failed probe never dispatched a turn. Persist that fact with the first
    // checkpoint, while still fencing the workspace until cleanup is confirmed.
    beginProbe(agent: AgentId, phase = run.phase) {
      return store.begin(run, agent, probeCleanupReason, undefined, undefined, phase, true);
    },
    message,
    waitForQuota,
    expiresAt: () => Date.now() + Math.max(0, Math.ceil(expires - performance.now())),
    close,
  };
}

/** One in-flight attempt per workflow, shared by agent turns and local commands.
 * Keep its usage separate from the run total until their joint checkpoint commits. */
export function workflowExecution(run: Run, store: Store, publish: Publish, signal: AbortSignal) {
  const control = controlRun(run, store, publish, signal);
  const { local, log } = control;
  let current: Attempt | undefined;
  let visible: ReturnType<typeof visibleOutput> | undefined;

  function begin(
    agent?: AgentId,
    reason?: string,
    probe?: AgentStatus,
    model?: string,
    phase = run.phase,
  ) {
    current = store.begin(run, agent, reason, probe, model, phase);
    visible = run.autopilot && phase !== "plan" ? visibleOutput(discoveryMarker) : undefined;
    return current.id;
  }

  function settle(
    state: Exclude<Attempt["state"], "running">,
    reason?: string,
    failureKind?: FailureKind,
  ) {
    if (!current) return;
    const tail = visible?.finish();
    if (tail) log("output", tail);
    visible = undefined;
    control.settleAttempt({
      ...current,
      state,
      ...(reason !== undefined && { reason }),
      ...(failureKind !== undefined && !current.beforeTurn && { failureKind }),
    });
    current = undefined;
  }

  const updateWorkspace = async () => {
    const next = await snapshot(run.cwd, AbortSignal.timeout(15_000));
    if (next.root !== run.root || next.head !== run.initial.head) {
      throw new AgentFailure(
        "permission",
        "The Git root or HEAD changed during the run; inspect the workspace before continuing",
      );
    }
    run.checkpoint = next;
  };

  const onEvent = (attemptId: string, agent: AgentId, role: Role, event: AgentEvent) => {
    // A buffered event can arrive after fallback or even during a local check.
    if (current?.id !== attemptId) return;
    try {
      if (event.type === "session") {
        current.sessionId = event.id;
        (run.sessions[role] ??= {})[agent] = event.id;
        store.checkpoint(run, current);
      } else if (event.type === "model") {
        current.model = event.id;
        store.saveAttempt(run.id, current);
      } else if (event.type === "usage") {
        current.usage = event.usage;
        store.saveAttempt(run.id, current);
      } else {
        const text = visible && event.type === "output" ? visible.push(event.text) : event.text;
        if (text) log(event.type, text);
      }
    } catch (error) {
      local.abort(error);
    }
  };

  return {
    run,
    store,
    control,
    get hasAttempt() {
      return current !== undefined;
    },
    /** Some adapters only know admission failed after opening the session.
     * Persist this with settlement, never in a still-running checkpoint. */
    markBeforeTurn() {
      if (current) current.beforeTurn = true;
    },
    begin,
    beginProbe(agent: AgentId) {
      current = control.beginProbe(agent);
    },
    settle,
    updateWorkspace,
    onEvent,
  };
}

export type WorkflowExecution = ReturnType<typeof workflowExecution>;
