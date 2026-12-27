import { builtinAgentIds } from "../src/agents/registry.js";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished } from "vitest";
import {
  scenarioTable,
  scenarios,
  storeScenario,
  stepCapture,
  readScenario,
  scenarioRequest,
  type Scenario,
} from "../src/scenarios.js";
import {
  storyboard,
  shortStory,
  partOfFrame,
  highlights,
  type Scene,
} from "../src/desktop/storyboard.js";
import type { CruiseResult } from "../src/desktop/contracts.js";

const agent = { action: "agent", agent: "opencode", box: [1, 2, 3, 4], after: 8 };

it("accepts fixed demo actions and rejects arbitrary event targets and agent IDs", () => {
  for (const id of ["auto", ...builtinAgentIds])
    expect(stepCapture.safeParse({ ...agent, agent: id }).success).toBe(true);
  for (const step of [
    { ...agent, action: "start" },
    { ...agent, agent: "test" },
    { ...agent, selector: "#send" },
    { ...agent, action: "file" },
    { ...agent, box: [0, 1, 2, NaN] },
    { ...agent, after: -1 },
    { ...agent, agent: undefined },
  ])
    expect(stepCapture.safeParse(step).success).toBe(false);
  expect(
    scenarioRequest.safeParse({ action: "record", name: "demo", cwd: "outside" }).success,
  ).toBe(false);
});

it("stores baseline and failure pictures only on the detail record and associates exact builds", () => {
  const db = new DatabaseSync(":memory:");
  onTestFinished(() => db.close());
  db.exec(scenarioTable);
  const entry: Scenario = {
    id: randomUUID(),
    name: "Example",
    width: 1000,
    height: 700,
    enabled: true,
    steps: [stepCapture.parse(agent), stepCapture.parse(agent)],
    baseline: { at: 10, build: "A", pictures: ["original", "original2"] },
  };
  const one = "a".repeat(40),
    two = "b".repeat(40);
  const result = (round: number, commit: string) =>
    ({
      round,
      commit,
      runId: randomUUID(),
      verification: "agent",
      editable: false,
    }) as CruiseResult;
  const reports = [result(2, two), result(1, one)];
  storeScenario(db, entry.id, entry);
  expect(storyboard(reports, scenarios(db)).map((scene) => scene.item.commit)).toEqual([one, two]);
  storeScenario(db, entry.id, {
    at: 20,
    build: "B",
    revision: one,
    failed: { step: 1, issue: "moved", picture: "proof" },
    pictures: ["proof"],
  });
  storeScenario(db, entry.id, false);
  const list = scenarios(db);
  expect(list[0]?.enabled).toBe(false);
  expect(JSON.stringify(list)).not.toMatch(/proof|original/);
  expect(readScenario(db, entry.id).latest?.failed?.picture).toBe("proof");
  const frames = storyboard(reports, list);
  expect(frames.map((s) => s.item.commit)).toEqual([one, one, two]);
  expect(frames[1]?.capture).toMatchObject({ index: 0, passed: false });
  expect(storyboard([result(1, one.slice(0, 8))], list)).toHaveLength(1);
  storeScenario(db, entry.id, null);
  expect(() => readScenario(db, entry.id)).toThrow();
});

it("keeps the endpoints, chronology and failed operation in a minute of highlights", () => {
  const full: Scene[] = Array.from({ length: 124 }, (_, i) => ({
    item: { round: i + 1 } as CruiseResult,
  }));
  full[4]!.capture = {
    name: "Test",
    at: 0,
    failedStep: true,
    id: "test",
    index: 0,
    step: stepCapture.parse(agent),
    passed: false,
  };
  const highlights = shortStory(full);
  expect(highlights).toHaveLength(20);
  expect(highlights[0]).toBe(full[0]);
  expect(highlights.at(-1)).toBe(full.at(-1));
  expect(highlights).toContain(full[4]);
  expect(
    highlights.every((scene, i) => !i || full.indexOf(scene) > full.indexOf(highlights[i - 1]!)),
  ).toBe(true);
  expect(shortStory(highlights)).toBe(highlights);
});

it("prefers actual output, and clamps a backwards selection to the scene", () => {
  const files = ["lib.ts", "a.md", "chart.png"].map((path) => ({
    path,
    status: "A",
    added: 1,
    deleted: 0,
  }));
  expect(highlights(files).map((f) => f.path)).toEqual(["chart.png", "a.md", "lib.ts"]);
  expect(files[0]?.path).toBe("lib.ts");
  expect(partOfFrame(0.75, 1.2, -1, 0.5)).toEqual({ left: 0, top: 0.5, width: 0.75, height: 0.5 });
});
