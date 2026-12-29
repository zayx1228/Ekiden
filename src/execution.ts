import { setTimeout as delay } from "node:timers/promises";

import {
  AgentFailure,
  commandApprovalSignal,
  type AgentEvent,
  type AgentId,
  type AgentStatus,
  type CommandApproval,
  type FailureKind,
  type Role,
  type RunRequest,
} from "./adapters/types.js";
import { admissibleCommand } from "./cruise-live.js";
import { t } from "./i18n.js";
import { discoveryMarker } from "./next-steps.js";
import { visibleOutput } from "./agent-footer.js";
import { clean, cleanExcerpt } from "./run-logs.js";
import { currentSubtask } from "./plan.js";
import type { Attempt, Run, Subtask } from "./run.js";
import type { Store } from "./store.js";
import { workflowSnapshot } from "./workflow-checkout.js";
import { snapshot, workspaceKey } from "./workspace.js";

export const probeCleanupReason = "Probe cleanup unconfirmed";

export type Publish = (entry: { event: string; message: string }) => void;

/** A bounded review receipt, scoped to a single successful writer turn. Only
 * identify commands the reviewer already sees verbatim in the task. */
export function observeCommands(run: Run, input: RunRequest) {
  const confirm = input.confirmCommand;
  const task = currentSubtask(run);
  if (!task || input.role !== "implement") return;
  if (!confirm)
    return () => {
      delete task.commandEvidence;
    };
  const request = run.autopilot ? (run.options.cruiseTask ?? "") : run.request;
  const evidence: NonNullable<Subtask["commandEvidence"]> = { approvedCommands: 0 };
  let first: CommandApproval | undefined;
  input.confirmCommand = async (command, signal, agent) => {
    if (!(await confirm(command, signal, agent)) || signal.aborted) return false;
    const start = request.indexOf(command.command);
    // In a cruise the writer may have edited files before asking. Bind the
    // approval to the checkout, without treating those edits as verified.
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(3000)]);
    const current = run.autopilot
      ? await workflowSnapshot(run, timeout).catch(() => undefined)
      : undefined;
    if (signal.aborted || (run.autopilot && !current)) return false;
    evidence.approvedCommands++;
    if (evidence.approvedCommands === 1 && start >= 0 && command.command.length <= 512) {
      const shown = { command: command.command, cwd: command.cwd };
      // Sample before releasing the command. Missing evidence never implies a clean tree.
      const before = current ?? (await snapshot(run.cwd, timeout).catch(() => undefined));
      if (signal.aborted || !admissibleCommand(run.root, command, shown)) return false;
      first = command;
      evidence.firstRequested = {
        start,
        length: command.command.length,
        atProjectRoot: workspaceKey(command.cwd) === run.root,
        ...(before && { unchangedAtApproval: before.fingerprint === run.checkpoint.fingerprint }),
      };
    }
    return !signal.aborted;
  };
  input.onCommandSuccess = (command) => {
    if (command === first && evidence.firstRequested) evidence.firstRequested.toolSucceeded = true;
  };
  return () => {
    if (evidence.approvedCommands) task.commandEvidence = structuredClone(evidence);
    else delete task.commandEvidence;
  };
}

/** Bind each decision to one real adapter call, including on fallback or
 * recovery. A successful reply cannot approve a declined or pending command. */
export async function withCommandApprovals(
  agent: AgentId,
  request: RunRequest,
  signal: AbortSignal,
  invoke: () => Promise<string>,
) {
  const confirm = request.confirmCommand;
  if (!confirm) return invoke();
  const ended = new AbortController();
  let denied = false;
  let interrupted = false;
  let pending = 0;
  request.confirmCommand = async (command, deadline) => {
    if (denied || signal.aborted || ended.signal.aborted) return false;
    const decision = commandApprovalSignal(signal, deadline, ended.signal);
    pending++;
    try {
      const approved = await confirm(command, decision, agent).catch(() => false);
      if (signal.aborted) interrupted = true;
      else if (!approved || decision.aborted) denied = true;
      return !denied && !interrupted;
    } finally {
      pending--;
    }
  };
  // A cancelled wait grants nothing. Keep a refusal recorded before cancellation,
  // even if another command was still waiting when the adapter stopped.
  const failure = (response?: string) =>
    !denied && (interrupted || (pending > 0 && signal.aborted))
      ? new AgentFailure("interrupted", t("已取消"), true, false, response)
      : new AgentFailure(
          "permission",
          t("{0} 操作未获授权，已停止自动切换。", agent),
          true,
          false,
          response,
        );
  let answer: string;
  try {
    answer = await invoke();
  } catch (error) {
    // A failed preflight can close an unanswered prompt before falling back.
    // Never turn an unconfirmed stop into a confirmed permission failure.
    if (
      error instanceof AgentFailure &&
      error.stopped &&
      (denied || ((pending || interrupted) && !error.beforeTurn))
    ) {
      const result = failure(error.response);
      if (result.kind !== error.kind) throw result;
    }
    throw error;
  } finally {
    ended.abort();
  }
  if (denied || pending || interrupted) throw failure(answer);
  return answer;
}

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
  // Some systems pause monotonic timers during sleep. Bound both clocks:
  // waking up or moving the wall clock backwards cannot extend the round.
  const start = Date.now();
  let wallEnd = Math.min(start + timeoutMs, resumeUntil ?? Infinity);
  let expires = performance.now() + Math.max(0, wallEnd - start);
  const remaining = () => Math.min(wallEnd - Date.now(), expires - performance.now());
  const arm = () =>
    setTimeout(
      () => timeout.abort(new Error("Run timed out")),
      Math.max(0, Math.ceil(remaining())),
    ).unref();
  let alarm = arm();
  const signal = AbortSignal.any([user, deadline, local.signal]);

  function poll() {
    if (signal.aborted) return;
    if (remaining() <= 0) {
      timeout.abort(new Error("Run timed out"));
      return;
    }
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
      wallEnd += credit;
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
    expiresAt: () => Math.min(wallEnd, Date.now() + Math.ceil(expires - performance.now())),
    close,
  };
}

/** Track the authoritative stage (writer, command or review) until its result
 * and checkpoint commit together. Read-only collaborators settle their own
 * attempts through the same control, without advancing this cursor. */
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
    if (run.autopilot) run.autopilot.roundExpiresAt = control.expiresAt();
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
    if (run.autopilot) delete run.autopilot.roundExpiresAt;
    control.settleAttempt({
      ...current,
      state,
      ...(reason !== undefined && { reason }),
      ...(failureKind !== undefined && !current.beforeTurn && { failureKind }),
    });
    current = undefined;
  }

  const updateWorkspace = async () => {
    run.checkpoint = await workflowSnapshot(run, AbortSignal.timeout(15_000));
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
