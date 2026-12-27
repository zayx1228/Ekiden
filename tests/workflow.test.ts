import { testRepository } from "./helpers/cruise-repository.js";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { describe, expect, it, vi } from "vitest";

import { AgentFailure, type AgentAdapter, type AgentStatus } from "../src/adapters/types.js";
import { registered, specFor, type Unregistered } from "./helpers/agents.js";
import { optionsSchema } from "../src/config.js";
import { Store } from "../src/store.js";
import { workflow } from "../src/workflow.js";
import { snapshot } from "../src/workspace.js";

vi.setConfig({ testTimeout: 25_000 });

const signal = () => AbortSignal.timeout(15_000);
const mockStatus: AgentStatus = {
  version: "mock",
  authenticated: true,
  models: ["opencode-go/deepseek-v4.1-flash"],
  quota: { status: "ok", windows: [] },
};

async function fixture() {
  const { root, cwd, path } = testRepository(
    {
      "value.txt": "wrong\n",
      "verify.cjs":
        'const f = require("node:fs"); if (f.readFileSync("value.txt", "utf8").trim() !== "right") process.exitCode = 1;',
    },
    "中文 fixture",
  );
  const target = path("value.txt");
  const directory = join(root, "state");
  const store = new Store(directory);
  const workspace = await snapshot(cwd, signal());
  return { cwd, target, store, workspace, directory };
}

function agent(run: AgentAdapter["run"], status = mockStatus): Unregistered {
  return { probe: () => Promise.resolve(status), run };
}

function options(extra: Record<string, unknown> = {}) {
  return optionsSchema.parse({
    difficulty: "complex",
    ...extra,
    config: {
      testCommands: [[process.execPath, "verify.cjs"]],
      ...(extra.config as object),
    },
  });
}

describe("serial orchestration", () => {
  it("uses a pinned executor's next local account without consuming a provider fallback", async () => {
    const f = await fixture();
    try {
      const id = "codex-local-0123456789abcdef";
      const run = f.store.create(
        f.cwd,
        f.workspace,
        "Fix fixture",
        options({
          mode: "direct",
          agent: "codex",
          review: "never",
          config: {
            localAccounts: {
              codex: {
                automatic: true,
                order: [
                  { id: "codex", label: "Default" },
                  { id, label: "Second" },
                ],
              },
            },
          },
        }),
      );
      const adapters = registered({
        codex: agent(vi.fn(), { ...mockStatus, quota: { status: "exhausted", windows: [] } }),
        [id]: agent(async () => {
          writeFileSync(f.target, "right\n");
          return "Done";
        }),
      });
      const result = await workflow(run, f.store, adapters, () => {}, signal());
      expect(result.status).toBe("succeeded");
      expect(result.executor).toBe(id);
      expect(result.fallbackUsed).toBeFalsy();
    } finally {
      f.store.close();
    }
  });

  it("prefers an independent replacement reviewer after a local account implements", async () => {
    const f = await fixture();
    try {
      const id = "claude-local-0123456789abcdef";
      const run = f.store.create(
        f.cwd,
        f.workspace,
        "Fix fixture",
        options({
          mode: "direct",
          agent: "claude",
          review: "always",
          config: {
            roles: { review: "missing" },
            localAccounts: {
              claude: {
                automatic: true,
                order: [
                  { id, label: "Preferred" },
                  { id: "claude", label: "Default" },
                ],
              },
            },
          },
        }),
      );
      const adapters = registered({
        claude: agent(vi.fn()),
        [id]: {
          ...agent(async () => {
            writeFileSync(f.target, "right\n");
            return "Fixed";
          }),
          spec: { ...specFor("claude"), settingsFrom: "claude" },
        },
        independent: agent(async () => "PASS"),
      });
      const result = await workflow(run, f.store, adapters, () => {}, signal());
      expect(result).toMatchObject({ status: "succeeded", executor: id });
      expect(f.store.attempts(run.id).find((a) => a.phase === "review")?.agent).toBe("independent");
    } finally {
      f.store.close();
    }
  });

  it("accounts for usage only once if the completion checkpoint rolls back", async () => {
    const f = await fixture();
    const db = new DatabaseSync(join(f.directory, "runs.sqlite"));
    try {
      const run = f.store.create(
        f.cwd,
        f.workspace,
        "Fix the fixture",
        options({ mode: "direct", agent: "builder", review: "never" }),
      );
      db.exec(`CREATE TRIGGER reject_completion BEFORE UPDATE ON attempts
        WHEN NEW.state = 'succeeded' BEGIN SELECT RAISE(ABORT, 'failed completion'); END`);
      const worker = agent(async (_, emit) => {
        emit({ type: "usage", usage: { total: 7 } });
        writeFileSync(f.target, "right\n");
        return "Updated the value";
      });
      await workflow(run, f.store, registered({ builder: worker }), () => {}, signal());
      expect(f.store.describe(run.id)).toMatchObject({
        status: "blocked",
        locked: true,
        tokenSum: 7,
      });
      expect(f.store.attempts(run.id)).toMatchObject([
        { phase: "implement", state: "uncertain", usage: { total: 7 } },
      ]);
      const workspace = await snapshot(f.cwd, signal());
      expect(() => f.store.resume(run.id, workspace, false)).toThrow(/side effects/);
      expect(f.store.resume(run.id, workspace, true).tokenSum).toBe(7);
    } finally {
      db.close();
      f.store.close();
    }
  });

  it("passes the plan, repairs a test failure in the original session, and persists a reviewed result", async () => {
    const f = await fixture();
    try {
      const run = f.store.create(f.cwd, f.workspace, "Fix the fixture", options());
      let executions = 0;
      const codex = agent(async (request, emit) => {
        emit({ type: "session", id: "codex-" + request.role });
        emit({ type: "usage", usage: { total: 12 } });
        if (request.role === "plan") return "acceptance: file contains right";
        expect(request.prompt).toContain("exited 0");
        expect(request.prompt).toContain("value.txt");
        return "PASS\nChanges satisfy the request";
      });
      const opencode = agent(async (request, emit) => {
        executions++;
        expect(request.prompt).toContain("acceptance: file contains right");
        expect(request.model).toBe("opencode-go/deepseek-v4.1-flash");
        if (executions === 2) {
          expect(request.sessionId).toBe("open-1");
          expect(request.prompt).toContain("exited 1");
          writeFileSync(f.target, "right\n");
        }
        emit({ type: "session", id: "open-1" });
        emit({ type: "usage", usage: { total: 7 } });
        return "Implemented";
      });
      const result = await workflow(
        run,
        f.store,
        registered({ codex, opencode }),
        () => {},
        signal(),
      );
      expect(result).toMatchObject({
        status: "succeeded",
        verification: "passed",
        tokenSum: 38,
        review: expect.stringMatching(/^PASS/),
      });
      expect(readFileSync(f.target, "utf8")).toBe("right\n");
      expect(f.store.attempts(run.id).map((attempt) => attempt.phase)).toEqual([
        "plan",
        "implement",
        "test",
        "repair",
        "retest",
        "review",
      ]);
      expect(f.store.logs(run.id)).toContain("selected for review");
    } finally {
      f.store.close();
    }
  });

  it("hands off partial changes after confirmed quota failure and switches once", async () => {
    const f = await fixture();
    try {
      const run = f.store.create(
        f.cwd,
        f.workspace,
        "Fix fixture",
        options({ mode: "direct", review: "never" }),
      );
      let previousEvents: Parameters<AgentAdapter["run"]>[1];
      const opencode = agent(async (_, emit) => {
        previousEvents = emit;
        emit({ type: "usage", usage: { total: 3 } });
        writeFileSync(f.target, "partial\n");
        throw new AgentFailure("quota", "quota exhausted");
      });
      const codex = agent(async (request, emit) => {
        emit({ type: "session", id: "successor" });
        emit({ type: "usage", usage: { total: 5 } });
        // A buffered event from the previous adapter cannot belong to the new attempt.
        previousEvents({ type: "session", id: "late" });
        previousEvents({ type: "usage", usage: { total: 3 } });
        expect(readFileSync(f.target, "utf8")).toBe("partial\n");
        expect(request.prompt).toContain("previousFailure");
        expect(request.prompt).toContain("opencode · implement: quota");
        expect(request.prompt).not.toContain("quota exhausted");
        expect(request.prompt).toContain(" M value.txt");
        writeFileSync(f.target, "right\n");
        return "Finished";
      });
      const result = await workflow(
        run,
        f.store,
        registered({ codex, opencode }),
        () => {},
        signal(),
      );
      expect(result).toMatchObject({
        status: "succeeded",
        executor: "codex",
        fallbackUsed: true,
        tokenSum: 8,
      });
      expect(f.store.attempts(run.id)).toMatchObject([
        { state: "failed", usage: { total: 3 } },
        { state: "succeeded", sessionId: "successor", usage: { total: 5 } },
        { state: "succeeded", phase: "test" },
      ]);
    } finally {
      f.store.close();
    }
  });

  it("hands off only a structured failure clue without copying raw errors or session identifiers", async () => {
    const f = await fixture();
    try {
      const run = f.store.create(
        f.cwd,
        f.workspace,
        "Fix fixture",
        options({ mode: "direct", review: "never" }),
      );
      const sampleKey = "fixture".repeat(2);
      const longFailure =
        `quota exhausted Bearer secret-token-123 api_key=${sampleKey} ` +
        "sessionId=fixture-session-842 " +
        "x".repeat(500) +
        "TAIL_MUST_NOT_APPEAR";
      const opencode = agent(async (_, emit) => {
        emit({ type: "session", id: "private-session-id" });
        writeFileSync(f.target, "partial\n");
        throw new AgentFailure("quota", longFailure);
      });
      const codex = agent(async (request) => {
        expect(request.prompt).toContain("previousFailure");
        expect(request.prompt).toContain("opencode · implement: quota");
        expect(request.prompt).toContain('"request": "Fix fixture"');
        expect(request.prompt).toContain('"currentChanges"');
        expect(request.prompt).toContain(" M value.txt");
        expect(request.prompt).not.toContain("quota exhausted");
        expect(request.prompt).not.toContain("Bearer");
        expect(request.prompt).not.toContain("secret-token-123");
        expect(request.prompt).not.toContain(sampleKey);
        expect(request.prompt).not.toContain("fixture-session-842");
        expect(request.prompt).not.toContain("TAIL_MUST_NOT_APPEAR");
        expect(request.prompt).not.toContain("private-session-id");
        expect(request.sessionId).toBeUndefined();
        writeFileSync(f.target, "right\n");
        return "Finished";
      });
      const result = await workflow(
        run,
        f.store,
        registered({ codex, opencode }),
        () => {},
        signal(),
      );
      expect(result).toMatchObject({ status: "succeeded", executor: "codex" });
      expect(f.store.attempts(run.id).map(({ failureKind }) => failureKind)).toEqual([
        "quota",
        undefined,
        undefined,
      ]);
    } finally {
      f.store.close();
    }
  });

  it("recovers only the trusted kind from a legacy failed attempt and ignores route reasons", async () => {
    const f = await fixture();
    try {
      const run = f.store.create(
        f.cwd,
        f.workspace,
        "Fix fixture",
        options({ mode: "direct", review: "never" }),
      );
      const legacy = f.store.begin(run, "opencode", "configured implement");
      legacy.subtaskId = "main";
      legacy.state = "failed";
      legacy.reason = "quota: sessionId=fixture-session-842 raw legacy secret";
      f.store.checkpoint(run, legacy);
      const opencode = agent(async (request) => {
        expect(request.prompt).toContain("opencode · implement: quota");
        expect(request.prompt).not.toContain("fixture-session-842");
        expect(request.prompt).not.toContain("raw legacy secret");
        writeFileSync(f.target, "right\n");
        return "Finished";
      });
      const result = await workflow(
        run,
        f.store,
        registered({ codex: agent(async () => "PASS"), opencode }),
        () => {},
        signal(),
      );
      expect(result).toMatchObject({ status: "succeeded", executor: "opencode" });
    } finally {
      f.store.close();
    }
  });

  it("omits previousFailure when a legacy failed attempt carries no trusted evidence", async () => {
    const f = await fixture();
    try {
      const run = f.store.create(
        f.cwd,
        f.workspace,
        "Fix fixture",
        options({ mode: "direct", review: "never" }),
      );
      const legacy = f.store.begin(run, "opencode", "configured implement");
      legacy.subtaskId = "main";
      legacy.state = "failed";
      legacy.reason = "configured implement";
      f.store.checkpoint(run, legacy);
      const opencode = agent(async (request) => {
        expect(request.prompt).not.toContain("previousFailure");
        expect(request.prompt).not.toContain("configured implement");
        writeFileSync(f.target, "right\n");
        return "Finished";
      });
      const result = await workflow(
        run,
        f.store,
        registered({ codex: agent(async () => "PASS"), opencode }),
        () => {},
        signal(),
      );
      expect(result).toMatchObject({ status: "succeeded", executor: "opencode" });
    } finally {
      f.store.close();
    }
  });

  it("omits previousFailure for a beforeTurn attempt with a contradictory failure kind", async () => {
    const f = await fixture();
    try {
      const run = f.store.create(
        f.cwd,
        f.workspace,
        "Fix fixture",
        options({ mode: "direct", review: "never" }),
      );
      const probe = f.store.begin(run, "opencode", undefined, undefined, undefined, "implement");
      probe.subtaskId = "main";
      probe.state = "failed";
      probe.beforeTurn = true;
      probe.failureKind = "quota";
      f.store.checkpoint(run, probe);
      const opencode = agent(async (request) => {
        expect(request.prompt).not.toContain("previousFailure");
        expect(request.prompt).not.toContain("opencode · implement: quota");
        writeFileSync(f.target, "right\n");
        return "Finished";
      });
      const result = await workflow(
        run,
        f.store,
        registered({ codex: agent(async () => "PASS"), opencode }),
        () => {},
        signal(),
      );
      expect(result).toMatchObject({ status: "succeeded", executor: "opencode" });
    } finally {
      f.store.close();
    }
  });

  it("ignores a contradictory beforeTurn failure kind when a real failure clue exists", async () => {
    const f = await fixture();
    try {
      const run = f.store.create(
        f.cwd,
        f.workspace,
        "Fix fixture",
        options({ mode: "direct", review: "never" }),
      );
      const real = f.store.begin(run, "opencode", "configured implement");
      real.subtaskId = "main";
      real.state = "failed";
      real.failureKind = "rate_limit";
      f.store.checkpoint(run, real);
      const probe = f.store.begin(run, "antigravity", undefined, undefined, undefined, "implement");
      probe.subtaskId = "main";
      probe.state = "failed";
      probe.beforeTurn = true;
      probe.failureKind = "quota";
      f.store.checkpoint(run, probe);
      const opencode = agent(async (request) => {
        expect(request.prompt).toContain("previousFailure");
        expect(request.prompt).toContain("opencode · implement: rate_limit");
        expect(request.prompt).not.toContain("antigravity · implement: quota");
        writeFileSync(f.target, "right\n");
        return "Finished";
      });
      const result = await workflow(
        run,
        f.store,
        registered({ codex: agent(async () => "PASS"), opencode }),
        () => {},
        signal(),
      );
      expect(result).toMatchObject({ status: "succeeded", executor: "opencode" });
    } finally {
      f.store.close();
    }
  });

  it("filters exhausted quota before starting a prompt and honors a pinned executor", async () => {
    const f = await fixture();
    try {
      let calls = 0;
      const opencode = agent(
        async () => {
          calls++;
          return "";
        },
        {
          ...mockStatus,
          quota: { status: "exhausted", windows: [] },
        },
      );
      const codex = agent(async () => {
        calls++;
        return "";
      });
      const run = f.store.create(f.cwd, f.workspace, "Fix fixture", options({ agent: "opencode" }));
      const result = await workflow(
        run,
        f.store,
        registered({ codex, opencode }),
        () => {},
        signal(),
      );
      expect(result.status).toBe("blocked");
      expect(result.message).toContain("额度已耗尽");
      expect(calls).toBe(0);
    } finally {
      f.store.close();
    }
  });

  it("hands over before any turn when the configured agent is not authenticated", async () => {
    const f = await fixture();
    try {
      const calls: string[] = [];
      const opencode = agent(
        async () => {
          calls.push("opencode");
          return "Unexpected";
        },
        { ...mockStatus, authenticated: false },
      );
      const codex = agent(async () => {
        calls.push("codex");
        writeFileSync(f.target, "right\n");
        return "Finished";
      });
      const run = f.store.create(
        f.cwd,
        f.workspace,
        "Fix fixture",
        options({ mode: "direct", review: "never", config: { roles: { implement: "opencode" } } }),
      );
      const result = await workflow(
        run,
        f.store,
        registered({ opencode, codex }),
        () => {},
        signal(),
      );
      expect(result).toMatchObject({ status: "succeeded", executor: "codex", fallbackUsed: true });
      expect(calls).toEqual(["codex"]);
      expect(f.store.logs(run.id)).toContain("Skip opencode (auth)");
    } finally {
      f.store.close();
    }
  });

  it("holds the lease on uncertain execution and requires explicit acknowledgement to resume", async () => {
    const f = await fixture();
    try {
      const run = f.store.create(
        f.cwd,
        f.workspace,
        "Fix fixture",
        options({ mode: "direct", review: "never" }),
      );
      expect(() => f.store.create(f.cwd, f.workspace, "Parallel", options())).toThrow(
        /already in use/,
      );
      let fallback = 0;
      const codex = agent(async () => {
        fallback++;
        return "";
      });
      const opencode = agent(async () => {
        throw new AgentFailure("unavailable", "Lost acknowledgement", false);
      });
      const result = await workflow(
        run,
        f.store,
        registered({ codex, opencode }),
        () => {},
        signal(),
      );
      expect(result.status).toBe("blocked");
      expect(fallback).toBe(0);
      expect(f.store.attempts(run.id)[0]?.state).toBe("uncertain");
      expect(() => f.store.create(f.cwd, f.workspace, "Other", options())).toThrow(/side effects/);
      expect(() => f.store.resume(run.id, f.workspace, false)).toThrow(/side effects/);
      const resumed = f.store.resume(run.id, f.workspace, true);
      f.store.release(resumed);
      expect(f.store.attempts(run.id)[0]?.state).toBe("interrupted");
    } finally {
      f.store.close();
    }
  });

  it.each([false, true])(
    "keeps a probe fenced before dispatch (interrupted after its first checkpoint: %s)",
    async (interrupted) => {
      const f = await fixture();
      try {
        const run = f.store.create(
          f.cwd,
          f.workspace,
          "Fix fixture",
          options({ mode: "direct", review: "never" }),
        );
        const execute = vi.fn();
        run.sessions = { implement: { opencode: "existing" } };
        if (interrupted) {
          const checkpoint = f.store.checkpoint.bind(f.store);
          vi.spyOn(f.store, "checkpoint").mockImplementationOnce((record, attempt) => {
            checkpoint(record, attempt);
            throw new Error("Interrupted before settlement");
          });
        }
        const opencode = {
          probe: async () => {
            throw new AgentFailure("unavailable", "probe cleanup failed", false);
          },
          run: execute,
        };
        const result = await workflow(
          run,
          f.store,
          registered({ codex: agent(execute), opencode }),
          () => {},
          signal(),
        );
        expect(result.status).toBe("blocked");
        expect(execute).not.toHaveBeenCalled();
        expect(f.store.attempts(run.id)).toMatchObject([
          { agent: "opencode", state: interrupted ? "running" : "uncertain", beforeTurn: true },
        ]);
        expect(f.store.describe(run.id).locked).toBe(true);
        expect(() => f.store.resume(run.id, f.workspace, false)).toThrow(/side effects/);
        const resumed = f.store.resume(run.id, f.workspace, true);
        expect(resumed.sessions).toEqual({ implement: { opencode: "existing" } });
        expect(resumed.activeAgent).toBeUndefined();
        // A new dispatch cannot inherit the probe exception to session reset.
        const dispatched = f.store.begin(resumed, "opencode");
        expect(dispatched.beforeTurn).toBeUndefined();
        f.store.release(resumed);
        expect(() => f.store.resume(run.id, f.workspace, false)).toThrow(/side effects/);
        const acknowledged = f.store.resume(run.id, f.workspace, true);
        expect(acknowledged.sessions).toEqual({});
        f.store.release(acknowledged);
      } finally {
        f.store.close();
      }
    },
  );

  it("resumes a cancelled implementation without rerunning its completed plan", async () => {
    const f = await fixture();
    const cancel = new AbortController();
    let plans = 0;
    const codex = agent(async () => {
      plans++;
      return "Plan";
    });
    let id: string;
    try {
      const run = f.store.create(f.cwd, f.workspace, "Fix fixture", options({ review: "never" }));
      id = run.id;
      const opencode = agent(async (_request, emit) => {
        emit({ type: "session", id: "persistent" });
        cancel.abort(new Error("User cancelled"));
        throw new AgentFailure("interrupted", "Confirmed stopped");
      });
      const cancelled = await workflow(
        run,
        f.store,
        registered({ codex, opencode }),
        () => {},
        cancel.signal,
      );
      expect(cancelled).toMatchObject({ status: "cancelled", phase: "implement" });
    } finally {
      f.store.close();
    }
    const reopened = new Store(f.directory);
    try {
      const ready = reopened.resume(id, await snapshot(f.cwd, signal()), false);
      const opencode = agent(async (request) => {
        expect(request.sessionId).toBe("persistent");
        expect(request.prompt).toContain("previousFailure");
        expect(request.prompt).toContain("opencode · implement: interrupted");
        expect(request.prompt).not.toContain("Confirmed stopped");
        writeFileSync(f.target, "right\n");
        return "Applied";
      });
      const result = await workflow(
        ready,
        reopened,
        registered({ codex, opencode }),
        () => {},
        signal(),
      );
      expect(plans).toBe(1);
      expect(result.status).toBe("succeeded");
    } finally {
      reopened.close();
    }
  });

  it("stops before submitting when cancellation is registered during probe", async () => {
    const f = await fixture();
    try {
      let releaseProbe = () => {};
      let markStarted = () => {};
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        releaseProbe = resolve;
      });
      let runs = 0;
      const codex: Unregistered = {
        probe: async () => {
          markStarted();
          await gate;
          return mockStatus;
        },
        run: async () => {
          runs += 1;
          return "Must not run";
        },
      };
      const opencode = agent(async () => "Unused");
      const run = f.store.create(
        f.cwd,
        f.workspace,
        "Fix fixture",
        options({ mode: "direct", review: "never", agent: "codex" }),
      );
      const completion = workflow(
        run,
        f.store,
        registered({ codex, opencode }),
        () => {},
        signal(),
      );
      await started;
      f.store.requestCancel(run.id);
      releaseProbe();
      const result = await completion;

      expect(result.status).toBe("cancelled");
      expect(runs).toBe(0);
    } finally {
      f.store.close();
    }
  });

  it.each([false, true])(
    "re-runs tests once if review changes the workspace, repeated=%s",
    async (repeated) => {
      const f = await fixture();
      try {
        let reviews = 0;
        const codex = agent(async (request) => {
          if (request.role === "plan") return "Plan";
          reviews += 1;
          if (reviews === 1 || repeated)
            writeFileSync(join(f.cwd, "review-note.txt"), "note " + reviews);
          return "PASS\nReviewed";
        });
        const opencode = agent(async (_request, emit) => {
          emit({ type: "session", id: "open-1" });
          writeFileSync(f.target, "right\n");
          return "Implemented";
        });
        const run = f.store.create(f.cwd, f.workspace, "Fix fixture", options());
        const result = await workflow(
          run,
          f.store,
          registered({ codex, opencode }),
          () => {},
          signal(),
        );

        expect(result).toMatchObject({
          status: repeated ? "blocked" : "succeeded",
          phase: repeated ? "retest" : "done",
          verification: repeated ? "pending" : "passed",
        });
        expect(reviews).toBe(2);
        expect(f.store.attempts(run.id).map((attempt) => attempt.phase)).toEqual([
          "plan",
          "implement",
          "test",
          "review",
          "retest",
          "review",
        ]);
        expect(readFileSync(f.target, "utf8")).toBe("right\n");
      } finally {
        f.store.close();
      }
    },
  );

  it("uses ZCode as the configured implementer", async () => {
    const f = await fixture();
    try {
      const codex = agent(async (request) => {
        if (request.role === "plan") return "acceptance: file contains right";
        throw new Error("Review should not start");
      });
      const zcode = agent(async (request, emit) => {
        expect(request.role).toBe("implement");
        expect(request.model).toBe("deepseek-v4.1-flash");
        emit({ type: "session", id: "zcode-session" });
        emit({ type: "usage", usage: { total: 5 } });
        writeFileSync(f.target, "right\n");
        return "ZCode implemented";
      });
      const run = f.store.create(
        f.cwd,
        f.workspace,
        "Fix fixture",
        options({
          review: "never",
          config: {
            roles: { plan: "codex", implement: "zcode", review: "codex" },
            models: { zcode: "deepseek-v4.1-flash" },
          },
        }),
      );
      const result = await workflow(run, f.store, registered({ codex, zcode }), () => {}, signal());

      expect(result).toMatchObject({ status: "succeeded", executor: "zcode" });
      expect(result.implementation).toBe("ZCode implemented");
    } finally {
      f.store.close();
    }
  });

  it("passes the Codex plan and verified OpenCode result to ZCode for review", async () => {
    const f = await fixture();
    try {
      const task = "Set the value without editing the checker";
      const criterion = "The value must be right";
      const codex = agent(async ({ prompt }, emit) => {
        expect(prompt).toContain('"testCommands": [');
        expect(prompt).toContain('"verify.cjs"');
        emit({ type: "model", id: "reported-planner" });
        return JSON.stringify({
          subtasks: [{ id: "value", objective: "Fix value.txt", acceptanceCriteria: [criterion] }],
        });
      });
      const opencode = agent(async ({ prompt }) => {
        expect(prompt).toContain(task);
        expect(prompt).toContain(criterion);
        writeFileSync(f.target, "right\n");
        return "Updated value.txt";
      });
      const zcode = agent(async ({ prompt, role }, emit) => {
        expect(role).toBe("review");
        expect(prompt).toContain(task);
        expect(prompt).toContain(criterion);
        expect(prompt).toContain("Updated value.txt");
        expect(prompt).toContain('"testCommands": [');
        expect(prompt).toContain('"verify.cjs"');
        expect(prompt).toContain("exited 0");
        expect(readFileSync(f.target, "utf8")).toBe("right\n");
        emit({ type: "model", id: "opencode-go-chat/reviewer" });
        return "PASS";
      });
      const run = f.store.create(
        f.cwd,
        f.workspace,
        task,
        options({
          config: { roles: { review: "zcode" }, fallback: [] },
        }),
      );

      const result = await workflow(
        run,
        f.store,
        registered({ codex, opencode, zcode }),
        () => {},
        signal(),
      );

      expect(result).toMatchObject({ status: "succeeded", verification: "passed", review: "PASS" });
      expect(
        f.store.attempts(run.id).map(({ agent, phase, model }) => [phase, agent, model]),
      ).toEqual([
        ["plan", "codex", "reported-planner"],
        ["implement", "opencode", "opencode-go/deepseek-v4.1-flash"],
        ["test", undefined, undefined],
        ["review", "zcode", "opencode-go-chat/reviewer"],
      ]);
    } finally {
      f.store.close();
    }
  });

  it("hands Codex's plan and existing edits to ZCode after an OpenCode service error", async () => {
    const f = await fixture();
    try {
      let zcodeCalls = 0;
      const opencode = agent(async () => {
        writeFileSync(f.target, "partial\n");
        throw new AgentFailure("unavailable", "Injected service error");
      });
      const zcode = agent(async ({ prompt, sessionId }, emit) => {
        zcodeCalls += 1;
        expect(prompt).toContain("Fix fixture");
        expect(prompt).toContain("acceptance: file contains right");
        expect(prompt).toContain("opencode · implement: unavailable");
        expect(prompt).not.toContain("Injected service error");
        expect(prompt).toContain(" M value.txt");
        expect(sessionId).toBeUndefined();
        expect(readFileSync(f.target, "utf8")).toBe("partial\n");
        emit({ type: "session", id: "zcode-session" });
        writeFileSync(f.target, "right\n");
        return "ZCode fallback";
      });
      const run = f.store.create(
        f.cwd,
        f.workspace,
        "Fix fixture",
        options({
          review: "never",
          config: { fallback: ["zcode"], models: { zcode: "deepseek-v4.1-flash" } },
        }),
      );
      const result = await workflow(
        run,
        f.store,
        registered({
          codex: agent(async () => "acceptance: file contains right"),
          opencode,
          zcode,
        }),
        () => {},
        signal(),
      );

      expect(result).toMatchObject({ status: "succeeded", executor: "zcode", fallbackUsed: true });
      expect(zcodeCalls).toBe(1);
    } finally {
      f.store.close();
    }
  });

  it.each(["quota", "rate_limit"] as const)(
    "does not probe a second client in the same Go pool after %s",
    async (kind) => {
      const f = await fixture();
      try {
        const opencode = agent(async () => {
          throw new AgentFailure(kind, "Go limit reached");
        });
        const runZCode = vi.fn().mockResolvedValue("Unexpected run");
        const zcode = { probe: vi.fn().mockResolvedValue(mockStatus), run: runZCode };
        const run = f.store.create(
          f.cwd,
          f.workspace,
          "Fix fixture",
          options({
            mode: "direct",
            review: "never",
            config: { fallback: ["zcode"] },
          }),
        );

        const result = await workflow(
          run,
          f.store,
          registered({ opencode, zcode }),
          () => {},
          signal(),
        );

        expect(zcode.probe).not.toHaveBeenCalled();
        expect(runZCode).not.toHaveBeenCalled();
        expect(result).toMatchObject({ status: "blocked", fallbackUsed: false });
        expect(result.message).toContain("Go limit reached");
      } finally {
        f.store.close();
      }
    },
  );

  it("uses the same stale window policy as chat before a workflow submits anything", async () => {
    const f = await fixture();
    try {
      const execute = vi.fn().mockResolvedValue("Not available");
      const opencode = agent(execute, {
        ...mockStatus,
        quota: {
          status: "ok",
          windows: [{ name: "weekly", usedPercent: 10, resetsAt: new Date(0).toISOString() }],
        },
      });
      const run = f.store.create(f.cwd, f.workspace, "Fix fixture", options({ agent: "opencode" }));
      const result = await workflow(run, f.store, registered({ opencode }), () => {}, signal());
      expect(execute).not.toHaveBeenCalled();
      expect(result.status).toBe("blocked");
      expect(result.message).toContain("额度未知");
    } finally {
      f.store.close();
    }
  });

  it("runs and verifies the configured ZCode implementation without OpenCode installed", async () => {
    const f = await fixture();
    try {
      const zcode = agent(async () => {
        writeFileSync(f.target, "right\n");
        return "Fixed";
      });
      const run = f.store.create(
        f.cwd,
        f.workspace,
        "Fix fixture",
        options({
          mode: "direct",
          review: "never",
          config: {
            roles: { plan: "codex", implement: "zcode", review: "codex" },
            models: { zcode: "deepseek-v4.1-flash" },
          },
        }),
      );
      const result = await workflow(run, f.store, registered({ zcode }), () => {}, signal());
      expect(result.status).toBe("succeeded");
      expect(f.store.attempts(run.id).map(({ phase, agent }) => [phase, agent])).toEqual([
        ["implement", "zcode"],
        ["test", undefined],
      ]);
    } finally {
      f.store.close();
    }
  });
});
