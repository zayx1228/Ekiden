import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AgentStatus, Adapters } from "../src/adapters/types.js";
import * as status from "../src/adapters/status.js";
import { program } from "../src/cli.js";
import { configSchema, optionsSchema } from "../src/config.js";
import * as runtime from "../src/runtime.js";
import { Store, type Attempt, type Run, type Workspace } from "../src/store.js";
import * as tui from "../src/tui.js";
import { renderDashboard, type Dashboard } from "../src/tui-view.js";
import * as workspaces from "../src/workspace.js";
import { registered } from "./helpers/agents.js";

const base = realpathSync.native(tmpdir());
const cleanups: (() => void)[] = [];
const previousTerm = process.env.TERM;

beforeEach(() => {
  process.env.TERM = "xterm-256color";
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0)) cleanup();
  if (previousTerm === undefined) delete process.env.TERM;
  else process.env.TERM = previousTerm;
});

const signedIn: AgentStatus = {
  version: "test",
  authenticated: true,
  models: [],
  quota: {
    status: "ok",
    windows: [{ name: "rolling", usedPercent: 22.5, resetsAt: "2099-01-01T00:00:00Z" }],
  },
};

function workspace(root: string): Workspace {
  return {
    root: workspaces.workspaceKey(root),
    fingerprint: "initial",
    head: "a".repeat(40),
    changes: [],
  };
}

function fixture() {
  const root = mkdtempSync(join(base, "ekiden-tui-"));
  const project = join(root, "project");
  const directory = join(root, "state");
  mkdirSync(project, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: project,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  git("init", "--quiet", "--initial-branch=task-branch");
  const store = new Store(directory);
  cleanups.push(() => {
    store.close();
    if (dirname(root) === base && basename(root).startsWith("ekiden-tui-"))
      rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return { root, project, directory, store, git };
}

// These tests change quota state, not branches. Resolve the real checkout once
// so each simulated timer tick does not spawn another pair of Git processes.
// The --no-quota integration test below exercises live branch changes.
async function quotaFixture() {
  const f = fixture();
  const location = await workspaces.workspaceLocation(f.project, AbortSignal.timeout(5000));
  vi.spyOn(workspaces, "workspaceLocation").mockResolvedValue(location);
  return f;
}

function addRun(
  f: ReturnType<typeof fixture>,
  request: string,
  model = "opencode-go/example",
): Run {
  const options = optionsSchema.parse({
    config: configSchema.parse({}),
    mode: "workflow",
    review: "always",
  });
  const run = f.store.create(f.project, workspace(f.project), request, options);
  const attempt: Attempt = {
    id: "try-" + run.id,
    phase: "implement",
    agent: "opencode",
    model,
    state: "succeeded",
  };
  f.store.saveAttempt(run.id, attempt);
  run.phase = "implement";
  run.status = "succeeded";
  f.store.save(run);
  f.store.release(run);
  return run;
}

function fakeAdapters(result: AgentStatus = signedIn) {
  const probe = vi.fn(async () => result);
  const run = vi.fn(async () => {
    throw new Error("dashboard must not start a model turn");
  });
  const adapters: Adapters = registered({ opencode: { probe, run } });
  return { adapters, probe, run };
}

class FakeInput extends EventEmitter {
  isTTY = true;
  isRaw = false;
  readableFlowing: boolean | null = null;
  readonly rawModes: boolean[] = [];

  setRawMode(mode: boolean) {
    this.isRaw = mode;
    this.rawModes.push(mode);
    return this;
  }

  resume() {
    this.readableFlowing = true;
    return this;
  }

  pause() {
    this.readableFlowing = false;
    return this;
  }

  press(name: string) {
    this.emit("keypress", name, { name, ctrl: false, meta: false, shift: false, sequence: name });
  }
}

class FakeOutput extends EventEmitter {
  isTTY = true;
  columns = 112;
  rows = 26;
  readonly writes: string[] = [];

  write(chunk: string | Uint8Array): boolean {
    this.writes.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }

  get text(): string {
    return this.writes.join("");
  }

  get lastWrite(): string {
    return this.writes.at(-1) ?? "";
  }
}

function terminal() {
  const input = new FakeInput();
  const output = new FakeOutput();
  return {
    input,
    output,
    options: {
      stdin: input as unknown as typeof process.stdin,
      stdout: output as unknown as typeof process.stdout,
    },
  };
}

async function waitFor(condition: () => boolean, label: string) {
  const deadline = Date.now() + 10_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for " + label);
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 5));
  }
}

async function cli(directory: string, args: string[]): Promise<string> {
  const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  try {
    await program.parseAsync(["node", "cli.js", "--state-dir", directory, ...args]);
    return write.mock.calls
      .map(([chunk]) => (typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8")))
      .join("");
  } finally {
    write.mockRestore();
  }
}

describe("CLI tui --no-quota", () => {
  it("opens the interactive dashboard with quota probes disabled", async () => {
    const f = fixture();
    const open = vi.spyOn(tui, "openDashboard").mockResolvedValue(undefined);
    const createAdapters = vi.spyOn(runtime, "createAdapters").mockImplementation(() => {
      throw new Error("tui --no-quota must not initialize agents");
    });

    await program.parseAsync([
      "node",
      "cli.js",
      "--state-dir",
      f.directory,
      "tui",
      "--cwd",
      f.project,
      "--no-quota",
    ]);

    expect(open).toHaveBeenCalledTimes(1);
    expect(open.mock.calls[0]?.[0]).toBe(resolve(f.project));
    expect(open.mock.calls[0]?.[2]).toEqual({});
    expect(open.mock.calls[0]?.[3]).toBe(false);
    expect(open.mock.calls[0]?.[5]).toEqual({ noQuota: true });
    expect(createAdapters).not.toHaveBeenCalled();
  });

  it("prints a colorless one-shot snapshot without adapters or probes", async () => {
    const f = fixture();
    addRun(f, "Offline task");
    const createAdapters = vi.spyOn(runtime, "createAdapters").mockImplementation(() => {
      throw new Error("tui --no-quota must not initialize agents");
    });
    const probeAgents = vi.spyOn(status, "probeAgents").mockImplementation(async () => {
      throw new Error("tui --no-quota must not probe agents");
    });

    const output = await cli(f.directory, ["tui", "--cwd", f.project, "--once", "--no-quota"]);

    expect(output).toContain("Offline task");
    expect(output).toContain("task-branch");
    expect(output).toContain("SUCCEEDED  /  implement");
    expect(output).toContain("opencode-go/example");
    expect(output).toContain("QUOTA CHECKS DISABLED");
    expect(output).toContain("Quota checks disabled (--no-quota)");
    expect(output).toContain("Run in a terminal for live updates");
    expect(output).not.toContain("\x1b");
    expect(output).not.toMatch(/Unavailable|Quota unknown|exhausted|Probe failed|Checking/);
    expect(createAdapters).not.toHaveBeenCalled();
    expect(probeAgents).not.toHaveBeenCalled();
  });

  it("keeps the default CLI adapter initialization and quota probe", async () => {
    const f = fixture();
    addRun(f, "Default task");
    const fake = fakeAdapters();
    const createAdapters = vi.spyOn(runtime, "createAdapters").mockReturnValue(fake.adapters);

    const output = await cli(f.directory, ["tui", "--cwd", f.project, "--once"]);

    expect(createAdapters).toHaveBeenCalledTimes(1);
    expect(fake.probe).toHaveBeenCalledTimes(1);
    expect(fake.run).not.toHaveBeenCalled();
    expect(output).toContain("Default task");
    expect(output).toContain("REMAINING QUOTA");
    expect(output).toContain("OpenCode / Go");
    expect(output).toContain("77.5%");
    expect(output).not.toContain("QUOTA CHECKS DISABLED");
  });
});

describe("tui dashboard without quota", () => {
  it("never shows probe failures or unknown quota when quota is disabled", () => {
    const dashboard: Dashboard = {
      workspace: { cwd: "/project", root: "/project", branch: "main" },
      runs: [],
      agents: {},
      probes: {
        opencode: { error: "Probe failed" },
        zcode: {
          version: "test",
          authenticated: true,
          models: [],
          quota: { status: "exhausted", windows: [] },
        },
      },
      quotaDisabled: true,
    };
    const frame = renderDashboard(
      dashboard,
      { width: 112, height: 26, color: false, interactive: false },
      Date.parse("2026-12-10T06:00:00Z"),
    ).join("\n");

    expect(frame).toContain("QUOTA CHECKS DISABLED");
    expect(frame).toContain("Quota checks disabled (--no-quota)");
    expect(frame).not.toContain("Probe failed");
    expect(frame).not.toContain("Unavailable");
    expect(frame).not.toContain("Quota unknown");
    expect(frame).not.toContain("exhausted");
  });
});

describe("tui dashboard refresh", () => {
  it("pauses and resumes default refreshes while keeping manual refresh, selection, active and quit", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const f = await quotaFixture();
    addRun(f, "First task");
    const fake = fakeAdapters();
    const recent = vi.spyOn(f.store, "recent");
    const { input, output, options } = terminal();
    const done = tui.openDashboard(
      f.project,
      f.store,
      fake.adapters,
      false,
      new AbortController().signal,
      options,
    );
    let closed = false;
    try {
      await waitFor(
        () => output.text.includes("77.5%") && input.listenerCount("keypress") > 0,
        "default quota snapshot",
      );
      await waitFor(() => !output.lastWrite.includes("refreshing…"), "initial probe finish");
      expect(fake.probe).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(2);
      expect(output.text).toContain("P Pause");
      expect(output.text).not.toContain("PAUSED");
      expect(fake.run).not.toHaveBeenCalled();

      addRun(f, "Timer task");
      await vi.advanceTimersByTimeAsync(1000);
      await waitFor(() => output.text.includes("Timer task"), "timer refresh before pause");

      input.press("p");
      await waitFor(
        () => output.lastWrite.includes("PAUSED") && output.lastWrite.includes("P Resume"),
        "paused footer",
      );
      expect(vi.getTimerCount()).toBe(0);

      const recentCalls = recent.mock.calls.length;
      addRun(f, "Paused task");
      await vi.advanceTimersByTimeAsync(5000);
      expect(fake.probe).toHaveBeenCalledTimes(1);
      expect(recent.mock.calls.length).toBe(recentCalls);
      expect(output.text).not.toContain("Paused task");

      addRun(f, "Manual task");
      input.press("r");
      await waitFor(
        () => fake.probe.mock.calls.length === 2 && output.text.includes("Manual task"),
        "manual refresh while paused",
      );
      await waitFor(() => !output.lastWrite.includes("refreshing…"), "manual refresh finish");
      expect(vi.getTimerCount()).toBe(0);
      expect(output.lastWrite).toContain("PAUSED");

      input.press("down");
      await waitFor(
        () => output.lastWrite.includes("› succeeded  Paused task"),
        "selection while paused",
      );
      input.press("a");
      await waitFor(
        () => output.lastWrite.includes("› succeeded  Manual task"),
        "active task shortcut while paused",
      );
      expect(fake.probe).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);

      input.press("P");
      await waitFor(
        () =>
          fake.probe.mock.calls.length === 3 &&
          !output.lastWrite.includes("PAUSED") &&
          !output.lastWrite.includes("refreshing…"),
        "resume immediate refresh",
      );
      expect(vi.getTimerCount()).toBe(2);

      input.press("p");
      await waitFor(() => output.lastWrite.includes("PAUSED"), "second pause");
      expect(vi.getTimerCount()).toBe(0);
      input.press("p");
      await waitFor(
        () =>
          fake.probe.mock.calls.length === 4 &&
          !output.lastWrite.includes("PAUSED") &&
          !output.lastWrite.includes("refreshing…"),
        "second resume",
      );
      expect(vi.getTimerCount()).toBe(2);

      await vi.advanceTimersByTimeAsync(59_999);
      expect(fake.probe).toHaveBeenCalledTimes(4);
      await vi.advanceTimersByTimeAsync(1);
      await waitFor(() => fake.probe.mock.calls.length === 5, "restored quota cadence");
      await waitFor(() => !output.lastWrite.includes("refreshing…"), "restored refresh finish");
      input.press("r");
      await waitFor(() => fake.probe.mock.calls.length === 6, "manual refresh after resume");
      await waitFor(() => !output.lastWrite.includes("refreshing…"), "manual refresh finish");
      expect(vi.getTimerCount()).toBe(2);
      expect(fake.run).not.toHaveBeenCalled();

      input.press("q");
      await done;
      closed = true;
      expect(vi.getTimerCount()).toBe(0);
      const writes = output.writes.length;
      const probes = fake.probe.mock.calls.length;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(output.writes.length).toBe(writes);
      expect(fake.probe).toHaveBeenCalledTimes(probes);
    } finally {
      if (!closed) {
        input.press("q");
        await done;
      }
    }
  });

  it("does not overlap quota probes across repeated toggles and restores single timers", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const f = await quotaFixture();
    addRun(f, "Probe task");
    const fake = fakeAdapters();
    const { input, output, options } = terminal();
    const done = tui.openDashboard(
      f.project,
      f.store,
      fake.adapters,
      false,
      new AbortController().signal,
      options,
    );
    let closed = false;
    let release: (() => void) | undefined;
    try {
      await waitFor(
        () => output.text.includes("77.5%") && input.listenerCount("keypress") > 0,
        "initial probe",
      );
      await waitFor(() => !output.lastWrite.includes("refreshing…"), "initial probe finish");
      expect(fake.probe).toHaveBeenCalledTimes(1);

      const gate = new Promise<void>((resolveGate) => {
        release = resolveGate;
      });
      fake.probe.mockImplementationOnce(async () => {
        await gate;
        return signedIn;
      });

      input.press("p");
      await waitFor(() => output.lastWrite.includes("PAUSED"), "pause before probe");
      expect(vi.getTimerCount()).toBe(0);
      input.press("p");
      await waitFor(() => fake.probe.mock.calls.length === 2, "resume slow probe");
      expect(vi.getTimerCount()).toBe(2);

      input.press("p");
      await waitFor(() => output.lastWrite.includes("PAUSED"), "pause during probe");
      expect(vi.getTimerCount()).toBe(0);
      input.press("P");
      await waitFor(() => !output.lastWrite.includes("PAUSED"), "resume during probe");
      expect(fake.probe).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(2);

      await vi.advanceTimersByTimeAsync(60_000);
      expect(fake.probe).toHaveBeenCalledTimes(2);
      release?.();
      await waitFor(
        () => !output.lastWrite.includes("refreshing…") && output.text.includes("77.5%"),
        "slow probe finish",
      );
      expect(fake.probe).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(2);

      input.press("p");
      await waitFor(() => output.lastWrite.includes("PAUSED"), "pause after slow probe");
      input.press("p");
      await waitFor(
        () => fake.probe.mock.calls.length === 3 && !output.lastWrite.includes("refreshing…"),
        "resume after slow probe",
      );
      expect(vi.getTimerCount()).toBe(2);

      input.press("q");
      await done;
      closed = true;
      expect(vi.getTimerCount()).toBe(0);
      const probes = fake.probe.mock.calls.length;
      await vi.advanceTimersByTimeAsync(120_000);
      expect(fake.probe).toHaveBeenCalledTimes(probes);
    } finally {
      release?.();
      if (!closed) {
        input.press("q");
        await done;
      }
    }
  });

  it("queues a paused manual refresh behind an automatic probe without overlapping", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const f = await quotaFixture();
    const fake = fakeAdapters();
    const { input, output, options } = terminal();
    const gate = Promise.withResolvers<void>();
    fake.probe.mockImplementationOnce(async () => {
      await gate.promise;
      return signedIn;
    });
    const stop = new AbortController();
    const done = tui.openDashboard(f.project, f.store, fake.adapters, false, stop.signal, options);
    try {
      await waitFor(() => fake.probe.mock.calls.length === 1, "initial probe pending");
      input.press("p");
      input.press("r");
      input.press("r");
      expect(fake.probe).toHaveBeenCalledTimes(1);
      gate.resolve();
      await waitFor(() => output.lastWrite.includes("77.5%"), "queued manual snapshot");
      expect(fake.probe).toHaveBeenCalledTimes(2);
      expect(output.lastWrite).toContain("PAUSED");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      stop.abort();
      gate.resolve();
      await done;
    }
  });

  it("keeps the displayed snapshot stable when an in-flight auto probe finishes while paused", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const f = await quotaFixture();
    addRun(f, "Snapshot task");
    const fake = fakeAdapters();
    const recent = vi.spyOn(f.store, "recent");
    const { input, output, options } = terminal();
    const done = tui.openDashboard(
      f.project,
      f.store,
      fake.adapters,
      false,
      new AbortController().signal,
      options,
    );
    let closed = false;
    let release: (() => void) | undefined;
    try {
      await waitFor(
        () => output.text.includes("77.5%") && input.listenerCount("keypress") > 0,
        "initial snapshot",
      );
      await waitFor(() => !output.lastWrite.includes("refreshing…"), "initial snapshot finish");
      expect(fake.probe).toHaveBeenCalledTimes(1);

      const updated: AgentStatus = {
        ...signedIn,
        quota: {
          status: "ok",
          windows: [{ name: "rolling", usedPercent: 90, resetsAt: "2099-01-01T00:00:00Z" }],
        },
      };
      const gate = new Promise<void>((resolveGate) => {
        release = resolveGate;
      });
      fake.probe.mockImplementationOnce(async () => {
        await gate;
        return updated;
      });

      input.press("p");
      await waitFor(() => output.lastWrite.includes("PAUSED"), "pause before resume");
      input.press("p");
      await waitFor(() => fake.probe.mock.calls.length === 2, "resume slow probe");
      expect(vi.getTimerCount()).toBe(2);

      input.press("p");
      await waitFor(() => output.lastWrite.includes("PAUSED"), "pause while slow probe in flight");
      expect(vi.getTimerCount()).toBe(0);
      const recentCalls = recent.mock.calls.length;

      release?.();
      await waitFor(() => !output.lastWrite.includes("refreshing…"), "discarded probe finish");
      expect(fake.probe).toHaveBeenCalledTimes(2);
      expect(recent.mock.calls.length).toBe(recentCalls);
      expect(output.text).not.toContain("10%");
      expect(output.lastWrite).toContain("77.5%");
      expect(output.lastWrite).toContain("PAUSED");
      expect(vi.getTimerCount()).toBe(0);

      fake.probe.mockImplementationOnce(async () => updated);
      input.press("r");
      await waitFor(
        () => fake.probe.mock.calls.length === 3 && output.text.includes("10%"),
        "manual refresh applies while paused",
      );
      expect(output.lastWrite).toContain("PAUSED");
      expect(output.lastWrite).toContain("10%");
      expect(vi.getTimerCount()).toBe(0);

      input.press("P");
      await waitFor(
        () =>
          fake.probe.mock.calls.length === 4 &&
          output.lastWrite.includes("77.5%") &&
          !output.lastWrite.includes("PAUSED") &&
          !output.lastWrite.includes("refreshing…"),
        "resume replaces discarded snapshot",
      );
      expect(vi.getTimerCount()).toBe(2);

      input.press("q");
      await done;
      closed = true;
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      release?.();
      if (!closed) {
        input.press("q");
        await done;
      }
    }
  });

  it("pauses and resumes local refresh with --no-quota without probing or initializing adapters", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const f = fixture();
    addRun(f, "First task");
    const fake = fakeAdapters();
    const recent = vi.spyOn(f.store, "recent");
    const { input, output, options } = terminal();
    const done = tui.openDashboard(
      f.project,
      f.store,
      fake.adapters,
      false,
      new AbortController().signal,
      { ...options, noQuota: true },
    );
    let closed = false;
    try {
      await waitFor(
        () => output.text.includes("First task") && input.listenerCount("keypress") > 0,
        "local snapshot",
      );
      expect(vi.getTimerCount()).toBe(1);
      expect(output.text).toContain("task-branch");
      expect(output.text).toContain("QUOTA CHECKS DISABLED");
      expect(output.text).toContain("P Pause");
      expect(output.text).not.toContain("PAUSED");
      expect(fake.probe).not.toHaveBeenCalled();

      addRun(f, "Second task");
      await vi.advanceTimersByTimeAsync(1000);
      await waitFor(() => output.text.includes("Second task"), "local timer before pause");

      input.press("p");
      await waitFor(
        () => output.lastWrite.includes("PAUSED") && output.lastWrite.includes("P Resume"),
        "no-quota paused footer",
      );
      expect(vi.getTimerCount()).toBe(0);
      const recentCalls = recent.mock.calls.length;
      addRun(f, "Paused task");
      await vi.advanceTimersByTimeAsync(5000);
      expect(output.text).not.toContain("Paused task");
      expect(recent.mock.calls.length).toBe(recentCalls);
      expect(fake.probe).not.toHaveBeenCalled();

      f.git("checkout", "-b", "local-branch");
      addRun(f, "Manual task");
      input.press("r");
      await waitFor(
        () => output.lastWrite.includes("Manual task") && output.lastWrite.includes("local-branch"),
        "no-quota manual refresh while paused",
      );
      expect(output.lastWrite).toContain("PAUSED");
      expect(vi.getTimerCount()).toBe(0);

      input.press("down");
      await waitFor(
        () => output.lastWrite.includes("› succeeded  Paused task"),
        "no-quota selection while paused",
      );
      input.press("a");
      await waitFor(
        () => output.lastWrite.includes("› succeeded  Manual task"),
        "no-quota active shortcut while paused",
      );
      expect(fake.probe).not.toHaveBeenCalled();
      expect(fake.run).not.toHaveBeenCalled();

      addRun(f, "Resume task");
      input.press("p");
      await waitFor(
        () => output.text.includes("Resume task") && !output.lastWrite.includes("PAUSED"),
        "immediate local refresh on resume",
      );
      expect(vi.getTimerCount()).toBe(1);
      expect(fake.probe).not.toHaveBeenCalled();

      addRun(f, "After resume timer");
      await vi.advanceTimersByTimeAsync(1000);
      await waitFor(() => output.text.includes("After resume timer"), "timer after resume");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(fake.probe).not.toHaveBeenCalled();
      expect(fake.run).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(1);

      input.press("p");
      await waitFor(() => output.lastWrite.includes("PAUSED"), "repeated pause");
      expect(vi.getTimerCount()).toBe(0);
      input.press("P");
      await waitFor(() => !output.lastWrite.includes("PAUSED"), "repeated resume");
      expect(vi.getTimerCount()).toBe(1);

      input.press("q");
      await done;
      closed = true;
      expect(vi.getTimerCount()).toBe(0);
      const writes = output.writes.length;
      await vi.advanceTimersByTimeAsync(5000);
      expect(output.writes.length).toBe(writes);
      expect(fake.probe).not.toHaveBeenCalled();
    } finally {
      if (!closed) {
        input.press("q");
        await done;
      }
    }
  });
});
