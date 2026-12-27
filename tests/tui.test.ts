import { expect, it } from "vitest";

import { optionsSchema } from "../src/config.js";
import type { Run } from "../src/store.js";
import { registered, type Unregistered } from "./helpers/agents.js";
import { renderDashboard, type Dashboard } from "../src/tui-view.js";

const now = Date.parse("2026-12-10T06:00:00Z");
const cwd = "D:/work/中文项目";
const workspace = { root: cwd, head: "abc", fingerprint: "fp", changes: [] };
const viewport = { width: 112, height: 24, color: false, interactive: true };

function fixture(): Dashboard {
  const run: Run = {
    id: "run-1",
    request: "检查模型状态",
    cwd,
    root: cwd,
    initial: workspace,
    checkpoint: workspace,
    options: optionsSchema.parse({ config: {} }),
    status: "running",
    phase: "implement",
    verification: "pending",
    sessions: {},
    tokenSum: 10,
    fallbackUsed: false,
  };
  return {
    runs: [run],
    selectedId: run.id,
    attempt: {
      id: "try-1",
      agent: "opencode",
      phase: "implement",
      state: "running",
      model: "opencode-go/example",
    },
    workspace: { cwd, root: cwd, branch: "main" },
    agents: {},
    probes: {
      opencode: {
        version: "test",
        authenticated: true,
        models: [],
        quota: {
          status: "ok",
          windows: [{ name: "rolling", usedPercent: 22.5, resetsAt: "2026-12-10T08:00:00Z" }],
        },
      },
      zcode: { error: "Probe failed" },
    },
  };
}

it("renders the live model, workspace and remaining quota with a reset countdown", () => {
  const frame = renderDashboard(fixture(), viewport, now).join("\n");
  expect(frame).toContain("main  ·  " + cwd);
  expect(frame).toContain("Model      opencode-go/example");
  expect(frame).toContain("77.5%");
  expect(frame).toContain("2h 0m");
  expect(frame).toContain("Unavailable · Probe failed");
});

it("fits and sanitizes a narrow terminal, and identifies the last model during tests", () => {
  const dashboard = fixture();
  const run = dashboard.runs[0]!;
  run.request = "\x1b[31m" + "汉".repeat(80) + "\x1b[0m\nnext line";
  run.phase = "test";
  const frame = renderDashboard(dashboard, { ...viewport, width: 70, height: 22 }, now);

  expect(frame.join("\n")).toContain("Last model opencode-go/example");
  expect(frame.join("\n")).not.toContain("\x1b");
  expect(frame.some((line) => line.includes("…"))).toBe(true);
  expect(frame.length).toBeLessThanOrEqual(22);
  for (const line of frame) {
    expect(line.replace(/\p{Script=Han}/gu, "xx").length).toBeLessThanOrEqual(70);
  }
});

it("does not report expired quota or an unrecorded historical model as current", () => {
  const dashboard = fixture();
  delete dashboard.attempt?.model;
  const frame = renderDashboard(dashboard, viewport, Date.parse("2026-12-10T08:00:00Z")).join("\n");
  expect(frame).toContain("Model      —");
  expect(frame).toContain("reset due");
  expect(frame).not.toContain("77.5%");
});

it("shows the pause shortcut and fully visible paused hints across terminal widths", () => {
  const dashboard = fixture();
  dashboard.paused = true;
  for (const width of [48, 60, 112]) {
    const view = { ...viewport, width };
    const activeFooter = renderDashboard(fixture(), view, now).at(-1) ?? "";
    expect(activeFooter).toContain("P Pause");
    expect(activeFooter).not.toContain("PAUSED");
    expect(activeFooter).not.toContain("…");

    const pausedFooter = renderDashboard(dashboard, view, now).at(-1) ?? "";
    expect(pausedFooter).toContain("PAUSED");
    expect(pausedFooter).toContain("P Resume");
    expect(pausedFooter).toContain("R Refresh");
    expect(pausedFooter).toContain("Q Quit");
    expect(pausedFooter).not.toContain("…");
  }
});

it("lists every registered agent and keeps the frame inside the viewport past three", () => {
  const idle = (): Unregistered => ({
    probe: async () => ({
      version: "test",
      authenticated: true,
      models: [],
      quota: { status: "unknown", windows: [] },
    }),
    run: async () => "",
  });
  const dashboard: Dashboard = {
    workspace: { cwd, root: cwd, branch: "main" },
    runs: [],
    // Nothing has reported yet, so the registered agents stand in.
    agents: registered({ codex: idle(), opencode: idle(), zcode: idle(), claude: idle() }),
    probes: {},
  };
  const titles = ["Codex", "OpenCode / Go", "ZCode / Go", "Claude Agent"];
  for (const view of [viewport, { ...viewport, width: 70, height: 22 }]) {
    const frame = renderDashboard(dashboard, view, now);
    for (const title of titles) expect(frame.join("\n")).toContain(title);
    for (const line of frame) expect(line.length).toBeLessThanOrEqual(view.width);
  }
});
