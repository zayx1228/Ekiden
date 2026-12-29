import { pendingDecision, type CruiseAnswer } from "./cruise-decision.js";
import {
  featureMapSchema,
  featureProgress,
  hasFeatureEvidence,
  type FeatureMap,
  type FeatureProgress,
} from "./cruise-feature-map.js";
import { isEmptyPlan, isNoWorkSuccess, waitingForFirstPlan } from "./cruise-receipt.js";
import { t } from "./i18n.js";
import { randomUUID } from "node:crypto";

import type { Adapters, AgentId } from "./adapters/types.js";
import { canReconnect } from "./autopilot-reconnect.js";
import {
  requireAutopilotRoles,
  reviewVerdict,
  reviewTarget,
  reviewBlockKind,
} from "./autopilot-round.js";
import { autopilotBranch, checkHandoff } from "./workflow-checkout.js";
import { optionsSchema, type AppConfig, type RunOptions } from "./config.js";
import type { Publish } from "./execution.js";
import { invalidateVerification } from "./plan.js";
import { clean, CruiseCancelRequested, type Run, type RunView, type Store } from "./store.js";
import { workflow } from "./workflow.js";
import { inspectCheckout, snapshot } from "./workspace.js";
import { isolateCheckout, verifyWorktree } from "./worktree.js";
import { canRetrySetup } from "./worktree-setup.js";

export {
  AUTOPILOT_CONSTRAINTS,
  autopilotCommitMessage,
  autopilotRoles,
  requireAutopilotRoles,
} from "./autopilot-round.js";
export { parseDuration } from "./duration.js";

const maxConsecutiveFailures = 3;
const failureLimitReason = maxConsecutiveFailures + " consecutive failures";

export interface AutopilotOptions {
  /** The CLI supervisor allocates these once even across worker crashes. */
  cruiseId?: string;
  task?: string | undefined;
  /** Optional user-supplied outcomes. A goal planner may also propose them. */
  featureMap?: FeatureMap | undefined;
  requireChecks?: boolean | undefined;
  /** Start from committed HEAD without writing to the source checkout. */
  worktree?: boolean | undefined;
  expected?: { root: string; branch: string; head: string } | undefined;
  onStarted?: () => void;
  deadline?: number;
  cwd: string;
  config: AppConfig;
  adapters: Adapters;
  store: Store;
  /** Total time for starting new rounds, in milliseconds. */
  duration: number;
  maxRounds?: number | undefined;
  /** Reviews this cruise only; the project's `roles.review` stays untouched. */
  reviewer?: AgentId | undefined;
  /** Retries a review stopped by quota or rate limiting once on this agent. */
  standbyReviewer?: AgentId | undefined;
  /** Re-probes every role from its first choice at each new stage and round. */
  madRun?: boolean | undefined;
  /** Explicit opt-in: extra read-only turns can consume provider quota. */
  collaboration?: boolean | undefined;
  /** Never expose a command approval channel for this cruise. */
  unattended?: boolean | undefined;
  cruiseModels?: RunOptions["cruiseModels"];
  mounts?: RunOptions["mounts"];
  acceptance?: string | undefined;
  publish: Publish;
  signal: AbortSignal;
}

export interface AutopilotResumeOptions {
  /** Any round of the cruise; the newest persisted round is resumed. */
  run: Run;
  adapters: Adapters;
  store: Store;
  publish: Publish;
  signal: AbortSignal;
  /** Reuses the single-round stop confirmation before resuming an active round. */
  acknowledge?: boolean | undefined;
  /** Recovery must never clear a user cancellation or acknowledge side effects. */
  automatic?: boolean;
  answer?: CruiseAnswer | undefined;
  expected?: { runId: string; cancelVersion: number };
  /** Notify a manual launcher only after the worker actually claims a round. */
  onStarted?: () => void;
}

export interface AutopilotResult {
  rounds: number;
  commits: number;
  /** Consecutive failures since the last commit. */
  failures: number;
  stopReason: string;
  pendingTasks?: number;
  features?: Pick<FeatureProgress, "total" | "verified" | "blocked">;
}

/** The part of a cruise that must survive the process and be rebuilt on resume. */
interface CruiseState {
  id: string;
  deadline: number;
  maxRounds: number | undefined;
  /** Rounds started so far, including the active one. */
  rounds: number;
  commits: number;
  failures: number;
  branch: string | undefined;
  head: string | undefined;
  limitedPools: string[];
  failedRound?: Run;
  features?: NonNullable<AutopilotResult["features"]>;
  skipped?: NonNullable<Run["autopilot"]>["skipped"];
  worktree?: Run["initial"]["worktree"];
}

function cruiseResult(
  { rounds, commits, failures, features, pendingTasks }: Omit<AutopilotResult, "stopReason">,
  stopReason: string,
  publish?: Publish,
): AutopilotResult {
  publish?.({
    event: "autopilot",
    message: clean(`Stopped after ${rounds} rounds · ${commits} local commits (${stopReason})`),
  });
  if (pendingTasks)
    publish?.({ event: "autopilot", message: "User tasks still queued · " + pendingTasks });
  return {
    rounds,
    commits,
    failures,
    stopReason,
    ...(features && { features }),
    ...(pendingTasks && { pendingTasks }),
  };
}

function counts({ total, verified, blocked }: FeatureProgress) {
  return { total, verified, blocked };
}

/** Pending priority notes have a chance to run even after the map closes.
 * Never open another planning round just to certify an empty plan. */
function mapEnding(run: Run, store: Store, progress?: FeatureProgress) {
  if (!run.autopilot?.featureMap) return;
  if (!progress) return "feature map blocked";
  if (store.pendingNotes(run.autopilot.id!)) return;
  if (progress.complete) return "feature map complete";
  if (!progress.nextId) return "feature map blocked";
}

function idleEnding(run: Run, store: Store, progress?: FeatureProgress) {
  if (run.autopilot?.featureMap) return mapEnding(run, store, progress);
  if (store.pendingNotes(run.autopilot!.id!)) return;
  return run.status === "unverified" ? "goal unverified" : "no work";
}

export function canResumeStage(run: RunView, store: Store) {
  return canReconnect(run) || canRetrySetup(run, store);
}

/** Keep a terminal failure in history and exclude it from the next plan.
 * A missing receipt is never a PASS, even on a clean checkout. */
function canMoveOn(run: RunView, store: Store, automatic: boolean): boolean {
  const round = run.autopilot;
  if (!round?.id || !run.options.madRun || round.commit || round.needsInput || run.locked)
    return false;
  const task = run.subtasks?.[0];
  // An explicit resume may still continue this stage until the cruise advances.
  // An unattended timeout never grants a fresh timer to the same task.
  if (run.phase === "repair" || run.phase === "review") {
    if (
      !automatic ||
      !run.options.unattended ||
      !run.initial.worktree ||
      !needsIsolation(run) ||
      run.status !== "blocked" ||
      run.failureKind !== "timeout" ||
      run.cancelRequested ||
      !task?.objective ||
      !task.implemented ||
      (round.correction && reviewBlockKind(round.correction.feedback) === "human")
    )
      return false;
    const last = store.attempts(run.id).findLast((attempt) => attempt.phase !== "agent");
    if (
      last?.phase !== run.phase ||
      !last.agent ||
      last.beforeTurn ||
      last.state !== "interrupted" ||
      last.failureKind !== "interrupted"
    )
      return false;
    if (run.phase === "repair") return !!round.repairBaseline && last.subtaskId === task.id;
    // A read-only reviewer must have stopped on the exact checked version.
    // A changed checkout or a decision must stay available for inspection.
    return (
      run.review === undefined &&
      !round.reviewedFingerprint &&
      task.implemented === run.checkpoint.fingerprint &&
      reviewTarget(run) === run.checkpoint.fingerprint
    );
  }
  const fingerprint = run.checkpoint.fingerprint;
  if (run.phase !== "done" || run.failureKind || task?.implemented !== fingerprint) return false;
  const block = run.status === "blocked" ? reviewBlockKind(run.review) : undefined;
  if (block === "human") return false;
  if (round.correction?.verificationOnly && round.correction.fingerprint !== fingerprint)
    return false;
  // Preserve an unreviewed checkout. Running the same checks cannot provide
  // missing inspection tools or another evidence request.
  if (
    (block === "missing-verification" || block === "inspection-unavailable") &&
    reviewTarget(run) === fingerprint
  )
    return true;
  if (round.correction?.verificationOnly)
    return run.status === "failed" && run.verification === "failed";
  if (fingerprint === run.initial.fingerprint) return false;
  if (run.status === "failed" && run.verification === "failed") return !!round.repairs?.exhausted;
  if (run.status === "blocked" && round.correction && round.repairs?.exhausted)
    return reviewVerdict(run.review) === "BLOCK";
  return (
    run.status === "blocked" &&
    !!round.correction &&
    round.correction.fingerprint !== fingerprint &&
    reviewTarget(run) === fingerprint &&
    reviewVerdict(run.review) === "BLOCK"
  );
}

function needsIsolation(failed: Run | undefined) {
  return !!failed && failed.initial.fingerprint !== failed.checkpoint.fingerprint;
}

export async function runAutopilot(options: AutopilotOptions): Promise<AutopilotResult> {
  const { cwd, adapters, store, signal, publish, duration, maxRounds } = options;
  const deadline = options.deadline ?? Date.now() + duration;
  let featureMap: FeatureMap | undefined;
  if (options.featureMap !== undefined) {
    if (!options.task?.trim() || !options.config.testCommands?.length)
      throw new Error("A feature map requires a cruise task and configured testCommands.");
    featureMap = featureMapSchema.safeParse(options.featureMap).data;
    if (!featureMap)
      throw new Error(
        "Invalid feature map. Check the objectives, acceptance criteria and dependencies.",
      );
  }
  // The launch contract already names this work. An expired preflight
  // cannot erase it just because there is no first SQLite row to report.
  const initial = {
    rounds: 0,
    commits: 0,
    failures: 0,
    ...(featureMap && { features: { total: featureMap.length, verified: 0, blocked: 0 } }),
  };
  const earlyStop = (reason: string) => cruiseResult(initial, reason, publish);
  if (signal.aborted) return earlyStop("cancelled");
  if (!Number.isSafeInteger(duration) || !Number.isFinite(new Date(deadline).getTime()))
    throw new Error("Invalid duration");
  if (maxRounds !== undefined && (!Number.isSafeInteger(maxRounds) || maxRounds < 1))
    throw new Error("--max-rounds must be a positive integer");
  if (Date.now() >= deadline) return earlyStop("deadline");

  // Pin all three role queues. Only configured candidates can take over
  // after a quota stop or a mad-run transport retry limit.
  // A read-only review still gates every commit, including non-code work.
  const config = { ...options.config, routes: {}, fallback: [] };
  if (options.requireChecks && !config.testCommands?.length)
    throw new Error(t("请先配置 testCommands，再要求每轮通过项目检查。"));
  const standby = options.standbyReviewer ?? config.standbyReviewer;
  const runOptions = optionsSchema.parse({
    config,
    mode: "workflow",
    review: "always",
    ...(options.reviewer !== undefined && { reviewer: options.reviewer }),
    ...(standby !== undefined && { standbyReviewer: standby }),
    ...(options.madRun && { madRun: true }),
    ...(options.collaboration && { collaboration: "auto" }),
    ...(options.unattended && { unattended: true }),
    ...(options.cruiseModels && { cruiseModels: options.cruiseModels }),
    ...(options.acceptance && { acceptance: options.acceptance }),
    ...(options.mounts && { mounts: store.skills.selected(options.mounts) }),
    ...(options.task !== undefined && { cruiseTask: options.task }),
    ...(options.requireChecks && { requireChecks: true }),
  });

  return runCruise({
    cwd,
    adapters,
    store,
    publish,
    signal,
    options: runOptions,
    launch: { ...options, featureMap },
    state: {
      id: options.cruiseId ?? randomUUID(),
      deadline,
      maxRounds,
      ...initial,
      branch: undefined,
      head: undefined,
      limitedPools: [],
    },
  });
}

/** Continue a whole cruise after a process interruption. A round that already
 * committed is never replayed; an active round first goes through the existing
 * single-round resume path, then the remaining rounds continue under the same
 * absolute deadline. */
export async function resumeAutopilot(options: AutopilotResumeOptions): Promise<AutopilotResult> {
  const { run, store, publish, signal } = options;
  const cruiseId = run.autopilot?.id;
  if (!cruiseId) throw new Error("Run " + run.id + " is not part of a resumable autopilot cruise.");
  const latest: RunView = store.latestCruiseRun(cruiseId) ?? run;
  const round = latest.autopilot;
  if (!round?.id) throw new Error("Run " + latest.id + " has no resumable cruise state.");
  const roundNumber = round.round;
  const completedCommits = (round.commits ?? 0) + (round.commit ? 1 : 0);
  const moveOn = canMoveOn(latest, store, !!options.automatic);
  const progress = featureProgress(latest);
  const completedFailures =
    round.commit || round.noWork ? 0 : (round.failures ?? 0) + Number(moveOn);

  const result = (reason: string) =>
    cruiseResult(
      {
        rounds: roundNumber,
        commits: completedCommits,
        failures: completedFailures,
        pendingTasks: store.pendingTasks(cruiseId),
        ...(progress && { features: counts(progress) }),
      },
      reason,
      publish,
    );

  if (
    options.expected &&
    (options.expected.runId !== latest.id ||
      options.expected.cancelVersion !== (latest.cancelVersion ?? 0))
  )
    return result("cancelled");
  const { answer } = options;
  if (
    answer &&
    (options.automatic ||
      options.acknowledge ||
      run.id !== latest.id ||
      pendingDecision(latest)?.index !== answer.index)
  )
    return result("decision changed");
  if (!answer && round.needsInput && latest.status === "blocked") return result("needs input");
  if (options.automatic) {
    if (latest.cancelRequested || latest.status === "cancelled") return result("cancelled");
    if (latest.locked) return result("stop unconfirmed");
    if (latest.status === "running") return result("already running");
    // describe() maps a dead owner's running row to blocked. Only the raw
    // persisted state distinguishes a crash from an intentional safety stop.
    if (
      !moveOn &&
      !round.commit &&
      !round.noWork &&
      !canResumeStage(latest, store) &&
      store.get(latest.id).status !== "running"
    )
      return result("round not resumable");
  }
  const idle = isNoWorkSuccess(latest) || isEmptyPlan(latest);
  if (idle || moveOn || round.commit) {
    const ending = idle ? idleEnding(latest, store, progress) : mapEnding(latest, store, progress);
    if (ending) return result(ending);
  }
  if (moveOn && latest.locked) return result("stop unconfirmed");
  if (moveOn && completedFailures >= maxConsecutiveFailures) return result(failureLimitReason);
  if (!answer && !idle && !moveOn && !round.commit && latest.phase === "done") {
    if (latest.review !== undefined && reviewVerdict(latest.review) !== "PASS")
      return result("review blocked");
    if (latest.failureKind && !["unknown", "unavailable", "timeout"].includes(latest.failureKind))
      return result(latest.failureKind);
    if (latest.checkpoint.fingerprint !== latest.initial.fingerprint)
      return result("workspace changed");
    return result("round ended");
  }

  const completed = round.commit !== undefined;
  const pending = completed || moveOn || idle ? undefined : latest;
  const state: CruiseState = {
    id: round.id,
    deadline: round.deadline,
    maxRounds: round.maxRounds,
    rounds: round.round,
    commits: (round.commits ?? 0) + (completed ? 1 : 0),
    failures: completedFailures,
    ...(progress && { features: counts(progress) }),
    branch: round.branch,
    head: round.commit ?? latest.initial.head,
    limitedPools: round.limitedPools ?? [],
    worktree: latest.initial.worktree,
    skipped: round.skipped,
    ...(moveOn && { failedRound: latest }),
  };

  // Between rounds, the persisted deadline decides whether a new
  // round may open. An active round is still allowed to finish first.
  if (!pending) {
    if (Date.now() >= state.deadline) return result("deadline");
    if (signal.aborted) return result("cancelled");
    // Explicit resume continues a cruise that a cancel request stopped between
    // rounds. An active round clears its own flag through Store.resume first.
    if (!options.automatic && latest.cancelRequested) {
      try {
        store.clearCruiseCancel(cruiseId, latest.id, latest.cancelVersion ?? 0);
      } catch (error) {
        if (error instanceof CruiseCancelRequested) return result("cancelled");
        throw error;
      }
    }
  }

  return runCruise({
    cwd: latest.cwd,
    adapters: options.adapters,
    store: options.store,
    publish: options.publish,
    signal: options.signal,
    options: latest.options,
    state,
    pending,
    ...(options.onStarted && { launch: { onStarted: options.onStarted } }),
    ...(!options.automatic && { manual: { acknowledge: options.acknowledge, answer } }),
  });
}

/** Older checkpoints could lose an edit made before a confirmed repair stop.
 * On explicit resume only, repeat the repair and both gates. Never rewrite the
 * implementation fingerprint from a test or a review. */
function reopenInterruptedRepair(run: Run, store: Store) {
  const round = run.autopilot;
  const task = run.subtasks?.[0];
  if (
    run.phase !== "commit" ||
    !run.options.madRun ||
    !round?.repairs ||
    round.correction ||
    round.commit ||
    !task?.implemented ||
    task.implemented !== round.repairs.fingerprints.at(-1) ||
    task.implemented === run.checkpoint.fingerprint ||
    run.verifiedFingerprint !== run.checkpoint.fingerprint ||
    run.verification !== "passed" ||
    reviewVerdict(run.review) !== "PASS"
  )
    return;
  const [stop, edit, test, review, commit] = store
    .attempts(run.id)
    .filter((attempt) => attempt.phase !== "agent")
    .slice(-5);
  if (
    stop?.phase !== "repair" ||
    stop.state !== "interrupted" ||
    stop.subtaskId !== task.id ||
    edit?.phase !== "repair" ||
    edit.state !== "succeeded" ||
    edit.subtaskId !== task.id ||
    test?.phase !== "retest" ||
    test.state !== "succeeded" ||
    review?.phase !== "review" ||
    review.state !== "succeeded" ||
    commit?.phase !== "commit" ||
    commit.state !== "interrupted"
  )
    return;
  invalidateVerification(run);
  round.repairBaseline = task.implemented;
  run.activeSubtask = task.id;
  task.status = "running";
  run.phase = "repair";
}

async function runCruise(args: {
  cwd: string;
  adapters: Adapters;
  store: Store;
  publish: Publish;
  signal: AbortSignal;
  options: RunOptions;
  state: CruiseState;
  launch?: Pick<AutopilotOptions, "expected" | "onStarted" | "worktree" | "featureMap">;
  pending?: RunView | undefined;
  manual?: Pick<AutopilotResumeOptions, "acknowledge" | "answer">;
}): Promise<AutopilotResult> {
  const { adapters, store, publish, signal, options, state } = args;
  let notify = args.launch?.onStarted;
  let cwd = args.cwd;
  const report = (message: string) => publish({ event: "autopilot", message: clean(message) });
  function announce(run: Run, message: string) {
    try {
      notify?.();
      notify = undefined;
      report(message);
    } catch (error) {
      store.release(run);
      throw error;
    }
  }
  const stop = (reason: string) =>
    cruiseResult({ ...state, pendingTasks: store.pendingTasks(state.id) }, reason, publish);
  const { plan, implement } = options.config.roles;
  const review = options.reviewer ?? options.config.roles.review;
  const roles = requireAutopilotRoles(adapters, options);
  if (options.madRun || Object.values(roles).some((queue) => queue.length > 1))
    report(
      "Candidates · " +
        Object.entries(roles)
          .map(([role, ids]) => role + ": " + ids.join(" → "))
          .join(" · ") +
        (options.madRun ? " · mad-run" : ""),
    );

  let pending = args.pending;
  const settle = (run: Run): AutopilotResult | undefined => {
    const reason = settleRound(run, state, store, signal, report);
    if (reason === "reconnect") {
      if (store.cruiseWorkerId) return cruiseResult(state, reason);
      const latest = store.latestCruiseRun(state.id);
      if (latest?.cancelRequested) return stop("cancelled");
      if (latest?.id !== run.id || latest.locked || !canResumeStage(latest, store))
        return stop("round not resumable");
      pending = latest;
    } else if (reason) return stop(reason);
    else if (needsIsolation(state.failedRound) && store.cruiseWorkerId) {
      // Supervisors replace the worker at the checkout boundary.
      report("Requesting isolated continuation after run " + run.id);
      return cruiseResult(state, "isolate");
    }
  };
  while (true) {
    if (pending) {
      if (signal.aborted) return stop("cancelled");
      const resuming = pending;
      const manual = resuming === args.pending ? args.manual : undefined;
      let resumed: Run;
      try {
        const check = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
        if (state.worktree)
          await verifyWorktree(state.worktree.project, state.worktree, resuming.cwd, check);
        const workspace = await snapshot(resuming.cwd, check);
        if ((await autopilotBranch(resuming.cwd, check)) !== state.branch)
          throw new Error("Git branch changed since the cruise checkpoint");
        resumed = store.resume(
          resuming.id,
          workspace,
          Boolean(manual?.acknowledge),
          resuming.cancelVersion,
          manual?.answer,
        );
      } catch (error) {
        if (signal.aborted || error instanceof CruiseCancelRequested) return stop("cancelled");
        report(
          "Round " +
            (resuming.autopilot?.round ?? state.rounds) +
            " cannot resume: " +
            clean((error as Error).message),
        );
        return stop("round not resumable");
      }
      // A manual retry after fixing a permanent error can outlive the
      // command timeout. Keep the cursor, retry count and cruise deadline.
      const setup = resumed.autopilot?.setup;
      if (manual && setup && Date.now() >= setup.expires)
        setup.expires = Date.now() + resumed.options.config.timeoutSeconds * 1000;
      if (resuming.failureKind === "permission" && !manual?.acknowledge && !resuming.locked)
        reopenInterruptedRepair(resumed, store);
      announce(
        resumed,
        "Resuming round " + (resumed.autopilot?.round ?? state.rounds) + " · run " + resumed.id,
      );
      pending = undefined;
      await workflow(resumed, store, adapters, publish, signal);
      const result = settle(resumed);
      if (result) return result;
      continue;
    }

    if (signal.aborted) return stop("cancelled");
    if (state.maxRounds !== undefined && state.rounds >= state.maxRounds) return stop("maxRounds");
    if (store.cruiseCancelRequested(state.id)) return stop("cancelled");
    if (Date.now() >= state.deadline) return stop("deadline");

    try {
      const failed = state.failedRound;
      const fresh = !state.rounds && args.launch?.worktree;
      const isolate = fresh || needsIsolation(failed);
      const check = AbortSignal.any([signal, AbortSignal.timeout(isolate ? 120_000 : 15_000)]);
      const expected = !state.rounds && args.launch?.expected;
      if (fresh) {
        const source = await inspectCheckout(cwd, check);
        const branch = await autopilotBranch(cwd, check);
        if (
          expected &&
          (source.root !== expected.root ||
            source.head !== expected.head ||
            branch !== expected.branch)
        )
          throw new Error(t("启动前工作区、分支或提交发生了变化，请重新检查。"));
        const next = await isolateCheckout(
          { id: state.id, root: source.root, cwd, initial: { head: source.head } },
          store.directory,
          check,
        );
        cwd = next.cwd;
        state.worktree = next.worktree;
        state.branch = "refs/heads/" + next.worktree.branch;
        state.head = source.head;
        report("Isolated checkout · " + cwd + " · " + state.branch + " · " + source.head);
      } else if (failed) {
        await checkHandoff(failed, check);
        if (isolate) {
          const next = await isolateCheckout(failed, store.directory, check);
          await checkHandoff(failed, check);
          cwd = next.cwd;
          state.worktree = next.worktree;
          state.branch = "refs/heads/" + next.worktree.branch;
          state.head = failed.initial.head;
          report(
            "Preserved failed run at " +
              failed.cwd +
              ". Continuing in " +
              cwd +
              " on " +
              state.branch,
          );
        } else {
          report("Preserved blocked review. Continuing on the unchanged checkout.");
        }
        state.skipped = [
          ...(state.skipped ?? []),
          {
            runId: failed.id,
            objective: failed.subtasks![0]!.objective,
          },
        ];
        delete state.failedRound;
      }
      if (!isolate && state.worktree) {
        await verifyWorktree(state.worktree.project, state.worktree, cwd, check);
      }
      const workspace = await snapshot(cwd, check);
      if (state.worktree) workspace.worktree = state.worktree;
      const currentBranch = await autopilotBranch(cwd, check);
      if (
        !fresh &&
        expected &&
        (workspace.root !== expected.root ||
          workspace.head !== expected.head ||
          currentBranch !== expected.branch)
      )
        throw new Error(t("启动前工作区、分支或提交发生了变化，请重新检查。"));
      if (workspace.changes.length) {
        throw new Error(
          "Autopilot requires a clean Git workspace. Inspect and commit or stash changes first:\n" +
            workspace.changes.slice(0, 20).join("\n"),
        );
      }
      if (
        state.branch !== undefined &&
        (currentBranch !== state.branch || workspace.head !== state.head)
      )
        throw new Error("Git branch or HEAD changed between rounds. Inspect the workspace.");
      state.branch = currentBranch;
      state.head = workspace.head;

      signal.throwIfAborted();
      if (store.cruiseCancelRequested(state.id)) return stop("cancelled");
      if (Date.now() >= state.deadline) return stop("deadline");
      const round = state.rounds + 1;
      // Cruise metadata is part of the first insert: exiting before any later
      // save still leaves the newest round discoverable by cruise id. Store.create
      // rechecks the cruise cancel flag under the same write transaction.
      const run = store.create(
        cwd,
        workspace,
        options.cruiseTask ?? "Autopilot: evaluate the next improvement",
        options,
        undefined,
        undefined,
        {
          id: state.id,
          journey: { startedAt: Date.now(), events: [] },
          round,
          deadline: state.deadline,
          maxRounds: state.maxRounds,
          completedRounds: state.rounds,
          commits: state.commits,
          failures: state.failures,
          branch: currentBranch,
          limitedPools: state.limitedPools,
          ...(!state.rounds &&
            args.launch?.featureMap && {
              featureMap: { features: args.launch.featureMap, verified: [] },
            }),
          ...(state.skipped && { skipped: state.skipped }),
          ...(isolate &&
            options.config.autopilotWorktreeSetup?.length && { prepareWorktree: true }),
        },
      );
      state.rounds = round;
      announce(run, `Round ${state.rounds} · ${plan} → ${implement} → ${review} · run ${run.id}`);
      await workflow(run, store, adapters, publish, signal);
      const result = settle(run);
      if (result) return result;
    } catch (error) {
      if (error instanceof CruiseCancelRequested) return stop("cancelled");
      if (signal.aborted) return stop("cancelled");
      throw error;
    }
  }
}

function settleRound(
  run: Run,
  state: CruiseState,
  store: Store,
  signal: AbortSignal,
  report: (message: string) => void,
): string | undefined {
  state.limitedPools = run.autopilot?.limitedPools ?? state.limitedPools;
  const progress = featureProgress(run);
  if (progress) {
    state.features = counts(progress);
    report(
      `Features · ${progress.verified}/${progress.total} verified · ${progress.blocked} blocked`,
    );
  }

  if (run.autopilot?.commit) {
    state.head = run.autopilot.commit;
    state.commits++;
    state.failures = 0;
    if (progress && (signal.aborted || store.cruiseCancelRequested(state.id))) return "cancelled";
    return mapEnding(run, store, progress);
  }
  if (store.describe(run.id).locked) return "stop unconfirmed";
  if (signal.aborted || run.status === "cancelled") return "cancelled";
  if (Date.now() >= state.deadline && waitingForFirstPlan(run, store.attempts(run.id)))
    return "deadline";
  if (canResumeStage(run, store)) {
    if (store.cruiseCancelRequested(state.id)) return "cancelled";
    return "reconnect";
  }
  if (run.autopilot?.needsInput && run.status === "blocked") {
    report("Decision needed: " + run.message);
    return "needs input";
  }
  if (isNoWorkSuccess(run) || isEmptyPlan(run)) {
    state.failures = 0;
    if (store.cruiseCancelRequested(state.id)) return "cancelled";
    return idleEnding(run, store, progress);
  }
  state.failures++;
  report("Round " + state.rounds + " failed: " + (run.message ?? run.status));
  // Even a timeout with a clean Git status may have left ignored dependencies half-installed.
  if (run.autopilot?.prepareWorktree) return "worktree setup failed";
  if (canMoveOn(run, store, true)) {
    if (store.cruiseCancelRequested(state.id)) return "cancelled";
    if (state.failures >= maxConsecutiveFailures) return failureLimitReason;
    if (state.maxRounds !== undefined && state.rounds >= state.maxRounds)
      return run.phase === "done" && run.status === "blocked" ? "review blocked" : "maxRounds";
    if (Date.now() >= state.deadline) return "deadline";
    const ending = mapEnding(run, store, progress);
    if (ending) return ending;
    state.failedRound = run;
    return undefined;
  }
  if (run.failureKind && !["unknown", "unavailable", "timeout"].includes(run.failureKind))
    return run.failureKind;
  const changed = run.checkpoint.fingerprint !== run.initial.fingerprint;
  if (changed) report("Uncommitted changes preserved. Inspect the workspace before restarting.");
  if (run.failureKind === "timeout" && (changed || run.phase === "review")) return "timeout";
  if (
    (run.phase === "review" || run.review !== undefined) &&
    (reviewVerdict(run.review) !== "PASS" || !hasFeatureEvidence(run))
  )
    return "review blocked";
  if (changed) return "workspace changed";
  if (run.autopilot?.featureId || (run.autopilot?.featureMap && run.phase === "done"))
    return "feature map blocked";
  // A priority is delivered once to this snapshot. Never discard it by
  // opening an unrelated round when its planner could not select a task.
  if (run.autopilot?.taskNoteId && run.phase === "plan") return "priority unresolved";
  if (state.failures >= maxConsecutiveFailures) return failureLimitReason;
  return undefined;
}
