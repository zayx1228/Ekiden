import { rawState, workspace } from "./helpers/cruise-history.js";
import { testRepository } from "./helpers/cruise-repository.js";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { AgentStatus } from "../src/adapters/types.js";
import { canReconnect, scheduleReconnect } from "../src/autopilot-reconnect.js";
import { program } from "../src/cli.js";
import { t } from "../src/i18n.js";
import { configSchema, optionsSchema } from "../src/config.js";
import * as runtime from "../src/runtime.js";
import { Store, type AutopilotRunSeed, type Run, type RunView } from "../src/store.js";
import { registered } from "./helpers/agents.js";

vi.setConfig({ testTimeout: 40_000 });

const base = realpathSync(tmpdir());
const cleanups: (() => void)[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const now = Date.UTC(2027, 0, 2, 3, 4, 5);
const deadline = Date.UTC(2027, 0, 3, 3, 4, 5);

function options(madRun = true) {
  return optionsSchema.parse({
    config: configSchema.parse({}),
    mode: "workflow",
    review: "always",
    ...(madRun && { madRun: true }),
  });
}

function seed(cruiseId: string, round = 1): AutopilotRunSeed {
  return {
    id: cruiseId,
    round,
    deadline,
    maxRounds: 5,
    completedRounds: round - 1,
    commits: round - 1,
    failures: 0,
    branch: "refs/heads/main",
    limitedPools: [],
  };
}

type Reconnect = NonNullable<AutopilotRunSeed["reconnect"]>;
type ReconnectOverrides = Partial<Reconnect>;

function reconnect(overrides: ReconnectOverrides = {}): Reconnect {
  return {
    phase: "implement",
    failures: ["opencode"],
    rebuilt: [],
    sweeps: 0,
    expires: now + 120_000,
    readyAt: now + 2_000,
    ...overrides,
  };
}

function state() {
  const root = mkdtempSync(join(base, "ekiden-status-reconnect-"));
  const directory = join(root, "state");
  const store = new Store(directory);
  cleanups.push(() => {
    store.close();
    if (dirname(root) === base && basename(root).startsWith("ekiden-status-reconnect-"))
      rmSync(root, { recursive: true, force: true });
  });
  return { root, directory, store };
}

interface BlockOptions {
  cruiseId?: string;
  phase?: Run["phase"];
  status?: Run["status"];
  failureKind?: Run["failureKind"] | null;
  message?: string | null;
  activeAgent?: string | null;
  attempt?: boolean;
  cancel?: boolean;
  release?: boolean;
  madRun?: boolean;
}

function block(
  f: { root: string; store: Store },
  reconnectState: Reconnect | null | undefined,
  overrides: BlockOptions = {},
) {
  const madRun = overrides.madRun ?? true;
  const run = f.store.create(
    f.root,
    workspace(f.root),
    madRun ? "Autopilot: evaluate the next improvement" : "Plain task",
    options(madRun),
    undefined,
    undefined,
    madRun ? seed(overrides.cruiseId ?? "cruise-reconnect", 1) : undefined,
  );
  run.phase = overrides.phase ?? "implement";
  const attempt =
    overrides.attempt === false
      ? undefined
      : f.store.begin(run, "opencode", "configured implement");
  if (attempt) {
    attempt.state = "interrupted";
    attempt.reason = "transport: ECONNRESET";
  }
  run.status = overrides.status ?? "blocked";
  const failureKind = overrides.failureKind === undefined ? "transport" : overrides.failureKind;
  if (failureKind === null) delete run.failureKind;
  else run.failureKind = failureKind;
  const message =
    overrides.message === undefined ? "OpenCode session.execution.failed" : overrides.message;
  if (message === null) delete run.message;
  else run.message = message;
  const activeAgent = overrides.activeAgent === undefined ? "opencode" : overrides.activeAgent;
  if (activeAgent === null) delete run.activeAgent;
  else run.activeAgent = activeAgent;
  if (run.autopilot && reconnectState !== undefined) {
    if (reconnectState === null) delete run.autopilot.reconnect;
    else run.autopilot.reconnect = reconnectState;
  }
  if (attempt) f.store.checkpoint(run, attempt);
  else f.store.save(run);
  if (overrides.cancel) f.store.requestCancel(run.id);
  if (overrides.release !== false) f.store.release(run);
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

describe("read-only run status", () => {
  it("does not initialize an absent state directory for lists or lookups", async () => {
    const directory = join(state().root, "未初始化");
    expect(await status(directory)).toBe("No runs.");
    expect(await status(directory, "--json")).toBe("[]");
    await expect(status(directory, "missing")).rejects.toThrow("Run not found: missing");
    expect(existsSync(directory)).toBe(false);
  });

  it.each([false, true])(
    "reads a pre-migration database with attempts=%s without upgrading it",
    async (attempts) => {
      const f = state();
      const run = block(f, null, { attempt: false });
      const directory = join(f.root, "legacy");
      mkdirSync(directory);
      const file = join(directory, "runs.sqlite");
      const db = new DatabaseSync(file);
      try {
        db.exec("CREATE TABLE runs (id TEXT PRIMARY KEY, root TEXT, owner INTEGER, data TEXT)");
        db.prepare("INSERT INTO runs VALUES (?,?,NULL,?)").run(
          run.id,
          run.root,
          JSON.stringify(run),
        );
        if (attempts) {
          db.exec("ALTER TABLE runs ADD COLUMN cancel_requested INTEGER DEFAULT 1");
          db.exec(
            "CREATE TABLE attempts (id TEXT PRIMARY KEY, run_id TEXT, state TEXT, data TEXT)",
          );
          db.prepare("INSERT INTO attempts VALUES ('pending',?,'running',?)").run(
            run.id,
            JSON.stringify({ id: "pending", phase: "implement", state: "running" }),
          );
        }
      } finally {
        db.close();
      }
      const before = readFileSync(file);
      expect(JSON.parse(await status(directory, "--json"))).toMatchObject([
        { id: run.id, status: "blocked" },
      ]);
      const result = JSON.parse(await status(directory, run.id, "--json"));
      expect(result.run.id).toBe(run.id);
      expect(result.attempts).toHaveLength(attempts ? 1 : 0);
      if (attempts)
        expect(result.run).toMatchObject({ locked: true, cancelRequested: true, cancelVersion: 1 });
      else expect(result.run.locked).toBeUndefined();
      expect(readFileSync(file).equals(before)).toBe(true);
      expect(existsSync(join(directory, "logs"))).toBe(false);
    },
  );
});

describe("status reconnect summary", () => {
  it("shows a pending retry summary without changing JSON fields or leaking payloads", async () => {
    const f = state();
    vi.spyOn(Date, "now").mockReturnValue(now);
    const run = block(
      f,
      reconnect({
        failures: ["opencode", "opencode"],
        rebuilt: [],
        sweeps: 1,
        readyAt: now + 5_000,
      }),
      {
        message: "OpenCode \u001b[31mECONNRESET\u001b[0m Bearer secret-token-123",
      },
    );
    const beforeRun = f.store.describe(run.id);
    const beforeAttempts = f.store.attempts(run.id);

    const human = await status(f.directory, run.id);
    expect(human).toContain("Reconnect:");
    expect(human).toContain("phase implement");
    expect(human).toContain("candidate opencode");
    expect(human).toContain("reason transport:");
    expect(human).toContain("ECONNRESET");
    expect(human).toContain("retries 2");
    expect(human).toContain("sweeps 1");
    expect(human).toContain("next probe " + new Date(now + 5_000).toISOString());
    expect(human).not.toContain("secret-token-123");
    expect(human).not.toContain("\u001b[31m");
    expect(human).not.toContain("Stop reason:");
    expect(human).not.toContain("start a new cruise");

    const raw = await status(f.directory, run.id, "--json");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    expect(Object.keys(parsed).sort()).toEqual(["attempts", "run"]);
    expect(parsed.run).toEqual(beforeRun);
    expect(parsed.attempts).toEqual(beforeAttempts);
    expect(raw).not.toContain("Reconnect:");
  });

  it("applies the same deadline and credited wait as the desktop", async () => {
    const f = state();
    const clock = vi.spyOn(Date, "now").mockReturnValue(deadline - 1_000);
    const plan = reconnect({ phase: "plan", readyAt: deadline, expires: deadline + 1_000 });
    const idle = block(f, plan, { phase: "plan", attempt: false });
    const started = block(f, plan, { phase: "plan", cruiseId: "started" });
    expect(await status(f.directory, idle.id)).not.toContain("Reconnect:");
    expect(await status(f.directory, started.id)).toContain("Reconnect:");

    clock.mockReturnValue(now);
    const waiting = block(f, reconnect({ readyAt: now + 15_000, expires: now + 1_000 }), {
      cruiseId: "waiting",
    });
    clock.mockReturnValue(now + 3_000);
    expect(await status(f.directory, waiting.id)).toContain("Reconnect:");
    clock.mockReturnValue(now + 15_000);
    expect(await status(f.directory, waiting.id)).not.toContain("Reconnect:");
  });

  it("hides a pending reconnect summary once the retry checkpoint expires", async () => {
    const f = state();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const run = block(f, reconnect({ readyAt: now + 5_000, expires: now + 60_000 }));

    expect(await status(f.directory, run.id)).toContain("Reconnect:");
    clock.mockReturnValue(now + 60_000);
    const expired = await status(f.directory, run.id);
    expect(expired).not.toContain("Reconnect:");
    expect(expired).toContain("Message:");
    clock.mockReturnValue(now + 60_001);
    expect(await status(f.directory, run.id)).not.toContain("Reconnect:");
  });

  it("never authorizes a second dispatch from a display-only or incomplete checkpoint", () => {
    vi.spyOn(Date, "now").mockReturnValue(now);
    const f = state();
    const run = block(f, reconnect());
    expect(canReconnect(run)).toBe(true);
    expect(canReconnect({ ...run, status: "running" })).toBe(false);
    expect(canReconnect({ ...run, locked: true })).toBe(false);
    expect(canReconnect({ ...run, cancelRequested: true })).toBe(false);
    expect(canReconnect({ ...run, failureKind: "permission" })).toBe(false);
    run.autopilot!.reconnect = { phase: "implement", readyAt: now, expires: deadline } as Reconnect;
    expect(canReconnect(run)).toBe(false);
  });

  it("shows a resumed round while it is still waiting for its next probe", async () => {
    const f = state();
    vi.spyOn(Date, "now").mockReturnValue(now);
    const run = block(
      f,
      reconnect({
        failures: ["opencode", "opencode"],
        readyAt: now + 5_000,
        last: { agent: "opencode", kind: "transport", message: "ECONNRESET" },
      }),
    );
    const resumed = f.store.resume(run.id, workspace(f.root), false);
    expect(resumed.status).toBe("running");
    expect(resumed.failureKind).toBeUndefined();
    expect(resumed.message).toBeUndefined();
    expect(resumed.autopilot?.reconnect?.readyAt).toBe(now + 5_000);

    const human = await status(f.directory, resumed.id);
    expect(human).toContain("State: running · phase implement");
    expect(human).toContain("Reconnect:");
    expect(human).toContain("phase implement");
    expect(human).toContain("candidate opencode");
    expect(human).toContain("reason transport: ECONNRESET");
    expect(human).toContain("retries 2");
    expect(human).toContain("next probe " + new Date(now + 5_000).toISOString());

    delete resumed.autopilot!.reconnect!.readyAt;
    f.store.save(resumed);
    expect(await status(f.directory, resumed.id)).not.toContain("Reconnect:");
    f.store.release(resumed);
  });

  it("keeps a sensitive project account out of the reconnect notice but intact in JSON", async () => {
    const f = state();
    vi.spyOn(Date, "now").mockReturnValue(now);
    const id = "codex-ghp-demo";
    const run = block(f, reconnect({ failures: [id] }), { release: false, activeAgent: id });
    run.options.config.accountPools = { codex: [{ id: "ghp-demo", home: f.root }] };
    f.store.save(run);
    f.store.release(run);
    const human = await status(f.directory, run.id);
    expect(human).toContain("candidate Codex · " + t("已隐藏"));
    expect(human).not.toContain("ghp-demo");
    const json = JSON.parse(await status(f.directory, run.id, "--json"));
    expect(json.run.autopilot.reconnect.failures).toEqual([id]);
  });

  it("reports only the current probe failure after a change of agent", async () => {
    const f = state();
    vi.spyOn(Date, "now").mockReturnValue(now);
    const run = block(f, reconnect(), { release: false });
    scheduleReconnect(run, "codex", false, ["codex"], now + 120_000, "catalog unavailable");
    f.store.save(run);
    f.store.release(run);
    const resumed = f.store.resume(run.id, workspace(f.root), false);
    const summary = async () =>
      (await status(f.directory, run.id)).split("\n").find((line) => line.startsWith("Reconnect:"));
    expect(await summary()).toContain("candidate codex · reason transport: catalog unavailable");
    expect(await summary()).not.toContain("ECONNRESET");
    delete resumed.autopilot!.reconnect!.last;
    f.store.save(resumed);
    expect(await summary()).toContain("candidate codex · reason -");
    f.store.release(resumed);
  });

  it("updates repeated retries, candidate handoff and phase changes from persisted state", async () => {
    const f = state();
    vi.spyOn(Date, "now").mockReturnValue(now);
    const run = block(f, null, { attempt: false, release: false, activeAgent: "opencode" });

    scheduleReconnect(run, "opencode", false, ["opencode", "claude"], now + 120_000);
    f.store.save(run);
    let human = await status(f.directory, run.id);
    expect(human).toContain("candidate opencode");
    expect(human).toContain("retries 1");
    expect(human).toContain("next probe " + new Date(now + 2_000).toISOString());

    scheduleReconnect(run, "opencode", false, ["opencode", "claude"], now + 120_000);
    f.store.save(run);
    human = await status(f.directory, run.id);
    expect(human).toContain("retries 2");
    expect(human).toContain("next probe " + new Date(now + 5_000).toISOString());
    expect(human).not.toContain(new Date(now + 2_000).toISOString());

    scheduleReconnect(run, "opencode", false, ["opencode", "claude"], now + 120_000);
    scheduleReconnect(run, "claude", false, ["opencode", "claude"], now + 120_000);
    f.store.save(run);
    human = await status(f.directory, run.id);
    expect(human).toContain("candidate claude");
    expect(human).toContain("retries 4");
    expect(human).toContain("next probe " + new Date(now + 2_000).toISOString());

    run.phase = "review";
    f.store.save(run);
    human = await status(f.directory, run.id);
    expect(human).not.toContain("Reconnect:");
    expect(human).toContain("State: blocked · phase review");
  });

  it("omits summaries for ordinary, completed, cancelled, cancel-requested and stale rounds", async () => {
    const f = state();
    vi.spyOn(Date, "now").mockReturnValue(now);
    const plain = block(f, undefined, {
      cruiseId: "plain",
      phase: "implement",
      failureKind: "transport",
      madRun: false,
      attempt: false,
    });
    const noRetry = block(f, null, { cruiseId: "cruise-no-retry", attempt: false });
    const completed = block(f, reconnect(), { cruiseId: "cruise-completed", status: "succeeded" });
    const cancelled = block(f, reconnect(), { cruiseId: "cruise-cancelled", status: "cancelled" });
    const cancelRequested = block(f, reconnect(), {
      cruiseId: "cruise-cancel-requested",
      cancel: true,
    });
    const stale = block(f, reconnect({ phase: "implement" }), {
      cruiseId: "cruise-stale",
      phase: "review",
    });
    const legacy = f.store.create(
      f.root,
      workspace(f.root),
      "Autopilot: old round",
      options(),
      undefined,
      undefined,
      {
        round: 1,
        deadline,
        branch: "refs/heads/main",
        limitedPools: [],
      },
    );
    legacy.phase = "implement";
    legacy.status = "blocked";
    legacy.failureKind = "transport";
    legacy.autopilot!.reconnect = reconnect();
    f.store.save(legacy);
    f.store.release(legacy);

    for (const run of [plain, noRetry, completed, cancelled, cancelRequested, stale, legacy]) {
      const human = await status(f.directory, run.id);
      expect(human, run.id).not.toContain("Reconnect:");
      expect(human, run.id).toContain("Run " + run.id);
    }
    const noRetryHuman = await status(f.directory, noRetry.id);
    expect(noRetryHuman).toContain("Autopilot: round 1");
    const plainHuman = await status(f.directory, plain.id);
    expect(plainHuman).not.toContain("Autopilot:");
    const cancelHuman = await status(f.directory, cancelRequested.id);
    expect(cancelHuman).toContain("Cancellation: requested");
  });

  it("renders only recorded fields when a legacy reconnect record is incomplete", async () => {
    const f = state();
    vi.spyOn(Date, "now").mockReturnValue(now);
    const partial = {
      phase: "implement",
      baseline: "initial",
      expires: now + 120_000,
      readyAt: now + 3_000,
    } as unknown as Reconnect;
    const run = block(f, partial, {
      failureKind: null,
      message: null,
      activeAgent: null,
      attempt: false,
    });

    const human = await status(f.directory, run.id);
    expect(human).toContain("Reconnect:");
    expect(human).toContain("phase implement");
    expect(human).toContain("candidate -");
    expect(human).toContain("reason -");
    expect(human).toContain("retries -");
    expect(human).not.toContain("sweeps ");
    expect(human).toContain("next probe " + new Date(now + 3_000).toISOString());
    expect(human).not.toContain("undefined");
    expect(human).not.toContain("NaN");
  });

  it("is read-only for runs, attempts, cancel flags, leases, Git and fake adapters", async () => {
    vi.spyOn(Date, "now").mockReturnValue(now);
    const { root: repo, cwd: root, git } = testRepository({ "note.txt": "unchanged\n" });
    const directory = join(repo, "state");
    const store = new Store(directory);
    cleanups.push(() => {
      store.close();
    });
    const f = { root, directory, store };

    const active = block(f, reconnect({ failures: ["opencode", "opencode"] }), {
      cruiseId: "cruise-readonly",
    });
    const cancelled = block(f, reconnect(), { cruiseId: "cruise-cancelled", cancel: true });
    const raw = new DatabaseSync(join(directory, "runs.sqlite"));
    try {
      raw
        .prepare("INSERT INTO workspace_edits (root, owner) VALUES (?, ?)")
        .run(join(repo, "leased"), process.pid);
    } finally {
      raw.close();
    }

    const adapterStatus: AgentStatus = {
      version: "fixture",
      authenticated: true,
      models: [],
      quota: { status: "ok", windows: [] },
    };
    const probe = vi.fn(async () => adapterStatus);
    const runModel = vi.fn(async () => "should not run");
    const fake = registered({ codex: { probe, run: runModel } });
    const createAdapters = vi.spyOn(runtime, "createAdapters").mockReturnValue(fake);

    const before = rawState(directory);
    const beforeActive: RunView = store.describe(active.id);
    const beforeAttempts = store.attempts(active.id);
    const gitState = () => ({
      head: git("rev-parse", "HEAD"),
      porcelain: git("status", "--porcelain"),
      note: readFileSync(join(root, "note.txt"), "utf8"),
    });
    const beforeGit = gitState();

    const human = await status(directory, active.id);
    expect(human).toContain("Reconnect:");
    const rawJson = await status(directory, active.id, "--json");
    expect(JSON.parse(rawJson)).toEqual({ run: beforeActive, attempts: beforeAttempts });
    const cancelHuman = await status(directory, cancelled.id);
    expect(cancelHuman).not.toContain("Reconnect:");

    expect(createAdapters).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
    expect(runModel).not.toHaveBeenCalled();
    expect(store.describe(active.id)).toEqual(beforeActive);
    expect(store.attempts(active.id)).toEqual(beforeAttempts);
    expect(rawState(directory)).toEqual(before);
    expect(gitState()).toEqual(beforeGit);
  });
});
