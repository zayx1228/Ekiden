import { describe, expect, it } from "vitest";

import { optionsSchema } from "../src/config.js";
import { allSucceeded, ensureSubtasks, nextRunnable, parseSubtaskPlan } from "../src/plan.js";
import type { Run, Subtask } from "../src/store.js";

function fakeRun(partial: Partial<Run> = {}): Run {
  const workspace = { root: "", fingerprint: "", head: "", changes: [] };
  return {
    id: "run",
    cwd: "",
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

function task(id: string, dependencies: string[] = []): Subtask {
  return { id, objective: id, dependencies, acceptanceCriteria: [], status: "pending" };
}

describe("parseSubtaskPlan", () => {
  it("requires an unambiguous autonomous decision and preserves workflow parsing", () => {
    const stop = '{"subtasks": []}';
    expect(parseSubtaskPlan(stop)).toBeUndefined();
    expect(parseSubtaskPlan("\n```json\n" + stop + "\n```", "autopilot")).toEqual([]);
    const candidate = '{"subtasks":[{"id":"1","objective":"example"}]}';
    for (const text of [
      "example: " + candidate,
      stop + candidate,
      '{"subtasks":[],"error":"failed"}',
      '{"subtasks":[],"needsInput":" "}',
      '{"subtasks":[{"id":"1","objective":"edit"}],"needsInput":"Ambiguous"}',
    ])
      expect(parseSubtaskPlan(text, "autopilot")).toBeUndefined();
  });

  it("parses a fenced plan with prose and normalizes duplicates", () => {
    const plan = parseSubtaskPlan(
      [
        "Here is the plan:",
        "```json",
        JSON.stringify({
          subtasks: [
            {
              id: "a",
              objective: "Create a",
              dependencies: [],
              acceptanceCriteria: ["a exists"],
            },
            {
              id: "b",
              objective: "Create b",
              dependencies: ["a", "a"],
              acceptanceCriteria: ["b exists"],
            },
          ],
        }),
        "```",
        "Ready.",
      ].join("\n"),
    );

    expect(plan?.map(({ id, status }) => ({ id, status }))).toEqual([
      { id: "a", status: "pending" },
      { id: "b", status: "pending" },
    ]);
    expect(plan?.[1]?.dependencies).toEqual(["a"]);
  });

  it("parses a bare JSON object surrounded by prose", () => {
    const plan = parseSubtaskPlan(
      'The plan is {"subtasks":[{"id":"main","objective":"Fix it"}]} and nothing else.',
    );

    expect(plan).toMatchObject([
      { id: "main", objective: "Fix it", dependencies: [], acceptanceCriteria: [] },
    ]);
  });

  it("rejects duplicate ids, missing dependencies, cycles and oversized plans", () => {
    expect(
      parseSubtaskPlan('{"subtasks":[{"id":"a","objective":"A"},{"id":"a","objective":"B"}]}'),
    ).toBeUndefined();
    expect(
      parseSubtaskPlan('{"subtasks":[{"id":"a","objective":"A","dependencies":["missing"]}]}'),
    ).toBeUndefined();
    expect(
      parseSubtaskPlan(
        '{"subtasks":[{"id":"a","objective":"A","dependencies":["b"]},{"id":"b","objective":"B","dependencies":["a"]}]}',
      ),
    ).toBeUndefined();
    const tooMany = Array.from({ length: 13 }, (_, index) => ({
      id: String(index),
      objective: "Task " + String(index),
    }));
    expect(parseSubtaskPlan(JSON.stringify({ subtasks: tooMany }))).toBeUndefined();
  });

  it("returns undefined for a plain text plan", () => {
    expect(parseSubtaskPlan("Read the project and change value.txt.")).toBeUndefined();
  });
});

describe("subtask selection", () => {
  it("selects the first pending task whose dependencies succeeded", () => {
    const run = fakeRun({
      subtasks: [task("b", ["a"]), task("a"), task("c")],
    });

    expect(nextRunnable(run)?.id).toBe("a");
    run.subtasks![1]!.status = "succeeded";
    expect(nextRunnable(run)?.id).toBe("b");
    expect(allSucceeded(run)).toBe(false);
  });

  it("synthesizes a single running task for legacy or direct runs", () => {
    const direct = fakeRun();
    ensureSubtasks(direct);
    expect(direct).toMatchObject({
      activeSubtask: "main",
      subtasks: [{ id: "main", objective: "request", status: "running" }],
    });

    const planning = fakeRun({ phase: "plan" });
    ensureSubtasks(planning);
    expect(planning.subtasks).toBeUndefined();

    const reviewing = fakeRun({ phase: "review", verification: "passed" });
    ensureSubtasks(reviewing);
    expect(reviewing).toMatchObject({
      subtasks: [{ id: "main", status: "succeeded", verification: "passed" }],
    });
    expect(reviewing.activeSubtask).toBeUndefined();
  });
});
