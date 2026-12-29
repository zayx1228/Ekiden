import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { desktopCruises } from "../src/desktop/cruise-detail.js";
import { cruiseScene } from "../src/desktop/cruise-scene.js";
import { cruiseDeadlineHint } from "../src/desktop/cruise-deadline.js";
import { program } from "../src/cli.js";
import { configureCliLanguage } from "../src/cli-language.js";
import { configSchema, optionsSchema } from "../src/config.js";
import {
  Store,
  type Attempt,
  type AutopilotRunSeed,
  type Run,
  type Workspace,
} from "../src/store.js";
import { canRetrySetup } from "../src/worktree-setup.js";

const base = realpathSync(tmpdir());
const cleanups: (() => void)[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const now = Date.UTC(2027, 0, 2, 3, 4, 5);
const deadline = Date.UTC(2027, 0, 3, 3, 4, 5);

function state() {
  const root = mkdtempSync(join(base, "ekiden-status-setup-retry-"));
  const directory = join(root, "state");
  const store = new Store(directory);
  cleanups.push(() => {
    store.close();
    if (dirname(root) === base && basename(root).startsWith("ekiden-status-setup-retry-"))
      rmSync(root, { recursive: true, force: true });
  });
  return { root, directory, store };
}

function workspace(root: string): Workspace {
  return {
    root,
    fingerprint: "same",
    head: "a".repeat(40),
    changes: [],
    worktree: { project: root, root, branch: "refs/heads/main" },
  };
}

function options() {
  return optionsSchema.parse({
    config: configSchema.parse({
      autopilotWorktreeSetup: [
        ["pnpm", "install"],
        ["pnpm", "test"],
      ],
    }),
    mode: "workflow",
    review: "always",
    madRun: true,
  });
}

function seed(cruiseId: string, until = deadline): AutopilotRunSeed {
  return {
    id: cruiseId,
    round: 1,
    deadline: until,
    maxRounds: 5,
    branch: "refs/heads/main",
    prepareWorktree: true,
  };
}

interface SetupOverrides {
  deadline?: number;
  setup?: NonNullable<Run["autopilot"]>["setup"];
  attemptState?: Attempt["state"];
  cancel?: boolean;
}

function setupRun(
  f: { root: string; store: Store },
  overrides: SetupOverrides = {},
  cruiseId = "cruise-setup",
): Run {
  const run = f.store.create(
    f.root,
    workspace(f.root),
    "Autopilot: evaluate the next improvement",
    options(),
    undefined,
    undefined,
    seed(cruiseId, overrides.deadline),
  );
  run.phase = "plan";
  run.status = "blocked";
  run.failureKind = "configuration";
  run.message = "Worktree setup failed: EBUSY";
  run.autopilot!.setup = overrides.setup ?? {
    next: 0,
    retries: 1,
    expires: deadline,
    retryAt: now + 1000,
  };
  const attempt: Attempt = {
    id: cruiseId + "-attempt",
    phase: "test",
    state: overrides.attemptState ?? "interrupted",
    failureKind: "configuration",
    reason: "prepare isolated worktree",
  };
  f.store.checkpoint(run, attempt);
  if (overrides.cancel) f.store.requestCancel(run.id);
  f.store.release(run);
  return run;
}

async function status(directory: string, ...args: string[]) {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    await program.parseAsync(["node", "cli.js", "--state-dir", directory, "status", ...args]);
    return String(log.mock.calls.at(-1)?.[0]);
  } finally {
    log.mockRestore();
  }
}

function desktop(store: Store) {
  const runs = store.cruiseRuns(1, 0, undefined, { cruiseId: "cruise-setup" });
  const row = desktopCruises(store, Array.from(runs))[0]!;
  return { row, scene: (at: number) => cruiseScene(row, cruiseDeadlineHint(row, at), at) };
}

describe("status worktree setup retry summary", () => {
  it("shows a bounded local setup wait without an agent or diagnostic text", () => {
    const f = state();
    vi.spyOn(Date, "now").mockReturnValue(now);
    const expires = now + 2000;
    const run = setupRun(f, { setup: { next: 0, retries: 1, expires, retryAt: now + 1000 } });
    const { row, scene } = desktop(f.store);
    expect(row.stage?.retry).toEqual({ reason: "setup", readyAt: now + 1000, deadline: expires });
    expect(JSON.stringify(row.stage)).not.toContain("EBUSY");
    expect(scene(now)).toMatchObject({ pace: "rest", time: expect.stringContaining("1") });
    expect(scene(expires).pace).toBe("alert");
    const resumed = f.store.resume(run.id, workspace(f.root), false);
    expect(desktop(f.store).scene(now).pace).toBe("rest");
    delete resumed.autopilot!.setup!.retryAt;
    f.store.save(resumed);
    expect(desktop(f.store).scene(now).pace).toBe("walk");
    f.store.release(resumed);
  });
  it("shows the saved automatic retry time for a valid transient setup failure", async () => {
    const f = state();
    vi.spyOn(Date, "now").mockReturnValue(now);
    const run = setupRun(f);
    expect(canRetrySetup(f.store.describe(run.id), f.store)).toBe(true);

    const human = await status(f.directory, run.id);
    expect(human).toContain("State: blocked · phase plan");
    expect(human).toContain(
      "Setup retry: waiting for automatic retry at " + new Date(now + 1000).toISOString(),
    );
    expect(human).toContain("Message: Worktree setup failed: EBUSY");
    expect(human).not.toContain("Stop reason:");
    expect(human).not.toContain("start a new cruise");

    const raw = await status(f.directory, run.id, "--json");
    expect(raw).not.toContain("Setup retry");
  });

  it("shows the saved retry time while a resumed run waits for setup", async () => {
    const f = state();
    vi.spyOn(Date, "now").mockReturnValue(now);
    const run = setupRun(f);
    const resumed = f.store.resume(run.id, workspace(f.root), false);
    expect(resumed.status).toBe("running");
    expect(resumed.failureKind).toBeUndefined();
    expect(canRetrySetup(resumed, f.store)).toBe(false);

    const human = await status(f.directory, run.id);
    expect(human).toContain("State: running · phase plan");
    expect(human).toContain(
      "Setup retry: waiting for automatic retry at " + new Date(now + 1000).toISOString(),
    );

    delete resumed.autopilot!.setup!.retryAt;
    f.store.save(resumed);
    expect(await status(f.directory, run.id)).not.toContain("Setup retry");
    f.store.release(resumed);
  });

  it("localizes the setup retry summary", async () => {
    const f = state();
    vi.spyOn(Date, "now").mockReturnValue(now);
    const run = setupRun(f);
    try {
      configureCliLanguage(["--lang=zh-CN"]);
      const human = await status(f.directory, run.id);
      expect(human).toContain(
        "隔离初始化重试 · 等待自动重试 · " + new Date(now + 1000).toISOString(),
      );
    } finally {
      configureCliLanguage(["--lang=en"]);
    }
  });

  it("does not show automatic retry for a permanent setup failure", async () => {
    const f = state();
    vi.spyOn(Date, "now").mockReturnValue(now);
    const run = setupRun(f, { setup: { next: 0, retries: 0, expires: deadline } });
    expect(canRetrySetup(f.store.describe(run.id), f.store)).toBe(false);

    const human = await status(f.directory, run.id);
    expect(human).not.toContain("Setup retry");
    expect(human).not.toContain("automatic retry");
    expect(desktop(f.store).scene(now).pace).toBe("alert");
    expect(human).toContain("Message: Worktree setup failed: EBUSY");
  });

  const rejected: [string, SetupOverrides][] = [
    ["the original cruise deadline has passed", { deadline: now }],
    [
      "the setup retry window has expired",
      { setup: { next: 0, retries: 1, expires: now, retryAt: now + 1000 } },
    ],
    ["the user cancelled", { cancel: true }],
    ["the previous setup stop is unconfirmed", { attemptState: "uncertain" }],
  ];

  it.each(rejected)("omits automatic retry when %s", async (_, overrides) => {
    const f = state();
    vi.spyOn(Date, "now").mockReturnValue(now);
    const run = setupRun(f, overrides);
    expect(canRetrySetup(f.store.describe(run.id), f.store)).toBe(false);

    const human = await status(f.directory, run.id);
    expect(human).not.toContain("Setup retry");
    expect(human).not.toContain("automatic retry");
    expect(human).toContain("Run " + run.id);
    expect(desktop(f.store).row.stage?.retry).toBeUndefined();
  });
});
