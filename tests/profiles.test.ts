import { expect, it, onTestFinished } from "vitest";
import { buildProfiles } from "../src/desktop/profiles.js";
import { configSchema, optionsSchema } from "../src/config.js";
import { Store } from "../src/store.js";
import { snapshot } from "../src/workspace.js";
import { cruiseRepository } from "./helpers/cruise-repository.js";
import type { RunView, Attempt } from "../src/run.js";

it("compares known outcomes by project, role, difficulty and model without rewarding retries", async () => {
  const f = cruiseRepository("demo");
  const store = new Store(f.root);
  onTestFinished(() => store.close());
  const initial = await snapshot(f.cwd, AbortSignal.timeout(8000));
  const provider = [{ id: "codex", label: "Codex" }];
  for (let i = 0; i < 6; i++) {
    const options = optionsSchema.parse({ mode: "agent", config: configSchema.parse({}) });
    const run = store.create(f.cwd, initial, i < 5 ? "Improve the UI" : "UI architecture", options);
    const attempt = store.begin(run, "codex", undefined, undefined, i === 4 ? "v2" : "v1");
    attempt.state = "interrupted";
    store.saveAttempt(run.id, attempt);
    const retry = store.begin(run, "codex", undefined, undefined, attempt.model);
    retry.state = "succeeded";
    retry.usage = { total: 10 };
    run.status = "succeeded";
    store.checkpoint(run, retry);
    store.release(run);
    if (i < 3) store.feedback(run.id, "accepted");
  }
  const { runs, attempts, feedback } = store.profileHistory(initial.root);
  expect(store.profileHistory(initial.root + "else").runs).toHaveLength(0);
  const get = () => buildProfiles(runs, attempts, feedback, provider, "Improve UI styles").profiles;
  const rows = get();
  expect(rows).toHaveLength(3);
  expect(rows[0]).toMatchObject({
    samples: 4,
    role: "agent",
    model: "v1",
    adopted: 3,
    firm: 3,
    timed: 4,
    metered: 0,
    recommended: true,
  });
  expect(rows[1]?.recommended).toBeUndefined();
  feedback.clear();
  expect(get().some((row) => row.recommended)).toBe(false);
});

it("groups different configured homes without revealing profile IDs or penalizing account switches", () => {
  const run = {
    id: "r",
    request: "UI",
    status: "succeeded",
    review: "PASS",
    autopilot: { commit: "abc" },
    options: {
      config: { accountPools: { codex: [{ id: "private-one" }, { id: "private-two" }] } },
    },
  } as RunView;
  const attempts: Attempt[] = [
    { id: "a", phase: "implement", agent: "codex-private-one", state: "succeeded", model: "m" },
    { id: "b", phase: "repair", agent: "codex-private-two", state: "succeeded", model: "m" },
  ];
  const data = buildProfiles(
    [run],
    new Map([["r", attempts]]),
    new Map(),
    [{ id: "codex", label: "Codex" }],
    "UI",
  );
  expect(JSON.stringify(data)).not.toContain("private");
  expect(data.profiles.find((row) => row.role === "implement")).toMatchObject({
    label: "Codex",
    positive: 1,
    delivered: 1,
  });
});

it("keeps interrupted turns out of performance scores even if another agent finished", () => {
  const run = {
    id: "r",
    request: "Review UI",
    status: "succeeded",
    review: "PASS",
    options: { config: {} },
  } as RunView;
  const turns: Attempt[] = [
    { id: "one", phase: "review", agent: "old", state: "interrupted" },
    { id: "two", phase: "review", agent: "new", state: "succeeded" },
  ];
  const data = buildProfiles(
    [run],
    new Map([[run.id, turns]]),
    new Map([[run.id, "accepted"]]),
    [],
    "Review UI",
  );
  expect(data.profiles).toHaveLength(1);
  expect(data.profiles[0]).toMatchObject({ role: "review", positive: 1, samples: 1 });
});

it("counts a valid block without leaking native sessions or private model paths", () => {
  const run = {
    id: "a",
    request: "review UI",
    status: "blocked",
    review: "BLOCK\nWrong font",
    options: { config: {} },
  } as RunView;
  const rows: Attempt[] = [
    {
      id: "1",
      phase: "review",
      state: "succeeded",
      agent: "x",
      sessionId: "private",
      model: "test",
    },
    { id: "2", phase: "plan", state: "succeeded", agent: "x", model: "/private/directory" },
    { id: "3", phase: "review", state: "failed", agent: "z", beforeTurn: true },
  ];
  const report = buildProfiles(
    [run],
    new Map([["a", rows]]),
    new Map(),
    [{ id: "x", label: "X" }],
    "review UI",
  );
  expect(report.profiles).toHaveLength(1);
  expect(report.profiles[0]).toMatchObject({
    role: "review",
    positive: 1,
    passed: 0,
    delivered: 0,
  });
  expect(JSON.stringify(report)).not.toContain("private");
});

it("does not credit the original executor for a replacement's repair or count provider outages", () => {
  const run = {
    id: "r",
    request: "UI",
    status: "succeeded",
    review: "PASS",
    autopilot: { commit: "abc" },
    options: { config: {} },
  } as RunView;
  const attempts: Attempt[] = [
    { id: "a", phase: "implement", agent: "a", state: "succeeded", model: "old" },
    { id: "b", phase: "repair", agent: "a", state: "failed", failureKind: "transport" },
    { id: "c", phase: "repair", agent: "b", state: "succeeded", model: "new" },
  ];
  const data = buildProfiles(
    [run],
    new Map([["r", attempts]]),
    new Map([["r", "accepted"]]),
    [],
    "UI",
  );
  expect(data.profiles).toHaveLength(2);
  expect(data.profiles.find((p) => p.model === "old")).toMatchObject({
    positive: 0,
    delivered: 0,
    adopted: 0,
  });
  expect(data.profiles.find((p) => p.model === "new")).toMatchObject({
    positive: 1,
    delivered: 1,
    adopted: 1,
  });
  run.options.mode = "agent";
  expect(buildProfiles([run], new Map([["r", attempts]]), new Map(), [], "UI").profiles).toEqual(
    [],
  );
});
