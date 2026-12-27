import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { registered, type Unregistered } from "./helpers/agents.js";
import { flush, installFakeDocument } from "./helpers/fake-dom.js";
import { configSchema, optionsSchema } from "../src/config.js";
import type {
  CruiseHistoryPage,
  CruisePage,
  DesktopApi,
  DesktopCruise,
} from "../src/desktop/contracts.js";
import { DesktopController } from "../src/desktop/controller.js";
import { mountCruises } from "../src/desktop/cruises.js";
import { CruiseDialogController } from "../src/desktop/cruise-dialog.js";
import { cruiseDeadlineHint } from "../src/desktop/cruise-deadline.js";
import { cruiseScene, formatCruiseRetryWait } from "../src/desktop/cruise-scene.js";
import { Store, type AutopilotRunSeed, type Run, type Workspace } from "../src/store.js";

const base = realpathSync(tmpdir());
const fixtures: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const fixture of fixtures.splice(0))
    if (dirname(fixture) === base && basename(fixture).startsWith("ekiden-reconnect-"))
      rmSync(fixture, { recursive: true, force: true });
});

const now = Date.UTC(2027, 0, 2, 3, 4, 5);
const deadline = now + 3_600_000;

type Reconnect = NonNullable<AutopilotRunSeed["reconnect"]>;

function fixture() {
  const root = mkdtempSync(join(base, "ekiden-reconnect-"));
  fixtures.push(root);
  const store = new Store(join(root, "state"));
  // These snapshots test the live connection, not durability across a crash.
  // Avoid a physical disk flush per synthetic attempt on busy Windows runners.
  (store as unknown as { db: DatabaseSync }).db.exec("PRAGMA synchronous = NORMAL");
  return { root, store };
}

function workspace(root: string): Workspace {
  return { root, fingerprint: "initial", head: "a".repeat(40), changes: [] };
}

function options() {
  return optionsSchema.parse({
    config: configSchema.parse({}),
    mode: "workflow",
    review: "always",
    madRun: true,
  });
}

function seed(cruiseId: string, at = deadline): AutopilotRunSeed {
  return {
    id: cruiseId,
    round: 1,
    deadline: at,
    maxRounds: 5,
    completedRounds: 0,
    commits: 0,
    failures: 0,
    branch: "refs/heads/main",
    limitedPools: [],
  };
}

function reconnectState(overrides: Partial<Reconnect> = {}): Reconnect {
  return {
    phase: "implement",
    failures: ["opencode"],
    rebuilt: [],
    sweeps: 0,
    expires: now + 120_000,
    readyAt: now + 5_000,
    ...overrides,
  };
}

interface CruiseOverrides {
  status?: Run["status"];
  phase?: Run["phase"];
  failureKind?: Run["failureKind"] | null;
  message?: string | null;
  activeAgent?: Run["activeAgent"] | null;
  deadline?: number;
  release?: boolean;
}

function addCruise(
  store: Store,
  root: string,
  cruiseId: string,
  reconnect: Reconnect | null,
  overrides: CruiseOverrides = {},
) {
  const run = store.create(
    root,
    workspace(root),
    "Autopilot: evaluate the next improvement",
    options(),
    undefined,
    undefined,
    seed(cruiseId, overrides.deadline ?? deadline),
  );
  run.phase = overrides.phase ?? "implement";
  run.status = overrides.status ?? "running";
  if (overrides.failureKind === null) delete run.failureKind;
  else run.failureKind = overrides.failureKind ?? "transport";
  if (overrides.message === null) delete run.message;
  else if (overrides.message !== undefined) run.message = overrides.message;
  if (overrides.activeAgent === null) delete run.activeAgent;
  else run.activeAgent = overrides.activeAgent ?? "opencode";
  if (reconnect) run.autopilot!.reconnect = reconnect;
  store.save(run);
  if (overrides.release !== false) store.release(run);
  return run;
}

function adapters(calls: string[]) {
  const worker: Unregistered = {
    probe: async () => {
      calls.push("probe");
      throw new Error("Unexpected probe");
    },
    run: async () => {
      calls.push("run");
      throw new Error("Unexpected model turn");
    },
  };
  return registered({ codex: worker, opencode: worker, zcode: worker });
}

describe("desktop cruise reconnect details", () => {
  it("projects the wait reason, retry time and next agent without raw text", async () => {
    const f = fixture();
    const { store } = f;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const calls: string[] = [];
    const controller = new DesktopController(store, adapters(calls));
    try {
      const root = join(f.root, "project");
      const run = addCruise(
        store,
        root,
        "relay",
        reconnectState({
          last: {
            agent: "opencode",
            kind: "transport",
            message: "Bearer secret-token-123 ECONNRESET",
          },
        }),
        { release: false, message: "raw failure body private prompt" },
      );
      const page = controller.cruises({ page: 0 });
      expect(page.cruises).toHaveLength(1);
      const cruise = page.cruises[0]!;
      expect(cruise.status).toBe("running");
      expect(cruise.stage).toMatchObject({
        phase: "implement",
        waiting: true,
        retry: { reason: "transport", readyAt: now + 5_000, agent: "OpenCode" },
      });
      const current = controller.cruiseHistory({ cruiseId: "relay", page: 0 }).current;
      expect(current?.stage?.retry).toEqual({
        reason: "transport",
        readyAt: now + 5_000,
        agent: "OpenCode",
      });
      const serialized = JSON.stringify({ stage: cruise.stage, current: current?.stage });
      expect(serialized).not.toContain("secret-token");
      expect(serialized).not.toContain("raw failure body");
      expect(serialized).not.toContain("private prompt");
      expect(serialized).not.toContain("opencode");
      expect(serialized).not.toContain(run.id);
      expect(calls).toEqual([]);
    } finally {
      await controller.close();
    }
  });

  it("names session rebuilds and leaves undecided handoffs unknown", async () => {
    const f = fixture();
    const { store } = f;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const controller = new DesktopController(store, adapters([]));
    try {
      addCruise(
        store,
        join(f.root, "rebuild"),
        "rebuild",
        reconnectState({
          failures: [],
          rebuilt: ["opencode"],
          last: { agent: "opencode", kind: "session_missing" },
          readyAt: now,
        }),
        { release: false },
      );
      addCruise(
        store,
        join(f.root, "handoff"),
        "handoff",
        reconnectState({
          failures: ["opencode", "opencode", "opencode"],
          last: { agent: "opencode", kind: "transport" },
          readyAt: now + 15_000,
        }),
        { release: false },
      );
      addCruise(
        store,
        join(f.root, "legacy"),
        "legacy",
        reconnectState({ failures: [], rebuilt: [], readyAt: now + 2_000 }),
        { release: false, failureKind: null },
      );
      const custom = addCruise(
        store,
        join(f.root, "custom"),
        "custom",
        reconnectState({
          failures: ["private-agent"],
          last: { agent: "private-agent", kind: "transport" },
          readyAt: now + 2_000,
        }),
        { release: false },
      );
      custom.options.config.agents["private-agent"] = { command: ["agent"] };
      store.save(custom);
      const listing = controller.cruises({ page: 0 });
      const rows = new Map(listing.cruises.map((cruise) => [cruise.cruiseId, cruise]));
      expect(rows.get("rebuild")?.stage?.retry).toEqual({
        reason: "session_missing",
        readyAt: now,
        agent: "OpenCode",
      });
      expect(rows.get("handoff")?.stage?.retry).toEqual({
        reason: "transport",
        readyAt: now + 15_000,
      });
      expect(rows.get("handoff")?.stage?.waiting).toBe(true);
      expect(rows.get("legacy")?.stage?.retry).toEqual({ readyAt: now + 2_000 });
      expect(rows.get("legacy")?.stage?.waiting).toBe(true);
      expect(rows.get("custom")?.stage?.retry).toEqual({
        reason: "transport",
        readyAt: now + 2_000,
      });
      expect(rows.get("custom")?.stage?.waiting).toBe(true);
      expect(JSON.stringify(rows.get("custom")?.stage)).not.toContain("private-agent");
    } finally {
      await controller.close();
    }
  });

  it("clears waiting on resume dispatch, cancellation or expiry", async () => {
    const f = fixture();
    const { store } = f;
    let clock = now;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    const controller = new DesktopController(store, adapters([]));
    try {
      const root = join(f.root, "project");
      const run = addCruise(
        store,
        root,
        "relay",
        reconnectState({
          failures: ["opencode", "opencode"],
          last: { agent: "opencode", kind: "transport" },
          readyAt: now + 5_000,
          expires: now + 10_000,
        }),
        { status: "blocked" },
      );
      const read = (id: string) =>
        controller.cruises({ page: 0 }).cruises.find((c) => c.cruiseId === id);
      expect(read("relay")?.stage).toMatchObject({
        waiting: true,
        retry: { reason: "transport", readyAt: now + 5_000, agent: "OpenCode" },
      });

      const resumed = store.resume(run.id, workspace(root), false);
      expect(resumed.status).toBe("running");
      expect(read("relay")?.stage).toMatchObject({
        waiting: true,
        retry: { reason: "transport", readyAt: now + 5_000, agent: "OpenCode" },
      });

      clock = now + 10_000;
      expect(read("relay")?.stage?.waiting).toBeUndefined();
      expect(read("relay")?.stage?.retry).toBeUndefined();
      clock = now;
      delete resumed.autopilot!.reconnect!.readyAt;
      store.save(resumed);
      expect(read("relay")?.stage?.waiting).toBeUndefined();
      expect(read("relay")?.stage?.retry).toBeUndefined();

      const cancelRoot = join(f.root, "cancel");
      addCruise(
        store,
        cancelRoot,
        "cancel",
        reconnectState({ last: { agent: "opencode", kind: "transport" } }),
        { status: "blocked", release: false },
      );
      store.requestCancel("cancel");
      expect(read("cancel")?.stage?.waiting).toBeUndefined();
      expect(read("cancel")?.stage?.retry).toBeUndefined();

      addCruise(store, join(f.root, "stale"), "stale", reconnectState({ phase: "implement" }), {
        status: "blocked",
        phase: "review",
      });
      expect(read("stale")?.stage?.waiting).toBeUndefined();
      expect(read("stale")?.stage?.retry).toBeUndefined();
      store.release(resumed);
    } finally {
      await controller.close();
    }
  });

  it("hides a stopped plan wait at the deadline and keeps credited retries visible", async () => {
    const f = fixture();
    const { store } = f;
    let clock = now + 1_200;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    const controller = new DesktopController(store, adapters([]));
    try {
      addCruise(
        store,
        join(f.root, "deadline"),
        "deadline",
        reconnectState({
          phase: "plan",
          last: { agent: "opencode", kind: "transport" },
          readyAt: now + 5_000,
        }),
        { status: "blocked", phase: "plan", deadline: now - 1 },
      );
      const started = addCruise(
        store,
        join(f.root, "started"),
        "started",
        reconnectState({
          phase: "plan",
          last: { agent: "opencode", kind: "transport" },
          readyAt: now + 5_000,
        }),
        { status: "blocked", phase: "plan", deadline: now - 1, release: false },
      );
      const attempt = store.begin(started, "opencode");
      attempt.state = "interrupted";
      store.checkpoint(started, attempt);
      addCruise(
        store,
        join(f.root, "extended"),
        "extended",
        reconnectState({
          expires: now + 1_000,
          readyAt: now + 14_250,
          last: { agent: "opencode", kind: "transport" },
        }),
        { release: false },
      );
      const read = (id: string) =>
        controller.cruises({ page: 0 }).cruises.find((cruise) => cruise.cruiseId === id);
      expect(read("deadline")?.stage?.waiting).toBeUndefined();
      expect(read("deadline")?.stage?.retry).toBeUndefined();
      expect(read("started")?.stage?.waiting).toBe(true);
      expect(read("extended")?.stage?.waiting).toBe(true);
      expect(read("extended")?.stage?.retry?.readyAt).toBe(now + 14_250);
      clock = now + 15_000;
      expect(read("extended")?.stage?.waiting).toBeUndefined();
    } finally {
      await controller.close();
    }
  });

  it("hides first-plan retries at the deadline for blocked and running rounds", async () => {
    const f = fixture();
    const { store } = f;
    let clock = now;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    const controller = new DesktopController(store, adapters([]));
    try {
      const cutoff = now + 1_300;
      const planRetry = (readyAt: number) =>
        reconnectState({
          phase: "plan",
          last: { agent: "opencode", kind: "transport" },
          readyAt,
        });
      addCruise(store, join(f.root, "blocked-plan"), "blocked-plan", planRetry(now + 14_250), {
        status: "blocked",
        phase: "plan",
        deadline: cutoff,
      });
      addCruise(store, join(f.root, "running-plan"), "running-plan", planRetry(now + 14_250), {
        status: "running",
        phase: "plan",
        failureKind: null,
        deadline: cutoff,
        release: false,
      });
      const started = addCruise(
        store,
        join(f.root, "started-plan"),
        "started-plan",
        planRetry(now + 5_000),
        { status: "blocked", phase: "plan", deadline: now - 1, release: false },
      );
      const attempt = store.begin(started, "opencode");
      attempt.state = "interrupted";
      store.checkpoint(started, attempt);
      store.release(started);
      addCruise(
        store,
        join(f.root, "implement"),
        "implement",
        reconnectState({ readyAt: now + 5_000, last: { agent: "opencode", kind: "transport" } }),
        {
          status: "running",
          phase: "implement",
          failureKind: null,
          deadline: now - 1,
          release: false,
        },
      );
      addCruise(
        store,
        join(f.root, "repair"),
        "repair",
        reconnectState({
          phase: "repair",
          readyAt: now + 5_000,
          last: { agent: "opencode", kind: "transport" },
        }),
        { status: "blocked", phase: "repair", deadline: now - 1 },
      );
      addCruise(
        store,
        join(f.root, "review"),
        "review",
        reconnectState({
          phase: "review",
          readyAt: now + 5_000,
          last: { agent: "opencode", kind: "transport" },
        }),
        {
          status: "running",
          phase: "review",
          failureKind: null,
          deadline: now - 1,
          release: false,
        },
      );
      addCruise(store, join(f.root, "planned"), "planned", planRetry(now + 5_000), {
        status: "running",
        phase: "plan",
        failureKind: null,
        deadline: now + 10_000,
        release: false,
      });
      const read = (id: string) =>
        controller.cruises({ page: 0 }).cruises.find((cruise) => cruise.cruiseId === id);
      expect(read("blocked-plan")?.stage?.waiting).toBeUndefined();
      expect(read("blocked-plan")?.stage?.retry).toBeUndefined();
      expect(read("running-plan")?.stage?.waiting).toBeUndefined();
      expect(read("running-plan")?.stage?.retry).toBeUndefined();
      expect(read("started-plan")?.stage?.waiting).toBe(true);
      expect(read("started-plan")?.stage?.retry?.deadline).toBeUndefined();
      expect(read("implement")?.stage?.waiting).toBe(true);
      expect(read("implement")?.stage?.retry?.deadline).toBeUndefined();
      expect(read("repair")?.stage?.waiting).toBe(true);
      expect(read("review")?.stage?.waiting).toBe(true);
      expect(read("planned")?.stage?.waiting).toBe(true);
      expect(read("planned")?.stage?.retry).toMatchObject({
        readyAt: now + 5_000,
        deadline: now + 10_000,
      });
      clock = now + 10_000;
      expect(read("planned")?.stage?.waiting).toBeUndefined();
      expect(read("planned")?.stage?.retry).toBeUndefined();
    } finally {
      await controller.close();
    }
  });
});

describe("cruise waiting scene", () => {
  function record(
    stage: NonNullable<DesktopCruise["stage"]>,
    status: DesktopCruise["status"] = "running",
    cancelRequested = false,
  ): DesktopCruise {
    return {
      cruiseId: "relay",
      runId: "round",
      status,
      cancelRequested,
      commits: 0,
      cwd: "/a",
      deadline: new Date(deadline).toISOString(),
      stage,
    };
  }
  function describeScene(cruise: DesktopCruise, at = now) {
    return cruiseScene(cruise, cruiseDeadlineHint(cruise, at), at);
  }

  it("shows the reason, countdown and next agent, and drops expired countdowns", () => {
    const cruise = record({
      phase: "implement",
      waiting: true,
      retry: { reason: "transport", readyAt: now + 5_000, agent: "Codex" },
    });
    expect(describeScene(cruise)).toEqual({
      pace: "rest",
      title: "在驿站稍等片刻",
      story: "连接中断，将由 Codex 在实施阶段继续。",
      time: "约 5 秒后重试",
    });
    expect(describeScene(cruise, now + 1_500).time).toBe("约 4 秒后重试");
    const due = describeScene(cruise, now + 5_000);
    expect(due.time).toBe("重试时间已到");
    expect(due.time).not.toMatch(/\d/);
    expect(describeScene(cruise, now + 60_000).time).toBe("重试时间已到");
    expect(formatCruiseRetryWait(500)).toBe("约 1 秒后重试");
    expect(formatCruiseRetryWait(60_000)).toBe("约 1 分钟后重试");
    expect(formatCruiseRetryWait(61_000)).toBe("约 1 分 1 秒后重试");
  });

  it("marks missing fields as unknown and explains session rebuilds", () => {
    const missing = describeScene(record({ phase: "review", waiting: true }));
    expect(missing.story).toContain("等待原因尚未确定");
    expect(missing.story).toContain("接手者尚未确定");
    expect(missing.story).toContain("审查");
    expect(missing.time).toBe("重试时间尚未确定");

    const rebuildStage = record({
      phase: "plan",
      waiting: true,
      retry: { reason: "session_missing", readyAt: now, agent: "OpenCode" },
    });
    const rebuild = describeScene(rebuildStage);
    expect(rebuild.story).toContain("原会话无法恢复");
    expect(rebuild.story).toContain("OpenCode");
    expect(rebuild.story).toContain("规划");
    expect(rebuild.time).toBe("重试时间已到");
  });

  it("keeps waiting visible on a parked retry but respects cancellation", () => {
    const waiting = {
      phase: "implement" as const,
      waiting: true,
      retry: { reason: "transport" as const, readyAt: now + 2_000 },
    };
    const parked = record(waiting, "blocked");
    const parkedScene = describeScene(parked);
    expect(parkedScene.pace).toBe("rest");
    expect(parkedScene.time).toBe("约 2 秒后重试");
    expect(describeScene(parked).story).toContain("接手者尚未确定");
    expect(describeScene({ ...parked, cancelRequested: true }).pace).toBe("alert");
    const cancelled = { ...parked, status: "cancelled" as const, cancelRequested: true };
    const stopped = describeScene(cancelled);
    expect(stopped.pace).toBe("rest");
    expect(stopped.time).toBeUndefined();
  });

  it("drops an unstarted first-plan wait at the cruise deadline but keeps later phases", () => {
    const cutoff = now + 1_300;
    const retry = { reason: "transport" as const, readyAt: now + 14_250, agent: "Codex" };
    const planStage = {
      phase: "plan" as const,
      waiting: true,
      failure: "transport" as const,
      retry: { ...retry, deadline: cutoff },
    };
    const running = { ...record(planStage), deadline: new Date(cutoff).toISOString() };
    const before = describeScene(running, now);
    expect(before.title).toBe("在驿站稍等片刻");
    expect(before.time).toBe("约 15 秒后重试");
    const after = describeScene(running, cutoff);
    expect(after.pace).toBe("walk");
    expect(after.title).toBe("正在收尾");
    expect(after.story).not.toContain("连接中断");
    expect(after.time).toBeUndefined();

    const blocked = { ...record(planStage, "blocked"), deadline: new Date(cutoff).toISOString() };
    expect(describeScene(blocked, now).title).toBe("在驿站稍等片刻");
    const blockedAfter = describeScene(blocked, cutoff);
    expect(blockedAfter.pace).toBe("alert");
    expect(blockedAfter.story).not.toContain("连接中断");
    expect(blockedAfter.time).toBeUndefined();

    const later = {
      ...record({ phase: "implement", waiting: true, failure: "transport", retry }),
      deadline: new Date(cutoff).toISOString(),
    };
    const allowed = describeScene(later, cutoff);
    expect(allowed.title).toBe("在驿站稍等片刻");
    expect(allowed.story).toContain("连接中断");
    expect(allowed.time).toBe("约 13 秒后重试");
  });
});

const elementIds = [
  "cruise-dialog",
  "cruise-heading",
  "cruise-list-view",
  "cruise-rows",
  "cruise-empty",
  "cruise-status",
  "cruise-page",
  "cruise-prev",
  "cruise-next",
  "cruise-refresh",
  "cruise-auto-refresh",
  "cruise-auto-refresh-label",
  "cruise-close",
  "cruise-filter",
  "cruise-filter-clear",
  "cruise-workspace-filter",
  "cruise-workspace-clear",
  "cruise-history-view",
  "cruise-history-id",
  "cruise-history-filter",
  "cruise-history-with-commit",
  "cruise-history-filter-clear",
  "cruise-history-rows",
  "cruise-history-empty",
  "cruise-history-status",
  "cruise-history-page",
  "cruise-history-prev",
  "cruise-history-next",
  "cruise-history-refresh",
  "cruise-history-back",
  "cruise-history-retry",
  "cruise-scene",
  "cruise-motion",
  "cruise-mark",
  "cruise-initial",
  "cruise-project",
  "cruise-round",
  "cruise-progress",
  "cruise-handoff",
  "cruise-title",
  "cruise-story",
  "cruise-time",
  "cruise-time-label",
  "cruise-energy",
  "cruise-energy-label",
];

function waitingCruise(
  cruiseId: string,
  readyAt: number,
  stage?: NonNullable<DesktopCruise["stage"]>,
): DesktopCruise {
  let currentStage = stage;
  if (!currentStage) {
    currentStage = {
      phase: "implement",
      waiting: true,
      retry: { reason: "transport", readyAt, agent: "Codex" },
    };
  }
  return {
    cruiseId,
    runId: "run-" + cruiseId,
    status: "running",
    round: 1,
    maxRounds: 5,
    completedRounds: 0,
    commits: 0,
    cancelRequested: false,
    cwd: "/workspace/" + cruiseId,
    deadline: new Date(deadline).toISOString(),
    stage: currentStage,
  };
}

function waitHistoryPage(cruiseId: string, current: DesktopCruise): CruiseHistoryPage {
  const round = {
    cruiseId,
    runId: current.runId,
    status: current.status,
    round: 1,
    cwd: current.cwd ?? "/workspace/" + cruiseId,
  };
  return { cruiseId, page: 0, size: 10, hasNext: false, rounds: [round], current };
}

describe("cruise reconnect scene wiring", () => {
  it("ticks locally and clears the wait after resume or stop", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const { elements } = installFakeDocument(elementIds);
    const relay = waitingCruise("relay", now + 5_000);
    const listData: CruisePage = { page: 0, size: 10, hasNext: false, cruises: [relay] };
    let historyData: Record<string, CruiseHistoryPage> = {
      relay: waitHistoryPage("relay", relay),
    };
    const cruiseCalls: unknown[] = [];
    const historyCalls: unknown[] = [];
    const api = {
      cruises: async (input: unknown) => {
        cruiseCalls.push(input);
        return listData;
      },
      cruiseHistory: async (input: { cruiseId: string }) => {
        historyCalls.push({ ...input });
        return historyData[input.cruiseId]!;
      },
    } as unknown as DesktopApi;
    const open = mountCruises(api);
    const rows = elements.get("cruise-rows")!;
    const story = () => elements.get("cruise-story")!.textContent;
    const time = () => elements.get("cruise-time-label")!.textContent;
    const timeHidden = () => elements.get("cruise-time")!.hidden;

    open();
    await flush();
    expect(story()).toBe("连接中断，将由 Codex 在实施阶段继续。");
    expect(time()).toBe("约 5 秒后重试");
    expect(timeHidden()).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
    expect(cruiseCalls).toHaveLength(1);

    rows.children[0]!.onclick?.();
    await flush();
    expect(historyCalls).toEqual([{ cruiseId: "relay", page: 0 }]);
    expect(time()).toBe("约 5 秒后重试");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(time()).toBe("约 3 秒后重试");
    expect(cruiseCalls).toHaveLength(1);
    expect(historyCalls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(time()).toBe("重试时间已到");
    expect(time()).not.toContain("秒后");
    expect(historyCalls).toHaveLength(1);

    const running: DesktopCruise = {
      ...relay,
      stage: {
        phase: "implement",
        agent: {
          label: "OpenCode",
          mark: "opencode",
          quotaId: "opencode",
          startedAt: now + 5_000,
        },
      },
    };
    historyData = { relay: waitHistoryPage("relay", running) };
    elements.get("cruise-history-refresh")!.onclick?.();
    await flush();
    expect(historyCalls).toHaveLength(2);
    expect(story()).not.toContain("连接中断");
    expect(time()).toBe("剩余 59 分 55 秒");
    expect(timeHidden()).toBe(false);

    const stopped: DesktopCruise = {
      ...running,
      status: "cancelled",
      cancelRequested: true,
      stage: { phase: "implement" },
    };
    historyData = { relay: waitHistoryPage("relay", stopped) };
    elements.get("cruise-history-refresh")!.onclick?.();
    await flush();
    expect(historyCalls).toHaveLength(3);
    expect(elements.get("cruise-title")!.textContent).toContain("取消");
    expect(story()).not.toContain("连接中断");
    expect(time()).toBe("");
    expect(timeHidden()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);

    elements.get("cruise-close")!.onclick?.();
    expect(vi.getTimerCount()).toBe(0);
    expect(cruiseCalls).toHaveLength(1);
    expect(historyCalls).toHaveLength(3);
  });

  it("replaces the previous cruise's wait hint when switching to another cruise", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const { elements } = installFakeDocument(elementIds);
    const relay = waitingCruise("relay", now + 5_000);
    const otherStage: NonNullable<DesktopCruise["stage"]> = {
      phase: "review",
      waiting: true,
      retry: { reason: "session_missing", readyAt: now + 30_000, agent: "OpenCode" },
    };
    const other = waitingCruise("other", now + 30_000, otherStage);
    const listData: CruisePage = { page: 0, size: 10, hasNext: false, cruises: [relay, other] };
    const historyData: Record<string, CruiseHistoryPage> = {
      relay: waitHistoryPage("relay", relay),
      other: waitHistoryPage("other", other),
    };
    const cruiseCalls: unknown[] = [];
    const historyCalls: unknown[] = [];
    const api = {
      cruises: async (input: unknown) => {
        cruiseCalls.push(input);
        return listData;
      },
      cruiseHistory: async (input: { cruiseId: string }) => {
        historyCalls.push({ ...input });
        return historyData[input.cruiseId]!;
      },
    } as unknown as DesktopApi;
    const open = mountCruises(api);
    const rows = elements.get("cruise-rows")!;
    const story = () => elements.get("cruise-story")!.textContent;
    const time = () => elements.get("cruise-time-label")!.textContent;

    open();
    await flush();
    rows.children[0]!.onclick?.();
    await flush();
    expect(time()).toBe("约 5 秒后重试");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(time()).toBe("约 3 秒后重试");

    elements.get("cruise-history-back")!.onclick?.();
    await flush();
    rows.children.find((row) => row.dataset.cruise === "other")!.onclick?.();
    await flush();
    const seen = historyCalls.map((input) => (input as { cruiseId: string }).cruiseId);
    expect(seen).toEqual(["relay", "other"]);
    expect(story()).toContain("原会话无法恢复");
    expect(story()).toContain("OpenCode");
    expect(story()).toContain("审查");
    expect(story()).not.toContain("Codex");
    expect(time()).toBe("约 28 秒后重试");
    expect(time()).not.toContain("约 3 秒");
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(time()).toBe("约 27 秒后重试");
    expect(cruiseCalls).toHaveLength(1);
    expect(historyCalls).toHaveLength(2);
    elements.get("cruise-close")!.onclick?.();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears an open first-plan wait across the deadline without rereading", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const { elements } = installFakeDocument(elementIds);
    const cutoff = now + 1_300;
    const planWait: DesktopCruise = {
      ...waitingCruise("relay", now + 14_250, {
        phase: "plan",
        waiting: true,
        retry: { reason: "transport", readyAt: now + 14_250, deadline: cutoff, agent: "Codex" },
      }),
      deadline: new Date(cutoff).toISOString(),
    };
    const listData: CruisePage = { page: 0, size: 10, hasNext: false, cruises: [planWait] };
    const historyData: CruiseHistoryPage = waitHistoryPage("relay", planWait);
    const cruiseCalls: unknown[] = [];
    const historyCalls: unknown[] = [];
    const api = {
      cruises: async (input: unknown) => {
        cruiseCalls.push(input);
        return listData;
      },
      cruiseHistory: async (input: unknown) => {
        historyCalls.push(input);
        return historyData;
      },
    } as unknown as DesktopApi;
    const open = mountCruises(api);
    const rows = elements.get("cruise-rows")!;
    const story = () => elements.get("cruise-story")!.textContent;
    const time = () => elements.get("cruise-time-label")!.textContent;
    open();
    await flush();
    rows.children[0]!.onclick?.();
    await flush();
    expect(story()).toBe("连接中断，将由 Codex 在规划阶段继续。");
    expect(time()).toBe("约 15 秒后重试");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(time()).toBe("约 14 秒后重试");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(story()).not.toContain("连接中断");
    expect(story()).not.toContain("规划阶段继续");
    expect(time()).toBe("");
    expect(elements.get("cruise-time")!.hidden).toBe(true);
    expect(cruiseCalls).toHaveLength(1);
    expect(historyCalls).toHaveLength(1);
    elements.get("cruise-close")!.onclick?.();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops a blocked first-plan wait timer at the deadline", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const { elements } = installFakeDocument(elementIds);
    const cutoff = now + 1_300;
    const planWait: DesktopCruise = {
      ...waitingCruise("relay", now + 14_250, {
        phase: "plan",
        waiting: true,
        retry: { reason: "transport", readyAt: now + 14_250, deadline: cutoff, agent: "Codex" },
      }),
      status: "blocked",
      deadline: new Date(cutoff).toISOString(),
    };
    const listData: CruisePage = { page: 0, size: 10, hasNext: false, cruises: [planWait] };
    const historyData: CruiseHistoryPage = waitHistoryPage("relay", planWait);
    const cruiseCalls: unknown[] = [];
    const historyCalls: unknown[] = [];
    const api = {
      cruises: async (input: unknown) => {
        cruiseCalls.push(input);
        return listData;
      },
      cruiseHistory: async (input: unknown) => {
        historyCalls.push(input);
        return historyData;
      },
    } as unknown as DesktopApi;
    const open = mountCruises(api);
    const rows = elements.get("cruise-rows")!;
    const story = () => elements.get("cruise-story")!.textContent;
    const time = () => elements.get("cruise-time-label")!.textContent;
    open();
    await flush();
    rows.children[0]!.onclick?.();
    await flush();
    expect(story()).toBe("连接中断，将由 Codex 在规划阶段继续。");
    expect(time()).toBe("约 15 秒后重试");
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(elements.get("cruise-title")!.textContent).toBe("这一步需要你看看");
    expect(story()).not.toContain("连接中断");
    expect(time()).toBe("");
    expect(elements.get("cruise-time")!.hidden).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(cruiseCalls).toHaveLength(1);
    expect(historyCalls).toHaveLength(1);
    elements.get("cruise-close")!.onclick?.();
  });

  it("keeps a started round's retry across the deadline while open", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const { elements } = installFakeDocument(elementIds);
    const cutoff = now + 1_300;
    const waiting: DesktopCruise = {
      ...waitingCruise("relay", now + 14_250),
      deadline: new Date(cutoff).toISOString(),
    };
    const listData: CruisePage = { page: 0, size: 10, hasNext: false, cruises: [waiting] };
    const historyData: CruiseHistoryPage = waitHistoryPage("relay", waiting);
    const cruiseCalls: unknown[] = [];
    const historyCalls: unknown[] = [];
    const api = {
      cruises: async (input: unknown) => {
        cruiseCalls.push(input);
        return listData;
      },
      cruiseHistory: async (input: unknown) => {
        historyCalls.push(input);
        return historyData;
      },
    } as unknown as DesktopApi;
    const open = mountCruises(api);
    const rows = elements.get("cruise-rows")!;
    const story = () => elements.get("cruise-story")!.textContent;
    const time = () => elements.get("cruise-time-label")!.textContent;
    open();
    await flush();
    rows.children[0]!.onclick?.();
    await flush();
    expect(story()).toBe("连接中断，将由 Codex 在实施阶段继续。");
    expect(time()).toBe("约 15 秒后重试");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(story()).toBe("连接中断，将由 Codex 在实施阶段继续。");
    expect(time()).toBe("约 13 秒后重试");
    expect(cruiseCalls).toHaveLength(1);
    expect(historyCalls).toHaveLength(1);
    elements.get("cruise-close")!.onclick?.();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("shows repair progress beside the pony across handoff, waiting, cancel and switches", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
    const { elements } = installFakeDocument(elementIds);
    const running: DesktopCruise = waitingCruise("relay", now + 5_000, {
      phase: "repair",
      previous: "Codex",
      progress: { repairs: 2 },
      agent: {
        label: "OpenCode",
        mark: "opencode",
        quotaId: "opencode",
        startedAt: now,
      },
    });
    const plain = waitingCruise("plain", now, { phase: "implement" });
    const listData: CruisePage = { page: 0, size: 10, hasNext: false, cruises: [running, plain] };
    let historyData: Record<string, CruiseHistoryPage> = {
      relay: waitHistoryPage("relay", running),
      plain: waitHistoryPage("plain", plain),
    };
    const api = {
      cruises: async () => listData,
      cruiseHistory: async (input: { cruiseId: string }) => historyData[input.cruiseId]!,
    } as unknown as DesktopApi;
    const open = mountCruises(api);
    const rows = elements.get("cruise-rows")!;
    const progress = () => elements.get("cruise-progress")!.textContent;
    const handoff = () => elements.get("cruise-handoff")!.textContent;
    const story = () => elements.get("cruise-story")!.textContent;
    const time = () => elements.get("cruise-time-label")!.textContent;

    open();
    await flush();
    expect(progress()).toBe("第 2 次修复");
    expect(handoff()).toBe("上一棒 Codex");
    expect(elements.get("cruise-title")!.textContent).toContain("OpenCode");
    expect(elements.get("cruise-title")!.textContent).toContain("修复");

    rows.children[0]!.onclick?.();
    await flush();
    expect(progress()).toBe("第 2 次修复");
    expect(handoff()).toBe("上一棒 Codex");

    const waiting: DesktopCruise = {
      ...running,
      stage: {
        phase: "repair",
        waiting: true,
        progress: { repairs: 2 },
        retry: { reason: "transport", readyAt: now + 5_000, agent: "OpenCode" },
      },
    };
    historyData = { ...historyData, relay: waitHistoryPage("relay", waiting) };
    elements.get("cruise-history-refresh")!.onclick?.();
    await flush();
    expect(story()).toBe("连接中断，将由 OpenCode 在修复阶段继续。");
    expect(time()).toBe("约 5 秒后重试");
    expect(progress()).toBe("第 2 次修复");
    expect(handoff()).toBe("");
    expect(vi.getTimerCount()).toBe(1);

    const cancelled: DesktopCruise = {
      ...running,
      status: "cancelled",
      cancelRequested: true,
      stage: { phase: "repair", progress: { repairs: 2 } },
    };
    historyData = { ...historyData, relay: waitHistoryPage("relay", cancelled) };
    elements.get("cruise-history-refresh")!.onclick?.();
    await flush();
    expect(elements.get("cruise-title")!.textContent).toContain("取消");
    expect(progress()).toBe("第 2 次修复");
    expect(vi.getTimerCount()).toBe(0);

    elements.get("cruise-history-back")!.onclick?.();
    await flush();
    rows.children.find((row) => row.dataset.cruise === "plain")!.onclick?.();
    await flush();
    expect(story()).not.toContain("连接中断");
    expect(progress()).toBe("");
    expect(handoff()).toBe("");
    elements.get("cruise-close")!.onclick?.();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps the updated list row after a history filter clears current", async () => {
    const waiting = waitingCruise("relay", now + 12_000);
    const cancelled: DesktopCruise = {
      ...waiting,
      status: "cancelled",
      cancelRequested: true,
      stage: { phase: "implement" },
    };
    const history: CruiseHistoryPage[] = [
      {
        cruiseId: "relay",
        page: 0,
        size: 10,
        hasNext: false,
        rounds: [
          {
            cruiseId: "relay",
            runId: waiting.runId,
            status: "cancelled",
            round: 1,
            cwd: "/workspace/relay",
          },
        ],
        current: cancelled,
      },
      {
        cruiseId: "relay",
        page: 0,
        size: 10,
        hasNext: false,
        rounds: [
          {
            cruiseId: "relay",
            runId: waiting.runId,
            status: "cancelled",
            round: 1,
            cwd: "/workspace/relay",
            commit: "abc",
          },
        ],
      },
    ];
    const api = {
      cruises: async () => ({ page: 0, size: 10, hasNext: false, cruises: [waiting] }),
      cruiseHistory: async () => history.shift()!,
    } as unknown as DesktopApi;
    const controller = new CruiseDialogController(api);
    controller.open();
    await flush();
    controller.openHistory("relay");
    await flush();
    controller.setHistoryOnlyWithCommit(true);
    await flush();
    controller.backToList();
    expect(controller.snapshot().cruises).toEqual([cancelled]);
    controller.close();
  });
});
