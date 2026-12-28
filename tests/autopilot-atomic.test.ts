import type * as ChildProcess from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { config, plan, signedIn } from "./helpers/cruise-agents.js";
import { cruiseRepository } from "./helpers/cruise-repository.js";
import { compileTestCli } from "./helpers/compile-test-cli.js";

import { CodexAdapter } from "../src/adapters/codex.js";
import type { Adapters } from "../src/adapters/types.js";
import { optionsSchema } from "../src/config.js";
import { DesktopController } from "../src/desktop/controller.js";
import { Store, type AutopilotRunSeed } from "../src/store.js";
import { snapshot } from "../src/workspace.js";
import { checkingAgents, type Unregistered } from "./helpers/agents.js";

const adapters = vi.hoisted(() => ({ current: undefined as Adapters | undefined }));

vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof ChildProcess>();
  return {
    ...original,
    fork: (_entry: string, args: string[], options: object) => {
      const cli = compileTestCli();
      onTestFinished(cli.dispose);
      return original.fork(cli.entry, args, options);
    },
  };
});

vi.mock("../src/runtime.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    createAdapters: () => {
      if (!adapters.current) throw new Error("Missing offline adapters");
      return adapters.current;
    },
  };
});

import { program } from "../src/cli.js";

vi.setConfig({ testTimeout: 40_000 });

afterEach(() => {
  adapters.current = undefined;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function project() {
  const { root, cwd, write, git } = cruiseRepository("Atomic cruise fixture notes.");
  const branch = git("symbolic-ref", "HEAD");

  const directory = join(root, "state");
  let store = new Store(directory);
  let closed = false;
  const close = () => {
    if (closed) return;
    store.close();
    closed = true;
  };
  const reopen = () => {
    close();
    store = new Store(directory);
    closed = false;
    return store;
  };
  onTestFinished(close);

  let plans = 0;
  let workers = 0;
  let reviews = 0;
  const planner: Unregistered = {
    probe: async () => signedIn,
    run: async () => {
      plans++;
      return plan("Atomic improvement " + plans);
    },
  };
  const worker: Unregistered = {
    probe: async () => signedIn,
    run: async () => {
      workers++;
      write("note-" + workers + ".txt", "atomic " + workers + "\n");
      return "Wrote note " + workers;
    },
  };
  const reviewer: Unregistered = {
    probe: async () => signedIn,
    run: async () => {
      reviews++;
      return "PASS\nRead-only review found no blocking issue.";
    },
  };
  return {
    root,
    cwd,
    write,
    directory,
    branch,
    git,
    get store() {
      return store;
    },
    close,
    reopen,
    all: () => checkingAgents({ zcode: planner, opencode: worker, codex: reviewer }),
    counts: () => ({ plans, workers, reviews }),
  };
}

function seed(branch: string, maxRounds = 2): AutopilotRunSeed {
  return {
    id: "cruise-atomic",
    round: 2,
    deadline: Date.now() + 3_600_000,
    maxRounds,
    completedRounds: 1,
    commits: 1,
    failures: 0,
    branch,
    limitedPools: [],
  };
}

function options() {
  return optionsSchema.parse({
    config: config(),
    mode: "workflow",
    review: "always",
  });
}

async function resumeThroughCli(directory: string, id: string) {
  const exit = process.exitCode;
  try {
    await program.parseAsync(["node", "cli.js", "--state-dir", directory, "resume", id]);
  } finally {
    process.exitCode = exit;
  }
}

describe("autopilot cruise metadata in the first insert", () => {
  it("rebuilds the saved Codex account pool on desktop resume without changing the window's adapters", async () => {
    const f = project();
    // The supervisor runs outside this window. Use the native adapter against
    // an offline app-server so account reconstruction happens in the worker.
    vi.stubEnv("EKIDEN_CODEX_BIN", process.execPath);
    vi.stubEnv("CODEX_HOME", f.root);
    f.write(
      "app-server",
      `
      const home = process.env.CODEX_HOME;
      const usedPercent = require("node:path").basename(home) === "state" ? 2 : 100;
      const send = value => console.log(JSON.stringify(value));
      require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
        const { method, id } = JSON.parse(line);
        if (id == null) return;
        const reply = result => send({ id, result });
        if (method === "account/read") return reply({ account: { type: "chatgpt" } });
        if (method === "account/rateLimits/read") return reply({ rateLimits: { primary: { usedPercent } } });
        if (method === "model/list") return reply({ data: [{ model: "mock", isDefault: true }] });
        if (method === "thread/start") return reply({ modelProvider: "openai", model: "mock", thread: { id: "thread" } });
        if (method !== "turn/start") return reply({});
        require("node:fs").appendFileSync(require("node:path").join(home, "reviews"), "1");
        reply({ turn: { id: "review", status: "inProgress" } });
        send({ method: "item/completed", params: { threadId: "thread", turnId: "review", item: { id: "note", type: "agentMessage", text: "PASS\\nOffline review." } } });
        send({ method: "turn/completed", params: { threadId: "thread", turn: { id: "review", status: "completed" } } });
      });
    `,
    );
    f.git("add", "app-server");
    f.git("commit", "-m", "Fixture server");
    const workspace = await snapshot(f.cwd, AbortSignal.timeout(15_000));
    const opts = options();
    const fixture = fileURLToPath(new URL("./fixtures/cruise-acp.mjs", import.meta.url));
    opts.config = config({
      roles: { plan: "planner", implement: "worker", review: "codex" },
      models: {},
      agents: {
        planner: { command: [process.execPath, fixture, "planner"] },
        worker: { command: [process.execPath, fixture, "worker"] },
      },
      accountPools: { codex: [{ id: "work", home: f.directory }] },
    });
    const run = f.store.create(
      f.cwd,
      workspace,
      "Autopilot",
      opts,
      undefined,
      undefined,
      seed(f.branch),
    );
    f.store.release(run);
    f.close();
    const base = { ...f.all(), codex: new CodexAdapter("unused") };
    const review = vi.spyOn(CodexAdapter.prototype, "run");
    const db = new Store(f.directory);
    const ui = new DesktopController(db, base, { root: f.cwd, cwd: f.cwd });
    try {
      await expect(ui.resume(run.id)).rejects.toThrow(/巡航历程|cruise report/);
      await expect(ui.resumeCruise({ runId: run.id, cancelVersion: 0 })).resolves.toBe(
        "cruise-atomic",
      );
      await vi.waitFor(() => expect(db.supervisorActive("cruise-atomic")).toBe(false), {
        timeout: 20_000,
      });
      expect(db.get(run.id).status).toBe("succeeded");
      expect(db.get(run.id).reviewerSwitch?.to).toBe("codex-work");
      expect(readFileSync(join(f.directory, "reviews"), "utf8")).toBe("1");
      expect(review).not.toHaveBeenCalled();
      expect(base).not.toHaveProperty("codex-work");
    } finally {
      await ui.close();
    }
  });

  it("resumes the same cruise after reopening without any save", async () => {
    const f = project();
    const workspace = await snapshot(f.cwd, AbortSignal.timeout(15_000));
    const run = f.store.create(
      f.cwd,
      workspace,
      "Autopilot: evaluate the next improvement",
      options(),
      undefined,
      undefined,
      seed(f.branch, 3),
    );
    const deadline = run.autopilot!.deadline;
    f.close();

    const reopened = f.reopen();
    const latest = reopened.latestCruiseRun("cruise-atomic");
    expect(latest?.id).toBe(run.id);
    expect(latest?.autopilot).toMatchObject({
      id: "cruise-atomic",
      currentRunId: run.id,
      round: 2,
      deadline,
      maxRounds: 3,
      completedRounds: 1,
      commits: 1,
      failures: 0,
      branch: f.branch,
      limitedPools: [],
    });
    expect(reopened.recent()).toHaveLength(1);
    // The crashed process's lease is reclaimed before the unified resume entry runs.
    reopened.release(run);
    f.close();

    adapters.current = f.all();
    await resumeThroughCli(f.directory, run.id);

    const after = f.reopen();
    const finished = after.latestCruiseRun("cruise-atomic");
    expect(finished?.id).not.toBe(run.id);
    expect(finished?.autopilot).toMatchObject({
      id: "cruise-atomic",
      currentRunId: finished?.id,
      round: 3,
      deadline,
      maxRounds: 3,
      completedRounds: 2,
      commits: 2,
    });
    expect(finished?.autopilot?.commit).toEqual(expect.any(String));
    expect(after.recent()).toHaveLength(2);
    expect(f.counts()).toEqual({ plans: 2, workers: 2, reviews: 2 });
    expect(f.git("rev-list", "--count", "HEAD")).toBe("3");
  });

  it("keeps the unconfirmed-stop gate and starts no round after reopening", async () => {
    const f = project();
    const workspace = await snapshot(f.cwd, AbortSignal.timeout(15_000));
    const run = f.store.create(
      f.cwd,
      workspace,
      "Autopilot: evaluate the next improvement",
      options(),
      undefined,
      undefined,
      seed(f.branch, 5),
    );
    f.store.saveAttempt(run.id, {
      id: "uncertain-turn",
      phase: "implement",
      agent: "opencode",
      state: "uncertain",
    });
    f.store.release(run);
    f.close();

    f.reopen();
    f.close();
    adapters.current = f.all();
    await resumeThroughCli(f.directory, run.id);

    const after = f.reopen();
    expect(after.latestCruiseRun("cruise-atomic")?.id).toBe(run.id);
    expect(after.describe(run.id)).toMatchObject({ status: "blocked", locked: true });
    expect(after.recent()).toHaveLength(1);
    expect(after.attempts(run.id)).toMatchObject([
      { id: "uncertain-turn", state: "uncertain", phase: "implement" },
    ]);
    expect(f.counts()).toEqual({ plans: 0, workers: 0, reviews: 0 });
  });
});
