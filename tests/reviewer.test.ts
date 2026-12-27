import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { cruiseRepository } from "./helpers/cruise-repository.js";

import { AgentFailure, type AgentStatus } from "../src/adapters/types.js";
import { parseDuration, runAutopilot, type AutopilotOptions } from "../src/autopilot.js";
import { program } from "../src/cli.js";
import { configSchema, optionsSchema, readConfig } from "../src/config.js";
import { reviewerChoice } from "../src/routing.js";
import { Store } from "../src/store.js";
import { workflow } from "../src/workflow.js";
import { snapshot } from "../src/workspace.js";
import { registered, type Unregistered } from "./helpers/agents.js";

vi.setConfig({ testTimeout: 40_000 });

afterEach(() => {
  vi.restoreAllMocks();
});

const signedIn: AgentStatus = {
  version: "fixture",
  authenticated: true,
  models: ["opencode-go/deepseek-v4.1-flash"],
  quota: { status: "ok", windows: [] },
};

const plan = (objective: string) =>
  JSON.stringify({
    subtasks: [{ id: "one", objective, dependencies: [], acceptanceCriteria: [] }],
  });

function config(extra: object = {}) {
  return configSchema.parse({
    roles: { plan: "zcode", implement: "opencode", review: "codex" },
    models: { zcode: "glm-5.3", opencode: signedIn.models[0] },
    testCommands: [[process.execPath, "-e", "process.exit(0)"]],
    ...extra,
  });
}

function project() {
  const { root, cwd, path, write, git } = cruiseRepository(
    "Fixture notes.",
    "fixture",
    "README.md",
  );
  const store = new Store(join(root, "state"));
  onTestFinished(() => store.close());
  const planner: Unregistered = {
    probe: async () => signedIn,
    run: async () => plan("Write the note"),
  };
  const worker: Unregistered = {
    probe: async () => signedIn,
    run: async () => {
      write("note.txt", "reviewer\n");
      return "Wrote note.txt";
    },
  };
  const defaultReviewer: Unregistered = {
    probe: async () => signedIn,
    run: async () => "PASS\nDefault reviewer.",
  };
  const overrideReviewer: Unregistered = {
    probe: async () => signedIn,
    run: async () => "PASS\nOverride reviewer.",
  };
  const adapters = () =>
    registered({
      codex: defaultReviewer,
      zcode: planner,
      opencode: worker,
      antigravity: overrideReviewer,
    });
  const run = async (overrides: Partial<AutopilotOptions> = {}) =>
    runAutopilot({
      cwd,
      store,
      config: config(),
      adapters: adapters(),
      duration: parseDuration("5h"),
      maxRounds: 1,
      publish: () => {},
      signal: AbortSignal.timeout(35_000),
      ...overrides,
    });
  return {
    cwd,
    store,
    path,
    write,
    git,
    adapters,
    run,
    planner,
    worker,
    defaultReviewer,
    overrideReviewer,
  };
}

describe("one-shot reviewer option", () => {
  it("parses the value and preflights installation", () => {
    const installed = registered({
      codex: { probe: async () => signedIn, run: async () => "PASS" },
      zcode: { probe: async () => signedIn, run: async () => "PASS" },
      opencode: { probe: async () => signedIn, run: async () => "PASS" },
    });
    expect(reviewerChoice(installed, undefined)).toBeUndefined();
    expect(reviewerChoice(installed, "zcode")).toBe("zcode");
    expect(() => reviewerChoice(installed, "claude")).toThrow(/claude/);
    expect(() => reviewerChoice(installed, "Z Code")).toThrow(/无效的审查者/);
    expect(reviewerChoice(installed, "opencode")).toBe("opencode");

    expect(optionsSchema.parse({ config: config(), reviewer: "zcode" }).reviewer).toBe("zcode");
    expect(optionsSchema.parse({ config: config() }).reviewer).toBeUndefined();
  });

  it("uses the specified reviewer for a workflow run without changing roles.review", async () => {
    const f = project();
    const inspect = vi.spyOn(f.overrideReviewer, "run");
    const fallback = vi.spyOn(f.defaultReviewer, "run");
    const workspace = await snapshot(f.cwd, AbortSignal.timeout(15_000));
    const run = f.store.create(
      f.cwd,
      workspace,
      "Write the note",
      optionsSchema.parse({ review: "always", reviewer: "antigravity", config: config() }),
    );
    const result = await workflow(
      run,
      f.store,
      f.adapters(),
      () => {},
      AbortSignal.timeout(15_000),
    );
    expect(result).toMatchObject({
      status: "succeeded",
      review: expect.stringContaining("Override"),
    });
    expect(result.options.reviewer).toBe("antigravity");
    expect(result.options.config.roles.review).toBe("codex");
    expect(inspect).toHaveBeenCalledTimes(1);
    expect(inspect.mock.calls[0]![0]).toMatchObject({ role: "review" });
    expect(fallback).not.toHaveBeenCalled();
    expect(f.store.logs(run.id)).toContain("explicit reviewer");
  });

  it("keeps roles.review when the run names no reviewer", async () => {
    const f = project();
    const inspect = vi.spyOn(f.defaultReviewer, "run");
    const unused = vi.spyOn(f.overrideReviewer, "run");
    const workspace = await snapshot(f.cwd, AbortSignal.timeout(15_000));
    const run = f.store.create(
      f.cwd,
      workspace,
      "Write the note",
      optionsSchema.parse({ review: "always", config: config() }),
    );
    const result = await workflow(
      run,
      f.store,
      f.adapters(),
      () => {},
      AbortSignal.timeout(15_000),
    );
    expect(result.review).toContain("Default reviewer");
    expect(result.options.reviewer).toBeUndefined();
    expect(inspect).toHaveBeenCalledTimes(1);
    expect(inspect.mock.calls[0]![0]).toMatchObject({ role: "review" });
    expect(unused).not.toHaveBeenCalled();
  });

  it("never replaces an explicitly named reviewer with a fallback", async () => {
    const f = project();
    f.overrideReviewer.run = async () => {
      throw new AgentFailure("auth", "reviewer account unavailable");
    };
    const fallback = vi.spyOn(f.defaultReviewer, "run");
    const workspace = await snapshot(f.cwd, AbortSignal.timeout(15_000));
    const run = f.store.create(
      f.cwd,
      workspace,
      "Write the note",
      optionsSchema.parse({
        review: "always",
        reviewer: "antigravity",
        config: config({ fallback: ["codex"] }),
      }),
    );
    const result = await workflow(
      run,
      f.store,
      f.adapters(),
      () => {},
      AbortSignal.timeout(15_000),
    );
    expect(result).toMatchObject({ status: "blocked", failureKind: "auth" });
    expect(fallback).not.toHaveBeenCalled();
    expect(
      f.store.attempts(run.id).map(({ phase, agent, state }) => [phase, agent, state]),
    ).toEqual([
      ["plan", "zcode", "succeeded"],
      ["implement", "opencode", "succeeded"],
      ["test", undefined, "succeeded"],
      ["review", "antigravity", "failed"],
    ]);
  });
});

describe("autopilot reviewer override", () => {
  it("preflights the overridden reviewer before any model round", async () => {
    const f = project();
    const evaluate = vi.spyOn(f.planner, "run");
    await expect(f.run({ reviewer: "claude" })).rejects.toThrow(/claude/);
    expect(evaluate).not.toHaveBeenCalled();
    expect(f.store.recent()).toEqual([]);
  });

  it("reviews every round with the override and stores it on each round", async () => {
    const f = project();
    let plans = 0;
    let notes = 0;
    f.planner.run = async () => plan("Write the note " + ++plans);
    f.worker.run = async () => {
      notes++;
      f.write("note.txt", "reviewer " + notes + "\n");
      return "Wrote note.txt";
    };
    const inspect = vi.spyOn(f.overrideReviewer, "run");
    const fallback = vi.spyOn(f.defaultReviewer, "run");
    expect(await f.run({ reviewer: "antigravity", maxRounds: 2 })).toEqual({
      rounds: 2,
      commits: 2,
      failures: 0,
      stopReason: "maxRounds",
    });
    expect(inspect).toHaveBeenCalledTimes(2);
    expect(inspect.mock.calls.every(([request]) => request.role === "review")).toBe(true);
    expect(fallback).not.toHaveBeenCalled();
    expect(f.store.recent().map((run) => run.options.reviewer)).toEqual([
      "antigravity",
      "antigravity",
    ]);
    expect(f.store.recent().map((run) => run.options.config.roles.review)).toEqual([
      "codex",
      "codex",
    ]);
    expect(f.git("log", "-2", "--format=%s")).toBe(
      "autopilot: Write the note 2\nautopilot: Write the note 1",
    );
  });

  it("keeps the override when a blocked round is resumed", async () => {
    const f = project();
    let pass = false;
    f.overrideReviewer.run = async () => {
      if (!pass) throw new AgentFailure("auth", "reviewer account unavailable");
      return "PASS\nResumed review.";
    };
    const inspect = vi.spyOn(f.overrideReviewer, "run");
    const fallback = vi.spyOn(f.defaultReviewer, "run");
    expect(await f.run({ reviewer: "antigravity" })).toMatchObject({
      rounds: 1,
      commits: 0,
      stopReason: "auth",
    });
    const [stored] = f.store.recent();
    expect(stored?.options.reviewer).toBe("antigravity");

    pass = true;
    const workspace = await snapshot(f.cwd, AbortSignal.timeout(15_000));
    const resumed = f.store.resume(stored!.id, workspace, false);
    const finished = await workflow(
      resumed,
      f.store,
      f.adapters(),
      () => {},
      AbortSignal.timeout(15_000),
    );
    expect(finished).toMatchObject({ status: "succeeded", phase: "done" });
    expect(inspect).toHaveBeenCalledTimes(2);
    expect(fallback).not.toHaveBeenCalled();
    expect(finished.review).toContain("Resumed review");
    expect(f.git("rev-list", "--count", "HEAD")).toBe("2");
    expect(f.git("status", "--porcelain")).toBe("");
  });
});

describe("CLI --reviewer wiring", () => {
  it("rejects an unregistered reviewer before any turn", async () => {
    const f = project();
    await expect(
      program.parseAsync([
        "node",
        "cli.js",
        "run",
        "--cwd",
        f.cwd,
        "--mode",
        "direct",
        "--reviewer",
        "never-heard-of",
        "task",
      ]),
    ).rejects.toThrow(/never-heard-of 未安装/);
  });

  it("keeps --reviewer out of agent mode", async () => {
    const f = project();
    await expect(
      program.parseAsync([
        "node",
        "cli.js",
        "run",
        "--cwd",
        f.cwd,
        "--mode",
        "agent",
        "--reviewer",
        "zcode",
        "hi",
      ]),
    ).rejects.toThrow(/--reviewer is available with --mode auto, workflow or direct/);
  });

  it("checks the cruise reviewer before starting any round", async () => {
    const f = project();
    await expect(
      program.parseAsync([
        "node",
        "cli.js",
        "autopilot",
        "--cwd",
        f.cwd,
        "--for",
        "1m",
        "--reviewer",
        "never-heard-of",
      ]),
    ).rejects.toThrow(/never-heard-of 未安装/);
  });
});

describe("autopilot standby reviewer", () => {
  it("validates the standby reviewer in project config, run options and CLI", async () => {
    expect(configSchema.parse({ standbyReviewer: "antigravity" }).standbyReviewer).toBe(
      "antigravity",
    );
    expect(configSchema.parse({}).standbyReviewer).toBeUndefined();
    expect(() => configSchema.parse({ standbyReviewer: "Z Code" })).toThrow();
    expect(() => optionsSchema.parse({ config: config(), standbyReviewer: "Z Code" })).toThrow();
    expect(
      optionsSchema.parse({ config: config(), standbyReviewer: "zcode" }).standbyReviewer,
    ).toBe("zcode");
    const autopilot = program.commands.find((command) => command.name() === "autopilot");
    expect(autopilot?.options.some((option) => option.long === "--standby-reviewer")).toBe(true);

    const f = project();
    writeFileSync(
      join(f.cwd, "ekiden.json"),
      JSON.stringify({ standbyReviewer: "never-heard-of" }),
    );
    expect(() => readConfig(f.cwd)).toThrow(/standbyReviewer/);
    rmSync(join(f.cwd, "ekiden.json"));

    await expect(
      program.parseAsync([
        "node",
        "cli.js",
        "autopilot",
        "--cwd",
        f.cwd,
        "--for",
        "1m",
        "--standby-reviewer",
        "never-heard-of",
      ]),
    ).rejects.toThrow(/never-heard-of 未安装/);
  });

  it("preflights the standby reviewer before any model round", async () => {
    const f = project();
    const evaluate = vi.spyOn(f.planner, "run");
    await expect(f.run({ standbyReviewer: "claude" })).rejects.toThrow(/claude/);
    expect(evaluate).not.toHaveBeenCalled();
    expect(f.store.recent()).toEqual([]);
  });

  it.each(["quota", "rate_limit"] as const)(
    "retries the read-only review on the project standby after %s",
    async (kind) => {
      const f = project();
      vi.spyOn(f.defaultReviewer, "run").mockRejectedValue(
        new AgentFailure(kind, "primary reviewer stopped by " + kind),
      );
      const standby = vi.spyOn(f.overrideReviewer, "run");
      const result = await f.run({ config: config({ standbyReviewer: "antigravity" }) });
      expect(result).toMatchObject({
        rounds: 1,
        commits: 1,
        failures: 0,
        stopReason: "maxRounds",
      });
      expect(standby).toHaveBeenCalledTimes(1);
      const request = standby.mock.calls[0]![0];
      expect(request).toMatchObject({ role: "review" });
      expect(request.prompt).toContain("Write the note");
      expect(request.prompt).toContain("Review the actual workspace changes");
      expect(request.prompt).toContain("Keep files unchanged");
      const [stored] = f.store.recent();
      expect(stored?.options.standbyReviewer).toBe("antigravity");
      expect(stored?.reviewerSwitch).toEqual({
        from: "codex",
        to: "antigravity",
        reason: kind,
      });
      expect(stored?.review).toContain("Override reviewer");
      const logs = f.store.logs(stored!.id);
      expect(logs).toContain("switching to standby reviewer antigravity");
      expect(logs).toContain("standby reviewer for codex after " + kind);
      expect(f.git("rev-list", "--count", "HEAD")).toBe("2");
      expect(f.git("status", "--porcelain")).toBe("");
    },
  );

  it("uses the cruise option over the project standby reviewer", async () => {
    const f = project();
    vi.spyOn(f.defaultReviewer, "run").mockRejectedValue(
      new AgentFailure("quota", "primary reviewer out of quota"),
    );
    const standby = vi
      .spyOn(f.planner, "run")
      .mockImplementation(async (request) =>
        request.role === "review" ? "PASS\nZCode standby." : plan("Write the note"),
      );
    const unused = vi.spyOn(f.overrideReviewer, "run");
    const result = await f.run({
      standbyReviewer: "zcode",
      config: config({ standbyReviewer: "antigravity" }),
    });
    expect(result).toMatchObject({ rounds: 1, commits: 1, stopReason: "maxRounds" });
    expect(standby.mock.calls.map(([request]) => request.role)).toEqual(["plan", "review"]);
    expect(unused).not.toHaveBeenCalled();
    const [stored] = f.store.recent();
    expect(stored?.options.standbyReviewer).toBe("zcode");
    expect(stored?.reviewerSwitch).toEqual({ from: "codex", to: "zcode", reason: "quota" });
    expect(stored?.review).toContain("ZCode standby");
  });

  it("still uses the standby when the cruise names the reviewer", async () => {
    const f = project();
    vi.spyOn(f.overrideReviewer, "run").mockRejectedValue(
      new AgentFailure("quota", "named reviewer out of quota"),
    );
    const standby = vi
      .spyOn(f.planner, "run")
      .mockImplementation(async (request) =>
        request.role === "review" ? "PASS\nZCode standby." : plan("Write the note"),
      );
    const result = await f.run({ reviewer: "antigravity", standbyReviewer: "zcode" });
    expect(result).toMatchObject({ rounds: 1, commits: 1, stopReason: "maxRounds" });
    expect(standby.mock.calls.map(([request]) => request.role)).toEqual(["plan", "review"]);
    const [stored] = f.store.recent();
    expect(stored?.options.reviewer).toBe("antigravity");
    expect(stored?.reviewerSwitch).toEqual({
      from: "antigravity",
      to: "zcode",
      reason: "quota",
    });
    expect(stored?.review).toContain("ZCode standby");
  });

  it("does not switch when the review returns BLOCK", async () => {
    const f = project();
    vi.spyOn(f.defaultReviewer, "run").mockResolvedValue("BLOCK\nNeeds more work.");
    const standby = vi.spyOn(f.overrideReviewer, "run");
    const result = await f.run({ standbyReviewer: "antigravity" });
    expect(result).toMatchObject({ rounds: 1, commits: 0, stopReason: "review blocked" });
    expect(standby).not.toHaveBeenCalled();
    const [stored] = f.store.recent();
    expect(stored?.reviewerSwitch).toBeUndefined();
    expect(stored?.review).toContain("Needs more work");
  });

  it("does not switch on a non-quota review failure", async () => {
    const f = project();
    vi.spyOn(f.defaultReviewer, "run").mockRejectedValue(
      new AgentFailure("auth", "reviewer account unavailable"),
    );
    const standby = vi.spyOn(f.overrideReviewer, "run");
    const result = await f.run({ standbyReviewer: "antigravity" });
    expect(result).toMatchObject({ rounds: 1, commits: 0, stopReason: "auth" });
    expect(standby).not.toHaveBeenCalled();
    const [stored] = f.store.recent();
    expect(stored?.reviewerSwitch).toBeUndefined();
    expect(
      f.store.attempts(stored!.id).map(({ phase, agent, state }) => [phase, agent, state]),
    ).toEqual([
      ["plan", "zcode", "succeeded"],
      ["implement", "opencode", "succeeded"],
      ["review", "codex", "failed"],
    ]);
  });

  it("keeps the direct stop when no standby is configured", async () => {
    const f = project();
    vi.spyOn(f.defaultReviewer, "run").mockRejectedValue(
      new AgentFailure("quota", "reviewer out of quota"),
    );
    const standby = vi.spyOn(f.overrideReviewer, "run");
    const result = await f.run();
    expect(result).toMatchObject({ rounds: 1, commits: 0, stopReason: "quota" });
    expect(standby).not.toHaveBeenCalled();
    const [stored] = f.store.recent();
    expect(stored?.options.standbyReviewer).toBeUndefined();
    expect(stored?.reviewerSwitch).toBeUndefined();
  });

  it("leaves an ordinary workflow run unchanged", async () => {
    const f = project();
    vi.spyOn(f.defaultReviewer, "run").mockRejectedValue(
      new AgentFailure("quota", "reviewer out of quota"),
    );
    const standby = vi.spyOn(f.overrideReviewer, "run");
    const workspace = await snapshot(f.cwd, AbortSignal.timeout(15_000));
    const run = f.store.create(
      f.cwd,
      workspace,
      "Write the note",
      optionsSchema.parse({
        review: "always",
        config: config({ standbyReviewer: "antigravity", fallback: [] }),
      }),
    );
    const result = await workflow(
      run,
      f.store,
      f.adapters(),
      () => {},
      AbortSignal.timeout(15_000),
    );
    expect(result).toMatchObject({ status: "blocked", failureKind: "quota" });
    expect(standby).not.toHaveBeenCalled();
    expect(result.reviewerSwitch).toBeUndefined();
  });

  it("stops the cruise when the standby reviewer also runs out", async () => {
    const f = project();
    vi.spyOn(f.defaultReviewer, "run").mockRejectedValue(
      new AgentFailure("quota", "primary reviewer out of quota"),
    );
    const standby = vi
      .spyOn(f.overrideReviewer, "run")
      .mockRejectedValue(new AgentFailure("quota", "standby reviewer out of quota"));
    const result = await f.run({ standbyReviewer: "antigravity" });
    expect(result).toMatchObject({ rounds: 1, commits: 0, stopReason: "quota" });
    expect(standby).toHaveBeenCalledTimes(1);
    const [stored] = f.store.recent();
    expect(stored?.reviewerSwitch).toEqual({
      from: "codex",
      to: "antigravity",
      reason: "quota",
    });
    expect(
      f.store.attempts(stored!.id).map(({ phase, agent, state }) => [phase, agent, state]),
    ).toEqual([
      ["plan", "zcode", "succeeded"],
      ["implement", "opencode", "succeeded"],
      ["review", "codex", "failed"],
      ["review", "antigravity", "failed"],
    ]);
  });

  it("keeps the standby reviewer when a blocked round is resumed", async () => {
    const f = project();
    let attempt = 0;
    vi.spyOn(f.defaultReviewer, "run").mockImplementation(async () => {
      attempt++;
      if (attempt === 1) throw new AgentFailure("auth", "reviewer account unavailable");
      throw new AgentFailure("quota", "reviewer out of quota");
    });
    const standby = vi.spyOn(f.overrideReviewer, "run");
    expect(await f.run({ standbyReviewer: "antigravity" })).toMatchObject({
      rounds: 1,
      commits: 0,
      stopReason: "auth",
    });
    const [stored] = f.store.recent();
    expect(stored?.options.standbyReviewer).toBe("antigravity");
    expect(stored?.reviewerSwitch).toBeUndefined();
    expect(standby).not.toHaveBeenCalled();

    const workspace = await snapshot(f.cwd, AbortSignal.timeout(15_000));
    const resumed = f.store.resume(stored!.id, workspace, false);
    const finished = await workflow(
      resumed,
      f.store,
      f.adapters(),
      () => {},
      AbortSignal.timeout(15_000),
    );
    expect(finished).toMatchObject({ status: "succeeded", phase: "done" });
    expect(finished.options.standbyReviewer).toBe("antigravity");
    expect(finished.reviewerSwitch).toEqual({
      from: "codex",
      to: "antigravity",
      reason: "quota",
    });
    expect(finished.review).toContain("Override reviewer");
    expect(standby).toHaveBeenCalledTimes(1);
    expect(f.git("rev-list", "--count", "HEAD")).toBe("2");
    expect(f.git("status", "--porcelain")).toBe("");
  });
});
