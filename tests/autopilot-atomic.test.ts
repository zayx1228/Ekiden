import { join } from "node:path";

import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { config, plan, signedIn } from "./helpers/cruise-agents.js";
import { cruiseRepository } from "./helpers/cruise-repository.js";

import { CodexAdapter } from "../src/adapters/codex.js";
import type { Adapters } from "../src/adapters/types.js";
import { optionsSchema } from "../src/config.js";
import { DesktopController } from "../src/desktop/controller.js";
import { Store, type AutopilotRunSeed } from "../src/store.js";
import { snapshot } from "../src/workspace.js";
import { checkingAgents, type Unregistered } from "./helpers/agents.js";

const adapters = vi.hoisted(() => ({ current: undefined as Adapters | undefined }));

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
    vi.stubEnv("CODEX_HOME", f.root);
    const workspace = await snapshot(f.cwd, AbortSignal.timeout(15_000));
    const opts = options();
    opts.config.accountPools = { codex: [{ id: "work", home: f.directory }] };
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
    vi.spyOn(CodexAdapter.prototype, "probe")
      .mockResolvedValueOnce({
        ...signedIn,
        quota: { status: "exhausted", windows: [] },
      })
      .mockResolvedValue(signedIn);
    const review = vi
      .spyOn(CodexAdapter.prototype, "run")
      .mockResolvedValue("PASS\nOffline review.");
    const db = new Store(f.directory);
    const ui = new DesktopController(db, base, { root: f.cwd, cwd: f.cwd });
    try {
      await ui.resume(run.id);
      await vi.waitFor(() => expect(db.get(run.id).status).toBe("succeeded"), { timeout: 20_000 });
      expect(db.get(run.id).reviewerSwitch?.to).toBe("codex-work");
      expect(review).toHaveBeenCalledTimes(1);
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
