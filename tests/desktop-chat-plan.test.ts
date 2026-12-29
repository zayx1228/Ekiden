import { afterEach, expect, it, vi } from "vitest";
import type { ChatOrchestration } from "../src/chat-orchestration.js";
import { currentChatPlan, plannerNotice, steerTarget } from "../src/desktop/chat-plan.js";
import type { DesktopSnapshot, RunDetail } from "../src/desktop/contracts.js";
import { mountTranscript } from "../src/desktop/transcript.js";
import { setLanguage } from "../src/i18n.js";
import { FakeElement, installFakeDom } from "./helpers/desktop-dom.js";

afterEach(() => {
  setLanguage("zh-CN", "zh-CN");
  vi.unstubAllGlobals();
});

it("explains when a chosen executor cannot do isolated planning and respects no fallback", () => {
  const writer = { id: "custom", label: "Writer" };
  const agents = [writer, { id: "reader", label: "Reader", readOnlyPlanning: true as const }];
  const project = { agents, planningFallback: true as const };
  expect(plannerNotice({ agents: [] }, "auto", false, false)).toBeUndefined();
  expect(plannerNotice({ agents: [writer] }, "custom", false, false)).toMatchObject({
    blocked: true,
  });
  expect(plannerNotice(project, "reader", true, true)).toBeUndefined();
  expect(plannerNotice(project, "auto", false, false)).toBeUndefined();
  expect(plannerNotice({ agents }, "custom", false, false)).toMatchObject({
    blocked: true,
    message: expect.stringContaining("单人执行"),
  });
  expect(plannerNotice({ agents }, "custom", true, false)?.message).not.toContain("单人执行");
  expect(plannerNotice(project, "custom", false, false)).toMatchObject({
    blocked: false,
    message: expect.stringContaining("Writer 是首选执行者"),
  });
  expect(plannerNotice(project, "custom", true, false)).toMatchObject({ blocked: false });
  expect(plannerNotice(project, "custom", true, true)).toMatchObject({
    blocked: true,
    message: expect.stringContaining("允许候补"),
  });
});

it("checks only the selected team's planner queue, even when another project planner is available", () => {
  const agents = [
    { id: "custom", label: "Writer" },
    { id: "reader", label: "Reader", readOnlyPlanning: true as const },
  ];
  const project = { agents, planningFallback: true as const };
  expect(plannerNotice(project, "auto", false, false, ["custom"])).toMatchObject({
    blocked: true,
    message: expect.stringContaining("团队"),
  });
  const candidates = ["custom", "reader"];
  expect(plannerNotice({ agents }, "auto", false, false, candidates)).toMatchObject({
    blocked: false,
    message: expect.stringContaining("团队候补"),
  });
  expect(plannerNotice(project, "auto", true, true, candidates)).toMatchObject({
    blocked: true,
    message: expect.stringContaining("允许候补"),
  });
  expect(plannerNotice(project, "auto", true, true, ["reader"])).toBeUndefined();
});

function detail(state: ChatOrchestration): RunDetail {
  const status = state.stage === "done" ? "succeeded" : "running";
  const base = {
    id: "run",
    request: "Fix the filter",
    mode: "agent",
    phase: "agent",
    status,
    conversationTitle: "Filter",
    conversationId: "chat",
    primary: state.executor ?? state.planner ?? "lead",
    accountLabels: { lead: "Reader", writer: "Builder" },
    activity: [],
  } as const;
  return {
    ...base,
    activity: [],
    conversation: [
      {
        ...base,
        activity: [],
        orchestration: state,
        workers: [],
        routing: {
          automatic: true,
          reason: "role",
          taskType: "implementation",
          difficulty: "normal",
        },
        transfer: undefined,
        tokens: 30,
        cachedInput: 0,
        ...(status === "succeeded" && { answer: "Resolved" }),
      },
    ],
    cwd: "repo",
    selection: "auto",
    collaboration: "auto",
    modelSettings: { models: {}, efforts: {} },
    verification: "pending",
    tokenSum: 30,
    cancelRequested: false,
    locked: false,
    attempts: [],
    live: {
      members: [
        {
          role: state.stage === "executing" ? "implement" : "inspect",
          label: "Active",
          canSteer: true,
          attemptId: "lease",
        },
      ],
      messages: [],
    },
  };
}

function mount() {
  const { doc } = installFakeDom();
  vi.stubGlobal("HTMLElement", FakeElement);
  vi.stubGlobal("Node", FakeElement);
  const transcript = mountTranscript({ copy: vi.fn() }, () => {});
  const desktop: DesktopSnapshot = {
    agents: [],
    coordinator: null,
    projects: [],
    runs: [],
    workspace: null,
  };
  return {
    render: (view: RunDetail) => transcript.render(view, desktop),
    host: doc.getElementById("transcript")!,
    progress: doc.getElementById("agent-progress")!,
  };
}

it("shows read-only progress and a direct answer without inventing a worker or a plan", () => {
  const { host, progress, render } = mount();
  const state: ChatOrchestration = { stage: "planning", planner: "lead", history: [] };
  render(detail(state));
  expect(progress.textContent).toBe("Reader · 只读规划");
  render(detail({ ...state, stage: "done" }));
  expect(progress.hidden).toBe(true);
  expect(host.querySelector(".chat-plan")).toBeNull();
  expect(host.querySelector(".handoff")).toBeNull();
  expect(host.textContent).toContain("只读回答");
  expect(host.textContent).toContain("Resolved");
});

it("keeps short plans inline and lets users inspect proposed commands without treating them as test results", () => {
  const { host, progress, render } = mount();
  const state: ChatOrchestration = {
    stage: "executing",
    planner: "lead",
    executor: "writer",
    history: [],
    plan: { kind: "quick", summary: "Fix one line." },
  };
  render(detail(state));
  expect(progress.textContent).toBe("Builder · 按计划执行");
  expect(host.querySelector(".chat-plan")?.textContent).toContain("Fix one line.");
  expect(host.querySelector("details.chat-plan")).toBeNull();
  state.plan = {
    kind: "plan",
    summary: "Fix the race",
    steps: ["Add a regression test", "Ignore stale responses"],
    files: ["src/search.ts"],
    checks: ["pnpm test <script>"],
    replanIf: ["The API changed"],
  };
  render(detail(state));
  const plan = host.querySelector("details.chat-plan")!;
  expect(plan.open).toBe(false);
  expect(plan.querySelector("summary")?.textContent).toContain("Fix the race");
  expect(plan.querySelectorAll("code").map((row) => row.textContent)).toEqual([
    "src/search.ts",
    "pnpm test <script>",
  ]);
  expect(plan.querySelector("script")).toBeNull();
  expect(plan.querySelector("button")).toBeNull();
  expect(plan.textContent).toContain("The API changed");
  expect(plan.textContent).not.toContain("检查通过");
  plan.open = true;
  render(
    detail({
      ...state,
      stage: "reviewing",
      history: [{ reason: "blocked", progress: "Missing type" }],
    }),
  );
  expect(host.querySelector(".chat-plan")?.open).toBe(true);
  expect(host.querySelector(".chat-handback")?.textContent).toContain("执行受阻");
  expect(progress.textContent).toBe("Reader · 只读复核进度");
  const result = detail({ ...state, stage: "done" });
  render(result);
  const finished = host.querySelector("details.chat-plan")!;
  expect(finished.open).toBe(false);
  expect(finished.textContent).toContain("pnpm test <script>");
  finished.open = true;
  result.activity.push({ event: "progress", message: "settled" });
  render(result);
  expect(host.querySelector("details.chat-plan")?.open).toBe(true);
});

it("keeps interrupted tools as history, separate from unverified executor reports", () => {
  const { host, progress, render } = mount();
  const state: ChatOrchestration = {
    stage: "executing",
    planner: "lead",
    executor: "writer",
    history: [],
    plan: { kind: "quick", summary: "Update one line." },
  };
  const executing = detail(state);
  executing.activity = [{ event: "progress", message: "fileChange" }];
  executing.conversation[0]!.activity = executing.activity;
  render(executing);
  expect(progress.textContent).toBe("Builder · 按计划执行 · fileChange");
  expect(host.querySelector(".message-checks")).toBeNull();
  const done = detail({
    ...state,
    stage: "done",
    history: [
      {
        reason: "steer",
        steer: "Keep exports",
        progress: "Stopped before edit\nNo file changes yet.",
      },
    ],
  });
  const turn = done.conversation[0]!;
  turn.activity = [
    ...executing.activity,
    { event: "handoff", message: "Stopped before edit" },
    { event: "progress", message: "read_file" },
    { event: "result", message: "succeeded" },
  ];
  turn.reportedChecks = "pnpm test <script> · passed · 1 test";
  render(done);
  expect(
    host
      .querySelector(".chat-activity")
      ?.querySelectorAll("li")
      .map((li) => li.textContent),
  ).toEqual(["fileChange", "read_file"]);
  expect(host.querySelector(".tool-status")).toBeNull();
  const handback = host.querySelector("details.chat-handback")!;
  expect(handback.open).toBe(false);
  expect(handback.querySelector("summary")?.textContent).toContain("Stopped before edit");
  expect(handback.querySelector("summary")?.textContent).not.toContain("No file changes yet.");
  expect(handback.textContent).toContain("No file changes yet.");
  handback.open = true;
  const report = host.querySelector(".message-checks")!;
  expect(report.querySelector("summary")?.textContent).toContain("未独立验证");
  expect(report.querySelector("p")?.textContent).toBe(turn.reportedChecks);
  expect(host.querySelector("script")).toBeNull();
  turn.reportedChecks = null;
  render(done);
  expect(host.querySelector(".message-checks")?.textContent).toBe("执行者未报告检查结果");
  expect(host.querySelector("details.chat-handback")?.open).toBe(true);
  turn.status = "unverified";
  render(done);
  expect(host.querySelector("details.chat-handback")).toBeNull();
  expect(host.querySelector(".chat-handback")?.textContent).toContain("No file changes yet.");
});

it("keeps the user's interruption separate from agent progress and shows a pending stop accurately", () => {
  setLanguage("en", "en");
  const { host, progress, render } = mount();
  const view = detail({
    stage: "stopping",
    planner: "lead",
    executor: "writer",
    history: [
      { reason: "mismatch", progress: "No v1 API" },
      { reason: "steer", steer: "Please keep <button>", progress: "Edited one file" },
      { reason: "verification", progress: "Tests failed" },
      { reason: "checkpoint", progress: "Partial result" },
    ],
  });
  view.conversation[0]!.workers = [
    { phase: "implement", agent: "writer", state: "interrupted", model: "fast" },
  ];
  render(view);
  expect(progress.textContent).toContain("Waiting for");
  expect(host.querySelectorAll(".turn-user").map((row) => row.textContent)).toEqual([
    "Fix the filter",
    "Please keep <button>",
  ]);
  expect(host.querySelector('[data-message="steer"]')?.querySelector("button")).toBeNull();
  expect(host.querySelectorAll(".chat-handback").map((row) => row.textContent)).toEqual([
    "The plan no longer fitsNo v1 API",
    "New guidanceEdited one file",
    "Verification failedTests failed",
    "Progress reviewPartial result",
  ]);
  expect(host.querySelector(".turn-route")?.textContent).toContain("Reader → Builder");
  expect(host.querySelector(".turn-route")?.textContent).toContain("fast");
  expect(host.textContent).not.toContain("Builder → Builder");
});

it("only enables live guidance for one matching, active planner or executor on the latest run", () => {
  for (const stage of ["planning", "reviewing", "executing"] as const) {
    const view = detail({ stage, history: [] });
    const member = view.live!.members[0]!;
    expect(steerTarget(view)).toEqual({ runId: "run", attemptId: "lease" });
    expect(steerTarget({ ...view, status: "blocked" })).toBeUndefined();
    expect(steerTarget({ ...view, cancelRequested: true })).toBeUndefined();
    expect(steerTarget({ ...view, locked: true })).toBeUndefined();
    expect(
      steerTarget({ ...view, live: { messages: [], members: [member, member] } }),
    ).toBeUndefined();
    expect(
      steerTarget({ ...view, live: { messages: [], members: [{ ...member, pending: true }] } }),
    ).toBeUndefined();
    expect(
      steerTarget({ ...view, live: { messages: [], members: [{ ...member, role: "lead" }] } }),
    ).toBeUndefined();
    expect(steerTarget({ ...view, id: "another-turn" })).toBeUndefined();
    expect(
      currentChatPlan({ ...view, fork: { from: "run", source: "other", pending: true } }),
    ).toBeUndefined();
  }
  expect(steerTarget(detail({ stage: "stopping", history: [] }))).toBeUndefined();
});
