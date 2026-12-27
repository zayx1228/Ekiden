import { testRepository } from "./helpers/cruise-repository.js";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect, it, vi } from "vitest";

import { AgentFailure, type AgentAdapter } from "../src/adapters/types.js";
import { registered, type Unregistered } from "./helpers/agents.js";
import { createAgentTurn } from "../src/agent.js";
import { optionsSchema } from "../src/config.js";
import { Store, type Attempt, type Workspace } from "../src/store.js";
import { workflow } from "../src/workflow.js";
import { snapshot } from "../src/workspace.js";

vi.setConfig({ testTimeout: 30_000 });

const deadline = () => AbortSignal.timeout(15_000);

function adapter(run: AgentAdapter["run"]): Unregistered {
  return {
    run,
    probe: async () => ({
      version: "mock",
      authenticated: true,
      models: ["opencode-go/deepseek-v4.1-flash"],
      quota: { status: "ok", windows: [] },
    }),
  };
}

async function createCheckout() {
  const { root, cwd, path } = testRepository({ "value.txt": "original\n" }, "project");
  const state = join(root, "state");
  const target = path("value.txt");
  const workspace = await snapshot(cwd, deadline());
  return { cwd, state, target, workspace };
}

async function createFixture(
  review: "always" | "never" = "never",
  checkout?: Awaited<ReturnType<typeof createCheckout>>,
) {
  const { cwd, state, target, workspace } = checkout ?? (await createCheckout());
  const store = new Store(state);
  const run = store.create(
    cwd,
    workspace,
    "Keep partial work and complete the fixture",
    optionsSchema.parse({
      mode: "workflow",
      review,
      config: {
        testCommands: [
          [
            process.execPath,
            "-e",
            'if (require("node:fs").readFileSync("value.txt", "utf8").trim() !== "complete") process.exitCode = 1;',
          ],
        ],
      },
    }),
  );
  return { cwd, target, store, run, state, workspace };
}

async function acknowledgedWithSavedSession(
  pending: Partial<Attempt> | null,
  change?: (workspace: Workspace) => Workspace,
  omitAgent = false,
  checkout?: Awaited<ReturnType<typeof createCheckout>>,
) {
  const f = await createFixture("never", checkout);
  try {
    const run = f.run;
    run.sessions = { implement: { opencode: "saved-session" } };
    run.checkpoint = f.workspace;
    if (pending) {
      const attempt = f.store.begin(
        run,
        "opencode",
        "opaque reason",
        undefined,
        undefined,
        "repair",
      );
      const saved = { ...attempt, ...pending };
      if (omitAgent) delete saved.agent;
      f.store.saveAttempt(run.id, saved);
    } else {
      f.store.save(run);
    }
    f.store.release(run);
    const workspace = change ? change(f.workspace) : f.workspace;
    const resumed = f.store.resume(run.id, workspace, true);
    const outcome = {
      sessions: resumed.sessions,
      verification: resumed.verification,
      attempts: f.store.attempts(run.id),
    };
    f.store.release(resumed);
    return outcome;
  } finally {
    f.store.close();
  }
}

it.each(["plan", "implement", "repair", "review"] as const)(
  "keeps saved sessions across acknowledgement of an explicit undispatched %s probe",
  async (phase) => {
    const outcome = await acknowledgedWithSavedSession({
      state: "uncertain",
      beforeTurn: true,
      phase,
      reason: "arbitrary text must not be matched",
    });
    expect(outcome.sessions).toEqual({ implement: { opencode: "saved-session" } });
    expect(outcome.attempts).toMatchObject([
      { phase, agent: "opencode", state: "interrupted", beforeTurn: true },
    ]);
  },
);

it("clears saved sessions for empty, real or contradictory acknowledged stops", async () => {
  const cases: { name: string; pending: Partial<Attempt> | null; omitAgent?: boolean }[] = [
    { name: "empty pending set", pending: null },
    {
      name: "real execution",
      pending: { state: "uncertain", reason: "Lost acknowledgement", failureKind: "quota" },
    },
    {
      name: "explicit non-probe",
      pending: { state: "uncertain", beforeTurn: false },
    },
    {
      name: "old record without marker",
      pending: { state: "uncertain", reason: "Probe cleanup unconfirmed" },
    },
    {
      name: "contradictory session",
      pending: { state: "uncertain", beforeTurn: true, sessionId: "leaked" },
    },
    {
      name: "contradictory usage",
      pending: { state: "uncertain", beforeTurn: true, usage: { total: 3 } },
    },
    {
      name: "contradictory observation",
      pending: { state: "uncertain", beforeTurn: true, observation: "did work" },
    },
    {
      name: "contradictory failure",
      pending: { state: "uncertain", beforeTurn: true, failureKind: "quota" },
    },
    {
      name: "contradictory model",
      pending: { state: "uncertain", beforeTurn: true, model: "model-id" },
    },
    {
      name: "test phase probe",
      pending: { state: "uncertain", beforeTurn: true, phase: "test" },
    },
    {
      name: "retest phase probe",
      pending: { state: "uncertain", beforeTurn: true, phase: "retest" },
    },
    {
      name: "commit phase probe",
      pending: { state: "uncertain", beforeTurn: true, phase: "commit" },
    },
    {
      name: "agent phase probe",
      pending: { state: "uncertain", beforeTurn: true, phase: "agent" },
    },
    {
      name: "missing agent id",
      pending: { state: "uncertain", beforeTurn: true },
      omitAgent: true,
    },
    {
      name: "invalid agent id",
      pending: { state: "uncertain", beforeTurn: true, agent: "Bad Agent" },
    },
  ];
  // The acknowledgement cases only change SQLite rows. Share the immutable
  // Git snapshot, keeping a separate store and lease for every case.
  const checkout = await createCheckout();
  for (const [index, item] of cases.entries()) {
    const outcome = await acknowledgedWithSavedSession(item.pending, undefined, item.omitAgent, {
      ...checkout,
      state: join(checkout.state, String(index)),
    });
    expect(outcome.sessions, item.name).toEqual({});
    expect(outcome.attempts[0]?.state, item.name).toBe(item.pending ? "interrupted" : undefined);
  }
});

it("does not restore activeAgent from an undispatched probe", async () => {
  const f = await createFixture();
  try {
    const run = f.run;
    run.phase = "implement";
    run.activeSubtask = "main";
    delete run.activeAgent;
    const probe = f.store.begin(
      run,
      "opencode",
      "Probe cleanup unconfirmed",
      undefined,
      undefined,
      "implement",
    );
    f.store.saveAttempt(run.id, { ...probe, state: "interrupted", beforeTurn: true });
    f.store.save(run);
    f.store.release(run);

    const resumed = f.store.resume(run.id, f.workspace, false);
    expect(resumed.activeAgent).toBeUndefined();
    f.store.release(resumed);
  } finally {
    f.store.close();
  }
});

it("restores activeAgent from a real predecessor rather than a later probe", async () => {
  const f = await createFixture();
  try {
    const run = f.run;
    run.phase = "implement";
    run.activeSubtask = "main";
    delete run.activeAgent;
    const real = f.store.begin(run, "codex", "configured implement");
    f.store.saveAttempt(run.id, { ...real, state: "failed", failureKind: "quota" });
    const probe = f.store.begin(
      run,
      "opencode",
      "Probe cleanup unconfirmed",
      undefined,
      undefined,
      "implement",
    );
    f.store.saveAttempt(run.id, { ...probe, state: "interrupted", beforeTurn: true });
    f.store.save(run);
    f.store.release(run);

    const resumed = f.store.resume(run.id, f.workspace, false);
    expect(resumed.activeAgent).toBe("codex");
    f.store.release(resumed);
  } finally {
    f.store.close();
  }
});

it("clears saved sessions when a probe stop is acknowledged after workspace changes", async () => {
  const outcome = await acknowledgedWithSavedSession(
    { state: "uncertain", beforeTurn: true },
    (workspace) => ({
      ...workspace,
      fingerprint: "changed-fingerprint",
      changes: [" M value.txt"],
    }),
  );
  expect(outcome.sessions).toEqual({});
  expect(outcome.verification).toBe("pending");
});

it("resumes the selected alternate executor after interruption without repeating planning", async () => {
  const f = await createFixture();
  const stop = new AbortController();
  let planCalls = 0;
  let openCodeCalls = 0;
  let alternateCalls = 0;
  const opencode = adapter(async () => {
    openCodeCalls++;
    throw new AgentFailure("rate_limit", "Injected rate limit");
  });
  const codex = adapter(async (request, emit) => {
    if (request.role === "plan") {
      planCalls++;
      return "Original plan, including acceptance criteria";
    }
    alternateCalls++;
    expect(request.prompt).toContain("Original plan, including acceptance criteria");
    if (alternateCalls === 1) {
      emit({ type: "session", id: "alternate-session" });
      writeFileSync(f.target, "partial\n");
      stop.abort(new Error("Stopped by operator"));
      throw new AgentFailure("interrupted", "Alternate confirmed stopped");
    }
    expect(request.sessionId).toBe("alternate-session");
    expect(readFileSync(f.target, "utf8")).toBe("partial\n");
    emit({ type: "session", id: "alternate-session" });
    writeFileSync(f.target, "complete\n");
    return "Completed the partial work";
  });

  try {
    const cancelled = await workflow(
      f.run,
      f.store,
      registered({ codex, opencode }),
      () => {},
      stop.signal,
    );
    expect(cancelled).toMatchObject({
      phase: "implement",
      status: "cancelled",
      fallbackUsed: true,
    });
  } finally {
    f.store.close();
  }

  const reopened = new Store(f.state);
  try {
    const ready = reopened.resume(f.run.id, await snapshot(f.cwd, deadline()), false);
    const result = await workflow(
      ready,
      reopened,
      registered({ codex, opencode }),
      () => {},
      deadline(),
    );
    expect(result).toMatchObject({ status: "succeeded", executor: "codex" });
    expect(reopened.attempts(f.run.id)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          agent: "codex",
          phase: "implement",
          state: "interrupted",
          sessionId: "alternate-session",
        }),
        expect.objectContaining({
          agent: "codex",
          phase: "implement",
          state: "succeeded",
          sessionId: "alternate-session",
        }),
      ]),
    );
    expect({ planCalls, openCodeCalls, alternateCalls }).toEqual({
      planCalls: 1,
      openCodeCalls: 1,
      alternateCalls: 2,
    });
  } finally {
    reopened.close();
  }
});

it.each([
  { kind: "session_missing", stopped: true, expected: "succeeded" },
  { kind: "session", stopped: false, expected: "blocked" },
] as const)(
  "handles a persisted session reported as $kind",
  async ({ kind, stopped, expected }) => {
    const f = await createFixture();
    const stop = new AbortController();
    let planCalls = 0;
    let fallbackCalls = 0;
    let openCodeCalls = 0;
    const codex = adapter(async (request) => {
      if (request.role === "plan") {
        planCalls++;
        return "Original plan to complete value.txt";
      }
      fallbackCalls++;
      expect(request.prompt).toContain("Original plan to complete value.txt");
      expect(request.prompt).toContain("Keep partial work and complete the fixture");
      expect(request.prompt).toContain("value.txt");
      expect(readFileSync(f.target, "utf8")).toBe("partial\n");
      writeFileSync(f.target, "complete\n");
      return "Handoff complete";
    });
    const opencode = adapter(async (request, emit) => {
      openCodeCalls++;
      if (openCodeCalls === 1) {
        emit({ type: "session", id: "previous-session" });
        writeFileSync(f.target, "partial\n");
        stop.abort();
        throw new AgentFailure("interrupted", "OpenCode confirmed stopped");
      }
      expect(request.sessionId).toBe("previous-session");
      throw new AgentFailure(
        kind,
        kind === "session" ? "Active or queued work" : "Session missing",
        stopped,
      );
    });

    try {
      const cancelled = await workflow(
        f.run,
        f.store,
        registered({ codex, opencode }),
        () => {},
        stop.signal,
      );
      expect(cancelled.status).toBe("cancelled");
    } finally {
      f.store.close();
    }

    const reopened = new Store(f.state);
    try {
      const ready = reopened.resume(f.run.id, await snapshot(f.cwd, deadline()), false);
      const result = await workflow(
        ready,
        reopened,
        registered({ codex, opencode }),
        () => {},
        deadline(),
      );
      expect(result.status).toBe(expected);
      expect(planCalls).toBe(1);
      expect(fallbackCalls).toBe(stopped ? 1 : 0);
      if (!stopped) {
        expect(reopened.attempts(f.run.id).at(-1)?.state).toBe("uncertain");
        expect(readFileSync(f.target, "utf8")).toBe("partial\n");
      }
    } finally {
      reopened.close();
    }
  },
);

it("rejects an acknowledged changed HEAD without settling or charging the orphan until recovery", async () => {
  const f = await createFixture();
  try {
    const attempt = f.store.begin(f.run, "codex");
    f.store.saveAttempt(f.run.id, { ...attempt, usage: { total: 7 } });
    f.store.release(f.run);

    f.store.rememberProject(f.run.root, f.cwd);
    expect(f.store.recent(f.run.root)[0]?.status).toBe("blocked");
    expect(f.store.chatHeads(f.run.root)[0]).toMatchObject({ status: "blocked", locked: true });
    await expect(f.store.editWorkspace(f.run.root, async () => {})).rejects.toThrow(/side effects/);
    expect(() => f.store.changeChat(f.run.root, f.run.id, { archived: true })).toThrow(/阻塞/);
    expect(() =>
      createAgentTurn(
        registered({ codex: adapter(async () => "") }),
        f.store,
        { cwd: f.cwd, root: f.run.root },
        "继续",
        f.run.options.config,
        "codex",
        f.run.id,
      ),
    ).toThrow(/等待/);

    expect(() =>
      f.store.resume(f.run.id, { ...f.workspace, head: "different-commit" }, true),
    ).toThrow(/head|commit/i);
    expect(f.store.attempts(f.run.id)[0]?.state).toBe("running");
    expect(f.store.get(f.run.id).tokenSum).toBe(0);

    const recovered = f.store.resume(f.run.id, f.workspace, true);
    expect(recovered.tokenSum).toBe(7);
    expect(f.store.attempts(f.run.id)[0]?.state).toBe("interrupted");
    f.store.release(recovered);

    const reopened = f.store.resume(f.run.id, f.workspace, true);
    expect(reopened.tokenSum).toBe(7);
    f.store.release(reopened);
  } finally {
    f.store.close();
  }
});

it("allows cancellation from a second store connection and clears the request on resume", async () => {
  const f = await createFixture();
  const other = new Store(f.state);
  const started = Promise.withResolvers<void>();
  const stop = new AbortController();
  const codex = adapter(async () => "Persisted plan");
  const opencode = adapter(async (_request, emit, signal) => {
    emit({ type: "session", id: "open-session" });
    return new Promise<string>((_resolve, reject) => {
      const interrupt = () => reject(new AgentFailure("interrupted", "Impl confirmed stopped"));
      signal.addEventListener("abort", interrupt, { once: true });
      if (signal.aborted) interrupt();
      started.resolve();
    });
  });
  const completion = workflow(
    f.run,
    f.store,
    registered({ codex, opencode }),
    () => {},
    stop.signal,
  );

  try {
    await Promise.race([
      started.promise,
      completion.then(() => {
        throw new Error("Workflow ended before the implementation started");
      }),
    ]);
    other.requestCancel(f.run.id);
    expect(other.describe(f.run.id)).toMatchObject({ status: "running", cancelRequested: true });
    expect(await completion).toMatchObject({ status: "cancelled", phase: "implement" });
    expect(() => other.requestCancel(f.run.id)).toThrow(/not active/i);

    const ready = other.resume(f.run.id, await snapshot(f.cwd, deadline()), false);
    expect(ready.sessions.implement?.opencode).toBe("open-session");
    expect(other.cancelRequested(f.run.id)).toBe(false);
    other.release(ready);
  } finally {
    stop.abort();
    await completion.catch(() => {});
    other.close();
    f.store.close();
  }
});

it("checkpoints a successfully completed plan when its abort races the reply", async () => {
  const f = await createFixture();
  const stop = new AbortController();
  const codex = adapter(async () => {
    stop.abort(new Error("Cancelled at phase boundary"));
    return "Plan completed before stopping";
  });
  const opencode = adapter(async () => {
    throw new Error("Implementation must wait for resume");
  });
  try {
    const result = await workflow(
      f.run,
      f.store,
      registered({ codex, opencode }),
      () => {},
      stop.signal,
    );
    expect(result).toMatchObject({
      status: "cancelled",
      phase: "implement",
      plan: "Plan completed before stopping",
    });
    expect(f.store.attempts(f.run.id).map(({ phase, state }) => [phase, state])).toEqual([
      ["plan", "succeeded"],
    ]);
  } finally {
    f.store.close();
  }
});

it("does not launch tests when cancellation arrives at a workflow stage boundary", async () => {
  const f = await createFixture();
  try {
    const publish = ({ event, message }: { event: string; message: string }) => {
      if (event === "stage" && message === "test") f.store.requestCancel(f.run.id);
    };
    const codex = adapter(async () => "Plan");
    const opencode = adapter(async () => {
      writeFileSync(f.target, "complete\n");
      return "Done";
    });
    const result = await workflow(
      f.run,
      f.store,
      registered({ codex, opencode }),
      publish,
      deadline(),
    );
    expect(result).toMatchObject({ status: "cancelled", phase: "test" });
    expect(f.store.attempts(f.run.id).map(({ phase }) => phase)).toEqual(["plan", "implement"]);
  } finally {
    f.store.close();
  }
});

it("clears stale verification when acknowledging workspace changes", async () => {
  const f = await createFixture();
  try {
    const run = f.run;
    run.phase = "test";
    run.verification = "passed";
    run.tests = "old verification";
    run.review = "PASS";
    run.verifiedFingerprint = f.workspace.fingerprint;
    run.subtasks = [
      {
        id: "1",
        objective: "Complete value",
        dependencies: [],
        acceptanceCriteria: [],
        status: "succeeded",
        baseline: f.workspace.fingerprint,
        tests: "old tests",
        verification: "passed",
      },
    ];
    run.activeSubtask = "1";
    f.store.save(run);
    f.store.release(run);

    writeFileSync(f.target, "changed\n");
    const workspace = await snapshot(f.cwd, deadline());
    const resumed = f.store.resume(run.id, workspace, true);

    expect(resumed.verification).toBe("pending");
    expect(resumed.tests).toBeUndefined();
    expect(resumed.review).toBeUndefined();
    expect(resumed.verifiedFingerprint).toBeUndefined();
    expect(resumed.sessions).toEqual({});
    expect(resumed.checkpoint.fingerprint).toBe(workspace.fingerprint);
    expect(resumed.subtasks?.[0]).toMatchObject({ status: "succeeded" });
    expect(resumed.subtasks?.[0]?.tests).toBeUndefined();
    expect(resumed.subtasks?.[0]?.verification).toBeUndefined();
    f.store.release(resumed);
  } finally {
    f.store.close();
  }
});

it.each([false, true])(
  "resumes an inconclusive review with workspace changed=%s",
  async (changed) => {
    const f = await createFixture("always");
    const review = vi
      .fn<AgentAdapter["run"]>()
      .mockImplementationOnce(async (_, emit) => {
        emit({ type: "session", id: "original-review" });
        emit({ type: "usage", usage: { total: 7 } });
        return "PASS is not warranted yet.";
      })
      .mockImplementationOnce(async ({ sessionId, prompt }) => {
        expect(sessionId).toBe("original-review");
        expect(prompt).toContain(
          "codex · review: Review returned no standalone PASS or BLOCK verdict",
        );
        expect(prompt).not.toContain("codex · review: unknown");
        expect(prompt).toContain("exited 0");
        return " \r\nPASS\r\nReviewed the tested changes.";
      });
    const codex = adapter(async (request, emit, signal) =>
      request.role === "review" ? review(request, emit, signal) : "Plan",
    );
    const implement = vi.fn<AgentAdapter["run"]>().mockImplementation(async () => {
      writeFileSync(f.target, "complete\n");
      return "Implemented";
    });
    const adapters = registered({ codex, opencode: adapter(implement) });
    let store = f.store;
    try {
      const blocked = await workflow(f.run, store, adapters, () => {}, deadline());
      expect(blocked).toMatchObject({
        phase: "review",
        status: "blocked",
        review: "PASS is not warranted yet.",
        tokenSum: 7,
      });
      store.close();
      store = new Store(f.state);

      if (changed) writeFileSync(f.target, "broken\n");
      const workspace = await snapshot(f.cwd, deadline());
      if (changed)
        expect(() => store.resume(f.run.id, workspace, false)).toThrow(/Workspace changed/);
      const resumed = store.resume(f.run.id, workspace, changed);
      const finished = await workflow(resumed, store, adapters, () => {}, deadline());

      expect(implement).toHaveBeenCalledTimes(1);
      expect(review).toHaveBeenCalledTimes(changed ? 1 : 2);
      expect(finished).toMatchObject({
        id: f.run.id,
        phase: "done",
        status: changed ? "failed" : "succeeded",
        verification: changed ? "failed" : "passed",
        tokenSum: 7,
      });
      expect(store.attempts(f.run.id).map(({ phase, state }) => [phase, state])).toEqual([
        ["plan", "succeeded"],
        ["implement", "succeeded"],
        ["test", "succeeded"],
        ["review", "failed"],
        changed ? ["retest", "failed"] : ["review", "succeeded"],
      ]);
    } finally {
      store.close();
    }
  },
);

it("recovers an inconclusive review saved by an older version and preserves an explicit block", async () => {
  const f = await createFixture("always");
  try {
    const run = f.run;
    run.phase = "done";
    run.status = "blocked";
    run.review = "The review verdict remains PASS.";
    run.message = "Review returned no explicit PASS verdict";
    run.verification = "passed";
    run.tests = "Original tests exited 0";
    run.verifiedFingerprint = f.workspace.fingerprint;
    f.store.save(run);
    f.store.release(run);

    const resumed = f.store.resume(run.id, f.workspace, false);
    expect(resumed).toMatchObject({ phase: "review", status: "running", tests: run.tests });
    const reviewer = adapter(async ({ role }) => {
      expect(role).toBe("review");
      return "BLOCK\nA required case is missing.";
    });
    const finished = await workflow(
      resumed,
      f.store,
      registered({ codex: reviewer }),
      () => {},
      deadline(),
    );

    expect(finished).toMatchObject({
      phase: "done",
      status: "blocked",
      review: expect.stringMatching(/^BLOCK/),
    });
    expect(f.store.attempts(run.id).map(({ phase }) => phase)).toEqual(["review"]);
    expect(() => f.store.resume(run.id, f.workspace, false)).toThrow(/already finished/);
    f.store.rememberProject(run.root, f.cwd);
    f.store.changeChat(run.root, run.id, { archived: true });
    expect(f.store.chatHeads(run.root)[0]).toMatchObject({
      status: "blocked",
      locked: false,
      archived: true,
    });
    const follow = () =>
      createAgentTurn(
        registered({ codex: reviewer }),
        f.store,
        { cwd: f.cwd, root: run.root },
        "请解释审查结论",
        run.options.config,
        "codex",
        run.id,
      );
    expect(follow).toThrow(/归档/);
    f.store.changeChat(run.root, run.id, { archived: false });
    const next = follow();
    expect(next.conversation?.parent).toBe(run.id);
    f.store.release(next);
  } finally {
    f.store.close();
  }
});
