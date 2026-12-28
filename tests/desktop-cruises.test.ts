import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, expect, it, vi } from "vitest";

import { add, options, workspace, adapters, rawState, deadline } from "./helpers/cruise-history.js";

import {
  clearCruiseFilter,
  cruisePageTarget,
  cruiseRequest,
  filterCruises,
  openCruiseList,
  showCruisePage,
} from "../src/desktop/cruise-filter.js";
import { CRUISE_PAGE_SIZE, DesktopController } from "../src/desktop/controller.js";
import type { DesktopCruise } from "../src/desktop/contracts.js";
import { cruiseDeadlineHint } from "../src/desktop/cruise-deadline.js";
import { cruiseProgressLabel, cruiseScene } from "../src/desktop/cruise-scene.js";
import { reportSummary } from "../src/desktop/cruise-records.js";
import { cruiseBrief, cruiseEvidence } from "../src/desktop/cruise-report.js";
import { selectImprovement } from "../src/autopilot-round.js";
import * as runtime from "../src/runtime.js";
import { Store, type Attempt, type Run } from "../src/store.js";

vi.setConfig({ testTimeout: 30_000 });

const base = realpathSync(tmpdir());
const fixtures: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const fixture of fixtures.splice(0))
    if (dirname(fixture) === base && basename(fixture).startsWith("ekiden-cruises-"))
      rmSync(fixture, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(base, "ekiden-cruises-"));
  fixtures.push(root);
  return { root, state: join(root, "state") };
}

it("serializes queue edits across connections and snapshots them with the new round reservation", () => {
  const { state, root } = fixture();
  const store = new Store(state);
  const other = new Store(state);
  const cruiseId = "queued";
  const deadline = Date.now() + 1_200_000;
  try {
    const first = add(store, root, cruiseId, 1, { deadline }, "running", false);
    const next = (change: object) =>
      other.changeCruiseNote(root, { cruiseId, version: other.inbox(cruiseId).version, ...change });
    const a = next({ action: "add", kind: "task", text: "Report expenses" }).items[0]!;
    const b = next({ action: "add", kind: "constraint", text: "Never edit originals" }).items[1]!;
    const c = next({ action: "add", kind: "task", text: "Cancelled" }).items[2]!;
    expect(() =>
      other.changeCruiseNote(root, { cruiseId, version: 1, action: "remove", id: b.id }),
    ).toThrow(/更新/);
    expect(() =>
      other.changeCruiseNote("other", { cruiseId, version: 3, action: "remove", id: b.id }),
    ).toThrow();
    next({ action: "up", id: b.id });
    next({ action: "hold", id: a.id });
    next({ action: "remove", id: c.id });
    expect(store.inbox(cruiseId).items.map((i) => i.id)).toEqual([b.id, a.id]);
    expect(store.get(first.id).autopilot?.instructions).toBeUndefined();
    expect(() => add(other, root, cruiseId, 2, { commits: 0, deadline })).toThrow();
    expect(store.inbox(cruiseId).items[0]?.round).toBeUndefined();
    first.status = "succeeded";
    store.save(first);
    store.release(first);
    const second = add(store, root, cruiseId, 2, { commits: 0, deadline }, "running", false);
    expect(second.autopilot?.instructions).toEqual([{ kind: b.kind, text: b.text }]);
    next({ action: "restore", id: a.id });
    next({ action: "remove", id: b.id });
    expect(store.get(second.id).autopilot?.instructions).toEqual(second.autopilot?.instructions);
    other.requestCancel(second.id);
    expect(() => next({ action: "add", kind: "task", text: "too late" })).toThrow();
    expect(() => add(store, root, cruiseId, 3, { commits: 0, deadline })).toThrow();
    expect(store.pendingNotes(cruiseId)).toBe(true);
    store.release(second);
  } finally {
    other.close();
    store.close();
  }
});

it("shows actual replies by role, including failed checks but excluding unconfirmed handoffs", () => {
  const { root, state } = fixture();
  const store = new Store(state);
  try {
    const run = add(store, root, "loop", 1, {
      journey: {
        startedAt: 1,
        events: [
          { at: 2, phase: "plan", kind: "reply", agent: "codex" },
          { at: 3, phase: "implement", kind: "reply", agent: "opencode" },
          { at: 4, phase: "repair", kind: "session_missing", agent: "opencode" },
          { at: 5, phase: "repair", kind: "reply", agent: "opencode" },
          { at: 6, phase: "repair", kind: "reply", agent: "opencode" },
          { at: 7, phase: "repair", kind: "escalate", agent: "codex" },
          { at: 8, phase: "repair", kind: "reply", agent: "codex" },
          { at: 9, phase: "review", kind: "quota", agent: "private-agent" },
          { at: 10, phase: "review", kind: "reply", agent: "codex" },
        ],
      },
    });
    for (const phase of ["plan", "implement", "repair", "review"] as const) {
      const worker = phase === "implement";
      store.saveAttempt(run.id, {
        id: phase,
        phase,
        agent: worker ? "opencode" : "codex",
        state: worker ? "failed" : "succeeded",
      });
    }
    const [saved] = store.cruiseRuns(1, 0, undefined, { cruiseId: "loop" });
    expect(cruiseEvidence(store, saved!).stages).toEqual([
      { phase: "plan", agent: "Codex", replies: 1 },
      { phase: "implement", agent: "OpenCode", replies: 1 },
      { phase: "repair", agent: "OpenCode", replies: 2 },
      { phase: "repair", agent: "Codex", replies: 1 },
      { phase: "review", agent: "Codex", replies: 1 },
    ]);
  } finally {
    store.close();
  }
});

it("bounds the display and falls back to confirmed legacy attempts without exposing custom IDs", () => {
  const { root, state } = fixture();
  const store = new Store(state);
  try {
    const run = add(store, root, "past", 1);
    for (let i = 0; i < 23; i++)
      store.saveAttempt(run.id, {
        id: "legacy-" + i,
        phase: i % 2 ? "repair" : "review",
        agent: "codex",
        state: "succeeded",
      });
    store.saveAttempt(run.id, {
      id: "limited",
      phase: "implement",
      agent: "opencode",
      state: "failed",
      failureKind: "quota",
    });
    store.saveAttempt(run.id, {
      id: "probe",
      phase: "review",
      agent: "opencode",
      beforeTurn: true,
      state: "succeeded",
    });
    store.saveAttempt(run.id, {
      id: "private",
      phase: "plan",
      agent: "private-agent",
      state: "succeeded",
    });
    const [saved] = store.cruiseRuns(1, 0, undefined, { cruiseId: "past" });
    const evidence = cruiseEvidence(store, saved!);
    expect(evidence.stages).toHaveLength(20);
    expect(evidence.stages.at(-1)).toEqual({ phase: "review", agent: "Codex", replies: 1 });
    expect(evidence).toHaveProperty("earlierStages", true);
    expect(JSON.stringify(evidence)).not.toMatch(/private-agent|OpenCode/);
  } finally {
    store.close();
  }
});

it("reports the entire cruise across pages without turning missing observations into verified checks", () => {
  const { root, state } = fixture();
  const store = new Store(state);
  try {
    const first = add(store, root, "trip", 1, {}, "failed");
    for (let i = 2; i <= 14; i++) {
      const round = add(
        store,
        root,
        "trip",
        i,
        {
          commits: 0,
          commit: String(i),
          skipped: [{ runId: first.id, objective: "preserved" }],
          journey: { startedAt: 1000 * i, events: [] },
        },
        "succeeded",
        false,
      );
      round.subtasks = [
        {
          id: "one",
          dependencies: [],
          objective: "Refine a note",
          acceptanceCriteria: ["keep links"],
          status: "succeeded",
        },
      ];
      round.verification = "agent";
      round.review = "PASS\nBearer secret_review";
      round.implementation = "password=secret_input";
      round.sessions.plan = { codex: "private-session" };
      store.save(round);
      store.release(round);
    }
    const report = cruiseBrief(store, "trip", root)!;
    expect(report).toMatchObject({
      rounds: 14,
      commits: 13,
      partial: true,
      relays: 0,
      active: false,
    });
    expect(report.concerns).toMatchObject([{ runId: first.id, isolated: true }]);
    expect(reportSummary(report).next).toContain("保留的工作区");
    const other = { ...report.concerns[0]!, outcome: "stop-unconfirmed" as const };
    expect(reportSummary({ ...report, concerns: [...report.concerns, other] }).next).toContain(
      "停止",
    );
    expect(reportSummary({ ...report, concerns: [] }).heading).toContain("1 项成果");
    const noChange = { ...report.results[0]!, outcome: "no-change" as const };
    expect(reportSummary({ ...report, concerns: [], results: [noChange] }).heading).toContain(
      "没有新提交",
    );
    expect(report.results).toMatchObject([
      { repeats: 13, verification: "agent", verdict: "PASS", round: 14 },
    ]);
    expect(report.events.filter((e) => e.kind === "preserved")).toHaveLength(1);
    expect(report.results[0]?.earlier?.map((row) => row.commit)).toEqual(
      Array.from({ length: 12 }, (_, i) => String(i + 2)),
    );
    expect(report.results[0]?.earlier?.[1]).not.toHaveProperty("earlier");
    expect(JSON.stringify(report)).not.toMatch(/secret_|private-session|models/);
    const latest = [...store.cruiseRuns(1, 0, undefined, { cruiseId: "trip" })][0]!;
    const evidence = cruiseEvidence(store, latest);
    expect(evidence.criteria).toEqual(["keep links"]);
    expect(JSON.stringify(evidence)).not.toMatch(/secret_|private-session|models/);
    expect(cruiseBrief(store, "trip", "other")?.results[0]?.editable).toBe(false);
    expect(cruiseBrief(store, "absent")).toBeUndefined();
  } finally {
    store.close();
  }
});

it("separates an idle stop from a deadline, a checkpoint resume and an unfinished final round", () => {
  const { root, state } = fixture();
  const store = new Store(state);
  try {
    const journey = { startedAt: 4000, stoppedAt: 9000, events: [] };
    add(store, root, "idle", 1, { deadline: 12000, noWork: true, journey });
    expect(cruiseBrief(store, "idle", root)).toMatchObject({
      ending: "no-work",
      startedAt: 4000,
      stoppedAt: 9000,
      partial: false,
      concerns: [],
    });
    expect(reportSummary(cruiseBrief(store, "idle", root)!).heading).toContain("没有进入实施");
    expect(store.chatHeads(root)[0]?.cruiseOutcome).toBe("no-task");
    add(store, root, "over", 1, {
      deadline: 6500,
      commit: "abc",
      journey: { ...journey, events: [{ kind: "resume", phase: "plan", at: 5200 }] },
    });
    expect(cruiseBrief(store, "over", root)).toMatchObject({
      ending: "deadline",
      resumes: 1,
      relays: 0,
      recoveries: 0,
    });
    add(store, root, "failed", 1, { deadline: 6500, journey }, "failed");
    expect(cruiseBrief(store, "failed", root)?.ending).toBe("unfinished");
    add(store, root, "abandoned", 1, { deadline: 16000 }, "cancelled");
    expect(cruiseBrief(store, "abandoned", root)).toMatchObject({
      ending: "cancelled",
      partial: true,
    });
  } finally {
    store.close();
  }
});

it("credits only replies after an interruption in the affected phase", () => {
  const { root, state } = fixture();
  const store = new Store(state);
  try {
    add(store, root, "trip", 1, {
      journey: {
        startedAt: 1,
        events: [
          { at: 2, phase: "plan", agent: "codex", kind: "quota" },
          { at: 3, phase: "plan", agent: "zcode", kind: "reply" },
          { at: 4, phase: "implement", agent: "opencode", kind: "transport" },
          { at: 5, phase: "review", agent: "codex", kind: "reply" },
        ],
      },
    });
    add(store, root, "trip", 2, {
      commits: 0,
      journey: { startedAt: 6, events: [{ at: 7, phase: "plan", agent: "codex", kind: "reply" }] },
    });
    const report = cruiseBrief(store, "trip", root)!;
    expect(report).toMatchObject({ incidents: 2, relays: 1, recoveries: 0 });
    expect(report.events.map((e) => e.kind)).toEqual([
      "start",
      "quota",
      "relay",
      "transport",
      "return",
      "stop",
    ]);
    expect(report.events.find((e) => e.kind === "return")?.round).toBe(2);
  } finally {
    store.close();
  }
});

function turn(
  store: Store,
  run: Run,
  phase: Run["phase"],
  state: Attempt["state"],
  agent?: Run["activeAgent"],
  extra: Pick<Attempt, "beforeTurn" | "failureKind" | "reason"> & { legacyProbe?: boolean } = {},
) {
  run.phase = phase;
  if (agent) run.activeAgent = agent;
  const attempt = store.begin(run, agent);
  const { legacyProbe = false, ...fields } = extra;
  if (agent && !fields.beforeTurn && !legacyProbe)
    attempt.probe = {
      version: "test",
      authenticated: true,
      models: [],
      quota: { status: "unknown", windows: [] },
    };
  Object.assign(attempt, { state, ...fields });
  store.checkpoint(run, attempt);
  return attempt;
}

it("distinguishes a requested stop, a blocked round and confirmed completion", () => {
  const now = deadline - 1000;
  const record: DesktopCruise = {
    cruiseId: "relay",
    runId: "round",
    status: "running",
    cancelRequested: true,
    commits: 2,
    deadline: new Date(deadline).toISOString(),
    stage: { phase: "review", agent: { label: "Agent", quota: [{ usedPercent: 99.8 }] } },
  };
  const describe = (row: DesktopCruise) => cruiseScene(row, cruiseDeadlineHint(row, now), now);
  expect(describe(record)).toMatchObject({
    pace: "rest",
    story: expect.stringContaining("等当前任务停止"),
  });
  expect(describe({ ...record, status: "blocked" })).toMatchObject({
    pace: "alert",
    story: expect.stringContaining("确认任务已停止"),
  });
  expect(describe({ ...record, status: "cancelled" }).title).toContain("已取消");
  expect(describe({ ...record, status: "succeeded" })).toMatchObject({
    pace: "done",
    story: expect.stringContaining("2 次本地提交"),
  });
  expect(
    describe({ ...record, status: "succeeded", stage: { phase: "done", noWork: true } }).pace,
  ).toBe("rest");
  const empty = {
    ...record,
    status: "succeeded",
    commits: 0,
    stage: { phase: "done", noWork: true },
  } as const;
  expect(describe({ ...empty, round: 1 }).title).toContain("没有进入实施");
  expect(describe({ ...empty, round: 2 }).title).not.toContain("没有进入实施");
  expect(describe({ ...record, cancelRequested: false }).energy).toContain("不足 1%");
  expect(
    describe({ ...record, cancelRequested: false, stage: { phase: "review", waiting: true } }).pace,
  ).toBe("rest");
});

it("keeps panel readings local to one workspace, agent and handoff", () => {
  const now = deadline - 60_000;
  const cruise: DesktopCruise = {
    cruiseId: "relay",
    runId: "round",
    status: "running",
    cancelRequested: false,
    commits: 0,
    cwd: "/a",
    deadline: new Date(deadline).toISOString(),
    stage: {
      phase: "plan",
      agent: {
        label: "Same label",
        quotaId: "worker",
        startedAt: now,
        quota: [{ usedPercent: 92 }],
      },
    },
  };
  const scene = (cwd: string, id: string, requestedAt: number, at = now + 1000) =>
    cruiseScene(cruise, cruiseDeadlineHint(cruise, at), at, {
      cwd,
      requestedAt,
      windows: new Map([
        [
          id,
          [
            { name: "weekly", usedPercent: 20 },
            { name: "primary", usedPercent: 100, resetsAt: new Date(now + 2000).toISOString() },
          ],
        ],
      ]),
    });
  expect(scene("/b", "worker", now).energy).toBe("接棒时额度剩 8%");
  expect(scene("/a", "other", now).energy).toBe("接棒时额度剩 8%");
  expect(scene("/a", "worker", now - 1).energy).toBe("接棒时额度剩 8%");
  expect(scene("/a", "worker", now)).toMatchObject({ pace: "tired", energy: "额度剩 0%" });
  expect(scene("/a", "worker", now, now + 2000).pace).toBe("run");
});

it("follows the actual relay, redacts the task and drops the previous agent's quota", async () => {
  const f = fixture();
  const store = new Store(f.state);
  const calls: string[] = [];
  const controller = new DesktopController(store, adapters(calls));
  const now = deadline - 60_000;
  try {
    const run = add(store, f.root, "relay", 1, {}, "running", false);
    const task = {
      id: "1",
      objective: "修复草稿丢失 token=secret\n调试细节",
      acceptanceCriteria: ["切换项目后草稿仍在"],
    };
    expect(selectImprovement(run, JSON.stringify({ subtasks: [task] }))).toBe(true);
    run.activeSubtask = "1";
    run.phase = "implement";
    run.activeAgent = "codex";
    const probe = {
      version: "test",
      authenticated: true,
      models: ["private-model"],
      quota: {
        status: "ok" as const,
        windows: [
          { name: "weekly", usedPercent: 75 },
          { name: "short", usedPercent: 92, resetsAt: new Date(now + 5000).toISOString() },
          { name: "expired", usedPercent: 100, resetsAt: new Date(now).toISOString() },
        ],
      },
    };
    const turn = store.begin(run, run.activeAgent, "private-reason", probe);
    const read = () => controller.cruises({ page: 0 }).cruises[0]!;
    const first = read();
    expect(store.chatHeads(f.root)[0]?.cruising).toBe(true);
    expect(first.stage).toMatchObject({
      agent: { label: "Codex", mark: "codex", quotaId: "codex", startedAt: turn.startedAt },
      objective: "修复草稿丢失 token=[redacted]",
    });
    expect(JSON.stringify(first)).not.toMatch(/private-model|private-reason|secret|调试细节/);
    expect(store.cruises()[0]).not.toHaveProperty("stage");
    const scene = (at: number) => cruiseScene(first, cruiseDeadlineHint(first, at), at);
    expect(scene(now)).toMatchObject({ pace: "tired", energy: expect.stringContaining("8%") });
    expect(scene(now + 5000)).toMatchObject({ pace: "run" });
    expect(scene(now + 5000).energy).toBeUndefined();
    expect(scene(deadline).pace).toBe("walk");

    store.checkpoint(run, { ...turn, state: "failed" });
    expect(read().stage?.agent).toBeUndefined();
    run.activeAgent = "opencode";
    const relay = store.begin(run, run.activeAgent, undefined, {
      ...probe,
      quota: { status: "unknown", windows: probe.quota.windows },
    });
    const second = read();
    expect(second.stage?.agent).toEqual({
      label: "OpenCode",
      mark: "opencode",
      quotaId: "opencode",
      startedAt: expect.any(Number),
    });
    expect(second.stage?.previous).toBe("Codex");
    const history = controller.cruiseHistory({ cruiseId: "relay", page: 0 });
    expect(history.current).toEqual(second);
    expect(
      controller.cruiseHistory({ cruiseId: "relay", page: 0, status: ["running"] }).current,
    ).toBeUndefined();
    expect(history.rounds[0]?.objective).toBe(first.stage?.objective);
    expect(cruiseScene(second, cruiseDeadlineHint(second, now), now).pace).toBe("run");

    run.phase = "test";
    store.checkpoint(run, { ...relay, state: "succeeded" });
    store.begin(run);
    const local = read();
    expect(local.stage?.agent).toBeUndefined();
    expect(cruiseScene(local, cruiseDeadlineHint(local, now), now).title).toBe("正在运行检查");
    store.requestCancel("relay");
    const stopping = read();
    expect(cruiseScene(stopping, cruiseDeadlineHint(stopping, deadline), deadline).pace).toBe(
      "rest",
    );
    expect(calls).toEqual([]);
  } finally {
    await controller.close();
  }
});

it("uses one attempt query across workspaces and keeps custom agents distinct from native names", async () => {
  const f = fixture();
  const store = new Store(f.state);
  const controller = new DesktopController(store, adapters([]));
  try {
    const custom = add(store, join(f.root, "notes"), "notes", 1, {}, "running", false);
    custom.options.config.agents.codex = { label: "飞鸟", command: ["private-command"] };
    custom.activeAgent = "codex";
    store.begin(custom, custom.activeAgent);
    const pooled = add(store, join(f.root, "photo"), "photo", 1, {}, "running", false);
    pooled.options.config.accountPools = {
      codex: [{ id: "work", home: join(f.root, "private-account") }],
    };
    pooled.activeAgent = "codex-work";
    store.begin(pooled, pooled.activeAgent);
    const query = vi.spyOn(store, "attemptsFor");
    const page = controller.cruises({ page: 0 });
    expect(query).toHaveBeenCalledExactlyOnceWith([pooled.id, custom.id]);
    expect(page.cruises.map((row) => row.stage?.agent)).toEqual([
      { label: "Codex · work", mark: "codex" },
      { label: "飞鸟" },
    ]);
    expect(JSON.stringify(page)).not.toMatch(/private-account|private-command/);
  } finally {
    await controller.close();
  }
});

it("shows first development and sequential repairs, resetting progress for a new round", async () => {
  const f = fixture();
  const store = new Store(f.state);
  const controller = new DesktopController(store, adapters([]));
  try {
    const root = join(f.root, "project");
    const first = add(store, root, "progress", 1, {}, "running", false);
    const read = () =>
      controller.cruises({ page: 0 }).cruises.find((row) => row.cruiseId === "progress")!;
    turn(store, first, "plan", "succeeded", "zcode");
    expect(read().stage?.progress).toBeUndefined();
    expect(cruiseProgressLabel(read().stage?.progress)).toBe("");

    const developing = turn(store, first, "implement", "running", "opencode");
    expect(read().stage?.progress).toEqual({ repairs: 0 });
    expect(cruiseProgressLabel(read().stage?.progress)).toBe("首次开发");
    store.checkpoint(first, { ...developing, state: "succeeded" });

    turn(store, first, "test", "failed");
    const repair = turn(store, first, "repair", "running", "opencode");
    expect(read().stage).toMatchObject({
      agent: { label: "OpenCode" },
      progress: { repairs: 1 },
    });
    expect(cruiseProgressLabel(read().stage?.progress)).toBe("第 1 次修复");
    store.checkpoint(first, { ...repair, state: "succeeded" });
    turn(store, first, "retest", "succeeded");
    expect(cruiseProgressLabel(read().stage?.progress)).toBe("第 1 次修复");
    turn(store, first, "review", "succeeded", "opencode");
    expect(cruiseProgressLabel(read().stage?.progress)).toBe("第 1 次修复");
    const secondRepair = turn(store, first, "repair", "running", "opencode");
    expect(read().stage?.progress).toEqual({ repairs: 2 });
    expect(cruiseProgressLabel(read().stage?.progress)).toBe("第 2 次修复");
    expect(cruiseProgressLabel(read().stage?.progress)).not.toMatch(/共|下一/);
    store.checkpoint(first, { ...secondRepair, state: "succeeded" });
    turn(store, first, "commit", "succeeded");
    first.phase = "done";
    first.status = "succeeded";
    store.save(first);
    store.release(first);
    expect(read().stage?.progress).toEqual({ repairs: 2 });

    const second = add(
      store,
      root,
      "progress",
      2,
      { completedRounds: 1, commits: 1 },
      "running",
      false,
    );
    expect(read().stage?.progress).toBeUndefined();
    turn(store, second, "plan", "succeeded", "zcode");
    turn(store, second, "implement", "running", "opencode");
    expect(read().stage?.progress).toEqual({ repairs: 0 });
    expect(cruiseProgressLabel(read().stage?.progress)).toBe("首次开发");
    const history = controller.cruiseHistory({ cruiseId: "progress", page: 0 });
    expect(history.current?.runId).toBe(second.id);
    expect(history.current?.stage?.progress).toEqual({ repairs: 0 });
  } finally {
    await controller.close();
  }
});

it("does not inflate repair progress for probes, reconnects or agent handoffs", async () => {
  const f = fixture();
  const store = new Store(f.state);
  const controller = new DesktopController(store, adapters([]));
  try {
    const root = join(f.root, "project");
    const run = add(store, root, "relay", 1, {}, "running", false);
    const stage = () => controller.cruises({ page: 0 }).cruises[0]!.stage;
    turn(store, run, "plan", "succeeded", "zcode");
    turn(store, run, "implement", "succeeded", "opencode");
    turn(store, run, "test", "failed");
    // Legacy probe cleanup records lacked beforeTurn and real turn evidence.
    turn(store, run, "repair", "uncertain", "opencode", {
      legacyProbe: true,
      failureKind: "transport",
      reason: "Probe cleanup unconfirmed",
    });
    expect(stage()?.progress).toEqual({ repairs: 0 });
    // An undispatched probe cleanup keeps the phase but is not a repair turn.
    turn(store, run, "repair", "interrupted", "opencode", { beforeTurn: true });
    expect(stage()?.progress).toEqual({ repairs: 0 });
    turn(store, run, "repair", "interrupted", "opencode", { failureKind: "transport" });
    expect(stage()?.progress).toEqual({ repairs: 1 });
    // Reconnect retry and quota relay continue the same repair stage.
    turn(store, run, "repair", "failed", "opencode", { failureKind: "quota" });
    turn(store, run, "repair", "succeeded", "codex");
    expect(stage()?.progress).toEqual({ repairs: 1 });
    turn(store, run, "retest", "failed");
    turn(store, run, "repair", "failed", "opencode", { failureKind: "quota" });
    expect(stage()?.progress).toEqual({ repairs: 2 });
    turn(store, run, "repair", "running", "codex");
    expect(stage()).toMatchObject({
      progress: { repairs: 2 },
      previous: "OpenCode",
    });
    expect(cruiseProgressLabel(stage()?.progress)).toBe("第 2 次修复");
    expect(JSON.stringify(stage())).not.toMatch(/transport|"quota"/);
  } finally {
    await controller.close();
  }
});

it("omits progress for records without enough attempt evidence", async () => {
  const f = fixture();
  const store = new Store(f.state);
  const controller = new DesktopController(store, adapters([]));
  try {
    const root = join(f.root, "project");
    add(store, root, "old", 1, {}, "succeeded");
    const old = controller.cruises({ page: 0 }).cruises.find((row) => row.cruiseId === "old")!;
    expect(old.stage?.progress).toBeUndefined();
    expect(cruiseProgressLabel(old.stage?.progress)).toBe("");
    expect(
      controller.cruiseHistory({ cruiseId: "old", page: 0 }).current?.stage?.progress,
    ).toBeUndefined();

    const planOnly = add(store, root, "plan-only", 1, {}, "running", false);
    turn(store, planOnly, "plan", "succeeded", "zcode");
    const planning = controller
      .cruises({ page: 0 })
      .cruises.find((row) => row.cruiseId === "plan-only")!;
    expect(planning.stage?.progress).toBeUndefined();
    store.release(planOnly);

    const probeOnly = add(store, root, "probe-only", 1, {}, "running", false);
    turn(store, probeOnly, "plan", "succeeded", "zcode");
    turn(store, probeOnly, "implement", "uncertain", "opencode", { legacyProbe: true });
    const probing = controller
      .cruises({ page: 0 })
      .cruises.find((row) => row.cruiseId === "probe-only")!;
    expect(probing.stage?.progress).toBeUndefined();
  } finally {
    await controller.close();
  }
});

it("pages cruises in Store order with a fixed size and an accurate last page", async () => {
  const f = fixture();
  const calls: string[] = [];
  const store = new Store(f.state);
  const controller = new DesktopController(store, adapters(calls));
  try {
    const root = join(f.root, "project");
    for (let index = 1; index <= 12; index++)
      add(store, root, "cruise-" + String(index).padStart(2, "0"), 1);
    // A later round moves cruise-01 to the front without adding a second cruise.
    add(store, root, "cruise-01", 2, { completedRounds: 1, commits: 1 });

    const first = controller.cruises({ page: 0 });
    expect(first).toMatchObject({ page: 0, size: CRUISE_PAGE_SIZE, hasNext: true });
    expect(first.cruises).toMatchObject(store.cruises(CRUISE_PAGE_SIZE, 0, undefined, true));
    expect(first.cruises.map((cruise) => cruise.cruiseId)).toEqual([
      "cruise-01",
      "cruise-12",
      "cruise-11",
      "cruise-10",
      "cruise-09",
      "cruise-08",
      "cruise-07",
      "cruise-06",
      "cruise-05",
      "cruise-04",
    ]);

    const second = controller.cruises({ page: 1 });
    expect(second).toMatchObject({ page: 1, size: CRUISE_PAGE_SIZE, hasNext: false });
    expect(second.cruises).toMatchObject(
      store.cruises(CRUISE_PAGE_SIZE, CRUISE_PAGE_SIZE, undefined, true),
    );
    expect(second.cruises.map((cruise) => cruise.cruiseId)).toEqual(["cruise-03", "cruise-02"]);
    expect([...first.cruises, ...second.cruises].map((cruise) => cruise.cruiseId)).toEqual(
      store.cruises().map((cruise) => cruise.cruiseId),
    );
    expect(calls).toEqual([]);
  } finally {
    await controller.close();
  }
});

it("returns empty first and out-of-range pages, and an exact full page has no next", async () => {
  const f = fixture();
  const store = new Store(f.state);
  const controller = new DesktopController(store, adapters([]));
  try {
    expect(controller.cruises({ page: 0 })).toEqual({
      page: 0,
      size: CRUISE_PAGE_SIZE,
      cruises: [],
      hasNext: false,
    });
    expect(controller.cruises({ page: 9 })).toEqual({
      page: 9,
      size: CRUISE_PAGE_SIZE,
      cruises: [],
      hasNext: false,
    });

    const root = join(f.root, "project");
    for (let index = 1; index <= CRUISE_PAGE_SIZE; index++)
      add(store, root, "cruise-" + String(index).padStart(2, "0"), 1);

    const full = controller.cruises({ page: 0 });
    expect(full.cruises).toHaveLength(CRUISE_PAGE_SIZE);
    expect(full.hasNext).toBe(false);
    expect(controller.cruises({ page: 1 })).toEqual({
      page: 1,
      size: CRUISE_PAGE_SIZE,
      cruises: [],
      hasNext: false,
    });
  } finally {
    await controller.close();
  }
});

it("excludes ordinary runs and legacy records without a cruise id", async () => {
  const f = fixture();
  const store = new Store(f.state);
  const controller = new DesktopController(store, adapters([]));
  try {
    const root = join(f.root, "project");
    const ordinary = store.create(root, workspace(root), "Plain task", options());
    store.release(ordinary);
    const legacy = store.create(
      root,
      workspace(root),
      "Autopilot with the old one-round shape",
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
    legacy.status = "succeeded";
    store.save(legacy);
    store.release(legacy);
    const live = add(store, root, "cruise-live", 1);

    const page = controller.cruises({ page: 0 });
    expect(page.cruises).toEqual([
      expect.objectContaining({ cruiseId: "cruise-live", runId: live.id }),
    ]);
    expect(page.cruises.map((cruise) => cruise.runId)).not.toContain(ordinary.id);
    expect(page.cruises.map((cruise) => cruise.runId)).not.toContain(legacy.id);
    expect(page.hasNext).toBe(false);
  } finally {
    await controller.close();
  }
});

it("reads one page without changing runs, attempts, cancel flags or leases, and calls no adapter", async () => {
  const f = fixture();
  const calls: string[] = [];
  const createAdapters = vi.spyOn(runtime, "createAdapters").mockImplementation(() => {
    throw new Error("Cruise list reads must not initialize agents");
  });
  const store = new Store(f.state);
  const controller = new DesktopController(store, adapters(calls));
  const liveRoot = join(f.root, "live");
  const leaseRoot = join(f.root, "lease");
  try {
    const live = add(store, liveRoot, "cruise-live", 1, {}, "running", false);
    store.begin(live, "codex", "fixture");
    store.requestCancel("cruise-live");
    // A workspace edit lease in another project must survive a list read too.
    const raw = new DatabaseSync(join(f.state, "runs.sqlite"));
    raw
      .prepare("INSERT INTO workspace_edits(root, owner) VALUES (?, ?)")
      .run(leaseRoot, process.pid);
    raw.close();
    add(store, join(f.root, "other"), "cruise-other", 1);
    add(store, join(f.root, "failed"), "cruise-failed", 1, {}, "failed");

    const beforeRun = store.describe(live.id);
    const beforeAttempts = store.attempts(live.id);
    const beforeState = rawState(f.state);
    expect(store.workspaceBusy(liveRoot)).toBe(true);

    const page = controller.cruises({ page: 0 });
    const filtered = controller.cruises({ page: 0, status: "running" });
    const union = controller.cruises({ page: 0, status: ["running", "failed"] });

    expect(page.cruises.find((cruise) => cruise.cruiseId === "cruise-live")).toMatchObject({
      runId: live.id,
      status: "running",
      cancelRequested: true,
    });
    expect(filtered.cruises).toEqual([expect.objectContaining({ cruiseId: "cruise-live" })]);
    expect(union.cruises.map((cruise) => cruise.cruiseId)).toEqual([
      "cruise-failed",
      "cruise-live",
    ]);
    expect(store.describe(live.id)).toEqual(beforeRun);
    expect(store.attempts(live.id)).toEqual(beforeAttempts);
    expect(store.workspaceBusy(liveRoot)).toBe(true);
    expect(store.cancelRequested(live.id)).toBe(true);
    expect(rawState(f.state)).toEqual(beforeState);
    expect(calls).toEqual([]);
    expect(createAdapters).not.toHaveBeenCalled();
  } finally {
    await controller.close();
  }
});

it("filters by each cruise's newest round status and reports an exited running round as blocked", async () => {
  const f = fixture();
  const calls: string[] = [];
  const store = new Store(f.state);
  const controller = new DesktopController(store, adapters(calls));
  try {
    const root = join(f.root, "project");
    add(store, root, "cruise-a", 1, {}, "succeeded");
    const a2 = add(store, root, "cruise-a", 2, { commits: 0, completedRounds: 1 }, "failed");
    add(store, root, "cruise-b", 1, {}, "failed");
    const b2 = add(store, root, "cruise-b", 2, { commits: 0, completedRounds: 1 }, "succeeded");

    const exited = add(store, join(f.root, "exited"), "cruise-exited", 1, {}, "running", false);
    const exitedProcess = spawnSync(process.execPath, ["-e", ""]);
    expect(exitedProcess.pid).toBeTypeOf("number");
    const raw = new DatabaseSync(join(f.state, "runs.sqlite"));
    try {
      raw.prepare("UPDATE runs SET owner = ? WHERE id = ?").run(exitedProcess.pid!, exited.id);
    } finally {
      raw.close();
    }
    const live = add(store, join(f.root, "live"), "cruise-live", 1, {}, "running", false);

    const succeeded = controller.cruises({ page: 0, status: "succeeded" });
    expect(succeeded.cruises.map((cruise) => cruise.runId)).toEqual([b2.id]);
    expect(succeeded.cruises.map((cruise) => cruise.cruiseId)).not.toContain("cruise-a");

    const failed = controller.cruises({ page: 0, status: "failed" });
    expect(failed.cruises.map((cruise) => cruise.runId)).toEqual([a2.id]);
    expect(failed.cruises.map((cruise) => cruise.cruiseId)).not.toContain("cruise-b");

    const blocked = controller.cruises({ page: 0, status: "blocked" });
    expect(blocked.cruises).toEqual([
      expect.objectContaining({
        cruiseId: "cruise-exited",
        runId: exited.id,
        status: "blocked",
      }),
    ]);

    const running = controller.cruises({ page: 0, status: "running" });
    expect(running.cruises).toEqual([
      expect.objectContaining({ cruiseId: "cruise-live", runId: live.id }),
    ]);

    const all = controller.cruises({ page: 0 });
    expect(all.cruises.map((cruise) => cruise.cruiseId)).toEqual([
      "cruise-live",
      "cruise-exited",
      "cruise-b",
      "cruise-a",
    ]);
    expect(all.cruises).toMatchObject(store.cruises(CRUISE_PAGE_SIZE, 0, undefined, true));
    expect(calls).toEqual([]);
  } finally {
    await controller.close();
  }
});

it("rejects invalid cruise status filters before querying the store", async () => {
  const f = fixture();
  const calls: string[] = [];
  const store = new Store(f.state);
  const controller = new DesktopController(store, adapters(calls));
  const query = vi.spyOn(store, "cruiseRuns");
  try {
    add(store, join(f.root, "project"), "cruise-a", 1);
    query.mockClear();
    for (const status of [
      "unknown",
      "Running",
      "success",
      "",
      null,
      1,
      true,
      {},
      [],
      ["blocked", "unknown"],
      ["blocked", null],
      ["blocked", 1],
      [""],
      ["blocked", "blocked", "unknown"],
    ])
      expect(() => controller.cruises({ page: 0, status })).toThrow();
    expect(query).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  } finally {
    await controller.close();
  }
});

it("filters a status union by newest round with interleaved, repeated and unordered statuses", async () => {
  const f = fixture();
  const calls: string[] = [];
  const store = new Store(f.state);
  const controller = new DesktopController(store, adapters(calls));
  try {
    const root = join(f.root, "project");
    add(store, root, "cruise-a", 1, {}, "failed");
    const a2 = add(store, root, "cruise-a", 2, { commits: 0, completedRounds: 1 }, "succeeded");
    add(store, root, "cruise-b", 1, {}, "succeeded");
    const b2 = add(store, root, "cruise-b", 2, { commits: 0, completedRounds: 1 }, "blocked");
    add(store, root, "cruise-c", 1, {}, "blocked");
    const c2 = add(store, root, "cruise-c", 2, { commits: 0, completedRounds: 1 }, "failed");
    const d1 = add(store, root, "cruise-d", 1, {}, "failed");
    const e1 = add(store, root, "cruise-e", 1, {}, "cancelled");
    const other = add(store, root, "cruise-other", 1, {}, "succeeded");
    const dead = add(store, join(f.root, "dead"), "cruise-dead", 1, {}, "running", false);
    const exited = spawnSync(process.execPath, ["-e", ""]);
    expect(exited.pid).toBeTypeOf("number");
    const raw = new DatabaseSync(join(f.state, "runs.sqlite"));
    try {
      raw.prepare("UPDATE runs SET owner = ? WHERE id = ?").run(exited.pid!, dead.id);
    } finally {
      raw.close();
    }
    const before = rawState(f.state);

    const expected = [dead.id, d1.id, c2.id, b2.id];
    const union = controller.cruises({ page: 0, status: ["blocked", "failed"] });
    expect(union.cruises.map((cruise) => cruise.runId)).toEqual(expected);
    expect(union.cruises.find((cruise) => cruise.runId === dead.id)?.status).toBe("blocked");
    expect(union.cruises).toMatchObject(
      store.cruises(CRUISE_PAGE_SIZE, 0, ["blocked", "failed"], true),
    );
    expect(
      controller.cruises({ page: 0, status: ["failed", "blocked", "failed", "blocked"] }).cruises,
    ).toEqual(union.cruises);
    expect(
      controller
        .cruises({ page: 0, status: ["blocked", "blocked"] })
        .cruises.map((cruise) => cruise.runId),
    ).toEqual([dead.id, b2.id]);
    expect(controller.cruises({ page: 0, status: "blocked" }).cruises).toMatchObject(
      store.cruises(CRUISE_PAGE_SIZE, 0, "blocked", true),
    );
    expect(controller.cruises({ page: 0, status: ["failed", "failed"] }).cruises).toEqual(
      controller.cruises({ page: 0, status: "failed" }).cruises,
    );
    expect(union.cruises.map((cruise) => cruise.runId)).not.toContain(a2.id);
    expect(union.cruises.map((cruise) => cruise.runId)).not.toContain(e1.id);
    expect(union.cruises.map((cruise) => cruise.runId)).not.toContain(other.id);

    const all = controller.cruises({ page: 0, status: undefined });
    expect(all.cruises.map((cruise) => cruise.runId)).toEqual([
      dead.id,
      other.id,
      e1.id,
      d1.id,
      c2.id,
      b2.id,
      a2.id,
    ]);
    expect(all.cruises).toMatchObject(store.cruises(CRUISE_PAGE_SIZE, 0, undefined, true));
    expect(rawState(f.state)).toEqual(before);
    expect(calls).toEqual([]);
  } finally {
    await controller.close();
  }
});

it("paginates single and combined status filters without gaps or empty next pages", async () => {
  const f = fixture();
  const store = new Store(f.state);
  const controller = new DesktopController(store, adapters([]));
  try {
    const root = join(f.root, "project");
    const blocked: string[] = [];
    const combined: string[] = [];
    for (let i = 0; i < CRUISE_PAGE_SIZE; i++) {
      const run = add(store, root, "blocked-" + i, 1, {}, "blocked");
      blocked.unshift(run.id);
      combined.unshift(run.id);
      if (i % 3 === 0) {
        combined.unshift(add(store, root, "failed-" + i, 1, {}, "failed").id);
      }
      add(store, root, "other-" + i, 1, {}, "succeeded");
    }

    const full = controller.cruises({ page: 0, status: "blocked" });
    expect(full).toMatchObject({ page: 0, size: CRUISE_PAGE_SIZE, hasNext: false });
    expect(full.cruises.map((row) => row.runId)).toEqual(blocked);
    expect(controller.cruises({ page: 1, status: "blocked" }).cruises).toEqual([]);

    const status = ["failed", "blocked"];
    const first = controller.cruises({ page: 0, status });
    const second = controller.cruises({ page: 1, status });
    expect(first).toMatchObject({ page: 0, size: CRUISE_PAGE_SIZE, hasNext: true });
    expect(first.cruises).toHaveLength(CRUISE_PAGE_SIZE);
    expect(second).toMatchObject({ page: 1, size: CRUISE_PAGE_SIZE, hasNext: false });
    expect([...first.cruises, ...second.cruises].map((row) => row.runId)).toEqual(combined);
    expect(controller.cruises({ page: 2, status })).toEqual({
      page: 2,
      size: CRUISE_PAGE_SIZE,
      cruises: [],
      hasNext: false,
    });
    expect(controller.cruises({ page: 0, status: ["cancelled", "unverified"] })).toEqual({
      page: 0,
      size: CRUISE_PAGE_SIZE,
      cruises: [],
      hasNext: false,
    });
  } finally {
    await controller.close();
  }
});

it("deduplicates multi-status arrays before querying and keeps single-status compatibility", async () => {
  const f = fixture();
  const store = new Store(f.state);
  const controller = new DesktopController(store, adapters([]));
  const query = vi.spyOn(store, "cruiseRuns");
  try {
    const root = join(f.root, "project");
    add(store, root, "cruise-succeeded", 1, {}, "succeeded");
    const failed = add(store, root, "cruise-failed", 1, {}, "failed");
    const blocked = add(store, root, "cruise-blocked", 1, {}, "blocked");

    query.mockClear();
    const all = controller.cruises({ page: 0, status: undefined });
    expect(all.cruises).toEqual(controller.cruises({ page: 0 }).cruises);

    const single = controller.cruises({ page: 0, status: "failed" });
    expect(single.cruises.map((cruise) => cruise.runId)).toEqual([failed.id]);

    const union = controller.cruises({
      page: 0,
      status: ["blocked", "failed", "blocked"],
    });
    expect(union.cruises.map((cruise) => cruise.runId)).toEqual([blocked.id, failed.id]);
    expect(query.mock.lastCall?.[2]).toEqual(["blocked", "failed"]);

    const singleArray = controller.cruises({ page: 0, status: ["failed"] });
    expect(singleArray.cruises).toEqual(single.cruises);
  } finally {
    await controller.close();
  }
});

it("resets paging when switching or clearing filters and preserves selection while paging", () => {
  let state = openCruiseList();
  expect(state).toEqual({ page: 0, hasNext: false, statuses: [] });
  expect(cruiseRequest(state)).toEqual({ page: 0 });

  state = filterCruises(state, ["failed", "blocked", "failed"]);
  expect(state).toEqual({ page: 0, hasNext: false, statuses: ["failed", "blocked"] });
  expect(cruiseRequest(state)).toEqual({ page: 0, status: ["failed", "blocked"] });

  state = showCruisePage(state, 1, true);
  expect(cruisePageTarget(state, "previous")).toBe(0);
  expect(cruisePageTarget(state, "next")).toBe(2);
  expect(cruiseRequest(state)).toEqual({ page: 1, status: ["failed", "blocked"] });

  state = showCruisePage(state, 2, false);
  expect(cruisePageTarget(state, "next")).toBeUndefined();
  expect(cruisePageTarget(state, "previous")).toBe(1);
  expect(cruiseRequest(state)).toEqual({ page: 2, status: ["failed", "blocked"] });

  state = filterCruises(state, ["blocked", "blocked", "running"]);
  expect(state).toEqual({ page: 0, hasNext: false, statuses: ["running", "blocked"] });

  state = showCruisePage(state, 1, true);
  state = clearCruiseFilter(state);
  expect(state).toEqual(openCruiseList());
  expect(cruiseRequest(state)).toEqual({ page: 0 });

  const reopened = showCruisePage(filterCruises(state, ["failed"]), 3, true);
  expect(reopened).toMatchObject({ page: 3, hasNext: true, statuses: ["failed"] });
  expect(openCruiseList()).toEqual({ page: 0, hasNext: false, statuses: [] });
  expect(filterCruises(openCruiseList(), [])).toEqual(openCruiseList());
});
