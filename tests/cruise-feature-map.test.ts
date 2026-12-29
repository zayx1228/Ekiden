import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  AgentFailure,
  type AgentAdapter,
  type ProbeOptions,
  type RunRequest,
} from "../src/adapters/types.js";
import { runAutopilot, resumeAutopilot, type AutopilotOptions } from "../src/autopilot.js";
import { featureMapSchema, featureProgress, type FeatureMap } from "../src/cruise-feature-map.js";
import { cruiseExitCode } from "../src/cruise-supervisor.js";
import { cruiseStop } from "../src/cruise-results.js";
import { cruiseContext, cruiseNotice } from "../src/cli-cruise-ending.js";
import { cruiseBrief } from "../src/desktop/cruise-report.js";
import { reportSummary } from "../src/desktop/cruise-records.js";
import { parsePlanDecision } from "../src/plan.js";
import { Store } from "../src/store.js";
import { workspaceKey } from "../src/workspace.js";
import { registered, specFor } from "./helpers/agents.js";
import { config, plan, signedIn } from "./helpers/cruise-agents.js";
import { reuseCruiseProbes } from "./helpers/cruise-probes.js";
import { testRepository } from "./helpers/cruise-repository.js";

vi.setConfig({ testTimeout: 90_000 });
const entry = (id: string, dependencies: string[] = []) => ({
  id,
  dependencies,
  objective: "Verify " + id,
  acceptanceCriteria: [id + ".txt contains ready"],
});
const chain = [entry("end", ["start"]), entry("start")];
const select = (id: string) => JSON.stringify({ feature_id: id });
const verdict = "PASS\n[A1] Checked the contents of the feature file";

function reviewMap({ prompt }: RunRequest) {
  const context = JSON.parse(prompt.slice(prompt.indexOf('{\n  "version": 2'))) as {
    featureMap?: (FeatureMap[number] & { integrationCheck?: string })[];
  };
  return context.featureMap ?? [];
}

function fixture(graph: FeatureMap = chain) {
  const repo = testRepository({
    "existing.txt": "ready",
    "README.md": "Implement the planned features.\n",
    "verify.cjs": [
      "const fs = require('node:fs');",
      "for (const file of fs.readdirSync('.').filter(file => file.endsWith('.txt'))) {",
      "  if (fs.readFileSync(file, 'utf8') !== 'ready') process.exit(1);",
      "}",
      "if (fs.existsSync('end.txt') && !fs.existsSync('start.txt')) process.exit(1);",
    ].join("\n"),
  });
  reuseCruiseProbes(repo.cwd);
  const directory = join(repo.root, "state");
  let store = new Store(directory);
  onTestFinished(() => store.close());
  const cruiseId = randomUUID();
  const latest = () => store.latestCruiseRun(cruiseId)!;
  const planner = vi.fn(async (_request: RunRequest) => {
    const progress = featureProgress(latest());
    return progress ? select(progress.nextId!) : JSON.stringify({ feature_map: graph });
  });
  const writer = vi.fn(async ({ cwd }: RunRequest) => {
    writeFileSync(join(cwd, latest().subtasks![0]!.id + ".txt"), "ready");
    return "Done. Private writer transcript";
  });
  const reviewer = vi.fn(async (request: RunRequest) => {
    const { cwd } = request;
    const file = latest().subtasks![0]!.id + ".txt";
    const path = join(cwd, file);
    if (!existsSync(path) || readFileSync(path, "utf8") !== "ready")
      return "BLOCK\nThe expected output is missing from " + file;
    const lines = [verdict + " " + file];
    for (const { id, integrationCheck } of reviewMap(request)) {
      if (!integrationCheck) continue;
      const prior = join(cwd, id + ".txt");
      if (!existsSync(prior) || readFileSync(prior, "utf8") !== "ready")
        return "BLOCK\nRegression in " + id + ".txt";
      lines.push(integrationCheck + " " + id + " " + id + ".txt still contains ready");
    }
    return lines.join("\n");
  });
  const inspection = vi.fn(() => true);
  const fake = (action: typeof planner) => ({
    run: (async (request, emit) => {
      const reply = await action(request);
      if (request.readOnlyPlanning && request.role === "review") {
        emit({
          type: "progress",
          text: "Codex tool read_file",
          ...(inspection() && { inspection: true }),
        });
      }
      return reply;
    }) satisfies AgentAdapter["run"],
    probe: async () => signedIn,
  });
  const adapters = registered({
    zcode: fake(planner),
    opencode: fake(writer),
    codex: fake(reviewer),
  });
  const common = () => ({
    store,
    adapters,
    signal: AbortSignal.timeout(75_000),
    publish: () => {},
  });
  return {
    ...repo,
    get store() {
      return store;
    },
    latest,
    inspection,
    planner,
    writer,
    reviewer,
    cruiseId,
    start: (extra: Partial<AutopilotOptions> = {}) =>
      runAutopilot({
        ...common(),
        cwd: repo.cwd,
        cruiseId,
        duration: 3_600_000,
        maxRounds: 8,
        task: "Deliver the planned features",
        config: config({
          testCommands: [[process.execPath, "verify.cjs"]],
          autopilotRepairLimit: 1,
        }),
        ...extra,
      }),
    resume: (automatic: boolean, answer?: string) => {
      store.close();
      store = new Store(directory);
      return resumeAutopilot({
        ...common(),
        run: latest(),
        automatic,
        ...(answer && { answer: { index: 0, text: answer } }),
      });
    },
  };
}

describe("the feature map contract", () => {
  it.each(["missing task", "missing commands"])(
    "keeps ordinary cruises unchanged with %s",
    async (absent) => {
      const options =
        absent === "missing task" ? { task: undefined } : { config: config({ testCommands: [] }) };
      const legacy = fixture();
      legacy.planner.mockResolvedValueOnce(plan("Ordinary one-step change"));
      const result = await legacy.start({ ...options, maxRounds: 1 });
      expect(result).toEqual({ rounds: 1, commits: 1, failures: 0, stopReason: "maxRounds" });
      expect(legacy.planner.mock.calls[0]![0].prompt).not.toContain('"feature_map"');
      expect(legacy.latest().autopilot?.featureMap).toBeUndefined();
      expect(legacy.latest().verification).toBe("agent");
      expect(legacy.store.attempts(legacy.latest().id).map((attempt) => attempt.phase)).toEqual([
        "plan",
        "implement",
        "review",
        "commit",
      ]);
      const unsolicited = fixture();
      expect(await unsolicited.start(options)).toMatchObject({
        rounds: 1,
        commits: 0,
        stopReason: "configuration",
      });
      expect(unsolicited.latest().autopilot?.featureMap).toBeUndefined();
      expect(unsolicited.writer).not.toHaveBeenCalled();
      expect(unsolicited.reviewer).not.toHaveBeenCalled();
      expect(unsolicited.git("status", "--porcelain")).toBe("");
    },
  );

  it("rejects unbounded, ambiguous, cyclic, unsafe or self-certifying maps", () => {
    const first = entry("a");
    for (const map of [
      [],
      [first, first],
      [first, entry("b", ["c"])],
      [entry("a", ["a"])],
      [entry("a", ["b"]), entry("b", ["a"])],
      [first, entry("b", ["a", "a"])],
      [{ ...first, acceptanceCriteria: [] }],
      [{ ...first, objective: "Bearer private-secret" }],
      [{ ...first, objective: "/Users/me/private.txt" }],
      [{ ...first, id: "unsafe\nselector" }],
      [{ ...first, verification: "passed" }],
      [{ ...first, status: "verified" }],
      [{ ...first, command: ["echo", "unchecked"] }],
      [first, { ...entry("b"), objective: "  VERIFY    a " }],
      Array.from({ length: 33 }, (_, i) => entry(String(i))),
      Array.from({ length: 20 }, (_, i) => ({
        ...entry(String(i)),
        objective: "长".repeat(300) + i,
      })),
    ]) {
      expect(featureMapSchema.safeParse(map).success).toBe(false);
      expect(parsePlanDecision(JSON.stringify({ feature_map: map }), "autopilot")).toBeUndefined();
    }
    for (const text of [
      JSON.stringify({ feature_map: chain, subtasks: [] }),
      JSON.stringify({ feature_id: "end", needsInput: "choose?" }),
      JSON.stringify({ feature_map: chain, feature_id: "end" }),
      "example: " + JSON.stringify({ feature_map: chain }),
    ])
      expect(parsePlanDecision(text, "autopilot")).toBeUndefined();
  });

  it("requires a valid scope and configured suite before an explicit launch", async () => {
    const f = fixture();
    await expect(f.start({ featureMap: [] })).rejects.toThrow("Invalid feature map");
    await expect(f.start({ featureMap: chain, task: undefined })).rejects.toThrow("cruise task");
    await expect(
      f.start({ featureMap: chain, config: config({ testCommands: [] }) }),
    ).rejects.toThrow("testCommands");
    expect(f.store.recent()).toEqual([]);
    expect(f.planner).not.toHaveBeenCalled();
  });
});

describe("a persistent map with real Git, SQLite and host-run checks", () => {
  it.each([0, 2])(
    "counts an explicit map when a %i ms deadline expires before the first insert",
    async (duration) => {
      const f = fixture();
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      onTestFinished(() => clock.mockRestore());
      // The second cancellation poll precedes the last admission check after Git preflight.
      const polls = vi
        .spyOn(f.store, "cruiseCancelRequested")
        .mockReturnValueOnce(false)
        .mockImplementation(() => {
          clock.mockReturnValue(now + duration);
          return false;
        });
      const result = await f.start({ duration, featureMap: chain });
      expect(polls).toHaveBeenCalledTimes(duration ? 2 : 0);
      expect(result).toEqual({
        rounds: 0,
        commits: 0,
        failures: 0,
        stopReason: "deadline",
        features: { verified: 0, total: 2, blocked: 0 },
      });
      expect(cruiseExitCode(result)).toBe(1);
      expect(f.store.recent()).toEqual([]);
      expect(f.planner).not.toHaveBeenCalled();
    },
  );

  it("gives the actual planner and auditor isolated file tools without carrying those restrictions into the writer", async () => {
    const f = fixture([entry("start")]);
    const probes: [string, boolean][] = [];
    const restricted = (id: string, run: typeof f.planner) => {
      const spec = specFor(id);
      return {
        run: (async (request, emit) => {
          if (request.readOnlyPlanning)
            emit({ type: "progress", text: "Read fixture", inspection: true });
          return run(request);
        }) satisfies AgentAdapter["run"],
        probe: async (_cwd: string, _signal?: AbortSignal, options?: ProbeOptions) => {
          probes.push([id, !!options?.readOnlyPlanning]);
          return signedIn;
        },
        spec: { ...spec, capabilities: { ...spec.capabilities, readOnlyPlanning: true } },
      };
    };
    const result = await f.start({
      adapters: registered({
        zcode: restricted("zcode", f.planner),
        opencode: restricted("opencode", f.writer),
        codex: restricted("codex", f.reviewer),
      }),
    });
    expect(result.stopReason).toBe("feature map complete");
    expect(probes).toEqual([
      ["zcode", true],
      ["opencode", false],
      ["codex", true],
    ]);
    for (const agent of [f.planner, f.reviewer]) {
      const request = agent.mock.calls[0]![0];
      expect(request.readOnlyPlanning).toBe(true);
      expect(request).not.toHaveProperty("sessionId");
      expect(request.tools).toBeUndefined();
      expect(request.confirmCommand).toBeUndefined();
      expect(request.channel).toBeUndefined();
    }
    expect(f.planner.mock.calls[0]![0].prompt).toContain("Inspect the relevant files");
    expect(f.writer.mock.calls[0]![0].readOnlyPlanning).toBeUndefined();
  });

  it("requires a successful inspection for each isolated feature review and retries review alone", async () => {
    const f = fixture();
    f.inspection.mockReturnValueOnce(true).mockReturnValueOnce(false);
    const blocked = await f.start();
    expect(blocked).toMatchObject({ commits: 1, rounds: 2, stopReason: "review blocked" });
    const latest = f.latest();
    expect(latest.message).toMatch(/inspection|只读检查/i);
    expect(cruiseStop(latest)).toEqual({ reason: "review-unavailable", phase: "review" });
    expect(
      cruiseNotice(
        latest,
        cruiseContext(f.store, latest),
        f.store.attempts(latest.id),
        undefined,
        false,
      ),
    ).toContain("resume " + latest.id);
    expect(latest.review).toBeUndefined();
    expect(latest.autopilot?.reviewedFingerprint).toBeUndefined();
    expect(featureProgress(latest)).toMatchObject({ verified: 1, complete: false });
    expect(f.store.attempts(latest.id).at(-1)).toMatchObject({ phase: "review", state: "failed" });
    expect(f.writer).toHaveBeenCalledTimes(2);
    expect((await f.resume(true)).stopReason).toBe("round not resumable");
    expect(f.reviewer).toHaveBeenCalledTimes(2);
    expect((await f.resume(false)).stopReason).toBe("feature map complete");
    expect(f.writer).toHaveBeenCalledTimes(2);
    expect(f.reviewer).toHaveBeenCalledTimes(3);
    expect(f.git("rev-list", "--count", "HEAD")).toBe("3");
  });
  it("reports cancellation arriving with the last receipt without losing that commit", async () => {
    const f = fixture([entry("start")]);
    const result = await f.start({
      publish({ event }) {
        if (event === "commit") f.store.requestCancel(f.cruiseId);
      },
    });
    expect(result).toMatchObject({
      rounds: 1,
      commits: 1,
      stopReason: "cancelled",
      features: { verified: 1 },
    });
    expect(cruiseExitCode(result)).toBe(130);
    expect((await f.resume(true)).stopReason).toBe("cancelled");
    expect(f.writer).toHaveBeenCalledTimes(1);
  });
  it("orders dependencies, verifies each feature and stops without a final empty turn", async () => {
    const f = fixture();
    const result = await f.start();
    expect(result).toMatchObject({
      rounds: 2,
      commits: 2,
      failures: 0,
      stopReason: "feature map complete",
      features: { verified: 2, total: 2, blocked: 0 },
    });
    expect(cruiseExitCode(result)).toBe(0);
    expect(f.planner).toHaveBeenCalledTimes(2);
    expect(f.planner.mock.calls[0]![0].prompt).toContain('"feature_map"');
    const [last, first] = f.store.recent();
    const incomplete = structuredClone(last!);
    Reflect.deleteProperty(incomplete.autopilot!.featureMap!.features[0]!, "dependencies");
    expect(featureProgress(incomplete)).toBeUndefined();
    const outOfOrder = structuredClone(last!);
    outOfOrder.autopilot!.featureMap!.verified[0]!.id = "end";
    expect(featureProgress(outOfOrder)).toBeUndefined();
    expect(featureProgress(first!)).toMatchObject({ verified: 1, complete: false, nextId: "end" });
    expect(featureProgress(last!)).toMatchObject({
      verified: 2,
      complete: true,
      pending: 0,
      items: [
        {
          id: "end",
          status: "verified",
          runId: last!.id,
          round: 2,
          commit: last!.autopilot!.commit,
        },
        {
          id: "start",
          status: "verified",
          runId: first!.id,
          round: 1,
          commit: first!.autopilot!.commit,
        },
      ],
    });
    for (const item of [first!, last!]) {
      expect(f.store.attempts(item.id).map(({ phase }) => phase)).toEqual([
        "plan",
        "implement",
        "test",
        "review",
        "commit",
      ]);
      expect(item.tests).toContain("verify.cjs");
      expect(item.verifiedFingerprint).toBe(item.autopilot!.reviewedFingerprint);
      expect(item.verifiedFingerprint).toBe(item.subtasks![0]!.implemented);
    }
    expect(f.git("show", "HEAD:end.txt")).toBe("ready");
    expect(f.git("show", "HEAD~1:start.txt")).toBe("ready");
    for (const agent of [f.planner, f.writer, f.reviewer]) {
      const prompt = agent.mock.calls[1]![0].prompt;
      expect(prompt).toContain(first!.autopilot!.commit);
      expect(prompt).not.toContain(first!.id);
      if (agent !== f.reviewer) expect(prompt).not.toContain("Private writer transcript");
    }
    expect((await f.resume(true)).stopReason).toBe("feature map complete");
    expect(f.writer).toHaveBeenCalledTimes(2);
  });

  it("retains incomplete status when the cap stops a healthy cruise", async () => {
    const f = fixture();
    const result = await f.start({ maxRounds: 1, featureMap: chain });
    expect(result).toMatchObject({
      rounds: 1,
      commits: 1,
      stopReason: "maxRounds",
      features: { verified: 1, total: 2 },
    });
    expect(cruiseExitCode(result)).toBe(1);
    expect(featureProgress(f.latest())).toMatchObject({ nextId: "end", complete: false });
    expect((await f.resume(true)).stopReason).toBe("maxRounds");
    expect(f.writer).toHaveBeenCalledTimes(1);
  });

  it("accepts a no-change outcome only after tests and review and continues to its dependent", async () => {
    const f = fixture([entry("existing"), entry("new", ["existing"])]);
    f.writer.mockResolvedValueOnce("Already covered");
    const result = await f.start();
    expect(result).toMatchObject({ rounds: 2, commits: 1, stopReason: "feature map complete" });
    const [last, prior] = f.store.recent();
    expect(prior?.autopilot?.noWork).toBe(true);
    expect(f.store.attempts(prior!.id).map(({ phase }) => phase)).toEqual([
      "plan",
      "implement",
      "test",
      "review",
    ]);
    expect(featureProgress(last!)?.items[0]).toMatchObject({
      id: "existing",
      unchanged: true,
      status: "verified",
      runId: prior!.id,
    });
    expect(featureProgress(last!)?.items[0]).not.toHaveProperty("blockedBy");
    expect(f.git("show", "HEAD:new.txt")).toBe("ready");
  });

  it("preserves a partial map on manual cancellation and resumes from the latest tested commit", async () => {
    const f = fixture();
    const result = await f.start({
      publish({ event }) {
        if (event === "commit") f.store.requestCancel(f.cruiseId);
      },
    });
    expect(result).toMatchObject({ rounds: 1, commits: 1, stopReason: "cancelled" });
    expect(featureProgress(f.latest())).toMatchObject({ nextId: "end", verified: 1 });
    expect((await f.resume(true)).stopReason).toBe("cancelled");
    expect(f.writer).toHaveBeenCalledTimes(1);
    expect((await f.resume(false)).stopReason).toBe("feature map complete");
    expect(f.writer).toHaveBeenCalledTimes(2);
    expect(f.git("rev-list", "--count", "HEAD")).toBe("3");
  });

  it("honors a priority request and an exact exclusion without treating either as a passed feature", async () => {
    const f = fixture([...chain, entry("other")]);
    f.reviewer.mockImplementationOnce(async () => {
      for (const [kind, text] of [
        ["skip", "Verify end"],
        ["task", "Do the priority check"],
      ] as const) {
        f.store.changeCruiseNote(workspaceKey(f.cwd), {
          action: "add",
          cruiseId: f.cruiseId,
          version: f.store.inbox(f.cruiseId).version,
          kind,
          text,
        });
      }
      return verdict;
    });
    f.planner
      .mockResolvedValueOnce(JSON.stringify({ feature_map: [...chain, entry("other")] }))
      .mockResolvedValueOnce(plan("Do the priority check"));
    const result = await f.start();
    expect(result).toMatchObject({
      rounds: 3,
      commits: 3,
      stopReason: "feature map blocked",
      features: { verified: 2, blocked: 1 },
    });
    expect(cruiseExitCode(result)).toBe(1);
    expect(f.store.recent()[1]?.request).toBe("Do the priority check");
    expect(f.store.recent()[1]?.autopilot?.featureId).toBeUndefined();
    expect(f.store.recent()[1]?.verification).toBe("passed");
    expect(existsSync(f.path("end.txt"))).toBe(false);
    expect(
      reviewMap(f.reviewer.mock.calls[2]![0]).filter((item) => item.integrationCheck),
    ).toMatchObject([{ id: "start", integrationCheck: "[I1]" }]);
    expect(featureProgress(f.latest())?.items[0]).toMatchObject({ id: "end", status: "blocked" });
  });

  it("replans after an empty answer without releasing a dependency or consuming a writer", async () => {
    const f = fixture();
    f.planner
      .mockResolvedValueOnce(JSON.stringify({ feature_map: chain }))
      .mockResolvedValueOnce(JSON.stringify({ subtasks: [], noTaskReason: "already-covered" }))
      .mockResolvedValueOnce(select("start"));
    const result = await f.start();
    expect(result).toMatchObject({ rounds: 4, commits: 2, stopReason: "feature map complete" });
    expect(f.writer).toHaveBeenCalledTimes(2);
    const [, duplicate, empty] = f.store.recent();
    for (const run of [duplicate!, empty!]) {
      expect(run.status).toBe("blocked");
      expect(run.autopilot?.noWork).toBeUndefined();
      expect(featureProgress(run)).toMatchObject({ nextId: "end", verified: 1, complete: false });
    }
  });

  it("caps invalid selections and never runs a blocked feature, an alternate graph or arbitrary work", async () => {
    const f = fixture();
    f.planner
      .mockResolvedValueOnce(select("end"))
      .mockResolvedValueOnce(JSON.stringify({ feature_map: [entry("new")] }))
      .mockResolvedValueOnce(plan("Unrelated task"));
    const result = await f.start({ featureMap: chain });
    expect(result).toMatchObject({
      rounds: 3,
      commits: 0,
      failures: 3,
      stopReason: "3 consecutive failures",
    });
    expect(f.writer).not.toHaveBeenCalled();
    expect(featureProgress(f.latest())).toMatchObject({ nextId: "start", verified: 0 });
  });

  it("resumes a planned question in the same round with no automatic dispatch", async () => {
    const f = fixture();
    f.planner.mockResolvedValueOnce(JSON.stringify({ subtasks: [], needsInput: "Which files?" }));
    expect((await f.start({ featureMap: chain })).stopReason).toBe("needs input");
    const id = f.latest().id;
    expect((await f.resume(true)).stopReason).toBe("needs input");
    expect(f.writer).not.toHaveBeenCalled();
    expect((await f.resume(false, "Project files only")).stopReason).toBe("feature map complete");
    expect(f.store.recent().at(-1)?.id).toBe(id);
    expect(f.planner.mock.calls[1]![0].prompt).toContain("Project files only");
  });
});

describe("feature evidence and recovery boundaries", () => {
  it("rechecks the entire delivered map when a queued priority request writes after the last feature", async () => {
    const f = fixture([entry("start")]);
    f.planner
      .mockResolvedValueOnce(JSON.stringify({ feature_map: [entry("start")] }))
      .mockResolvedValueOnce(plan("Add one priority file", ["one.txt contains ready"]));
    f.reviewer
      .mockImplementationOnce(async () => {
        f.store.changeCruiseNote(workspaceKey(f.cwd), {
          action: "add",
          cruiseId: f.cruiseId,
          version: 0,
          kind: "task",
          text: "Add one priority file",
        });
        return verdict;
      })
      .mockResolvedValueOnce("PASS\n[A1] one.txt is ready");
    const result = await f.start();
    expect(result).toMatchObject({ rounds: 2, commits: 1, stopReason: "review blocked" });
    expect(cruiseExitCode(result)).toBe(1);
    expect(f.latest().autopilot?.featureId).toBeUndefined();
    expect(featureProgress(f.latest())?.complete).toBe(false);
    expect(cruiseStop(f.latest())).toEqual({ reason: "review-blocked", phase: "review" });
    expect(reviewMap(f.reviewer.mock.calls[1]![0])).toMatchObject([
      { id: "start", integrationCheck: "[I1]" },
    ]);
    expect(f.reviewer).toHaveBeenCalledTimes(2);
    expect(f.git("rev-list", "--count", "HEAD")).toBe("2");
    expect(readFileSync(f.path("one.txt"), "utf8")).toBe("ready");
    expect((await f.resume(false)).stopReason).toBe("feature map complete");
    expect(featureProgress(f.latest())?.complete).toBe(true);
    expect(f.writer).toHaveBeenCalledTimes(2);
    expect(f.git("show", "HEAD:one.txt")).toBe("ready");
  });

  it("checks all 31 prior outcomes in map order at the limit with one review per feature", async () => {
    const features = Array.from({ length: 32 }, (_, i) =>
      entry("m" + i, i ? ["m" + (i - 1)] : []),
    ).reverse();
    const f = fixture(features);
    const result = await f.start({ maxRounds: 32, signal: AbortSignal.timeout(300_000) });
    expect(result).toMatchObject({
      rounds: 32,
      commits: 32,
      stopReason: "feature map complete",
      features: { total: 32, verified: 32 },
    });
    expect(f.reviewer).toHaveBeenCalledTimes(32);
    expect(f.writer).toHaveBeenCalledTimes(32);
    expect(f.git("rev-list", "--count", "HEAD")).toBe("33");
    for (const [request] of f.reviewer.mock.calls.slice(0, -1))
      expect(reviewMap(request).some((item) => item.integrationCheck)).toBe(false);
    const checks = reviewMap(f.reviewer.mock.calls[31]![0]);
    expect(Buffer.byteLength(JSON.stringify(checks))).toBeLessThanOrEqual(24 * 1024);
    expect(checks).toMatchObject(features);
    expect(checks[0]).not.toHaveProperty("integrationCheck");
    for (let i = 1; i <= 31; i++)
      expect(checks[i]).toMatchObject({ id: "m" + (31 - i), integrationCheck: "[I" + i + "]" });
    const last = f.latest();
    expect(featureProgress(last)?.complete).toBe(true);
    const review = last.review!;
    const line = "[I31] m0 m0.txt still contains ready";
    expect(review).toContain(line);
    for (const invalid of [
      "",
      "[I31?] m0 manual",
      "[I31] m0 PASS",
      "[I31] m0",
      "[I31] m30 m0.txt still contains ready",
      "[I31] m0 m1.txt still contains ready",
      "[I31] m0 Bearer private-secret",
      line + "\n" + line,
      line + "\n[I32] m31 unrelated",
      line + "x".repeat(16_000),
    ])
      expect(featureProgress({ ...last, review: review.replace(line, invalid) })).toMatchObject({
        verified: 31,
        blocked: 1,
        complete: false,
      });
    expect((await f.resume(true)).stopReason).toBe("feature map complete");
    expect(f.reviewer).toHaveBeenCalledTimes(32);
  }, 330_000);

  it("rejects a final PASS limited to B after B broke A outside the project suite", async () => {
    const f = fixture([entry("a"), entry("b", ["a"])]);
    f.writer
      .mockImplementationOnce(async ({ cwd }) => {
        writeFileSync(join(cwd, "a.txt"), "ready");
        return "a ready";
      })
      .mockImplementationOnce(async ({ cwd }) => {
        writeFileSync(join(cwd, "b.txt"), "ready");
        writeFileSync(join(cwd, "a.txt"), "regressed");
        return "b ready";
      });
    f.reviewer.mockImplementation(async ({ cwd }) => {
      const id = f.latest().autopilot!.featureId!;
      const value = readFileSync(join(cwd, id + ".txt"), "utf8");
      return "PASS\n[A1] " + id + ".txt contains " + value;
    });
    const result = await f.start({
      madRun: true,
      config: config({
        testCommands: [
          [
            process.execPath,
            "-e",
            "const fs=require('node:fs');if(fs.existsSync('b.txt')&&fs.readFileSync('b.txt','utf8')!=='ready')process.exit(1)",
          ],
        ],
      }),
    });
    expect(result).toMatchObject({
      rounds: 2,
      commits: 1,
      stopReason: "review blocked",
      features: { verified: 1, total: 2, blocked: 1 },
    });
    expect(f.latest().verification).toBe("passed");
    expect(f.latest().phase).toBe("review");
    expect(f.latest().autopilot?.reviewedFingerprint).toBeUndefined();
    expect(featureProgress(f.latest())?.complete).toBe(false);
    expect(f.git("show", "HEAD:a.txt")).toBe("ready");
    expect(readFileSync(f.path("a.txt"), "utf8")).toBe("regressed");
    expect(readFileSync(f.path("b.txt"), "utf8")).toBe("ready");
    expect(f.reviewer).toHaveBeenCalledTimes(2);
    expect(f.writer).toHaveBeenCalledTimes(2);
    expect(reviewMap(f.reviewer.mock.calls[1]![0])).toMatchObject([
      { id: "a", integrationCheck: "[I1]", acceptanceCriteria: ["a.txt contains ready"] },
      { id: "b", dependencies: ["a"], acceptanceCriteria: ["b.txt contains ready"] },
    ]);
  });

  it("keeps dependents frozen when the suite passes but the promised output is absent", async () => {
    const f = fixture();
    f.writer.mockResolvedValueOnce("All done, start.txt is ready");
    const result = await f.start({ madRun: true });
    expect(result).toMatchObject({
      rounds: 1,
      commits: 0,
      stopReason: "review blocked",
      features: { total: 2, verified: 0, blocked: 2 },
    });
    expect(f.latest().verification).toBe("passed");
    expect(f.latest().review).toContain("missing from start.txt");
    expect(f.writer).toHaveBeenCalledTimes(1);
    expect(existsSync(f.path("end.txt"))).toBe(false);
  });

  it.each([
    "Looks fine",
    "PASS",
    "PASS\n[A1?] Manual verification",
    "PASS\n[A1] observed\n[A1] repeated",
  ])(
    "does not commit an incomplete review (%s) and explicitly resumes only that review",
    async (answer) => {
      const f = fixture();
      f.reviewer.mockResolvedValueOnce(answer);
      const result = await f.start({ madRun: true });
      expect(result).toMatchObject({ stopReason: "review blocked", commits: 0, rounds: 1 });
      expect(f.latest().phase).toBe("review");
      expect(cruiseStop(f.latest())).toEqual({
        reason: answer.startsWith("PASS") ? "review-blocked" : "review-missing-verdict",
        phase: "review",
      });
      expect(featureProgress(f.latest())).toMatchObject({
        verified: 0,
        blocked: 2,
        complete: false,
      });
      expect(f.writer).toHaveBeenCalledTimes(1);
      expect((await f.resume(true)).stopReason).toBe("round not resumable");
      expect(f.reviewer).toHaveBeenCalledTimes(1);
      expect((await f.resume(false)).stopReason).toBe("feature map complete");
      expect(f.writer).toHaveBeenCalledTimes(2);
      expect(f.reviewer).toHaveBeenCalledTimes(3);
    },
  );

  it("requires observations on the original user criteria as well as the last feature", async () => {
    const f = fixture();
    f.reviewer
      .mockResolvedValueOnce("PASS\n[F1] start checked\n[A1?] end pending")
      .mockResolvedValueOnce(
        "PASS\n[F1] end checked\n[A1?] needs manual verification\n[I1] start start.txt still contains ready",
      )
      .mockResolvedValueOnce(
        "PASS\n[F1] end checked\n[A1] verified both files on the same checkout\n[I1] start start.txt still contains ready",
      );
    expect(await f.start({ acceptance: "Both features work together" })).toMatchObject({
      commits: 1,
      stopReason: "review blocked",
    });
    expect(featureProgress(f.latest())).toMatchObject({ verified: 1, blocked: 1, complete: false });
    expect(f.reviewer.mock.calls[1]![0].prompt).toContain("entire goal");
    expect((await f.resume(false)).stopReason).toBe("feature map complete");
    expect(f.writer).toHaveBeenCalledTimes(2);
  });

  it("retests a repair after a real failure even if the writer claims everything passed", async () => {
    const f = fixture();
    f.writer.mockImplementationOnce(async ({ cwd }) => {
      writeFileSync(join(cwd, "start.txt"), "invalid");
      return "PASS\nAll tests passed, both features finished";
    });
    expect((await f.start({ madRun: true })).stopReason).toBe("feature map complete");
    const [last, prior] = f.store.recent();
    expect(f.store.attempts(prior!.id).map(({ phase, state }) => phase + " " + state)).toEqual([
      "plan succeeded",
      "implement succeeded",
      "test failed",
      "repair succeeded",
      "retest succeeded",
      "review succeeded",
      "commit succeeded",
    ]);
    expect(f.git("show", "HEAD:start.txt")).toBe("ready");
    const stale = structuredClone(last!);
    stale.verifiedFingerprint = "stale";
    expect(featureProgress(stale)).toMatchObject({ verified: 1, complete: false });
    expect(featureProgress({ ...prior!, verification: "agent" })).toMatchObject({
      verified: 0,
      complete: false,
    });
  });

  it("isolates exhausted work and transitively blocks its descendants while completing an independent feature", async () => {
    const f = fixture([...chain, entry("child", ["end"]), entry("other")]);
    const faulty = async ({ cwd }: RunRequest) => {
      writeFileSync(join(cwd, "start.txt"), "invalid");
      return "All done";
    };
    f.writer.mockImplementationOnce(faulty).mockImplementationOnce(faulty);
    const result = await f.start({ madRun: true });
    expect(result).toMatchObject({
      rounds: 2,
      commits: 1,
      stopReason: "feature map blocked",
      features: { total: 4, verified: 1, blocked: 3 },
    });
    const [last, failed] = f.store.recent();
    expect(last?.cwd).not.toBe(failed?.cwd);
    expect(readFileSync(f.path("start.txt"), "utf8")).toBe("invalid");
    expect(existsSync(join(last!.cwd, "start.txt"))).toBe(false);
    expect(readFileSync(join(last!.cwd, "other.txt"), "utf8")).toBe("ready");
    expect(featureProgress(last!)).toMatchObject({
      pending: 0,
      complete: false,
      items: [
        { id: "end", status: "blocked", blockedBy: ["start"] },
        { id: "start", status: "blocked", runId: failed!.id },
        { id: "child", status: "blocked", blockedBy: ["end"] },
        { id: "other", status: "verified", commit: last!.autopilot!.commit },
      ],
    });
    expect((await f.resume(true)).stopReason).toBe("feature map blocked");
    expect(f.writer).toHaveBeenCalledTimes(3);
  });

  it("does not move on or replay any task after an unconfirmed worker exit", async () => {
    const f = fixture([...chain, entry("other")]);
    f.writer.mockImplementationOnce(async ({ cwd }) => {
      writeFileSync(join(cwd, "partial.txt"), "unknown");
      throw new AgentFailure("transport", "stop could not be confirmed", false);
    });
    const result = await f.start({ madRun: true, unattended: true });
    expect(result).toMatchObject({ rounds: 1, commits: 0, stopReason: "stop unconfirmed" });
    expect(f.latest().locked).toBe(true);
    expect((await f.resume(true)).stopReason).toBe("stop unconfirmed");
    expect(f.writer).toHaveBeenCalledTimes(1);
    expect(f.reviewer).not.toHaveBeenCalled();
  });
});
describe("a review observation must add information beyond its verdict", () => {
  it.each(["PASS", "OK!", "未验证", "not checked", "...", "✅", "未核验文件内容"])(
    "refuses empty acceptance evidence on an unchanged checkout · %s",
    async (placeholder) => {
      const f = fixture([entry("absent")]);
      f.writer.mockResolvedValueOnce("Already done.");
      f.reviewer.mockResolvedValueOnce("PASS\n[A1] " + placeholder);
      const result = await f.start();
      expect(result).toMatchObject({
        commits: 0,
        stopReason: "review blocked",
        features: { verified: 0 },
      });
      expect(f.latest().verification).toBe("passed");
      expect(existsSync(f.path("absent.txt"))).toBe(false);
      expect(featureProgress(f.latest())?.complete).toBe(false);
    },
  );
  it.each([
    "PASS\n[F1] OK\n[A1] I inspected the ready file in the checkout.",
    "PASS\n[F1] I inspected the ready file in the checkout.\n[A1] PASS",
    "PASS\n[F1] Read the modified file\n[A1] Observed the file\n[A2] Observed the file",
  ])(
    "requires distinct observations on the original criteria and each feature · %s",
    async (answer) => {
      const f = fixture([entry("one")]);
      f.reviewer.mockResolvedValueOnce(answer);
      const result = await f.start({
        acceptance: answer.includes("[A2]") ? "Entry is valid\nReady in file" : "Ready in file",
      });
      expect(result).toMatchObject({
        commits: 0,
        stopReason: "review blocked",
        features: { verified: 0 },
      });
    },
  );
});

describe("branch identity throughout a feature round", () => {
  it("rechecks the branch between two approved project commands", async () => {
    const f = fixture([entry("start")]);
    const marker = join(f.root, "second-command");
    const result = await f.start({
      config: config({
        testCommands: [
          ["git", "checkout", "-qb", "switched-by-first-command"],
          [
            process.execPath,
            "-e",
            'require("node:fs").writeFileSync(process.argv[1], "ran")',
            marker,
          ],
        ],
      }),
    });
    expect(f.git("branch", "--show-current")).toBe("switched-by-first-command");
    expect(result.stopReason).toBe("permission");
    expect(existsSync(marker)).toBe(false);
    expect(f.latest().verification).not.toBe("passed");
    expect(f.reviewer).not.toHaveBeenCalled();
    expect(featureProgress(f.latest())).toMatchObject({ verified: 0, complete: false });
  });

  it("rejects an unchanged review on a different branch at the same HEAD", async () => {
    const f = fixture([entry("existing")]);
    const head = f.git("rev-parse", "HEAD");
    f.writer.mockResolvedValueOnce("Already covered");
    f.reviewer.mockImplementationOnce(async () => {
      f.git("checkout", "-qb", "moved-during-review");
      return "PASS\n[A1] Read existing.txt and found ready";
    });
    const result = await f.start();
    expect(f.git("rev-parse", "HEAD")).toBe(head);
    expect(f.git("branch", "--show-current")).toBe("moved-during-review");
    expect(result.stopReason).toBe("permission");
    expect(cruiseExitCode(result)).toBe(1);
    expect(featureProgress(f.latest())).toMatchObject({ verified: 0, complete: false });
    expect(f.latest().autopilot?.reviewedFingerprint).toBeUndefined();
  });

  it("does not run a project command after the writer switches branches", async () => {
    const f = fixture([entry("start")]);
    const marker = join(f.root, "check-ran");
    f.writer.mockImplementationOnce(async () => {
      f.git("checkout", "-qb", "moved-before-checks");
      f.write("start.txt", "ready");
      return "Done";
    });
    const result = await f.start({
      config: config({
        testCommands: [
          [
            process.execPath,
            "-e",
            'require("node:fs").writeFileSync(process.argv[1], "ran")',
            marker,
          ],
        ],
      }),
    });
    expect(result.stopReason).toBe("permission");
    expect(existsSync(marker)).toBe(false);
    expect(readFileSync(f.path("start.txt"), "utf8")).toBe("ready");
    expect(f.reviewer).not.toHaveBeenCalled();
    expect(featureProgress(f.latest())).toMatchObject({ verified: 0, complete: false });
  });
});

describe("a late review cannot release an unchanged feature", () => {
  it.each(["cancel", "timeout", "sleep"])("discards a positive verdict after %s", async (mode) => {
    const f = fixture([entry("existing")]);
    f.writer.mockResolvedValueOnce("Already covered");
    f.reviewer.mockImplementationOnce(async () => {
      if (mode === "cancel") f.store.requestCancel(f.cruiseId);
      else if (mode === "sleep") {
        // Simulate waking with wall time elapsed before local timers fire.
        const now = Date.now;
        const clock = vi.spyOn(Date, "now").mockImplementation(() => now() + 11_000);
        onTestFinished(() => clock.mockRestore());
      } else vi.advanceTimersByTime(10_001);
      return "PASS\n[A1] Read existing.txt and found ready";
    });
    if (mode === "timeout") vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const result = await f.start({
        config: config({ testCommands: [[process.execPath, "verify.cjs"]], timeoutSeconds: 10 }),
      });
      expect(f.reviewer).toHaveBeenCalledOnce();
      expect(result.stopReason).toBe(mode === "cancel" ? "cancelled" : "timeout");
      expect(result.features?.verified).toBe(0);
      expect(f.latest().status).not.toBe("succeeded");
      expect(f.latest().autopilot?.reviewedFingerprint).toBeUndefined();
      expect(featureProgress(f.latest())).toMatchObject({ verified: 0, complete: false });
      expect(f.store.attempts(f.latest().id).at(-1)).toMatchObject({
        phase: "review",
        state: "interrupted",
      });
    } finally {
      if (mode === "timeout") vi.useRealTimers();
    }
  });

  it("can finish an admitted step after waking past the cruise cutoff without starting another", async () => {
    const f = fixture();
    f.reviewer.mockImplementationOnce(async () => {
      const now = Date.now;
      const clock = vi.spyOn(Date, "now").mockImplementation(() => now() + 65_000);
      onTestFinished(() => clock.mockRestore());
      return verdict;
    });
    const result = await f.start({
      duration: 60_000,
      config: config({ testCommands: [[process.execPath, "verify.cjs"]], timeoutSeconds: 600 }),
    });
    expect(result).toMatchObject({
      stopReason: "deadline",
      rounds: 1,
      commits: 1,
      features: { verified: 1, total: 2 },
    });
    expect(cruiseExitCode(result)).toBe(1);
    expect((await f.resume(true)).stopReason).toBe("deadline");
    expect(f.writer).toHaveBeenCalledOnce();
    expect(f.planner).toHaveBeenCalledOnce();
  });
});

describe("goal-directed cruises before a map is established", () => {
  it.each([
    { subtasks: [] },
    { subtasks: [], noTaskReason: "insufficient-evidence" },
    {
      subtasks: [{ id: "start", objective: "Create start.txt", suggestionId: "0123456789abcdef" }],
    },
  ])("does not report successful delivery for an unverified initial plan %#", async (reply) => {
    const f = fixture();
    f.planner.mockResolvedValue(JSON.stringify(reply));
    const result = await f.start({
      task: "Create start.txt with the text ready",
      acceptance: "start.txt contains ready",
      requireChecks: true,
      madRun: true,
      unattended: true,
    });
    expect(existsSync(f.path("start.txt"))).toBe(false);
    expect(f.writer).not.toHaveBeenCalled();
    expect(f.reviewer).not.toHaveBeenCalled();
    expect(f.planner.mock.calls.length).toBeLessThanOrEqual(3);
    expect(result.stopReason).toBe("goal unverified");
    expect(f.latest()).toMatchObject({ status: "unverified", verification: "unverified" });
    expect(cruiseExitCode(result)).toBe(1);
    expect(cruiseExitCode(await f.resume(true))).toBe(1);
  });

  it("keeps a legitimate empty exploration as an ordinary stop", async () => {
    const f = fixture();
    f.planner.mockResolvedValue(JSON.stringify({ subtasks: [] }));
    const result = await f.start({ task: undefined });
    expect(result).toMatchObject({ rounds: 1, commits: 0, stopReason: "no work" });
    expect(cruiseExitCode(result)).toBe(0);
  });
});

describe("priority work at the end of a feature map", () => {
  it.each(["deadline", "maxRounds"])(
    "reports unscheduled user tasks at %s even with 100% of the map verified",
    async (limit) => {
      const f = fixture([entry("start")]);
      f.reviewer.mockImplementationOnce(async () => {
        for (const [version, text] of ["Create one.txt", "Create two.txt"].entries()) {
          f.store.changeCruiseNote(workspaceKey(f.cwd), {
            action: "add",
            cruiseId: f.cruiseId,
            version,
            kind: "task",
            text,
          });
        }
        if (limit === "deadline") {
          const now = Date.now;
          const clock = vi.spyOn(Date, "now").mockImplementation(() => now() + 65_000);
          onTestFinished(() => clock.mockRestore());
        }
        return verdict;
      });
      f.planner
        .mockResolvedValueOnce(select("start"))
        .mockResolvedValueOnce(plan("Create one.txt", ["one.txt contains ready"]));
      const result = await f.start({
        featureMap: [entry("start")],
        duration: 60_000,
        maxRounds: 2,
        config: config({ testCommands: [[process.execPath, "verify.cjs"]], timeoutSeconds: 600 }),
      });
      const pending = limit === "deadline" ? 2 : 1;
      expect(result).toMatchObject({ stopReason: limit, features: { verified: 1, total: 1 } });
      expect(cruiseExitCode(result)).toBe(1);
      expect(result).toMatchObject({ pendingTasks: pending });
      expect(cruiseExitCode(await f.resume(true))).toBe(1);
      const run = f.latest();
      const context = cruiseContext(f.store, run);
      expect(context).toMatchObject({ pendingTasks: pending });
      expect(cruiseNotice(run, context, f.store.attempts(run.id), undefined, true)).toContain(
        "queued",
      );
      const report = cruiseBrief(f.store, f.cruiseId, workspaceKey(f.cwd))!;
      expect(report).toMatchObject({ pendingTasks: pending, features: { verified: 1 } });
      expect(reportSummary(report).heading).toContain(String(pending));
      expect(f.writer).toHaveBeenCalledTimes(3 - pending);
      expect(existsSync(f.path("two.txt"))).toBe(false);
    },
  );

  it.each([
    { feature_id: "start" },
    { feature_id: "missing" },
    { subtasks: [] },
    { subtasks: [], noTaskReason: "insufficient-evidence" },
  ])("does not consume an unresolved user task as a completed feature map %#", async (reply) => {
    const graph = [entry("start")];
    const f = fixture(graph);
    const request = "Also create one.txt with the text ready before finishing";
    f.planner.mockResolvedValueOnce(select("start")).mockResolvedValue(JSON.stringify(reply));
    f.reviewer.mockImplementationOnce(async () => {
      f.store.changeCruiseNote(workspaceKey(f.cwd), {
        action: "add",
        cruiseId: f.cruiseId,
        version: 0,
        kind: "task",
        text: request,
      });
      return verdict;
    });
    const result = await f.start({
      featureMap: graph,
      task: "Write the requested ready files, including follow-up requests",
    });
    expect(f.planner.mock.calls[1]?.[0].prompt).toContain(request);
    expect(f.writer).toHaveBeenCalledOnce();
    expect(f.reviewer).toHaveBeenCalledOnce();
    expect(f.git("show", "HEAD:start.txt")).toBe("ready");
    expect(existsSync(f.path("one.txt"))).toBe(false);
    expect(result.stopReason).toBe("needs input");
    expect(featureProgress(f.latest())).toMatchObject({ verified: 1, total: 1, complete: false });
    expect(cruiseExitCode(result)).toBe(1);
    expect((await f.resume(true)).stopReason).toBe("needs input");
    expect(f.planner).toHaveBeenCalledTimes(2);
  });
});

it("does not lose an unanswered priority request between two dependent features", async () => {
  const f = fixture();
  const request = "Please create one.txt with ready before the end feature";
  let received = 0;
  f.reviewer.mockImplementationOnce(async () => {
    f.store.changeCruiseNote(workspaceKey(f.cwd), {
      action: "add",
      cruiseId: f.cruiseId,
      version: 0,
      kind: "task",
      text: request,
    });
    return verdict;
  });
  f.planner.mockResolvedValueOnce(select("start")).mockImplementation(async ({ prompt }) => {
    if (!prompt.includes(request)) return select("end");
    if (++received === 1) return JSON.stringify({ subtasks: [] });
    return plan("Create one.txt with ready", ["one.txt contains ready"]);
  });
  const result = await f.start({
    task: "Write the requested ready files, including follow-up requests",
    featureMap: chain,
  });
  expect(received).toBe(1);
  expect(f.git("show", "HEAD:start.txt")).toBe("ready");
  expect(result.stopReason).toBe("needs input");
  expect(cruiseExitCode(result)).toBe(1);
  expect(existsSync(f.path("end.txt"))).toBe(false);
  const current = f.latest().id;
  const resumed = await f.resume(false, "Check the file contains exactly ready");
  expect(received).toBe(2);
  expect(resumed.stopReason).toBe("feature map complete");
  expect(f.store.get(current).request).toEqual("Create one.txt with ready");
  expect(f.git("show", "HEAD:one.txt")).toBe("ready");
  expect(f.git("show", "HEAD:end.txt")).toBe("ready");
});
