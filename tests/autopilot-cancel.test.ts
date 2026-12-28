import type * as ChildProcess from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { config, plan, signedIn } from "./helpers/cruise-agents.js";
import { cruiseRepository } from "./helpers/cruise-repository.js";
import { compileTestCli } from "./helpers/compile-test-cli.js";

import { resumeAutopilot, runAutopilot, type AutopilotOptions } from "../src/autopilot.js";
import { program } from "../src/cli.js";
import { optionsSchema } from "../src/config.js";
import { DesktopController } from "../src/desktop/controller.js";
import { declaredAcpAdapters } from "../src/runtime.js";
import { Store, type AutopilotRunSeed } from "../src/store.js";
import { snapshot } from "../src/workspace.js";
import { checkingAgents, type Unregistered } from "./helpers/agents.js";

vi.setConfig({ testTimeout: 40_000 });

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

afterEach(() => {
  vi.restoreAllMocks();
});

function options() {
  return optionsSchema.parse({
    config: config(),
    mode: "workflow",
    review: "always",
  });
}

function seed(branch: string, round: number, maxRounds = 2): AutopilotRunSeed {
  return {
    id: "cruise-cancel",
    round,
    deadline: Date.now() + 3_600_000,
    maxRounds,
    completedRounds: round - 1,
    commits: round - 1,
    failures: 0,
    branch,
    limitedPools: [],
  };
}

function project() {
  const { root, cwd, write, git } = cruiseRepository("Cancel fixture notes.");
  const branch = git("symbolic-ref", "HEAD");

  const directory = join(root, "state");
  let store = new Store(directory);
  const reopen = () => {
    store.close();
    store = new Store(directory);
    return store;
  };
  onTestFinished(() => store.close());

  let plans = 0;
  let workers = 0;
  let reviews = 0;
  const planner: Unregistered = {
    probe: async () => signedIn,
    run: async () => {
      plans++;
      return plan("Cancelled improvement " + plans);
    },
  };
  const worker: Unregistered = {
    probe: async () => signedIn,
    run: async () => {
      workers++;
      write("note-" + workers + ".txt", "cancel " + workers + "\n");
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
  const run = (overrides: Partial<AutopilotOptions> = {}) =>
    runAutopilot({
      cwd,
      store,
      config: config(),
      adapters: checkingAgents({ zcode: planner, opencode: worker, codex: reviewer }),
      duration: 3_600_000,
      maxRounds: 1,
      publish: () => {},
      signal: AbortSignal.timeout(35_000),
      ...overrides,
    });
  return {
    root,
    cwd,
    directory,
    branch,
    git,
    get store() {
      return store;
    },
    reopen,
    all: () => checkingAgents({ zcode: planner, opencode: worker, codex: reviewer }),
    run,
    counts: () => ({ plans, workers, reviews }),
  };
}

describe("autopilot cruise cancellation", () => {
  it.each([false, true])(
    "resumes a cancelled round from desktop unless cancelled again (%s)",
    async (again) => {
      const f = project();
      const fixture = fileURLToPath(new URL("./fixtures/cruise-acp.mjs", import.meta.url));
      const roles = { plan: "planner", implement: "worker", review: "reviewer" };
      const local = config({
        roles,
        models: {},
        agents: Object.fromEntries(
          Object.values(roles).map((id) => [id, { command: [process.execPath, fixture, id] }]),
        ),
      });
      await f.run({
        config: local,
        adapters: declaredAcpAdapters(local.agents),
        publish({ event, message }) {
          if (event === "stage" && message === "plan")
            f.store.requestCancel(f.store.recent()[0]!.id);
        },
      });
      const run = f.store.recent()[0]!;
      expect(run).toMatchObject({ status: "cancelled", cancelVersion: 1 });
      const ui = new DesktopController(new Store(f.directory), f.all(), {
        root: f.cwd,
        cwd: f.cwd,
      });
      try {
        const cruiseId = run.autopilot!.id!;
        await expect(ui.resume(run.id)).rejects.toThrow(/巡航历程|cruise report/);
        const resuming = ui.resumeCruise({ runId: run.id, cancelVersion: run.cancelVersion });
        if (again) {
          f.store.requestCancel(run.id);
          await expect(resuming).rejects.toThrow(/恢复巡航|could not resume/i);
          expect(f.store.describe(run.id)).toMatchObject({
            status: "cancelled",
            cancelRequested: true,
            cancelVersion: 2,
          });
          expect(f.store.attempts(run.id)).toHaveLength(0);
          expect(ui.cruiseHistory({ cruiseId, page: 0 }).current?.resumeVersion).toBe(2);
          expect(f.git("rev-list", "--count", "HEAD")).toBe("1");
        } else {
          await expect(resuming).resolves.toBe(cruiseId);
          expect(f.store.cancelRequested(run.id)).toBe(false);
          await vi.waitFor(() => expect(f.store.supervisorActive(cruiseId)).toBe(false), {
            timeout: 20_000,
          });
          expect(f.store.get(run.id).status).toBe("succeeded");
          expect(f.git("rev-list", "--count", "HEAD")).toBe("2");
        }
      } finally {
        await ui.close();
      }
    },
  );

  it.each(["round", "cruise"] as const)(
    "cancels the active later round through an old %s id",
    async (address) => {
      const f = project();
      const peer = new Store(f.directory);
      try {
        let oldId: string | undefined;
        let cruiseId: string | undefined;
        const result = await f.run({
          maxRounds: 3,
          publish({ event, message }) {
            if (event === "commit") {
              const latest = f.store.recent()[0]!;
              oldId = latest.id;
              cruiseId = latest.autopilot?.id;
            } else if (event === "stage" && message === "plan" && oldId) {
              peer.requestCancel(address === "round" ? oldId : cruiseId!);
            }
          },
        });

        expect(result).toMatchObject({
          rounds: 2,
          commits: 1,
          failures: 0,
          stopReason: "cancelled",
        });
        const latest = f.store.recent()[0]!;
        expect(latest.id).not.toBe(oldId);
        expect(latest).toMatchObject({ status: "cancelled", phase: "plan" });
        expect(f.store.recent()).toHaveLength(2);
        expect(f.counts()).toEqual({ plans: 1, workers: 1, reviews: 1 });
        expect(f.git("rev-list", "--count", "HEAD")).toBe("2");
      } finally {
        peer.close();
      }
    },
  );

  it("keeps a cancel between rounds persisted and opens no new round", async () => {
    const f = project();
    const peer = new Store(f.directory);
    try {
      let roundId: string | undefined;
      let cruiseId: string | undefined;
      const result = await f.run({
        maxRounds: 3,
        publish({ event }) {
          if (event !== "commit") return;
          const latest = f.store.recent()[0]!;
          roundId = latest.id;
          cruiseId = latest.autopilot?.id;
          peer.requestCancel(latest.id);
        },
      });

      expect(result).toMatchObject({ rounds: 1, commits: 1, failures: 0, stopReason: "cancelled" });
      expect(f.store.recent()).toMatchObject([{ id: roundId, status: "succeeded", phase: "done" }]);
      expect(f.counts()).toEqual({ plans: 1, workers: 1, reviews: 1 });
      expect(f.git("rev-list", "--count", "HEAD")).toBe("2");

      const reopened = f.reopen();
      expect(reopened.cruiseCancelRequested(cruiseId!)).toBe(true);
      const latest = reopened.latestCruiseRun(cruiseId!);
      expect(latest?.id).toBe(roundId);
      expect(latest?.cancelRequested).toBe(true);
    } finally {
      peer.close();
    }
  });

  it("does not create a round when cancel lands after the final check", async () => {
    const f = project();
    const peer = new Store(f.directory);
    try {
      let cruiseId: string | undefined;
      let creates = 0;
      const create = f.store.create.bind(f.store);
      const spy = vi.spyOn(f.store, "create").mockImplementation((...args) => {
        creates++;
        // Simulate another process cancelling after the loop's final read and
        // before Store.create takes its write lock.
        if (creates === 2) peer.requestCancel(cruiseId!);
        const run = create(...args);
        cruiseId ??= run.autopilot?.id;
        return run;
      });

      const result = await f.run({ maxRounds: 3 });

      expect(spy).toHaveBeenCalledTimes(2);
      expect(result).toMatchObject({ rounds: 1, commits: 1, failures: 0, stopReason: "cancelled" });
      expect(f.store.recent()).toHaveLength(1);
      expect(f.store.recent()[0]).toMatchObject({ status: "succeeded", phase: "done" });
      expect(f.counts()).toEqual({ plans: 1, workers: 1, reviews: 1 });
      expect(f.git("rev-list", "--count", "HEAD")).toBe("2");

      const reopened = f.reopen();
      expect(reopened.cruiseCancelRequested(cruiseId!)).toBe(true);
    } finally {
      peer.close();
    }
  });

  it("acknowledges a stopped agent without clearing a cruise cancellation", async () => {
    const f = project();
    const work = await snapshot(f.cwd, AbortSignal.timeout(15_000));
    const run = f.store.create(
      f.cwd,
      work,
      "paused",
      options(),
      undefined,
      undefined,
      seed(f.branch, 1),
    );
    f.store.begin(run, "zcode");
    f.store.release(run);
    f.store.requestCancel(run.id);
    f.store.acknowledgeWorkflowStop(run.id, work);
    expect(f.store.describe(run.id)).toMatchObject({
      status: "blocked",
      cancelRequested: true,
      cancelVersion: 1,
    });
    expect(f.store.describe(run.id).locked).toBeUndefined();
  });

  it("preserves a newer request arriving while an active round resumes", async () => {
    const f = project();
    const work = await snapshot(f.cwd, AbortSignal.timeout(15_000));
    const run = f.store.create(
      f.cwd,
      work,
      "resume",
      options(),
      undefined,
      undefined,
      seed(f.branch, 1),
    );
    f.store.release(run);
    f.store.requestCancel(run.id);
    const peer = new Store(f.directory);
    try {
      const resume = f.store.resume.bind(f.store);
      vi.spyOn(f.store, "resume").mockImplementationOnce((...args) => {
        peer.requestCancel(run.id);
        return resume(...args);
      });
      const result = await resumeAutopilot({
        run,
        adapters: f.all(),
        store: f.store,
        publish: () => {},
        signal: AbortSignal.timeout(15_000),
      });
      expect(result.stopReason).toBe("cancelled");
      expect(peer.cancelRequested(run.id)).toBe(true);
      expect(f.counts().plans).toBe(0);
    } finally {
      peer.close();
    }
  });

  it("rejects a stale resume after cancellation, clearing and cancelling the same round again", async () => {
    const f = project();
    const work = await snapshot(f.cwd, AbortSignal.timeout(15_000));
    const run = f.store.create(
      f.cwd,
      work,
      "resume",
      options(),
      undefined,
      undefined,
      seed(f.branch, 1),
    );
    f.store.release(run);
    const id = run.autopilot!.id!;
    f.store.requestCancel(id);
    const old = f.store.describe(run.id).cancelVersion!;
    const peer = new Store(f.directory);
    try {
      peer.clearCruiseCancel(id, run.id, old);
      expect(f.store.cancelRequested(run.id)).toBe(false);
      expect(f.store.describe(run.id).cancelVersion).toBe(old);
      peer.requestCancel(run.id);
      expect(f.store.describe(run.id).cancelVersion).toBeGreaterThan(old);
      expect(() => f.store.clearCruiseCancel(id, run.id, old)).toThrow(/cancelled/);
      expect(() => f.store.resume(run.id, work, false, old)).toThrow(/cancelled/);
      expect(peer.cancelRequested(run.id)).toBe(true);
    } finally {
      peer.close();
    }
  });

  it("never clears a later round's cancellation with an older snapshot", async () => {
    const f = project();
    const work = await snapshot(f.cwd, AbortSignal.timeout(15_000));
    const create = (round: number) =>
      f.store.create(f.cwd, work, "resume", options(), undefined, undefined, seed(f.branch, round));
    const previous = create(1);
    f.store.release(previous);
    const peer = new Store(f.directory);
    try {
      const current = create(2);
      peer.requestCancel(previous.id);
      expect(() => peer.clearCruiseCancel(previous.autopilot!.id!, previous.id, 0)).toThrow(
        /advanced/,
      );
      expect(f.store.cancelRequested(current.id)).toBe(true);
      f.store.release(current);
    } finally {
      peer.close();
    }
  });

  it("continues after an explicit resume of a between-round cancel", async () => {
    const f = project();
    let roundId: string | undefined;
    let cruiseId: string | undefined;
    const first = await f.run({
      maxRounds: 2,
      publish({ event }) {
        if (event !== "commit") return;
        const latest = f.store.recent()[0]!;
        roundId = latest.id;
        cruiseId = latest.autopilot!.id!;
        f.store.requestCancel(latest.id);
      },
    });
    expect(first).toMatchObject({ rounds: 1, commits: 1, stopReason: "cancelled" });

    const store = f.reopen();
    expect(store.cruiseCancelRequested(cruiseId!)).toBe(true);
    const resumed = await resumeAutopilot({
      run: store.get(roundId!),
      adapters: f.all(),
      store,
      publish: () => {},
      signal: AbortSignal.timeout(35_000),
    });

    expect(resumed).toEqual({ rounds: 2, commits: 2, failures: 0, stopReason: "maxRounds" });
    expect(store.cruiseCancelRequested(cruiseId!)).toBe(false);
    expect(store.recent()).toHaveLength(2);
    expect(f.counts()).toEqual({ plans: 2, workers: 2, reviews: 2 });
  });

  it("leaves ordinary run cancellation unchanged", async () => {
    const f = project();
    const workspace = await snapshot(f.cwd, AbortSignal.timeout(15_000));
    const run = f.store.create(
      f.cwd,
      workspace,
      "Ordinary task",
      optionsSchema.parse({ mode: "workflow", review: "never", config: config() }),
    );

    f.store.requestCancel(run.id);
    expect(f.store.cancelRequested(run.id)).toBe(true);
    expect(f.store.describe(run.id).cancelRequested).toBe(true);
    expect(f.store.cruiseCancelRequested(run.id)).toBe(false);

    const store = f.reopen();
    expect(store.cancelRequested(run.id)).toBe(true);
    store.release(run);
    expect(() => store.requestCancel(run.id)).toThrow(/not active/i);
    expect(store.cruiseCancelRequested(run.id)).toBe(false);
  });

  it.each(["round", "cruise"] as const)(
    "lets CLI cancel resolve a later active round through the %s id",
    async (address) => {
      const f = project();
      const workspace = await snapshot(f.cwd, AbortSignal.timeout(15_000));
      const first = f.store.create(
        f.cwd,
        workspace,
        "Autopilot: evaluate the next improvement",
        options(),
        undefined,
        undefined,
        seed(f.branch, 1),
      );
      f.store.release(first);
      const second = f.store.create(
        f.cwd,
        workspace,
        "Autopilot: evaluate the next improvement",
        options(),
        undefined,
        undefined,
        seed(f.branch, 2),
      );
      const cruiseId = second.autopilot!.id!;
      const target = address === "round" ? first.id : cruiseId;

      const output = vi.spyOn(console, "log").mockImplementation(() => {});
      try {
        await program.parseAsync(["node", "cli.js", "--state-dir", f.directory, "cancel", target]);
      } finally {
        output.mockRestore();
      }

      const store = f.reopen();
      expect(store.describe(second.id)).toMatchObject({
        id: second.id,
        cancelRequested: true,
      });
      expect(store.cancelRequested(second.id)).toBe(true);
      expect(store.cruiseCancelRequested(cruiseId)).toBe(true);
      // The old round only supplied the address; the newest round was marked.
      expect(store.cancelRequested(first.id)).toBe(false);
    },
  );
});
