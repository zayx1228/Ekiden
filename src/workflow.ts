import { AgentFailure, type Adapters, type ConfirmCommand } from "./adapters/types.js";
import { canReconnect } from "./autopilot-reconnect.js";
import { commitRound, evaluationPrompt } from "./autopilot-round.js";
import { workflowExecution, type Publish } from "./execution.js";
import { readDiscovery } from "./next-steps.js";
import { currentSubtask, ensureSubtasks } from "./plan.js";
import { assessProtections } from "./protections.js";
import { ProcessStopped } from "./process.js";
import { clean } from "./run-logs.js";
import type { Run } from "./run.js";
import type { Store } from "./store.js";
import { workflowAgents } from "./workflow-agent.js";
import { runChecks } from "./workflow-checks.js";
import { prepareWorktree } from "./worktree-setup.js";
import {
  advance,
  applyPlan,
  afterChecks,
  afterEdit,
  applyReview,
  prepareReview,
  retryChangedReview,
} from "./workflow-state.js";
import { snapshot } from "./workspace.js";

export async function workflow(
  run: Run,
  store: Store,
  adapters: Adapters,
  publish: Publish,
  signal: AbortSignal,
  confirmCommand?: ConfirmCommand,
): Promise<Run> {
  const execution = workflowExecution(run, store, publish, signal);
  const { control, begin, settle, updateWorkspace } = execution;
  const { signal: stageSignal, beforeStart, log } = control;
  let retestedAfterReviewChange = false;
  try {
    beforeStart();
    ensureSubtasks(run);
    const beginning = await snapshot(run.cwd, stageSignal);
    if (beginning.fingerprint !== run.checkpoint.fingerprint) {
      throw new AgentFailure(
        "permission",
        "Workspace changed before execution; review the checkpoint",
      );
    }
    const { executeAgent, retryRepair } = workflowAgents(execution, adapters, confirmCommand);

    if (run.autopilot?.prepareWorktree) await prepareWorktree(execution);

    while (run.phase !== "done") {
      stageSignal.throwIfAborted();
      log("stage", run.phase);
      beforeStart();
      const phase = run.phase;
      if (phase === "agent") throw new Error("Agent turns use the conversation runner");

      if (phase === "plan") {
        const completed = run.autopilot?.id
          ? store.completedObjectives(run.autopilot.id, run.initial.fingerprint)
          : [];
        const prompt = run.autopilot
          ? await evaluationPrompt(run, stageSignal, completed)
          : undefined;
        const result = await executeAgent("plan", prompt);
        await updateWorkspace();
        applyPlan(run, result.answer, log, completed);
        settle("succeeded");
        continue;
      }

      if (phase === "commit") {
        if (!run.autopilot) throw new Error("Only autopilot rounds can commit");
        begin();
        run.autopilot.commit = await commitRound(run, stageSignal, beforeStart);
        run.phase = "done";
        run.status = "succeeded";
        settle("succeeded");
        log("commit", "Local commit " + run.autopilot.commit);
        continue;
      }

      if (phase === "review") {
        if (!prepareReview(run, log)) {
          store.save(run);
          continue;
        }
        const reviewedFingerprint = run.checkpoint.fingerprint;
        const result = await executeAgent("review");
        await updateWorkspace();
        if (run.checkpoint.fingerprint !== reviewedFingerprint) {
          if (!retryChangedReview(run, retestedAfterReviewChange, log)) {
            settle("failed");
            break;
          }
          retestedAfterReviewChange = true;
        } else {
          const answer = readDiscovery(run, "review", adapters[result.agent]!.spec, result.answer);
          const invalidVerdict = applyReview(run, answer, log, retryRepair);
          if (invalidVerdict) {
            settle("failed", invalidVerdict, "unknown");
            break;
          }
        }
        settle("succeeded");
        continue;
      }

      if (phase === "test" || phase === "retest") {
        await runChecks(execution);
        settle(afterChecks(run, log, retryRepair));
        continue;
      }

      const task = currentSubtask(run);
      if (!task || task.status === "succeeded") {
        advance(run, log);
        store.save(run);
        continue;
      }
      task.baseline ??= run.checkpoint.fingerprint;
      // A confirmed interrupted repair may already have made the requested
      // edit before its replacement reports success. Verify the whole stage.
      const beforeEdit =
        phase === "repair" && run.autopilot
          ? (run.autopilot.repairBaseline ??= run.checkpoint.fingerprint)
          : run.checkpoint.fingerprint;
      const role = phase === "repair" ? "implement" : phase;
      const result = await executeAgent(role);
      await updateWorkspace();
      run.implementation = readDiscovery(
        run,
        "implement",
        adapters[result.agent]!.spec,
        result.answer,
      ).slice(0, 16_000);
      run.executor = result.agent;
      task.result = run.implementation;
      await assessProtections(run, stageSignal);
      settle(afterEdit(run, task, beforeEdit, log, retryRepair));
    }
  } catch (error) {
    control.poll();
    const { hasAttempt } = execution;
    const reason = clean(error instanceof Error ? error.message : String(error));
    const failureKind = error instanceof AgentFailure ? error.kind : undefined;
    const stopped =
      error instanceof AgentFailure || error instanceof ProcessStopped
        ? error.stopped
        : !hasAttempt || error === stageSignal.reason;
    if (hasAttempt && stopped && run.autopilot?.reconnect?.readyAt === undefined) {
      try {
        await updateWorkspace();
      } catch {
        /* Preserve the last verified checkpoint. */
      }
    }
    run.status = control.user.aborted && stopped ? "cancelled" : "blocked";
    if (control.deadline.aborted) run.failureKind = "timeout";
    else if (error instanceof AgentFailure) run.failureKind = error.kind;
    if (run.autopilot && !canReconnect(run)) delete run.autopilot.reconnect;
    run.message = stopped
      ? control.message(error)
      : "Could not confirm the current operation stopped. " + reason;
    if (hasAttempt) settle(stopped ? "interrupted" : "uncertain", reason, failureKind);
    else store.save(run);
  } finally {
    control.close();
    store.release(run);
  }
  log("result", run.status + (run.message ? ": " + run.message : ""));
  return run;
}
