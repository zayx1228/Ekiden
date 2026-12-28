#!/usr/bin/env node
import { cliText, configureCliLanguage } from "./cli-language.js";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { Command, Option } from "commander";
import { z } from "zod";

import { agentTurn, createAgentTurn } from "./agent.js";
import { primaryChoice } from "./adapters/types.js";
import {
  parseDuration,
  requireAutopilotRoles,
  resumeAutopilot,
  runAutopilot,
} from "./autopilot.js";
import { BRAND } from "./brand.js";
import { registerHistory } from "./cli-history.js";
import { adaptersFor, registerSetup } from "./cli-setup.js";
import {
  cruiseExitCode,
  recoverCruises,
  serveCruise,
  serveDesktopCruise,
  superviseCruise,
  watchSupervisor,
} from "./cruise-supervisor.js";
import { difficultySchema, optionsSchema, readProject, taskTypeSchema } from "./config.js";
import { requireInstalled, reviewerChoice } from "./routing.js";
import { createAdapters, stateDirectory, withCruiseAccounts } from "./runtime.js";
import { accountProject, restoreAccounts } from "./local-accounts.js";
import { clean, Store, type Run } from "./store.js";
import { openDashboard } from "./tui.js";
import { workflow } from "./workflow.js";
import { snapshot, workspaceLocation } from "./workspace.js";

/** The bin parses argv only when it is the entry point; a test import
 * drives the exported `program` with its own argv. */
const invokedDirectly =
  !!process.argv[1] &&
  existsSync(process.argv[1]) &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));

if (invokedDirectly) configureCliLanguage(process.argv.slice(2));

const manifest = z
  .object({ version: z.string(), description: z.string() })
  .parse(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")));
export const program = new Command();

function statePath() {
  return stateDirectory(program.opts<{ stateDir?: string }>().stateDir);
}

async function withStore<T>(action: (store: Store) => Promise<T> | T): Promise<T> {
  const store = new Store(statePath());
  try {
    return await action(store);
  } finally {
    store.close();
  }
}

function loadProject(cwd: string, config?: string) {
  return withStore((store) => accountProject(store, readProject(cwd, createAdapters, config)));
}

async function interruptible<T>(action: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const stop = () => {
    if (!controller.signal.aborted) console.error(cliText("\nStopping the active operation..."));
    controller.abort(new Error(cliText("Cancelled by user")));
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    return await action(controller.signal);
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

function render(event: { event: string; message: string }): void {
  if (event.event === "output" || event.event === "test-output")
    process.stdout.write(event.message);
  else console.log("\n[" + event.event + "] " + event.message);
}

function report(run: Run): void {
  if (run.subtasks?.length) {
    console.log(cliText("\nSubtasks"));
    for (const task of run.subtasks) {
      const verification = task.verification ? " · " + cliText(task.verification) : "";
      console.log(
        "- " + task.id + " [" + cliText(task.status) + verification + "] " + task.objective,
      );
    }
  }
  if (run.implementation) console.log(cliText("\nImplementation\n") + run.implementation);
  if (run.tests)
    console.log(cliText("\nVerification ") + cliText(run.verification) + "\n" + run.tests);
  if (run.review) console.log(cliText("\nReview\n") + run.review);
  console.log(
    cliText("\nRun ") +
      run.id +
      " · " +
      cliText(run.status) +
      " · " +
      (run.tokenSum ? cliText("reported tokens ") + run.tokenSum : cliText("no tokens reported")),
  );
  if (run.status === "cancelled") process.exitCode = 130;
  else if (run.status === "unverified") process.exitCode = 2;
  else if (run.status !== "succeeded") process.exitCode = 1;
}

program
  .name(BRAND.id)
  .description(cliText(manifest.description))
  .configureHelp({ styleTitle: (title) => cliText(title) })
  .helpOption("-h, --help", cliText("Show help"))
  .helpCommand("help [command]", cliText("Show help for a command"))
  .version(manifest.version, "-V, --version", cliText("Show version"))
  .addOption(
    new Option("--lang <language>", cliText("Interface language (en, zh-CN or system)")).choices([
      "en",
      "zh-CN",
      "system",
    ]),
  )
  .option("--state-dir <path>", cliText("Override the local SQLite and logs directory"));

registerSetup(program, interruptible);

program
  .command("run")
  .description(cliText("Send a message to the coding agent, with optional cross-agent delegation"))
  .argument("<task>", cliText("Message to the agent"))
  .option("--cwd <path>", cliText("Project location"), process.cwd())
  .option("--config <path>", cliText("Read explicit project configuration JSON"))
  .option("--mode <mode>", cliText("agent, auto, workflow or direct"), "agent")
  .option("--difficulty <difficulty>", cliText("simple, normal or complex (inferred in chat)"))
  .option("--task-type <type>", taskTypeSchema.options.join(", "))
  .option("--review <when>", cliText("auto, always or never"), "auto")
  .option("--agent <agent>", cliText("auto (default) or a registered agent id (doctor lists them)"))
  .option("--reviewer <id>", cliText("Reviewer for this run only (doctor lists registered ids)"))
  .option("--solo", cliText("No workers or fallback in chat"))
  .option("--continue <id>", cliText("Continue the latest turn in a conversation"))
  .option(
    "--fork <id>",
    cliText("Start a new chat through a completed reply, excluding later turns"),
  )
  .action(
    (
      request: string,
      opts: {
        cwd: string;
        config?: string;
        mode: string;
        difficulty?: string;
        solo?: boolean;
        taskType?: string;
        review: string;
        agent?: string;
        reviewer?: string;
        continue?: string;
        fork?: string;
      },
    ) =>
      interruptible(async (signal) => {
        if (!request.trim()) throw new Error(cliText("Task is empty"));
        if (opts.fork !== undefined && opts.continue !== undefined)
          throw new Error(cliText("Choose either --fork or --continue"));
        if (opts.fork !== undefined && opts.mode !== "agent")
          throw new Error(cliText("--fork is available in agent mode"));
        const cwd = resolve(opts.cwd);
        const { config, adapters } = await loadProject(cwd, opts.config);
        if (opts.mode === "agent" && opts.reviewer !== undefined)
          throw new Error(cliText("--reviewer is available with --mode auto, workflow or direct"));
        const reviewer = reviewerChoice(adapters, opts.reviewer);
        const primary = opts.agent === undefined ? undefined : primaryChoice.parse(opts.agent);
        if (primary && primary !== "auto") requireInstalled(adapters, primary);
        if (opts.mode === "agent") {
          const workspace = await workspaceLocation(
            cwd,
            AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
          );
          await withStore(async (store) => {
            const run = createAgentTurn(
              adapters,
              store,
              workspace,
              request,
              config,
              primary,
              opts.fork !== undefined
                ? { fork: z.uuid().parse(opts.fork) }
                : z.uuid().optional().parse(opts.continue),
              opts.solo ? "solo" : undefined,
              {
                ...(opts.taskType !== undefined && {
                  taskType: taskTypeSchema.parse(opts.taskType),
                }),
                ...(opts.difficulty !== undefined && {
                  difficulty: difficultySchema.parse(opts.difficulty),
                }),
              },
            );
            console.log(cliText("Run ") + run.id);
            report(await agentTurn(run, store, adapters, render, signal));
          });
          return;
        }
        if (opts.continue) throw new Error(cliText("--continue is available in agent mode"));
        if (opts.solo) throw new Error(cliText("--solo is available in agent mode"));
        const options = optionsSchema.parse({
          config,
          mode: opts.mode,
          difficulty: opts.difficulty,
          taskType: opts.taskType,
          review: opts.review,
          agent: primary === "auto" ? undefined : primary,
          ...(reviewer !== undefined && { reviewer }),
        });
        await withStore(async (store) => {
          const workspace = await snapshot(
            cwd,
            AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
          );
          const run = store.create(cwd, workspace, request, options);
          console.log(cliText("Run ") + run.id);
          report(await workflow(run, store, adapters, render, signal));
        });
      }),
  );

program
  .command("autopilot")
  .description(
    cliText(
      "Plan and implement changes in a clean Git project, with agent-directed checks, review and local commits",
    ),
  )
  .option("--cwd <path>", cliText("Project location"), process.cwd())
  .requiredOption("--for <duration>", cliText("Time to start new rounds, e.g. 5h, 24h, 90m or 60s"))
  .option("--max-rounds <n>", cliText("Stop after this many rounds"))
  .option("--config <path>", cliText("Read explicit project configuration JSON"))
  .option("--reviewer <id>", cliText("Reviewer for this cruise only (doctor lists registered ids)"))
  .option(
    "--standby-reviewer <id>",
    cliText("Standby reviewer if the review stops on quota or rate limiting"),
  )
  .option(
    "--collaborate",
    cliText("Coordinate live during implementation (extra agent calls, approvals in desktop)"),
  )
  .option(
    "--mad-run",
    cliText(
      "Retry transient failures, restore lost sessions, relay to role candidates and repair failed checks",
    ),
  )
  .action(
    (opts: {
      cwd: string;
      for: string;
      maxRounds?: string;
      config?: string;
      reviewer?: string;
      standbyReviewer?: string;
      madRun?: boolean;
      collaborate?: boolean;
    }) =>
      interruptible(async (signal) => {
        const duration = parseDuration(opts.for);
        if (opts.maxRounds !== undefined && !/^\d+$/.test(opts.maxRounds)) {
          throw new Error(cliText("--max-rounds must be a positive integer"));
        }
        const maxRounds = opts.maxRounds === undefined ? undefined : Number(opts.maxRounds);
        const cwd = resolve(opts.cwd);
        const { config, adapters: base } = await loadProject(cwd, opts.config);
        const adapters = withCruiseAccounts(base, config);
        const reviewer = reviewerChoice(adapters, opts.reviewer);
        const standbyReviewer = reviewerChoice(adapters, opts.standbyReviewer);
        const start = {
          cwd,
          config,
          maxRounds,
          reviewer,
          standbyReviewer,
          madRun: opts.madRun,
          collaboration: opts.collaborate,
        };
        if (invokedDirectly) {
          const directory = statePath();
          process.exitCode = await superviseCruise(
            fileURLToPath(import.meta.url),
            {
              directory,
              id: randomUUID(),
              start: { ...start, deadline: Date.now() + duration },
            },
            signal,
          );
          return;
        }
        const result = await withStore((store) =>
          runAutopilot({ ...start, adapters, store, duration, publish: render, signal }),
        );
        process.exitCode = cruiseExitCode(result);
      }),
  );

program
  .command("tui")
  .description(cliText("Watch workspace tasks, active models and remaining Agent quota"))
  .option("--cwd <path>", cliText("Workspace location"), process.cwd())
  .option("--once", cliText("Print one snapshot and exit"))
  .option("--no-quota", cliText("Skip all Agent quota probes and quota refresh timers"))
  .action((opts: { cwd: string; once?: boolean; quota?: boolean }) =>
    interruptible((signal) => {
      const noQuota = opts.quota === false;
      return withStore((store) =>
        openDashboard(
          resolve(opts.cwd),
          store,
          noQuota ? {} : adaptersFor(opts.cwd),
          !!opts.once,
          signal,
          { noQuota },
        ),
      );
    }),
  );

registerHistory(program, statePath);

program
  .command("recovery")
  .description(cliText("Resume abandoned supervised cruises, or manage Windows sign-in recovery"))
  .argument("<action>", "run | install | status | uninstall")
  .action(async (action: string) => {
    const directory = statePath();
    const entry = fileURLToPath(import.meta.url);
    if (action === "run") {
      process.exitCode = await interruptible((signal) => recoverCruises(entry, directory, signal));
      return;
    }
    if (action !== "install" && action !== "status" && action !== "uninstall")
      throw new Error(cliText("Expected recovery run, install, status or uninstall"));
    const { manageLoginRecovery } = await import("./cruise-login.js");
    console.log(manageLoginRecovery(action, entry, directory));
  });

program
  .command("cancel")
  .description(cliText("Request graceful cancellation of an active run or autopilot cruise"))
  .argument("<id>", cliText("Run ID, or a cruise ID / any round ID of the cruise"))
  .action((id: string) =>
    withStore((store) => {
      store.requestCancel(id);
      console.log(cliText("Cancellation requested for ") + id);
    }),
  );

program
  .command("resume")
  .description(
    cliText("Continue a run (or the rest of an autopilot cruise) from its latest checkpoint"),
  )
  .argument("<id>", cliText("Run ID"))
  .option(
    "--acknowledge-unknown",
    cliText("Confirm you inspected side effects and stopped leftover processes"),
  )
  .action((id: string, opts: { acknowledgeUnknown?: boolean }) =>
    interruptible((signal) =>
      withStore(async (store) => {
        const previous = store.get(id);
        if (previous.options.mode === "agent") {
          if (!opts.acknowledgeUnknown)
            throw new Error(cliText("Continue with run --continue ") + id);
          store.acknowledgeAgentStop(id);
          console.log(cliText("Stop acknowledged. Continue with run --continue ") + id);
          return;
        }
        const adapters = restoreAccounts(
          store,
          createAdapters(previous.options.config, { cruise: !!previous.autopilot }),
          previous.options.config,
        );
        if (previous.autopilot?.id) {
          if (invokedDirectly) {
            const cruiseId = previous.autopilot.id;
            const latest = store.latestCruiseRun(cruiseId);
            if (!latest) throw new Error(cliText("Cruise checkpoint not found"));
            process.exitCode = await superviseCruise(
              fileURLToPath(import.meta.url),
              {
                directory: store.directory,
                id: cruiseId,
                manual: {
                  runId: latest.id,
                  cancelVersion: latest.cancelVersion ?? 0,
                  acknowledge: Boolean(opts.acknowledgeUnknown),
                },
              },
              signal,
            );
            return;
          }
          const result = await resumeAutopilot({
            run: previous,
            adapters,
            store,
            publish: render,
            signal,
            acknowledge: Boolean(opts.acknowledgeUnknown),
          });
          process.exitCode = cruiseExitCode(result);
          return;
        }
        if (previous.options.agent) requireInstalled(adapters, previous.options.agent);
        if (previous.options.reviewer) requireInstalled(adapters, previous.options.reviewer);
        if (previous.autopilot) requireAutopilotRoles(adapters, previous.options);
        const workspace = await snapshot(
          previous.cwd,
          AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
        );
        const run = store.resume(id, workspace, Boolean(opts.acknowledgeUnknown));
        report(await workflow(run, store, adapters, render, signal));
      }),
    ),
  );

if (invokedDirectly && process.argv[2] === "--cruise-watch" && process.send) {
  const [directory, id, token] = z
    .tuple([z.string().min(1), z.string().min(1), z.uuid()])
    .parse(process.argv.slice(3));
  await watchSupervisor(fileURLToPath(import.meta.url), directory, id, token);
} else if (invokedDirectly && process.send && process.argv[2] === "--cruise-desktop") {
  serveDesktopCruise(fileURLToPath(import.meta.url));
} else if (invokedDirectly && process.send && process.argv[2] === "--cruise-worker") {
  serveCruise(render);
} else if (invokedDirectly) {
  try {
    // invokedDirectly verified argv[1] is this script. ELECTRON_RUN_AS_NODE
    // still exposes versions.electron, which otherwise makes Commander skip only argv[0].
    await program.parseAsync(process.argv, { from: "node" });
  } catch (error) {
    console.error(clean((error as Error).message));
    process.exitCode = 1;
  }
}
