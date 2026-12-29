import { realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { config, plan, signedIn } from "./helpers/cruise-agents.js";

import { AgentFailure, type AgentStatus } from "../src/adapters/types.js";
import { CodexAdapter } from "../src/adapters/codex.js";
import { canTryAgent, scheduleReconnect } from "../src/autopilot-reconnect.js";
import {
  AUTOPILOT_CONSTRAINTS,
  autopilotRoles,
  parseDuration,
  runAutopilot,
  type AutopilotOptions,
} from "../src/autopilot.js";
import { cruiseBrief } from "../src/desktop/cruise-report.js";
import { program } from "../src/cli.js";
import { configSchema, optionsSchema, readConfig } from "../src/config.js";
import { Store, type Attempt } from "../src/store.js";
import { workflow } from "../src/workflow.js";
import { snapshot } from "../src/workspace.js";
import { checkingAgents, type Unregistered } from "./helpers/agents.js";
import { reuseCruiseProbes } from "./helpers/cruise-probes.js";
import { cruiseDirectory, cruiseRepository } from "./helpers/cruise-repository.js";

vi.setConfig({ testTimeout: 40_000 });

const base = realpathSync(tmpdir());
afterEach(() => {
  vi.restoreAllMocks();
});

const exhausted: AgentStatus = { ...signedIn, quota: { status: "exhausted", windows: [] } };

function trackCheckpoints(store: Store) {
  const checkpoints: { status: string; attempt: Attempt }[] = [];
  const original = store.checkpoint.bind(store);
  vi.spyOn(store, "checkpoint").mockImplementation((run, attempt) => {
    checkpoints.push({ status: run.status, attempt: { ...attempt } });
    original(run, attempt);
  });
  return checkpoints;
}

function expectAtomicProbeStop(checkpoints: { status: string; attempt: Attempt }[], agent: string) {
  const settlements = checkpoints.filter(
    ({ attempt }) =>
      attempt.phase === "implement" && attempt.agent === agent && attempt.state === "uncertain",
  );
  expect(settlements).toHaveLength(1);
  expect(settlements[0]?.status).toBe("blocked");
  expect(settlements[0]?.attempt.failureKind).toBeUndefined();
  expect(
    checkpoints.some(
      ({ status, attempt }) => status === "running" && attempt.state === "uncertain",
    ),
  ).toBe(false);
}

function project() {
  const { root, cwd, path, write, git } = cruiseRepository("Relay fixture notes.");
  reuseCruiseProbes(cwd);
  const store = new Store(join(root, "state"));
  onTestFinished(() => store.close());
  const zcode: Unregistered = { probe: async () => signedIn, run: async () => plan("Improve it") };
  const codex: Unregistered = { probe: async () => signedIn, run: async () => "PASS\nLooks good." };
  const opencode: Unregistered = {
    probe: async () => signedIn,
    run: async () => {
      write("note.txt", "relay\n");
      return "Wrote note.txt";
    },
  };
  const antigravity: Unregistered = {
    probe: async () => signedIn,
    run: async () => "PASS\nAntigravity review.",
  };
  const claude: Unregistered = {
    probe: async () => signedIn,
    run: async () => "PASS\nClaude review.",
  };
  const all = () => checkingAgents({ zcode, codex, opencode, antigravity, claude });
  const run = (overrides: Partial<AutopilotOptions> = {}) =>
    runAutopilot({
      cwd,
      store,
      duration: parseDuration("5h"),
      maxRounds: 1,
      publish: () => {},
      ...overrides,
      config: overrides.config ?? config(),
      adapters: overrides.adapters ?? all(),
      signal: overrides.signal ?? AbortSignal.timeout(35_000),
    });
  return {
    cwd,
    store,
    path,
    write,
    git,
    all,
    run,
    zcode,
    codex,
    opencode,
    antigravity,
    claude,
  };
}

describe("autopilot Codex accounts", () => {
  it("rechecks the local preferred account after a planning relay in mad mode", async () => {
    const f = project();
    const id = "codex-local-abcdef1234567890";
    const primary = vi.fn(async () => "PASS\nReviewed");
    const backup = vi.fn(async () => plan("Use the system account"));
    const result = await f.run({
      cruiseModels: {
        plan: { model: "planner-v1", effort: "high" },
        review: { model: "review-v2", effort: "low" },
      },
      madRun: true,
      config: config({
        roles: { plan: "codex" },
        localAccounts: {
          codex: {
            automatic: true,
            order: [
              { id, label: "Preferred" },
              { id: "codex", label: "Default" },
            ],
          },
        },
        autopilotFallbacks: { plan: ["zcode"], review: ["zcode"] },
      }),
      adapters: checkingAgents({
        ...f.all(),
        codex: { probe: async () => signedIn, run: backup },
        [id]: {
          spec: new CodexAdapter("unused", { id, home: base }).spec,
          probe: vi.fn(async () => signedIn).mockResolvedValueOnce(exhausted),
          run: primary,
        },
      }),
    });
    expect(result.commits).toBe(1);
    expect(backup).toHaveBeenCalledOnce();
    expect(primary).toHaveBeenCalledOnce();
    expect(backup).toHaveBeenCalledWith(
      expect.objectContaining({ role: "plan", model: "planner-v1", effort: "high" }),
      expect.any(Function),
      expect.any(AbortSignal),
    );
    expect(primary).toHaveBeenCalledWith(
      expect.objectContaining({ role: "review", model: "review-v2", effort: "low" }),
      expect.any(Function),
      expect.any(AbortSignal),
    );
  });

  it("keeps role overrides within the selected provider when another provider takes over", async () => {
    const f = project();
    f.codex.probe = vi.fn(async () => signedIn).mockResolvedValueOnce(exhausted);
    const handoff = vi.spyOn(f.zcode, "run");
    const work = vi.spyOn(f.opencode, "run");
    const result = await f.run({
      madRun: true,
      config: config({ roles: { plan: "codex" }, autopilotFallbacks: { plan: ["zcode"] } }),
      cruiseModels: {
        plan: { model: "planner-v1", effort: "high" },
        implement: { model: signedIn.models[0]!, effort: "low" },
      },
    });
    expect(result.commits).toBe(1);
    expect(handoff.mock.calls[0]![0]).toMatchObject({
      role: "plan",
      model: "glm-5.3",
      effort: undefined,
    });
    expect(work.mock.calls[0]![0]).toMatchObject({
      role: "implement",
      model: signedIn.models[0],
      effort: "low",
    });
  });

  const accountPools = { codex: [{ id: "work", home: base }] };
  const spec = new CodexAdapter("unused", { id: "codex-work", home: base }).spec;

  it("inserts every account before a different agent, including for a backup executor", () => {
    const roles = autopilotRoles({
      config: config({
        accountPools: {
          codex: [...accountPools.codex, { id: "other", home: join(base, "other") }],
        },
        roles: { plan: "codex" },
        standbyReviewer: "zcode",
        autopilotFallbacks: { plan: ["zcode"], implement: ["codex", "claude"], review: ["codex"] },
      }),
    });
    const accounts = ["codex", "codex-work", "codex-other"];
    expect(roles.plan).toEqual([...accounts, "zcode"]);
    expect(roles.implement).toEqual(["opencode", ...accounts, "claude"]);
    expect(roles.review).toEqual([...accounts, "zcode"]);
  });

  it("re-probes the primary after a limited plan without losing model or effort on relay", async () => {
    const f = project();
    const probe = vi.spyOn(f.codex, "probe").mockResolvedValueOnce(exhausted);
    const backup = vi.fn(async () => plan("Use second account"));
    const zcode = vi.spyOn(f.zcode, "probe");
    const result = await f.run({
      madRun: true,
      config: config({
        accountPools,
        roles: { plan: "codex" },
        models: { codex: "gpt-6.3-astra" },
        efforts: { codex: "medium" },
        autopilotFallbacks: { plan: ["zcode"], review: ["zcode"] },
      }),
      adapters: checkingAgents({
        ...f.all(),
        "codex-work": { spec, probe: async () => signedIn, run: backup },
      }),
    });
    expect(result.commits).toBe(1);
    expect(backup).toHaveBeenCalledWith(
      expect.objectContaining({ model: "gpt-6.3-astra", effort: "medium" }),
      expect.any(Function),
      expect.any(AbortSignal),
    );
    expect(backup).toHaveBeenCalledTimes(1);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(zcode).not.toHaveBeenCalled();
    const [run] = f.store.recent();
    expect(run?.autopilot?.limitedPools).toEqual([]);
    expect(run?.review).toContain("Looks good");
  });

  it("never carries a failed session to the next account and relays to ZCode only after both stop", async () => {
    const f = project();
    f.codex.run = async (_, emit) => {
      emit({ type: "session", id: "primary-only" });
      throw new AgentFailure("quota", "primary exhausted");
    };
    const work: Unregistered = {
      spec,
      probe: async () => signedIn,
      run: async (request, emit) => {
        expect(request.sessionId).toBeUndefined();
        emit({ type: "session", id: "second-only" });
        throw new AgentFailure("rate_limit", "second exhausted");
      },
    };
    f.zcode.run = async ({ role }) => (role === "plan" ? plan("Improve") : "PASS\nZCode review");
    const result = await f.run({
      madRun: true,
      adapters: checkingAgents({ ...f.all(), "codex-work": work }),
      config: config({ accountPools, autopilotFallbacks: { review: ["zcode"] } }),
    });
    expect(result.commits).toBe(1);
    const [run] = f.store.recent();
    expect(run?.sessions.review).toEqual({ codex: "primary-only", "codex-work": "second-only" });
    expect(run?.autopilot?.limitedPools).toEqual(["codex", "codex-work"]);
    expect(run?.reviewerSwitch).toEqual({ from: "codex-work", to: "zcode", reason: "rate_limit" });
    expect(run?.review).toContain("ZCode review");
  });
});

describe("autopilot fallback configuration", () => {
  it("parses per-role candidates and exposes --mad-run", () => {
    expect(
      configSchema.parse({
        autopilotFallbacks: {
          plan: ["antigravity"],
          implement: ["codex"],
          review: ["claude"],
        },
      }).autopilotFallbacks,
    ).toEqual({ plan: ["antigravity"], implement: ["codex"], review: ["claude"] });
    expect(configSchema.parse({}).autopilotFallbacks).toEqual({
      plan: [],
      implement: [],
      review: [],
    });
    expect(() => configSchema.parse({ autopilotFallbacks: { deploy: ["codex"] } })).toThrow();
    expect(() => configSchema.parse({ autopilotFallbacks: { plan: ["Z Code"] } })).toThrow();
    expect(() =>
      configSchema.parse({ autopilotFallbacks: { implement: ["codex", "codex"] } }),
    ).not.toThrow();

    expect(optionsSchema.parse({ config: config(), madRun: true }).madRun).toBe(true);
    expect(optionsSchema.parse({ config: config() }).madRun).toBeUndefined();
    const autopilot = program.commands.find((command) => command.name() === "autopilot");
    expect(autopilot?.options.some((option) => option.long === "--mad-run")).toBe(true);
  });

  it("rejects unknown candidates in a project config and keeps the legacy standby first", () => {
    const cwd = cruiseDirectory();
    writeFileSync(
      join(cwd, "ekiden.json"),
      JSON.stringify({ autopilotFallbacks: { plan: ["never-heard-of"] } }),
    );
    expect(() => readConfig(cwd)).toThrow(/autopilotFallbacks\.plan/);

    const roles = autopilotRoles(
      optionsSchema.parse({
        config: config({
          standbyReviewer: "antigravity",
          autopilotFallbacks: { review: ["claude"] },
        }),
      }),
    );
    expect(roles.review).toEqual(["codex", "antigravity", "claude"]);
  });

  it("preflights every configured candidate before any model round", async () => {
    const f = project();
    const evaluate = vi.spyOn(f.zcode, "run");
    await expect(
      f.run({
        adapters: checkingAgents({ zcode: f.zcode, opencode: f.opencode, codex: f.codex }),
        config: config({ autopilotFallbacks: { plan: ["claude"] } }),
      }),
    ).rejects.toThrow(/claude/);
    expect(evaluate).not.toHaveBeenCalled();
    expect(f.store.recent()).toEqual([]);
  });
});

describe("autopilot relay", () => {
  it("relays a quota probe and a rate-limited plan turn through three levels", async () => {
    const f = project();
    f.zcode.probe = async () => exhausted;
    f.antigravity.run = async (request) => {
      expect(request.role).toBe("plan");
      throw new AgentFailure("rate_limit", "antigravity limited");
    };
    f.claude.run = async (request) =>
      request.role === "plan" ? plan("Plan from Claude") : "PASS\nClaude review.";
    const probe = vi.spyOn(f.zcode, "probe");
    const execute = vi.spyOn(f.opencode, "run");
    const result = await f.run({
      config: config({
        autopilotFallbacks: { plan: ["antigravity", "claude"], implement: [], review: [] },
      }),
    });
    expect(result).toEqual({ rounds: 1, commits: 1, failures: 0, stopReason: "maxRounds" });
    expect(probe).toHaveBeenCalled();
    // zcode shares the Go pool with the implementer. The next stage re-queries it.
    expect(execute).toHaveBeenCalledTimes(1);
    const [stored] = f.store.recent();
    expect(
      f.store.attempts(stored!.id).map(({ phase, agent, state }) => [phase, agent, state]),
    ).toEqual([
      ["plan", "antigravity", "failed"],
      ["plan", "claude", "succeeded"],
      ["implement", "opencode", "succeeded"],
      ["test", undefined, "succeeded"],
      ["review", "codex", "succeeded"],
      ["commit", undefined, "succeeded"],
    ]);
    expect(stored?.autopilot?.agents?.plan).toBe("claude");
    const receipt = cruiseBrief(f.store, stored!.autopilot!.id!, stored!.root)!;
    expect(receipt).toMatchObject({
      rounds: 1,
      commits: 1,
      incidents: 2,
      relays: 1,
      partial: false,
    });
    expect(receipt.events.map((item) => item.kind)).toEqual([
      "start",
      "quota",
      "rate_limit",
      "relay",
      "commit",
      "stop",
    ]);
    expect(receipt.results[0]).toMatchObject({ verdict: "PASS", verification: "passed" });
    const logs = f.store.logs(stored!.id);
    expect(logs).toContain("Relaying plan from zcode to antigravity after quota");
    expect(logs).toContain("Relaying plan from antigravity to claude after rate_limit");
    expect(f.git("rev-list", "--count", "HEAD")).toBe("2");
    expect(f.git("status", "--porcelain")).toBe("");
  });

  it("skips a candidate sharing the exhausted billing pool and relays implementation", async () => {
    const f = project();
    let attempts = 0;
    f.opencode.run = async () => {
      attempts++;
      throw new AgentFailure("quota", "opencode out of quota");
    };
    f.claude.run = async () => {
      f.write("note.txt", "claude\n");
      return "Claude wrote note.txt";
    };
    const shared = vi.spyOn(f.zcode, "run");
    const result = await f.run({
      config: config({
        autopilotFallbacks: { plan: [], implement: ["zcode", "claude"], review: [] },
      }),
    });
    expect(result).toEqual({ rounds: 1, commits: 1, failures: 0, stopReason: "maxRounds" });
    expect(attempts).toBe(1);
    expect(shared.mock.calls.map(([request]) => request.role)).toEqual(["plan"]);
    const [stored] = f.store.recent();
    expect(
      f.store.attempts(stored!.id).map(({ phase, agent, state }) => [phase, agent, state]),
    ).toEqual([
      ["plan", "zcode", "succeeded"],
      ["implement", "opencode", "failed"],
      ["implement", "claude", "succeeded"],
      ["test", undefined, "succeeded"],
      ["review", "codex", "succeeded"],
      ["commit", undefined, "succeeded"],
    ]);
    expect(f.store.logs(stored!.id)).toContain(
      "billing pool opencode-go already tried in this stage",
    );
    expect(f.store.attempts(stored!.id).find((item) => item.agent === "claude")?.reason).toBe(
      "fallback after quota",
    );
    expect(f.git("log", "-1", "--format=%s")).toBe("autopilot: Improve it");
  });

  it("does not let a skipped probe candidate replace the real worker failure in handoff", async () => {
    const f = project();
    const secretFailure =
      "worker quota Bearer worker-secret-123 sessionId=fixture-session-842 " +
      "y".repeat(400) +
      "TAIL_MUST_NOT_APPEAR";
    f.opencode.run = async () => {
      throw new AgentFailure("quota", secretFailure);
    };
    vi.spyOn(f.antigravity, "probe").mockRejectedValueOnce(
      new AgentFailure("quota", "probe-only-candidate sessionId=fixture-session-842"),
    );
    let handoff = "";
    f.claude.run = async ({ prompt }) => {
      if (prompt.includes('"stage": "implement"')) {
        handoff = prompt;
        f.write("note.txt", "claude\n");
        return "Claude wrote note.txt";
      }
      return "PASS\nClaude review.";
    };
    const result = await f.run({
      madRun: true,
      config: config({
        autopilotFallbacks: { implement: ["antigravity", "claude"], review: [] },
      }),
    });
    expect(result).toEqual({ rounds: 1, commits: 1, failures: 0, stopReason: "maxRounds" });
    expect(handoff).toContain("opencode · implement: quota");
    expect(handoff).not.toContain("worker quota");
    expect(handoff).not.toContain("worker-secret-123");
    expect(handoff).not.toContain("fixture-session-842");
    expect(handoff).not.toContain("TAIL_MUST_NOT_APPEAR");
    expect(handoff).not.toContain("probe-only-candidate");
    expect(handoff).not.toContain("antigravity · implement:");
    expect(handoff).not.toContain("configured implement");
  });

  it("preserves the real executor failure across an unconfirmed probe stop and acknowledged resume", async () => {
    const f = project();
    const checkpoints = trackCheckpoints(f.store);
    f.opencode.run = async () => {
      throw new AgentFailure(
        "quota",
        "worker quota Bearer worker-secret-123 sessionId=fixture-session-842 TAIL_MUST_NOT_APPEAR",
      );
    };
    const antigravityProbe = vi
      .spyOn(f.antigravity, "probe")
      .mockRejectedValueOnce(
        new AgentFailure(
          "transport",
          "Probe cleanup unconfirmed sessionId=fixture-session-842",
          false,
        ),
      )
      .mockRejectedValue(new AgentFailure("quota", "antigravity probe limited"));
    let handoff = "";
    f.claude.run = async ({ prompt }) => {
      handoff = prompt;
      f.write("note.txt", "claude\n");
      return "Claude wrote note.txt";
    };
    const first = await f.run({
      madRun: true,
      config: config({
        autopilotFallbacks: { implement: ["antigravity", "claude"], review: [] },
      }),
    });
    expect(first).toMatchObject({ rounds: 1, commits: 0, stopReason: "stop unconfirmed" });
    const [locked] = f.store.recent();
    expect(locked).toMatchObject({ status: "blocked", locked: true, activeAgent: "opencode" });
    expectAtomicProbeStop(checkpoints, "antigravity");
    expect(handoff).toBe("");

    const ready = f.store.resume(
      locked!.id,
      await snapshot(f.cwd, AbortSignal.timeout(15_000)),
      true,
    );
    expect(ready.activeAgent).toBe("opencode");
    const result = await workflow(ready, f.store, f.all(), () => {}, AbortSignal.timeout(15_000));
    expect(result).toMatchObject({
      status: "succeeded",
      executor: "claude",
      autopilot: { commit: f.git("rev-parse", "HEAD") },
    });
    expect(handoff).toContain("opencode · implement: quota");
    expect(handoff).not.toContain("antigravity · implement:");
    expect(handoff).not.toContain("Probe cleanup unconfirmed");
    expect(handoff).not.toContain("worker-secret-123");
    expect(handoff).not.toContain("fixture-session-842");
    expect(handoff).not.toContain("TAIL_MUST_NOT_APPEAR");
    expect(handoff).not.toContain("configured implement");
    expect(antigravityProbe).toHaveBeenCalledTimes(2);
  });

  it("does not fabricate previousFailure from a probe-only unconfirmed stop after resume", async () => {
    const f = project();
    const checkpoints = trackCheckpoints(f.store);
    vi.spyOn(f.opencode, "probe").mockResolvedValue(exhausted);
    vi.spyOn(f.antigravity, "probe").mockRejectedValueOnce(
      new AgentFailure("transport", "probe cleanup sessionId=fixture-session-842 raw", false),
    );
    let handoff = "";
    f.antigravity.run = async ({ role, prompt }) => {
      if (role !== "implement") return "PASS\nAntigravity review.";
      handoff = prompt;
      f.write("note.txt", "recovered\n");
      return "Recovered";
    };
    const first = await f.run({
      madRun: true,
      config: config({
        autopilotFallbacks: { implement: ["antigravity"], review: [] },
      }),
    });
    expect(first).toMatchObject({ rounds: 1, commits: 0, stopReason: "stop unconfirmed" });
    const [locked] = f.store.recent();
    expect(locked).toMatchObject({ status: "blocked", locked: true });
    expectAtomicProbeStop(checkpoints, "antigravity");

    const ready = f.store.resume(
      locked!.id,
      await snapshot(f.cwd, AbortSignal.timeout(15_000)),
      true,
    );
    const result = await workflow(ready, f.store, f.all(), () => {}, AbortSignal.timeout(15_000));
    expect(result).toMatchObject({ status: "succeeded", executor: "antigravity" });
    expect(handoff).not.toContain("previousFailure");
    expect(handoff).not.toContain("antigravity · implement:");
    expect(handoff).not.toContain("fixture-session-842");
    expect(handoff).not.toContain("probe cleanup");
  });

  it("keeps the saved worker session across an acknowledged repair probe stop", async () => {
    const f = project();
    const calls: (string | undefined)[] = [];
    let probes = 0;
    vi.spyOn(f.opencode, "probe").mockImplementation(async () => {
      probes++;
      if (probes === 2)
        throw new AgentFailure(
          "transport",
          "Probe cleanup unconfirmed sessionId=fixture-session-842",
          false,
        );
      return signedIn;
    });
    f.opencode.run = async ({ sessionId }, emit) => {
      calls.push(sessionId);
      emit({ type: "session", id: "worker-session" });
      if (calls.length === 1) {
        f.write("note.txt", "broken\n");
        return "Initial implementation";
      }
      f.write("note.txt", "fixed\n");
      return "Repaired";
    };
    const result = await f.run({
      config: config({
        testCommands: [
          [
            process.execPath,
            "-e",
            'if(require("node:fs").readFileSync("note.txt","utf8").trim()!=="fixed")process.exit(1)',
          ],
        ],
      }),
    });
    expect(result).toMatchObject({ rounds: 1, commits: 0, stopReason: "stop unconfirmed" });
    const [locked] = f.store.recent();
    expect(locked).toMatchObject({ status: "blocked", locked: true });
    expect(locked?.sessions.implement?.opencode).toBe("worker-session");
    const probeAttempt = f.store.attempts(locked!.id).at(-1);
    expect(probeAttempt).toMatchObject({
      phase: "repair",
      agent: "opencode",
      state: "uncertain",
      beforeTurn: true,
    });
    expect(probeAttempt?.failureKind).toBeUndefined();
    expect(calls).toEqual([undefined]);

    const ready = f.store.resume(
      locked!.id,
      await snapshot(f.cwd, AbortSignal.timeout(15_000)),
      true,
    );
    expect(ready.sessions.implement?.opencode).toBe("worker-session");
    const recovered = await workflow(
      ready,
      f.store,
      f.all(),
      () => {},
      AbortSignal.timeout(15_000),
    );
    expect(recovered).toMatchObject({
      status: "succeeded",
      executor: "opencode",
      autopilot: { commit: f.git("rev-parse", "HEAD") },
    });
    expect(calls).toEqual([undefined, "worker-session"]);
    expect(
      f.store.attempts(locked!.id).find((attempt) => attempt.id === probeAttempt?.id),
    ).toMatchObject({ state: "interrupted", beforeTurn: true });
  });

  it("gives a relayed cruise planner a safe failure clue without replacing the plan protocol", async () => {
    const f = project();
    let handoff = "";
    f.zcode.run = async () => {
      throw new AgentFailure(
        "quota",
        "quota exhausted Bearer plan-secret-123 sessionId=fixture-session-842 TAIL_MUST_NOT_APPEAR",
      );
    };
    f.claude.run = async ({ role, prompt }) => {
      if (role === "plan") {
        handoff = prompt;
        return plan("Improve it");
      }
      return "PASS\nClaude review.";
    };
    const result = await f.run({
      task: "Keep the planning protocol",
      config: config({
        autopilotFallbacks: { plan: ["claude"], implement: [], review: [] },
      }),
    });
    expect(result).toEqual({ rounds: 1, commits: 1, failures: 0, stopReason: "maxRounds" });
    expect(handoff).toContain("previousFailure");
    expect(handoff).toContain("zcode · plan: quota");
    expect(handoff).toContain("Otherwise return only JSON:");
    expect(handoff).toContain('"acceptanceCriteria":["observable outcome"]');
    expect(handoff).toContain('Return {"subtasks":[]} when work is complete');
    expect(handoff).toContain('User task: "Keep the planning protocol"');
    expect(handoff).toContain(AUTOPILOT_CONSTRAINTS);
    expect(handoff).not.toContain("quota exhausted");
    expect(handoff).not.toContain("plan-secret-123");
    expect(handoff).not.toContain("fixture-session-842");
    expect(handoff).not.toContain("TAIL_MUST_NOT_APPEAR");
    expect(handoff).not.toContain("configured plan");
  });

  it("clears an earlier failure after a successful repair when retest fails again", async () => {
    const f = project();
    let workers = 0;
    vi.spyOn(f.opencode, "probe")
      .mockResolvedValueOnce(signedIn)
      .mockResolvedValueOnce(signedIn)
      .mockResolvedValue(exhausted);
    f.opencode.run = async () => {
      workers++;
      if (workers === 1) {
        f.write("note.txt", "broken\n");
        return "Initial implementation";
      }
      throw new AgentFailure(
        "quota",
        "quota exhausted sessionId=fixture-session-842 raw repair secret",
      );
    };
    const prompts: string[] = [];
    f.claude.run = async ({ prompt }) => {
      prompts.push(prompt);
      f.write("note.txt", prompts.length === 1 ? "still broken\n" : "fixed");
      return "Repaired";
    };
    const result = await f.run({
      madRun: true,
      config: config({
        testCommands: [
          [
            process.execPath,
            "-e",
            'if(require("node:fs").readFileSync("note.txt","utf8")!=="fixed")process.exit(1)',
          ],
        ],
        autopilotFallbacks: { implement: ["claude"] },
      }),
    });
    expect(result).toEqual({ rounds: 1, commits: 1, failures: 0, stopReason: "maxRounds" });
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain("opencode · repair: quota");
    expect(prompts[0]).toContain('"testResult"');
    expect(prompts[0]).toContain("exited 1");
    expect(prompts[0]).not.toContain("fixture-session-842");
    expect(prompts[0]).not.toContain("raw repair secret");
    expect(prompts[1]).toContain('"testResult"');
    expect(prompts[1]).toContain("exited 1");
    expect(prompts[1]).not.toContain("previousFailure");
    expect(prompts[1]).not.toContain("opencode · repair:");
    expect(prompts[1]).not.toContain("configured implement");
  });

  it("relays a review through three candidates and commits only the final PASS", async () => {
    const f = project();
    f.codex.run = async () => {
      throw new AgentFailure("rate_limit", "codex reviewer limited");
    };
    f.antigravity.run = async () => {
      throw new AgentFailure("quota", "antigravity reviewer out of quota");
    };
    f.claude.run = async () => "PASS\nClaude read-only review.";
    const result = await f.run({
      config: config({
        autopilotFallbacks: { plan: [], implement: [], review: ["antigravity", "claude"] },
      }),
    });
    expect(result).toEqual({ rounds: 1, commits: 1, failures: 0, stopReason: "maxRounds" });
    const [stored] = f.store.recent();
    expect(
      [...f.store.attempts(stored!.id)].map(({ phase, agent, state }) => [phase, agent, state]),
    ).toEqual([
      ["plan", "zcode", "succeeded"],
      ["implement", "opencode", "succeeded"],
      ["test", undefined, "succeeded"],
      ["review", "codex", "failed"],
      ["review", "antigravity", "failed"],
      ["review", "claude", "succeeded"],
      ["commit", undefined, "succeeded"],
    ]);
    expect(stored?.reviewerSwitch).toEqual({
      from: "antigravity",
      to: "claude",
      reason: "quota",
    });
    expect(stored?.review).toContain("Claude read-only review");
    expect(f.store.logs(stored!.id)).toContain(
      "Relaying review from codex to antigravity after rate_limit",
    );
    expect(f.git("rev-list", "--count", "HEAD")).toBe("2");
  });

  it("uses the legacy standby reviewer before configured review fallbacks", async () => {
    const f = project();
    f.codex.run = async () => {
      throw new AgentFailure("quota", "codex reviewer out of quota");
    };
    const standby = vi.spyOn(f.antigravity, "run");
    const fallback = vi.spyOn(f.claude, "run");
    const result = await f.run({
      config: config({
        standbyReviewer: "antigravity",
        autopilotFallbacks: { review: ["claude"] },
      }),
    });
    expect(result).toEqual({ rounds: 1, commits: 1, failures: 0, stopReason: "maxRounds" });
    expect(standby).toHaveBeenCalledTimes(1);
    expect(fallback).not.toHaveBeenCalled();
    const [stored] = f.store.recent();
    expect(stored?.reviewerSwitch).toEqual({ from: "codex", to: "antigravity", reason: "quota" });
    expect(f.store.logs(stored!.id)).toContain("switching to standby reviewer antigravity");
    expect(f.store.logs(stored!.id)).toContain("standby reviewer for codex after quota");
  });
});

describe("autopilot mad run", () => {
  const command = [
    process.execPath,
    "-e",
    'process.exit(require("node:fs").existsSync("fixed") ? 0 : 1)',
  ];

  it.each([
    { mad: false, label: "keeps the relayed implementer for repair", opencode: 1, claude: 2 },
    {
      mad: true,
      label: "re-probes the first choice and returns after recovery",
      opencode: 2,
      claude: 1,
    },
  ])("$label", async ({ mad, opencode: opencodeRuns, claude: claudeRuns }) => {
    const f = project();
    let executes = 0;
    f.opencode.run = async () => {
      executes++;
      if (executes === 1) throw new AgentFailure("quota", "opencode out of quota");
      f.write("fixed", "yes");
      return "Recovered";
    };
    let repairs = 0;
    f.claude.run = async () => {
      repairs++;
      f.write("note.txt", "work\n");
      if (repairs === 2) f.write("fixed", "yes");
      return "Claude did the work";
    };
    const result = await f.run({
      config: config({
        testCommands: [command],
        autopilotFallbacks: { plan: [], implement: ["claude"], review: [] },
      }),
      ...(mad && { madRun: true }),
    });
    expect(result).toEqual({ rounds: 1, commits: 1, failures: 0, stopReason: "maxRounds" });
    expect(executes).toBe(opencodeRuns);
    expect(repairs).toBe(claudeRuns);
    const [stored] = f.store.recent();
    expect(stored?.options.madRun).toBe(mad ? true : undefined);
    expect(stored?.autopilot?.agents?.implement).toBe(mad ? undefined : "claude");
    expect(f.git("rev-list", "--count", "HEAD")).toBe("2");
    expect(f.git("status", "--porcelain")).toBe("");
  });

  it("persists mad-run and the configured candidates for a later resume", async () => {
    const f = project();
    await f.run({
      madRun: true,
      config: config({ autopilotFallbacks: { implement: ["claude"] } }),
    });
    const [stored] = f.store.recent();
    expect(stored?.options.madRun).toBe(true);
    expect(stored?.options.config.autopilotFallbacks).toEqual({
      plan: [],
      implement: ["claude"],
      review: [],
    });
  });
});

describe("mad-run reconnect", () => {
  it("locks a clean planning checkout when the probe did not confirm cleanup", async () => {
    const f = project();
    const probe = vi
      .spyOn(f.zcode, "probe")
      .mockRejectedValue(new AgentFailure("transport", "ECONNRESET", false));
    const result = await f.run({ madRun: true, maxRounds: 4 });
    expect(result).toMatchObject({ rounds: 1, commits: 0, stopReason: "stop unconfirmed" });
    expect(probe).toHaveBeenCalledTimes(1);
    expect(f.store.recent()[0]?.locked).toBe(true);
  });

  it("does not open a fresh planning turn when a transient probe reaches the cruise deadline", async () => {
    const f = project();
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const plan = vi.spyOn(f.zcode, "run");
    vi.spyOn(f.zcode, "probe").mockRejectedValue(new Error("ECONNRESET"));
    const result = await f.run({
      madRun: true,
      duration: 60_000,
      maxRounds: 4,
      publish({ event }) {
        if (event === "reconnect") clock.mockReturnValue(start + 60_000);
      },
    });
    expect(result).toMatchObject({ rounds: 1, commits: 0, stopReason: "deadline" });
    expect(plan).not.toHaveBeenCalled();
  });

  it.each([
    { beforeTurn: true, expired: true, relay: false },
    { beforeTurn: true, expired: false, relay: true },
    { beforeTurn: false, expired: true, relay: true },
  ])(
    "respects actual planning admission at the deadline ($beforeTurn, $expired)",
    async ({ beforeTurn, expired, relay }) => {
      const f = project();
      const start = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(start);
      f.zcode.run = async () => {
        if (expired) clock.mockReturnValue(start + 60_000);
        throw new AgentFailure("quota", "quota exhausted", true, beforeTurn);
      };
      const probe = vi.spyOn(f.claude, "probe");
      const next = vi.spyOn(f.claude, "run").mockResolvedValue(plan("Improve it"));
      const result = await f.run({
        madRun: true,
        duration: 60_000,
        config: config({ autopilotFallbacks: { plan: ["claude"] } }),
      });
      expect(probe).toHaveBeenCalledTimes(Number(relay));
      expect(next).toHaveBeenCalledTimes(Number(relay));
      const [run] = f.store.recent();
      const [first] = f.store.attempts(run!.id);
      expect(first?.beforeTurn === true).toBe(beforeTurn);
      if (!relay) {
        expect(result).toMatchObject({ rounds: 1, commits: 0, stopReason: "deadline" });
        return;
      }
      expect(result.commits).toBe(1);
      const prompt = next.mock.calls[0]![0].prompt;
      if (beforeTurn) expect(prompt).not.toContain("previousFailure");
      else expect(prompt).toContain("zcode · plan: quota");
    },
  );

  it("rebuilds an archived reviewer with the correction and fresh test context", async () => {
    const f = project();
    let edits = 0;
    f.opencode.run = async ({ prompt }) => {
      expect(prompt).toContain("Decide whether verification is useful");
      expect(prompt).toContain("Do not request elevated permissions");
      f.write("note.txt", String(++edits));
      return "version " + edits;
    };
    const sessions: (string | undefined)[] = [];
    f.codex.run = async ({ sessionId, prompt }, emit) => {
      sessions.push(sessionId);
      if (sessions.length === 1) {
        emit({ type: "session", id: "archived" });
        return "BLOCK\nFix missing note footer.";
      }
      if (sessionId) throw new AgentFailure("session_missing", "archived", true, true);
      expect(prompt).toContain("Fix missing note footer");
      expect(prompt).toContain("version 2");
      expect(prompt).toContain("note.txt");
      expect(prompt).toContain('"testResult"');
      emit({ type: "session", id: "new" });
      return "PASS";
    };
    expect(await f.run({ madRun: true })).toMatchObject({ commits: 1, failures: 0 });
    expect(sessions).toEqual([undefined, "archived", undefined]);
    expect(edits).toBe(2);
    const [run] = f.store.recent();
    expect(run?.sessions.review?.codex).toBe("new");
    expect(run?.autopilot?.reconnect).toBeUndefined();
  });

  it("retries a transient probe and escalates repeated transport faults with partial changes and usage", async () => {
    const f = project();
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    const probes = vi.spyOn(f.zcode, "probe").mockRejectedValueOnce(new Error("ECONNRESET"));
    const calls: string[] = [];
    f.opencode.run = async ({ sessionId }, emit) => {
      calls.push(sessionId ?? "new");
      emit({ type: "session", id: "oc-session" });
      emit({ type: "usage", usage: { total: 3 } });
      f.write("partial.txt", "keep\n");
      throw new AgentFailure("transport", "OpenCode session.execution.failed");
    };
    f.claude.run = async ({ sessionId, prompt }) => {
      expect(sessionId).toBeUndefined();
      expect(prompt).toContain("partial.txt");
      expect(prompt).toContain("Improve it");
      f.write("finished.txt", "done\n");
      return "Finished the change";
    };
    const result = await f.run({
      madRun: true,
      // The next test checks the exact backoff. Here we resume after it,
      // leaving the real agent handoff, partial edits and commit intact.
      publish({ event }) {
        if (event === "reconnect") clock.mockReturnValue(Date.now() + 60_000);
      },
      signal: AbortSignal.timeout(85_000),
      config: config({ autopilotFallbacks: { implement: ["claude"] } }),
    });
    expect(result).toMatchObject({ rounds: 1, commits: 1, failures: 0 });
    expect(probes).toHaveBeenCalledTimes(2);
    expect(calls).toEqual(["new", "oc-session", "oc-session"]);
    const [run] = f.store.recent();
    expect(run).toMatchObject({ executor: "claude", tokenSum: 9 });
    expect(run?.autopilot?.repairs).toBeUndefined();
    expect(run?.autopilot?.limitedPools).toEqual([]);
    expect(f.git("show", "HEAD:partial.txt")).toBe("keep");
    expect(f.store.logs(run!.id)).toContain("Escalating to claude");
    expect(f.store.attempts(run!.id).find((item) => item.agent === "claude")?.reason).toBe(
      "fallback after transport",
    );
    const report = cruiseBrief(f.store, run!.autopilot!.id!, run!.root)!;
    expect(report).toMatchObject({ recoveries: 2, incidents: 4, relays: 0 });
    expect(JSON.stringify(report)).not.toContain("oc-session");
  }, 100_000);

  it("bounds transport backoff and starts another sweep without clearing limited pools", async () => {
    const f = project();
    f.zcode.run = async () => '{"subtasks":[]}';
    await f.run({ madRun: true });
    const run = f.store.recent()[0]!;
    const round = run.autopilot!;
    round.triedPools = round.limitedPools = ["go"];
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const retry = () => {
      scheduleReconnect(run, "one", false, ["one"], now + 120_000);
      return round.reconnect!.readyAt! - now;
    };
    expect([retry(), retry(), retry()]).toEqual([2000, 5000, 14250]);
    expect(canTryAgent(round.reconnect, "one")).toBe(true);
    expect(round.triedPools).toBeUndefined();
    expect(round.limitedPools).toEqual(["go"]);
    expect([retry(), retry(), retry()]).toEqual([2000, 5000, 28500]);
    expect([retry(), retry(), retry(), retry(), retry(), retry()]).toEqual([
      2000, 5000, 57000, 2000, 5000, 57000,
    ]);
  });

  it.each(["cancel", "uncertain", "permission", "drift", "plain"] as const)(
    "does not retry an unsafe or ineligible stop (%s)",
    async (mode) => {
      const f = project();
      const controller = new AbortController();
      const backup = vi.spyOn(f.claude, "run");
      let calls = 0;
      f.codex.run = async () => {
        calls++;
        if (mode === "drift") f.write("foreign.txt", "read-only change");
        if (mode === "cancel") controller.abort();
        throw new AgentFailure(
          mode === "permission" ? "permission" : "transport",
          "ECONNRESET",
          mode !== "uncertain",
        );
      };
      const result = await f.run({
        madRun: mode !== "plain",
        signal: controller.signal,
        config: config({ autopilotFallbacks: { review: ["claude"] } }),
      });
      expect(result.commits).toBe(0);
      expect(calls).toBe(1);
      expect(backup).not.toHaveBeenCalled();
      const [run] = f.store.recent();
      expect(run?.autopilot?.reconnect).toBeUndefined();
      if (mode === "uncertain") expect(run?.locked).toBe(true);
      if (mode === "cancel") expect(result.stopReason).toBe("cancelled");
      if (mode === "drift" || mode === "permission") expect(result.stopReason).toBe("permission");
    },
  );
});

describe("autopilot relay safety", () => {
  it("keeps reported usage without interrupting a passing review or commit", async () => {
    const f = project();
    f.codex.run = async (_, emit) => {
      emit({ type: "usage", usage: { total: 12 } });
      return "PASS";
    };
    const result = await f.run({ madRun: true });
    expect(result).toMatchObject({ commits: 1, stopReason: "maxRounds" });
    expect(f.store.recent()[0]).toMatchObject({
      tokenSum: 12,
      review: "PASS",
    });
    expect(f.git("rev-list", "--count", "HEAD")).toBe("2");
    expect(f.git("diff", "--cached", "--name-only")).toBe("");
  });

  it("requires evidence of pool recovery across rounds even when unknown quota is allowed", async () => {
    const f = project();
    let round = 0;
    const work: string[] = [];
    f.antigravity.run = async () => plan("Improve " + ++round);
    f.opencode.probe = vi
      .fn()
      .mockResolvedValueOnce(exhausted)
      .mockResolvedValueOnce({ ...signedIn, quota: { status: "unknown", windows: [] } })
      .mockResolvedValue(signedIn);
    for (const id of ["opencode", "claude"] as const) {
      f[id].run = async () => {
        work.push(id);
        f.write("note.txt", String(round));
        return "Updated";
      };
    }
    const result = await f.run({
      madRun: true,
      maxRounds: 3,
      config: config({
        roles: { plan: "antigravity", implement: "opencode", review: "codex" },
        allowUnknownQuota: true,
        autopilotFallbacks: { implement: ["claude"] },
      }),
    });
    expect(result.commits).toBe(3);
    expect(work).toEqual(["claude", "claude", "opencode"]);
    const last = f.store.recent()[0]!;
    const report = cruiseBrief(f.store, last.autopilot!.id!, last.root)!;
    expect(report).toMatchObject({ incidents: 1, relays: 1 });
    expect(report.events.filter((e) => e.kind !== "commit").map((e) => e.kind)).toEqual([
      "start",
      "quota",
      "relay",
      "quota_pending",
      "return",
      "stop",
    ]);
    expect(f.store.recent()[0]?.autopilot?.limitedPools).toEqual([]);
  });

  it.each([
    { where: "probe", simultaneous: false },
    { where: "turn", simultaneous: false },
    { where: "probe", simultaneous: true },
    { where: "turn", simultaneous: true },
  ])(
    "resumes after a $where quota stop without retrying that pool (simultaneous cancel: $simultaneous)",
    async ({ where, simultaneous }) => {
      const f = project();
      const controller = new AbortController();
      const probe = vi.spyOn(f.opencode, "probe");
      if (where === "probe")
        probe.mockImplementation(async () => {
          if (!simultaneous) return exhausted;
          controller.abort();
          throw new AgentFailure("rate_limit", "cancelled during probe");
        });
      f.opencode.run = async () => {
        f.write("partial.txt", "keep");
        if (simultaneous) controller.abort();
        throw new AgentFailure("quota", "limit reached");
      };
      const backup = vi.fn(async () => {
        f.write("note.txt", "continued");
        return "Done";
      });
      f.claude.run = backup;
      const first = await f.run({
        signal: controller.signal,
        madRun: true,
        config: config({ autopilotFallbacks: { implement: ["zcode", "claude"] } }),
        publish({ event, message }) {
          if (!simultaneous && (event === "fallback" || message.includes("Skip opencode")))
            controller.abort();
        },
      });
      expect(first.stopReason).toBe("cancelled");
      const interrupted = f.store.recent()[0]!;
      expect(interrupted.autopilot?.triedPools).toEqual(["opencode-go"]);
      expect(backup).not.toHaveBeenCalled();
      const signal = AbortSignal.timeout(15_000);
      const resumed = f.store.resume(interrupted.id, await snapshot(f.cwd, signal), false);
      const result = await workflow(resumed, f.store, f.all(), () => {}, signal);
      expect(result.status).toBe("succeeded");
      expect(probe).toHaveBeenCalledTimes(1);
      expect(backup).toHaveBeenCalledTimes(1);
      expect(result.autopilot?.commit).toBe(f.git("rev-parse", "HEAD"));
      if (where === "turn") expect(f.git("show", "HEAD:partial.txt")).toBe("keep");
    },
  );

  it.each(["auth", "permission"] as const)("does not relay a %s failure", async (kind) => {
    const f = project();
    f.opencode.run = async () => {
      throw new AgentFailure(kind, "worker " + kind + " failure");
    };
    const fallback = vi.spyOn(f.claude, "run");
    const result = await f.run({
      config: config({ autopilotFallbacks: { implement: ["claude"] } }),
    });
    expect(result).toMatchObject({ rounds: 1, commits: 0, stopReason: kind });
    expect(fallback).not.toHaveBeenCalled();
  });

  it("does not relay an unconfirmed stop", async () => {
    const f = project();
    f.opencode.run = async () => {
      throw new AgentFailure("quota", "could not confirm the stop", false);
    };
    const fallback = vi.spyOn(f.claude, "run");
    const result = await f.run({
      config: config({ autopilotFallbacks: { implement: ["claude"] } }),
    });
    expect(result).toMatchObject({ rounds: 1, commits: 0, stopReason: "stop unconfirmed" });
    expect(fallback).not.toHaveBeenCalled();
    expect(f.store.recent()[0]?.autopilot?.limitedPools).toEqual([]);
  });

  it("does not relay a cancelled turn", async () => {
    const f = project();
    const controller = new AbortController();
    f.opencode.run = async () => {
      controller.abort();
      throw new AgentFailure("quota", "cancelled while reporting quota");
    };
    const fallback = vi.spyOn(f.claude, "run");
    const result = await f.run({
      signal: controller.signal,
      config: config({ autopilotFallbacks: { implement: ["claude"] } }),
    });
    expect(result).toMatchObject({ rounds: 1, commits: 0, stopReason: "cancelled" });
    expect(fallback).not.toHaveBeenCalled();
  });

  it("keeps the old direct stop when no candidates are configured", async () => {
    const f = project();
    f.codex.run = async () => {
      throw new AgentFailure("quota", "reviewer out of quota");
    };
    const fallback = vi.spyOn(f.claude, "run");
    const result = await f.run();
    expect(result).toMatchObject({ rounds: 1, commits: 0, stopReason: "quota" });
    expect(fallback).not.toHaveBeenCalled();
    const [stored] = f.store.recent();
    expect(stored?.options.config.autopilotFallbacks).toEqual({
      plan: [],
      implement: [],
      review: [],
    });
    expect(stored?.reviewerSwitch).toBeUndefined();
  });

  it("leaves an ordinary workflow run out of autopilot fallbacks", async () => {
    const f = project();
    f.codex.run = async () => {
      throw new AgentFailure("quota", "reviewer out of quota");
    };
    const fallback = vi.spyOn(f.claude, "run");
    const workspace = await snapshot(f.cwd, AbortSignal.timeout(15_000));
    const run = f.store.create(
      f.cwd,
      workspace,
      "Write the note",
      optionsSchema.parse({
        mode: "workflow",
        review: "always",
        config: config({ autopilotFallbacks: { review: ["claude"] }, fallback: [] }),
      }),
    );
    const result = await workflow(run, f.store, f.all(), () => {}, AbortSignal.timeout(15_000));
    expect(result).toMatchObject({ status: "blocked", failureKind: "quota" });
    expect(fallback).not.toHaveBeenCalled();
    expect(result.reviewerSwitch).toBeUndefined();
  });

  it("does not relay when the read-only planner polluted the workspace", async () => {
    const f = project();
    f.zcode.run = async () => {
      f.write("planner-edit.txt", "do not keep\n");
      throw new AgentFailure("quota", "planner out of quota");
    };
    const fallback = vi.spyOn(f.claude, "run");
    const result = await f.run({
      config: config({ autopilotFallbacks: { plan: ["claude"] } }),
    });
    expect(result).toMatchObject({ rounds: 1, commits: 0, stopReason: "permission" });
    expect(fallback).not.toHaveBeenCalled();
    expect(f.git("status", "--porcelain")).toContain("?? planner-edit.txt");
  });

  it("does not relay when a quota-stopped review changed the workspace", async () => {
    const f = project();
    f.codex.run = async () => {
      f.write("review-edit.txt", "review changed this\n");
      throw new AgentFailure("quota", "reviewer out of quota");
    };
    const fallback = vi.spyOn(f.claude, "run");
    const result = await f.run({
      config: config({ autopilotFallbacks: { review: ["claude"] } }),
    });
    expect(result).toMatchObject({ rounds: 1, commits: 0, stopReason: "permission" });
    expect(fallback).not.toHaveBeenCalled();
    expect(f.git("rev-list", "--count", "HEAD")).toBe("1");
    expect(f.git("status", "--porcelain")).toContain("?? review-edit.txt");
  });

  it("does not relay a BLOCK verdict", async () => {
    const f = project();
    f.codex.run = async () => "BLOCK\nNeeds more work.";
    const fallback = vi.spyOn(f.claude, "run");
    const result = await f.run({
      config: config({ autopilotFallbacks: { review: ["claude"] } }),
    });
    expect(result).toMatchObject({ rounds: 1, commits: 0, stopReason: "review blocked" });
    expect(fallback).not.toHaveBeenCalled();
  });

  it("relays on a confirmed quota limit even after usage was reported", async () => {
    const f = project();
    f.opencode.run = async (_, emit) => {
      emit({ type: "usage", usage: { total: 20 } });
      throw new AgentFailure("quota", "worker out of quota");
    };
    const fallback = vi.spyOn(f.claude, "run");
    const result = await f.run({
      config: config({ autopilotFallbacks: { implement: ["claude"] } }),
    });
    expect(result.rounds).toBe(1);
    expect(fallback).toHaveBeenCalledTimes(1);
    expect(f.store.recent()[0]?.tokenSum).toBe(20);
  });

  it("reports that no candidate is available instead of cycling", async () => {
    const f = project();
    f.zcode.probe = async () => exhausted;
    f.antigravity.probe = async () => exhausted;
    const fallback = vi.spyOn(f.claude, "run");
    const result = await f.run({
      config: config({ autopilotFallbacks: { plan: ["antigravity"] } }),
    });
    expect(result).toMatchObject({ rounds: 1, commits: 0, stopReason: "quota" });
    expect(fallback).not.toHaveBeenCalled();
    const [stored] = f.store.recent();
    expect(stored?.message).toContain("No available plan candidate");
    expect(stored?.message).toContain("Tried zcode, antigravity");
  });

  it("preflights resumed autopilot candidates before replaying a turn", async () => {
    const f = project();
    const before = await snapshot(f.cwd, AbortSignal.timeout(15_000));
    const run = f.store.create(
      f.cwd,
      before,
      "Resume a relay round",
      optionsSchema.parse({
        mode: "workflow",
        review: "always",
        config: config({ autopilotFallbacks: { plan: ["claude"] } }),
      }),
    );
    run.autopilot = {
      round: 1,
      deadline: Date.now() + parseDuration("1h"),
      branch: f.git("symbolic-ref", "HEAD"),
    };
    f.store.save(run);
    f.store.release(run);

    const evaluate = vi.spyOn(f.zcode, "run");
    const resumed = f.store.resume(run.id, before, false);
    const finished = await workflow(
      resumed,
      f.store,
      checkingAgents({ zcode: f.zcode, opencode: f.opencode, codex: f.codex }),
      () => {},
      AbortSignal.timeout(15_000),
    );
    expect(finished).toMatchObject({ status: "blocked" });
    expect(finished.message).toContain("claude");
    expect(evaluate).not.toHaveBeenCalled();
  });
});
