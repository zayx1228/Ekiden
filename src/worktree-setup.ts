import { realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, win32 } from "node:path";
import { setTimeout as wait } from "node:timers/promises";

import { AgentFailure } from "./adapters/types.js";
import { checkHandoff } from "./workflow-checkout.js";
import type { WorkflowExecution } from "./execution.js";
import { ProcessStopped, runCommand } from "./process.js";
import { clean } from "./run-logs.js";
import type { Attempt, RunView } from "./run.js";
import type { Store } from "./store.js";
import { verifyWorktree } from "./worktree.js";

const backoff = [1000, 3000];
const temporary =
  /\b(?:EBUSY|EAGAIN|ETIMEDOUT|ECONNRESET|EAI_AGAIN|ERR_SOCKET_TIMEOUT|ERR_PNPM_FETCH_50[234])\b/;
const setupReason = "prepare isolated worktree";

/** Setup shares the command runner's persisted phase, but verifies no change. */
export function isWorktreeSetup(attempt: Attempt): boolean {
  return attempt.phase === "test" && !attempt.agent && attempt.reason === setupReason;
}

/** A worker may die between persisting a stopped setup attempt and notifying
 * its supervisor. Only the durable, matching checkpoint permits a retry. */
function setupRetryCheckpoint(
  run: RunView,
  attempts: readonly Attempt[],
  now: number,
): number | undefined {
  const round = run.autopilot;
  const step = round?.setup;
  if (
    !run.options?.madRun ||
    !round?.id ||
    !round.prepareWorktree ||
    !run.initial?.worktree ||
    !run.checkpoint?.fingerprint ||
    !Number.isSafeInteger(round.deadline) ||
    run.phase !== "plan" ||
    run.locked ||
    run.cancelRequested ||
    run.checkpoint.fingerprint !== run.initial.fingerprint ||
    !step ||
    !Number.isSafeInteger(step.next) ||
    step.next < 0 ||
    !run.options.config?.autopilotWorktreeSetup?.[step.next] ||
    !Number.isSafeInteger(step.retries) ||
    step.retries < 1 ||
    step.retries > backoff.length ||
    step.retryAt === undefined ||
    !Number.isSafeInteger(step.retryAt) ||
    !Number.isSafeInteger(step.expires) ||
    Math.max(now, step.retryAt) >= Math.min(round.deadline, step.expires)
  )
    return;
  const last = attempts.at(-1);
  if (
    !attempts.some((attempt) => attempt.state === "uncertain" || attempt.state === "running") &&
    last?.phase === "test" &&
    !last.agent &&
    last.state === "interrupted" &&
    last.failureKind === "configuration"
  )
    return step.retryAt;
}

/** Only a confirmed blocked stop authorizes another dispatch. */
export function canRetrySetup(run: RunView, store: Store) {
  return (
    run.status === "blocked" &&
    run.failureKind === "configuration" &&
    setupRetryCheckpoint(run, store.attempts(run.id), Date.now()) !== undefined
  );
}

/** Status also reports the same wait after resume changes the run to running
 * and clears failureKind. The durable checkpoint fields stay identical. */
export function setupRetryAt(
  run: RunView,
  attempts: readonly Attempt[],
  now: number,
): number | undefined {
  const waiting =
    (run.status === "blocked" && run.failureKind === "configuration") ||
    (run.status === "running" && run.failureKind === undefined);
  return waiting ? setupRetryCheckpoint(run, attempts, now) : undefined;
}

function localPath(path: string) {
  return /^[a-z]:[\\/]/i.test(path) && !/[\0\r\n]/.test(path) && win32.normalize(path) === path;
}

async function canonical(path: string) {
  const actual = await realpath(path).catch(() => undefined);
  return actual?.toLowerCase() === path.toLowerCase();
}

/** A new cruise can start inside a previous cruise's checkout. Follow only
 * registered local links. Never infer the origin from writable pnpm files. */
async function sourceProject(project: string, store: Store, signal: AbortSignal) {
  if (!localPath(project)) return;
  const state = await realpath(store.directory).catch(() => undefined);
  if (!state || !localPath(state)) return;
  const parent = win32.join(state, "worktrees").toLowerCase();
  const seen = new Set<string>();
  while (win32.dirname(project).toLowerCase() === parent) {
    signal.throwIfAborted();
    const key = project.toLowerCase();
    if (seen.has(key) || seen.size >= 16) return;
    seen.add(key);
    const record = store.recordedWorktree(key);
    if (!record || record.root.toLowerCase() !== key || !localPath(record.project)) return;
    try {
      await verifyWorktree(record.project, record, project, signal);
    } catch (error) {
      if (error instanceof ProcessStopped || signal.aborted) throw error;
      return;
    }
    project = record.project;
  }
  return project;
}

/** pnpm chooses a different default store per Windows drive. Resolve the
 * source project's store only for a declared install, without changing
 * package manager flags, the user's settings, or subsequent commands. */
export async function setupEnvironment(
  command: string[],
  execution: Pick<WorkflowExecution, "run" | "control" | "store">,
  platform: NodeJS.Platform = process.platform,
) {
  const { run, control } = execution;
  if (platform !== "win32") return;
  const [tool, action] = command;
  if (
    !tool ||
    !/^pnpm(?:\.cmd|\.exe)?$/i.test(tool) ||
    !["install", "i"].includes(action ?? "") ||
    command.some((arg) => /^--(?:config\.)?store-dir(?:=|$)/i.test(arg)) ||
    Object.keys(process.env).some((key) => /^(?:pnpm|npm)_config_store_dir$/i.test(key))
  )
    return;

  const folder = win32.relative(run.root, run.cwd);
  if (folder === ".." || folder.startsWith(".." + win32.sep) || win32.isAbsolute(folder)) return;
  const project = await sourceProject(
    run.initial.worktree!.project,
    execution.store,
    control.signal,
  );
  if (
    !project ||
    win32.parse(project).root.toLowerCase() === win32.parse(run.cwd).root.toLowerCase()
  )
    return;
  const source = win32.join(project, folder);
  // A subdirectory in the original checkout can be a junction, even if the
  // same relative path is a regular directory in the new checkout.
  if (!(await canonical(source))) return;
  control.signal.throwIfAborted();
  const result = await runCommand([tool, "store", "path", "--offline"], source, control.signal);
  if (result.code === null)
    throw new AgentFailure("interrupted", "Store lookup did not confirm exit", false);
  if (result.code !== 0) return;
  const directory = result.stdout.toString().trim();
  // The command prints the versioned store. The setting names its parent.
  if (
    /^[\\/]{2}/.test(directory) ||
    !isAbsolute(directory) ||
    /[\r\n\0]/.test(directory) ||
    !/^v\d+$/.test(win32.basename(directory)) ||
    !(await stat(directory).catch(() => undefined))?.isDirectory()
  )
    return;
  control.log("worktree-setup", "Reusing the project's pnpm store across drives.");
  const store = dirname(directory);
  return { ...process.env, pnpm_config_store_dir: store, npm_config_store_dir: store };
}

export async function prepareWorktree(
  execution: WorkflowExecution,
  platform: NodeJS.Platform = process.platform,
) {
  const { run, control, begin, settle } = execution;
  const { signal, beforeStart, log } = control;
  const round = run.autopilot;
  const commands = run.options.config.autopilotWorktreeSetup;
  if (
    !round?.prepareWorktree ||
    run.phase !== "plan" ||
    !run.initial.worktree ||
    !commands?.length ||
    run.initial.fingerprint !== run.checkpoint.fingerprint
  )
    throw new AgentFailure("permission", "Invalid isolation setup checkpoint");
  const step = (round.setup ??= { next: 0, retries: 0, expires: control.expiresAt() });
  if (!Number.isSafeInteger(step.next) || !commands[step.next])
    throw new AgentFailure("permission", "Invalid setup command index");
  if (step.retryAt !== undefined) {
    await wait(Math.max(0, step.retryAt - Date.now()), undefined, { signal });
    delete step.retryAt;
  }
  while (step.next < commands.length) {
    beforeStart();
    await checkHandoff(run, signal);
    if (Date.now() >= round.deadline)
      throw new AgentFailure("interrupted", "Cruise deadline reached before setup");
    const command = commands[step.next]!;
    begin(undefined, setupReason, undefined, undefined, "test");
    const env = step.useDefaultStore
      ? undefined
      : await setupEnvironment(command, execution, platform);
    beforeStart();
    if (Date.now() >= Math.min(step.expires, round.deadline))
      throw new AgentFailure("interrupted", "Setup window ended during cache lookup", true);
    log("worktree-setup", JSON.stringify(command));
    let tail = "";
    let cacheMiss = false;
    const result = await runCommand(
      command,
      run.cwd,
      signal,
      (chunk) => {
        const output = tail + chunk;
        if (env && /\bERR_PNPM_NO_OFFLINE_(?:TARBALL|META)\b/.test(output)) cacheMiss = true;
        tail = output.slice(-2400);
      },
      undefined,
      env,
    );
    if (result.code === null)
      throw new AgentFailure(
        "interrupted",
        "Worktree setup terminated without an exit code",
        false,
      );
    await checkHandoff(run, signal);
    if (result.code !== 0) {
      const delay = backoff[step.retries];
      if (
        run.options.madRun &&
        delay !== undefined &&
        (cacheMiss || temporary.test(tail)) &&
        Date.now() + delay < Math.min(step.expires, round.deadline)
      ) {
        if (cacheMiss) {
          step.useDefaultStore = true;
          log("worktree-setup", "Inherited cache incomplete. Retrying with the default store.");
        }
        step.retries++;
        step.retryAt = Date.now() + delay;
        log(
          "worktree-setup",
          "Transient failure. Retrying step " + (step.next + 1) + " in " + delay / 1000 + "s.",
        );
      } else {
        // A later manual resume may have replenished the original store.
        delete step.useDefaultStore;
      }
      throw new AgentFailure(
        "configuration",
        "Worktree setup failed: " + clean(tail).slice(-1200),
        true,
      );
    }
    delete step.useDefaultStore;
    step.next++;
    step.retries = 0;
    if (step.next === commands.length) {
      delete round.prepareWorktree;
      delete round.setup;
    }
    // Advance the cursor and settle this step in one SQLite transaction.
    settle("succeeded");
  }
}
