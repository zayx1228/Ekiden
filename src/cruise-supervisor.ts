import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { z } from "zod";
import { restoreAccounts } from "./local-accounts.js";

import { agentId } from "./adapters/types.js";
import {
  canResumeStage,
  resumeAutopilot,
  runAutopilot,
  type AutopilotResult,
} from "./autopilot.js";
import { mountSelection } from "./relay.js";
import { acceptanceText } from "./teams.js";
import { cruiseAnswer } from "./cruise-decision.js";
import { featureMapSchema } from "./cruise-feature-map.js";
import { configSchema, cruiseModels, cruiseTask } from "./config.js";
import type { Publish } from "./execution.js";
import { activeCliLanguage } from "./cli-language.js";
import { createAdapters } from "./runtime.js";
import { clean, Store, type RunView } from "./store.js";

// Only the launch contract crosses IPC. The database, not stdout or an agent
// response, is authoritative for work, checkpoints and cancellation.
const jobSchema = z.strictObject({
  directory: z.string().min(1),
  id: z.string().min(1),
  workerId: z.uuid(),
  start: z
    .strictObject({
      cwd: z.string().min(1),
      deadline: z.number().int(),
      config: configSchema,
      maxRounds: z.number().int().positive().optional(),
      reviewer: agentId.optional(),
      standbyReviewer: agentId.optional(),
      madRun: z.boolean().optional(),
      collaboration: z.boolean().optional(),
      unattended: z.boolean().optional(),
      task: cruiseTask.optional(),
      featureMap: featureMapSchema.optional(),
      requireChecks: z.boolean().optional(),
      worktree: z.boolean().optional(),
      cruiseModels: cruiseModels.optional(),
      mounts: mountSelection.optional(),
      acceptance: acceptanceText.optional(),
      expected: z
        .strictObject({
          root: z.string().min(1),
          branch: z.string().min(1),
          head: z.string().min(1),
        })
        .optional(),
    })
    .optional(),
  manual: z
    .strictObject({
      runId: z.string(),
      cancelVersion: z.number().int().nonnegative(),
      acknowledge: z.boolean(),
      answer: cruiseAnswer.optional(),
    })
    .optional(),
  recovery: z.boolean(),
});

type Job = z.infer<typeof jobSchema>;
const desktopJob = z.union([
  jobSchema.pick({ directory: true, id: true, start: true }).required(),
  jobSchema
    .pick({ directory: true, id: true, manual: true })
    .required()
    .extend({
      manual: jobSchema.shape.manual.unwrap().extend({ acknowledge: z.literal(false) }),
    }),
]);
export type DesktopCruiseJob = z.infer<typeof desktopJob>;
type WorkerResult = number | "isolate" | "reconnect" | "fault";

export function cruiseExitCode(result: AutopilotResult) {
  if (result.stopReason === "cancelled") return 130;
  if (result.pendingTasks) return 1;
  if (result.features && result.features.verified < result.features.total) return 1;
  if (
    result.failures ||
    !["deadline", "maxRounds", "no work", "feature map complete"].includes(result.stopReason)
  )
    return 1;
  return 0;
}

type Render = (entry: Parameters<Publish>[0], current: () => RunView | undefined) => void;

/** Filter the console only, after persistence. A collaborator's streamed
 * prose can arrive one character at a time. Keep actual team messages,
 * routing, checks, warnings and decisions visible in their original order. */
export function cruiseConsole(
  render: Render,
  current: () => RunView | undefined,
  unattended = false,
): Publish {
  let previous: Parameters<Publish>[0] | undefined;
  return (entry) => {
    if (unattended) {
      if (entry.event === "delegate-output") return;
      const progress = entry.event === "progress" || entry.event === "delegate-progress";
      if (progress && previous?.event === entry.event && previous.message === entry.message) return;
      previous = progress ? entry : undefined;
    }
    render(entry, current);
  };
}

async function execute(job: Job, render: Render, signal: AbortSignal) {
  const store = new Store(job.directory, job.workerId);
  try {
    const current = () => store.latestCruiseRun(job.id);
    const onStarted = () => {
      if (process.connected) process.send?.("started", () => {});
    };
    const latest = current();
    const publish = cruiseConsole(
      render,
      current,
      latest ? latest.options.unattended : job.start?.unattended,
    );
    if (!latest) {
      if (!job.start) throw new Error("Cruise checkpoint not found");
      // Even a crash before the first INSERT must not reset the clock.
      const { deadline, ...start } = job.start;
      return await runAutopilot({
        ...start,
        duration: Math.max(0, deadline - Date.now()),
        cruiseId: job.id,
        ...(start.expected && { onStarted }),
        deadline,
        adapters: restoreAccounts(
          store,
          createAdapters(start.config, { cruise: true }),
          start.config,
        ),
        store,
        publish,
        signal,
      });
    }
    const manual = job.manual;
    if (
      !job.recovery &&
      (!manual ||
        latest.id !== manual.runId ||
        (latest.cancelVersion ?? 0) !== manual.cancelVersion)
    )
      throw new Error("Cruise advanced or cancellation changed during resume");
    return await resumeAutopilot({
      run: latest,
      adapters: restoreAccounts(
        store,
        createAdapters(latest.options.config, { cruise: true }),
        latest.options.config,
      ),
      store,
      publish,
      signal,
      automatic: job.recovery,
      ...(manual && { onStarted }),
      ...(manual &&
        !job.recovery && {
          acknowledge: manual.acknowledge,
          expected: manual,
          answer: manual.answer,
        }),
    });
  } finally {
    store.close();
  }
}

/** A worker may request a planned handoff. The new worker independently
 * validates the latest SQLite checkpoint before creating a checkout. */
export function serveCruise(render: Render) {
  // The packaged supervisor uses Electron as Node. Agent processes and
  // project checks must still be able to launch normal Electron applications.
  if (process.versions.electron) delete process.env.ELECTRON_RUN_AS_NODE;
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  process.once("message", async (input) => {
    process.on("message", (message) => {
      if (message === "cancel") stop();
    });
    let code: WorkerResult = "fault";
    try {
      const result = await execute(jobSchema.parse(input), render, controller.signal);
      code =
        result.stopReason === "isolate" || result.stopReason === "reconnect"
          ? result.stopReason
          : cruiseExitCode(result);
    } catch (error) {
      console.error(clean((error as Error).message));
    }
    process.exitCode = typeof code === "number" ? code : code === "fault" ? 1 : 0;
    if (process.connected)
      process.send?.({ finished: code }, () => {
        if (process.connected) process.disconnect?.();
      });
  });
}

function superviseOnce(
  entry: string,
  job: Job,
  signal: AbortSignal,
  record: (pid: number) => void,
): Promise<WorkerResult | undefined> {
  return new Promise((resolve, reject) => {
    const language = activeCliLanguage();
    const child = fork(entry, ["--cruise-worker"], {
      stdio: ["ignore", "inherit", "inherit", "ipc"],
      windowsHide: true,
      ...(language && { env: { ...process.env, EKIDEN_LANGUAGE: language } }),
    });
    let result: WorkerResult | undefined;
    const send = (message: Job | "cancel") => {
      if (child.connected)
        child.send(message, () => {
          /* Exit is the authoritative stop. */
        });
    };
    const cancel = () => send("cancel");
    child.on("message", (message) => {
      if (message === "started" && (job.start?.expected || job.manual) && process.connected)
        process.send?.("started", () => {});
      const reply = z
        .object({
          finished: z.union([
            z.literal(0),
            z.literal(1),
            z.literal(130),
            z.literal("isolate"),
            z.literal("reconnect"),
            z.literal("fault"),
          ]),
        })
        .safeParse(message);
      if (reply.success) result = reply.data.finished;
    });
    child.once("error", reject);
    child.once("exit", (_, reason) => {
      signal.removeEventListener("abort", cancel);
      resolve(signal.aborted || reason === "SIGINT" || reason === "SIGTERM" ? 130 : result);
    });
    signal.addEventListener("abort", cancel, { once: true });
    if (!child.pid) return; // The spawn error handler owns the rejection.
    try {
      record(child.pid);
    } catch (error) {
      child.disconnect();
      reject(error);
      return;
    }
    console.log(`[supervisor] Cruise ${job.id} · worker PID ${child.pid}`);
    send(job);
    if (signal.aborted) cancel();
  });
}

/** A desktop launch travels over private IPC, never the shell or argv.
 * After the first checkpoint the supervisor is independent of the window. */
export function serveDesktopCruise(entry: string) {
  process.once("message", async (input) => {
    try {
      const job = desktopJob.parse(input);
      process.exitCode = await superviseCruise(entry, job, new AbortController().signal);
    } catch {
      process.exitCode = 1;
    } finally {
      if (process.connected) process.disconnect?.();
    }
  });
}

function waitForWatch(watcher: ReturnType<typeof fork>) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => failed(new Error("Cruise watcher did not start")), 15_000);
    const cleanup = () => {
      clearTimeout(timer);
      watcher.off("error", failed);
      watcher.off("exit", exited);
      watcher.off("message", ready);
    };
    const ready = () => {
      cleanup();
      resolve();
    };
    const failed = (error: Error) => {
      cleanup();
      reject(error);
    };
    const exited = () => failed(new Error("Cruise watcher exited during startup"));
    watcher.once("error", failed);
    watcher.once("exit", exited);
    watcher.once("message", ready);
  });
}

export async function superviseCruise(
  entry: string,
  input: Omit<Job, "recovery" | "workerId">,
  signal: AbortSignal,
  previous?: string,
) {
  const store = new Store(input.directory);
  const token = randomUUID();
  let watcher: ReturnType<typeof fork> | undefined;
  const retire = () => store.retireSupervisor(input.id, token);
  try {
    for (;;) {
      if (signal.aborted) return 130;
      const result = store.claimSupervisor(input.id, token, previous);
      if (result === "claimed") break;
      if (result !== "busy") {
        if (result === "stopped")
          console.error("[recovery] No safe live checkpoint for " + input.id);
        return result === "stopped" ? 1 : 0;
      }
      if (!previous) throw new Error("Cruise supervisor or worker is already running");
      // Only the child watchdog can see a brief overlap with its dying parent
      // or an orphaned worker. Do not dispatch while either is alive.
      await delay(1000, undefined, { signal });
    }
    watcher = fork(entry, ["--cruise-watch", input.directory, input.id, token], {
      detached: true,
      windowsHide: true,
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    await waitForWatch(watcher);
    watcher.unref();
    signal.addEventListener("abort", retire, { once: true });
    if (previous) {
      const run = store.latestCruiseRun(input.id);
      if (run)
        store.log(run.id, {
          event: "recovery",
          message: "Supervisor replaced. Checking the original cruise checkpoint.",
        });
    }
    return await superviseWorkers(entry, input, signal, store, token, !!previous);
  } finally {
    signal.removeEventListener("abort", retire);
    try {
      retire();
    } finally {
      store.close();
      if (watcher?.connected) {
        const child = watcher;
        child.send("retired", () => {
          if (child.connected) child.disconnect();
        });
      }
    }
  }
}

/** No polling while the supervisor is healthy. A clean exit retires its
 * token before shutting down IPC. A lost parent leaves it for takeover. */
export async function watchSupervisor(entry: string, directory: string, id: string, token: string) {
  if (process.connected) {
    let retired = false;
    await new Promise<void>((resolve) => {
      process.once("message", (message) => {
        retired = message === "retired";
      });
      process.once("disconnect", resolve);
      process.send?.("ready", () => {});
    });
    if (retired) return;
  }
  if (!existsSync(join(directory, "runs.sqlite"))) return;
  await superviseCruise(entry, { directory, id }, new AbortController().signal, token);
}

/** Login recovery selects only explicitly registered cruises. Never replay
 * an arbitrary blocked run or a previous manual resume command. */
export async function recoverCruises(entry: string, directory: string, signal: AbortSignal) {
  if (!existsSync(join(directory, "runs.sqlite"))) return 0;
  const store = new Store(directory);
  let candidates;
  try {
    candidates = store.orphanedSupervisors();
  } finally {
    store.close();
  }
  const results = await Promise.allSettled(
    candidates.map(({ id, token }) => superviseCruise(entry, { directory, id }, signal, token)),
  );
  for (const result of results) {
    if (result.status === "rejected") console.error(clean(String(result.reason)));
  }
  if (signal.aborted) return 130;
  return results.some((result) => result.status === "rejected" || result.value !== 0) ? 1 : 0;
}

async function superviseWorkers(
  entry: string,
  input: Omit<Job, "recovery" | "workerId">,
  signal: AbortSignal,
  store: Store,
  token: string,
  recovery: boolean,
) {
  let crashes = 0;
  while (!signal.aborted) {
    const workerId = randomUUID();
    const code = await superviseOnce(entry, { ...input, workerId, recovery }, signal, (pid) =>
      store.recordCruiseWorker(input.id, token, pid),
    );
    recovery = true;
    // Even an intentional stop can race a worker crash before its finally.
    store.releaseExitedCruiseWorker(input.id, workerId);
    if (!signal.aborted) store.recordCruiseWorker(input.id, token, null);
    if (code === "reconnect") {
      console.log("[supervisor] Resuming interrupted stage from its retry checkpoint.");
      continue;
    }
    if (code === "isolate") {
      console.log("[supervisor] Task exhausted its repair options. Resuming in isolation.");
      continue;
    }
    if (code === "fault") {
      // An exception after saving a retry can lose the planned IPC handoff.
      // Never promote an ordinary exit code or a stale checkpoint to a retry.
      const latest = store.latestCruiseRun(input.id);
      if (!latest || !canResumeStage(latest, store)) return 1;
    } else if (code !== undefined) return code;
    if (crashes >= 3)
      throw new Error("Cruise worker exited unexpectedly four times. Check its latest checkpoint.");
    const seconds = 2 ** crashes++;
    console.error(`[supervisor] Worker exited unexpectedly. Recovery ${crashes}/3 in ${seconds}s.`);
    try {
      await delay(seconds * 1000, undefined, { signal });
    } catch (error) {
      if (!signal.aborted) throw error;
    }
  }
  return 130;
}
