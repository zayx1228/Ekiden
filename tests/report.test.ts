import { describe, expect, it } from "vitest";

import { optionsSchema } from "../src/config.js";
import { formatRunDetail, formatRunList } from "../src/report.js";
import type { Attempt, Run, RunListing } from "../src/store.js";

function fakeRun(partial: Partial<Run> = {}): Run {
  const workspace = { root: "", fingerprint: "", head: "", changes: [] };
  return {
    id: "run-1",
    cwd: "C:\\project",
    root: "",
    request: "request",
    options: optionsSchema.parse({ config: {} }),
    initial: workspace,
    checkpoint: workspace,
    phase: "implement",
    status: "running",
    verification: "pending",
    sessions: {},
    fallbackUsed: false,
    tokenSum: 0,
    ...partial,
  };
}

describe("formatRunList", () => {
  it("renders run status, phase, subtask progress and cwd", () => {
    const runs: RunListing[] = [
      {
        id: "run-1",
        phase: "done",
        status: "succeeded",
        cwd: "C:\\project",
        subtaskTotal: 2,
        subtaskSucceeded: 2,
      },
      {
        id: "run-2",
        phase: "implement",
        status: "blocked",
        cwd: "D:\\other",
        subtaskTotal: 0,
        subtaskSucceeded: 0,
      },
    ];
    const text = formatRunList(runs);
    const lines = text.split("\n");

    expect(lines[0]).toMatch(/ID\s+STATUS\s+PHASE\s+SUBTASKS\s+CWD/);
    expect(lines[2]).toContain("run-1");
    expect(lines[2]).toContain("2/2");
    expect(lines[3]).toContain("run-2");
    expect(lines[3]).toContain("blocked");
  });

  it("handles an empty history", () => {
    expect(formatRunList([])).toBe("No runs.");
  });
});

describe("formatRunDetail", () => {
  it("distinguishes missing usage from zero and counts a live snapshot only once", () => {
    const run = fakeRun();
    const attempt: Attempt = {
      id: "1",
      phase: "agent",
      agent: "codex",
      state: "running",
      model: "sol",
    };
    expect(formatRunDetail(run, [attempt])).toContain("usage not reported");
    attempt.usage = { total: 0 };
    expect(formatRunDetail(run, [attempt])).toContain("0 tokens");
    run.tokenSum = 200;
    attempt.usage = { total: 60, cachedInput: 20 };
    const finished: Attempt = { ...attempt, id: "2", state: "succeeded", usage: { total: 200 } };
    const detail = formatRunDetail(run, [finished, attempt]);
    expect(detail).toContain("260 tokens");
    expect(detail).toContain("20 cached input  sol");
  });

  it("renders run state, subtasks and attempt routing", () => {
    const run = fakeRun({
      status: "blocked",
      phase: "implement",
      message: "Workspace changed",
      tokenSum: 123,
      verification: "failed",
      executor: "opencode",
      activeSubtask: "b",
      subtasks: [
        {
          id: "a",
          objective: "Objective a",
          dependencies: [],
          acceptanceCriteria: [],
          status: "succeeded",
          verification: "passed",
        },
        {
          id: "b",
          objective: "Objective b",
          dependencies: ["a"],
          acceptanceCriteria: [],
          status: "running",
        },
      ],
    });
    const attempts: Attempt[] = [
      {
        id: "1",
        phase: "implement",
        agent: "opencode",
        state: "succeeded",
        subtaskId: "a",
        usage: { total: 10 },
      },
    ];
    const text = formatRunDetail({ ...run, cancelRequested: true }, attempts);

    expect(text).toContain("State: blocked · phase implement · 123 tokens");
    expect(text).toContain("Cancellation: requested");
    expect(text).not.toContain("Stop unconfirmed");
    expect(formatRunDetail({ ...run, locked: true }, attempts)).toContain(
      "Stop unconfirmed: the workspace may still change.",
    );
    expect(text).toContain("Message: Workspace changed");
    expect(text).toContain("Verification: failed");
    expect(text).toContain("Active subtask: b");
    expect(text).toContain("  - a [succeeded · passed] Objective a");
    expect(text).toContain("  - b [running] Objective b");
    expect(text).toContain("  - implement  opencode  succeeded  subtask a  10 tokens");
  });

  it("omits the subtask section for legacy single-task runs", () => {
    expect(formatRunDetail(fakeRun(), [])).not.toContain("Subtasks:");
  });
});
