import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";

import { AgentFailure, type AgentAdapter, type RunRequest } from "../src/adapters/types.js";
import { declaredSpec } from "../src/agents/registry.js";
import { resumeAutopilot, runAutopilot } from "../src/autopilot.js";
import { Store } from "../src/store.js";
import { workspaceKey } from "../src/workspace.js";
import { config, plan, signedIn } from "./helpers/cruise-agents.js";
import { cruiseRepository } from "./helpers/cruise-repository.js";

vi.setConfig({ testTimeout: 30_000 });

function fixture() {
  const repo = cruiseRepository("Add note.txt");
  const store = new Store(join(repo.root, "state"));
  onTestFinished(() => store.close());
  const adapter = (id: string, run: AgentAdapter["run"]): AgentAdapter => ({
    spec: declaredSpec(id, { command: [] }),
    probe: async () => signedIn,
    run,
  });
  const lead = adapter("lead", async (req) => (req.tools ? "Standing by" : plan("Add note.txt")));
  const dev = adapter("dev", async () => {
    repo.write("note.txt", "done");
    return "Added note";
  });
  const reader = adapter("reader", async () => "PASS\nVerified note");
  Object.assign(lead.spec.capabilities, { delegate: true, steer: true });
  dev.spec.capabilities.steer = true;
  const backup = adapter("backup", dev.run);
  backup.spec.capabilities.steer = true;
  const adapters = { lead, dev, reader, backup };
  const controller = new AbortController();
  const start = (madRun = false, collaboration = true) =>
    runAutopilot({
      cwd: repo.cwd,
      store,
      adapters,
      config: config({
        coordinator: "lead",
        roles: { plan: "lead", implement: "dev", review: "reader" },
        delegates: ["reader", "dev"],
        autopilotFallbacks: { implement: ["backup"] },
      }),
      collaboration,
      madRun,
      maxRounds: 1,
      duration: 60_000,
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(25_000)]),
      publish: () => {},
    });
  return { ...repo, ...adapters, adapters, store, start, controller };
}

const call = (req: RunRequest, name: string, input: unknown) =>
  req.tools!.find((tool) => tool.spec.name === name)!.invoke(input);

// Wait for observable events rather than assuming which parallel adapter starts first.
const until = (ready: () => boolean) => vi.waitUntil(ready, { timeout: 3000, interval: 5 });

it.each([false, true])(
  "overlaps one writer, the coordinator and an inspector, then reviews independently (madRun=%s)",
  async (madRun) => {
    const f = fixture();
    let question = false;
    let reply = "";
    let inspecting = false;
    let written = false;
    const events: string[] = [];
    const concurrent: string[] = [];
    f.lead.run = async (req, emit) => {
      if (!req.tools) {
        expect(req.prompt).toContain("independently observable results");
        emit({ type: "session", id: "planner-only" });
        return plan("Add note.txt", ["Use the selected format"]);
      }
      expect(req.role).toBe("plan");
      expect(req.sessionId).toBeUndefined();
      expect(req.confirmCommand).toBeUndefined();
      emit({ type: "usage", usage: { total: 3 } });
      req.channel!.connect(async (text) => {
        if (text.includes("which format?")) question = true;
      });
      const inspect = { agent: "reader", role: "inspect", task: "Check supported formats" };
      expect((await call(req, "delegate_agent", { ...inspect, role: "implement" })).success).toBe(
        false,
      );
      expect((await call(req, "delegate_agent", inspect)).success).toBe(true);
      await until(() => question);
      const status = await call(req, "get_agent_status", { id: "job-1" });
      expect(JSON.parse(status.text)).toMatchObject({ state: "running", canSteer: true });
      const attempts = f.store.attempts(f.store.recent()[0]!.id);
      concurrent.push(...attempts.filter((a) => a.state === "running").map((a) => a.agent!));
      await call(req, "send_input", { id: "job-1", message: "use YAML" });
      return "Decision sent";
    };
    f.dev.run = async (req, emit) => {
      expect(req.role).toBe("implement");
      expect(req.sessionId).toBeUndefined();
      expect(req.prompt).toContain("Use the selected format");
      emit({ type: "session", id: "writer-only" });
      req.channel!.connect(async (text) => {
        reply = text;
      });
      await until(() => inspecting);
      expect(await req.channel!.post!("which format?")).toBe(true);
      emit({ type: "usage", usage: { total: 5 } });
      await until(() => reply.includes("use YAML"));
      f.write("note.txt", "format: YAML");
      events.push("wrote");
      written = true;
      return "Wrote YAML";
    };
    f.reader.run = async (req, emit) => {
      expect(req.sessionId).toBeUndefined();
      expect(req.confirmCommand).toBeUndefined();
      if (req.role === "plan") {
        expect(req.channel).toBeUndefined();
        emit({ type: "session", id: "inspector-only" });
        emit({ type: "usage", usage: { total: 7 } });
        inspecting = true;
        await until(() => written);
        events.push("inspected");
        return "YAML is supported";
      }
      expect(req.role).toBe("review");
      expect(req.tools).toBeUndefined();
      const attempts = f.store.attempts(f.store.recent()[0]!.id);
      expect(attempts.filter((a) => a.state === "running")).toMatchObject([{ phase: "review" }]);
      expect(req.prompt).toContain('"writerReports": 1');
      expect(req.prompt).toContain('"coordinatorReplies": 1');
      expect(req.prompt).toContain('"completedInspections": 1');
      events.push("reviewed");
      return "PASS\nVerified YAML";
    };
    expect(await f.start(madRun)).toMatchObject({ rounds: 1, commits: 1, failures: 0 });
    expect(concurrent.sort()).toEqual(["dev", "lead", "reader"]);
    expect(events).toEqual(["wrote", "inspected", "reviewed"]);
    const run = f.store.recent()[0]!;
    expect(run.tokenSum).toBe(15);
    expect(f.store.attempts(run.id).every((attempt) => attempt.state === "succeeded")).toBe(true);
    expect(f.git("show", "HEAD:note.txt")).toBe("format: YAML");
  },
);

it("wakes the idle coordinator for a question without resubmitting the writer", async () => {
  const f = fixture();
  let idle = false;
  let answer = "";
  let edits = 0;
  f.lead.run = async (req, emit) => {
    if (!req.tools) return plan("Add note.txt");
    if (!idle) {
      emit({ type: "session", id: "coordination" });
      setImmediate(() => {
        idle = true;
      });
      return "Idle";
    }
    expect(req.sessionId).toBe("coordination");
    expect(req.prompt).toContain("choose a label");
    await call(req, "send_input", { id: "job-1", message: "use alpha" });
    return "Answered";
  };
  f.dev.run = async (req) => {
    edits++;
    req.channel!.connect(async (text) => {
      answer = text;
    });
    await until(() => idle);
    await req.channel!.post!("choose a label");
    await until(() => answer.includes("use alpha"));
    f.write("note.txt", "alpha");
    return "Added label";
  };
  expect(await f.start()).toMatchObject({ commits: 1 });
  expect(edits).toBe(1);
  expect(f.git("show", "HEAD:note.txt")).toBe("alpha");
});

it.each(["consent", "delegation", "steering"])(
  "keeps sequential stages without %s",
  async (missing) => {
    const f = fixture();
    f.lead.spec.capabilities.delegate = missing !== "delegation";
    f.dev.spec.capabilities.steer = missing !== "steering";
    expect(await f.start(false, missing !== "consent")).toMatchObject({ commits: 1 });
    const attempts = f.store.attempts(f.store.recent()[0]!.id);
    expect(attempts.filter((a) => a.agent).map((a) => a.phase)).toEqual([
      "plan",
      "implement",
      "review",
    ]);
  },
);

it("coordinates the corrective edit in Mad Run and still requires a fresh independent PASS", async () => {
  const f = fixture();
  const phases: string[] = [];
  let edits = 0;
  f.lead.run = async (req) => {
    if (!req.tools) return plan("Add note.txt");
    phases.push(f.store.recent()[0]!.phase);
    return "PASS\nCoordination complete";
  };
  f.dev.run = async (req) => {
    edits++;
    await until(() => phases.length === edits);
    if (edits === 2) expect(req.prompt).toContain("Correct spelling");
    f.write("note.txt", edits === 1 ? "alpa" : "alpha");
    return "Updated note";
  };
  f.reader.run = async () => {
    expect(f.git("rev-list", "--count", "HEAD")).toBe("1");
    return edits === 1 ? "BLOCK\nCorrect spelling" : "PASS\nVerified spelling";
  };
  expect(await f.start(true)).toMatchObject({ commits: 1 });
  expect(phases).toEqual(["implement", "repair"]);
  expect(f.git("show", "HEAD:note.txt")).toBe("alpha");
});

it("relays a confirmed quota stop without carrying pending instructions or native sessions", async () => {
  const f = fixture();
  let first: RunRequest | undefined;
  const messages: string[] = [];
  f.lead.run = async (req) => {
    if (!req.tools) return plan("Add note.txt");
    if (!first) {
      const sent = await call(req, "send_input", { id: "job-1", message: "Old guidance" });
      expect(sent.success).toBe(true);
      first = req;
    }
    return "Waiting for result";
  };
  f.dev.run = async (_req, emit) => {
    emit({ type: "session", id: "first-worker" });
    // Do not connect the inbox. This instruction was queued but never delivered.
    await until(() => !!first);
    throw new AgentFailure("quota", "Daily limit");
  };
  f.backup.run = async (req) => {
    expect(req.sessionId).toBeUndefined();
    expect(req.prompt).not.toContain("Old guidance");
    req.channel!.connect(async (text) => {
      messages.push(text);
    });
    expect(
      (await call(first!, "send_input", { id: "job-1", message: "Late guidance" })).success,
    ).toBe(false);
    f.write("note.txt", "backup");
    return "Added note";
  };
  expect(await f.start(true)).toMatchObject({ commits: 1 });
  const attempts = f.store.attempts(f.store.recent()[0]!.id);
  expect(attempts.filter((a) => a.phase === "implement")).toMatchObject([
    { agent: "dev", state: "failed", failureKind: "quota" },
    { agent: "backup", state: "succeeded" },
  ]);
  expect(messages).toEqual([]);
  expect(f.git("show", "HEAD:note.txt")).toBe("backup");
});

it.each(["lead", "dev"])(
  "holds the checkout when %s cannot confirm shutdown in Mad Run",
  async (lost) => {
    const f = fixture();
    let edits = 0;
    f.lead.run = async (req) => {
      if (!req.tools) return plan("Add note.txt");
      await until(() => edits > 0);
      if (lost === "lead") throw new AgentFailure("transport", "Lost stop receipt", false);
      // A coordinator error stops its group. Its confirmed exit cannot also
      // establish that the writer acknowledged cancellation.
      throw new AgentFailure("permission", "Coordinator permission denied");
    };
    f.dev.run = async (_req, _emit, signal) => {
      edits++;
      f.write("note.txt", "unreviewed");
      if (lost === "dev") {
        await until(() => signal.aborted);
        throw new AgentFailure("transport", "Lost stop receipt", false);
      }
      return "Added note";
    };
    expect(await f.start(true)).toMatchObject({ commits: 0, stopReason: "stop unconfirmed" });
    const run = f.store.recent()[0]!;
    expect(run.locked).toBe(true);
    expect(f.store.attempts(run.id)).toContainEqual(
      expect.objectContaining({ agent: lost, state: "uncertain" }),
    );
    const retry = await resumeAutopilot({
      run,
      store: f.store,
      adapters: f.adapters,
      automatic: true,
      publish: () => {},
      signal: AbortSignal.timeout(5000),
    });
    expect(retry.stopReason).toBe("stop unconfirmed");
    expect(edits).toBe(1);
    expect(f.git("rev-list", "--count", "HEAD")).toBe("1");
  },
);

it("keeps live guidance separate from command consent and stops after a refusal", async () => {
  const f = fixture();
  const desktop = new Store(f.store.directory);
  onTestFinished(() => desktop.close());
  const command = "git diff --check";
  const decisions: boolean[] = [];
  let guidance = "";
  f.dev.run = async (req, _emit, signal) => {
    req.channel!.connect(async (text) => {
      guidance = text;
    });
    decisions.push(await req.confirmCommand!({ command, cwd: req.cwd }, signal, "lead"));
    return "Continuing anyway";
  };
  const project = workspaceKey(f.cwd);
  const task = f.start(true);
  try {
    await until(() => !!desktop.cruiseApproval(project));
    const run = desktop.recent()[0]!;
    const crew = desktop.cruiseLive(run, (label) => ({ label }));
    const worker = crew!.members.find((m) => m.approval)!;
    expect(worker).toMatchObject({
      label: "dev",
      role: "implement",
      approval: { command, cwd: f.cwd },
    });
    const address = { cruiseId: run.autopilot!.id, runId: run.id, attemptId: worker.attemptId };
    desktop.interveneCruise(run.root, {
      ...address,
      action: "steer",
      text: "Only inspect the patch",
    });
    await until(() => guidance.includes("Only inspect the patch"));
    expect(decisions).toEqual([]);
    desktop.interveneCruise(run.root, {
      ...address,
      action: "decide",
      id: worker.approval!.id,
      accept: false,
    });
    expect(await task).toMatchObject({ commits: 0, stopReason: "permission" });
    expect(decisions).toEqual([false]);
    expect(f.store.attempts(run.id).some((a) => a.phase === "review")).toBe(false);
    expect(f.store.logs(run.id)).not.toContain(command);
    let resumed = "";
    f.dev.run = async (req) => {
      resumed = req.prompt;
      throw new AgentFailure("permission", "Respect the refusal");
    };
    await resumeAutopilot({
      run: f.store.describe(run.id),
      store: f.store,
      adapters: f.adapters,
      publish: () => {},
      signal: AbortSignal.timeout(5000),
    });
    expect(resumed).toContain("dev · implement: permission");
    expect(resumed).not.toContain("request fresh approval");
  } finally {
    f.controller.abort();
    await task;
  }
});

it("does not offer terminal access to a non-shell implementer", async () => {
  const f = fixture();
  f.dev.spec.capabilities.shell = false;
  let decision: boolean | undefined;
  f.dev.run = async (req, _emit, signal) => {
    decision = await req.confirmCommand!({ command: "git status", cwd: req.cwd }, signal);
    return "Continuing anyway";
  };
  expect(await f.start(true)).toMatchObject({ commits: 0, stopReason: "permission" });
  expect(decision).toBe(false);
});

it("preserves a refusal received before cancellation while the writer is closing", async () => {
  const f = fixture();
  let refused = false;
  f.dev.run = async (req, _emit, signal) => {
    refused = !(await req.confirmCommand!({ command: "git status", cwd: req.cwd }, signal));
    await until(() => signal.aborted);
    throw new AgentFailure("interrupted", "Writer stopped");
  };
  const task = f.start();
  try {
    await until(() => !!f.store.cruiseApproval(workspaceKey(f.cwd)));
    const run = f.store.recent()[0]!;
    const worker = f.store
      .cruiseLive(run, (label) => ({ label }))!
      .members.find((m) => m.approval)!;
    f.store.interveneCruise(run.root, {
      cruiseId: run.autopilot!.id,
      runId: run.id,
      attemptId: worker.attemptId,
      action: "decide",
      id: worker.approval!.id,
      accept: false,
    });
    await until(() => refused);
    f.store.requestCancel(run.id);
    expect(await task).toMatchObject({ commits: 0 });
    const attempt = f.store.attempts(run.id).find((a) => a.phase === "implement");
    expect(attempt).toMatchObject({ failureKind: "permission" });
  } finally {
    f.controller.abort();
    await task;
  }
});

it.each(["success", "quota"])(
  "never advances past an unanswered approval after %s",
  async (outcome) => {
    const f = fixture();
    let decision: Promise<boolean> | undefined;
    f.dev.run = async (req, _emit, signal) => {
      decision = req.confirmCommand!({ command: "git status", cwd: req.cwd }, signal);
      if (outcome === "quota") throw new AgentFailure("quota", "Limit reached");
      f.write("note.txt", "unapproved");
      return "Done";
    };
    expect(await f.start(true)).toMatchObject({ commits: 0, stopReason: "permission" });
    expect(await decision).toBe(false);
    const attempts = f.store.attempts(f.store.recent()[0]!.id);
    expect(attempts.some((a) => a.agent === "backup" || a.phase === "review")).toBe(false);
  },
);

it.each(["implement", "repair"])(
  "resumes an interrupted %s with a fresh command request",
  async (phase) => {
    const f = fixture();
    let correction = phase === "repair";
    let first = "";
    f.dev.run = async (req, emit, signal) => {
      if (correction) {
        f.write("note.txt", "draft");
        return "First version";
      }
      first = req.prompt;
      emit({ type: "session", id: "writer" });
      await req.confirmCommand!({ command: "git status", cwd: req.cwd }, signal);
      throw new AgentFailure("permission", "Native prompt closed");
    };
    let review = "";
    f.reader.run = async (req) => {
      review = req.prompt;
      if (correction) {
        correction = false;
        return "BLOCK\nFinish the note";
      }
      return "PASS\nChecked note";
    };
    const member = () => {
      const run = f.store.recent()[0];
      return (
        run && f.store.cruiseLive(run, (label) => ({ label }))?.members.find((m) => m.approval)
      );
    };
    let task = f.start(phase === "repair");
    try {
      await until(() => !!member());
      const old = member()!;
      f.store.requestCancel(f.store.recent()[0]!.id);
      expect(await task).toMatchObject({ commits: 0 });
      const run = f.store.recent()[0]!;
      expect(run.status).toEqual("cancelled");
      const writer = f.store.attempts(run.id).find((a) => a.phase === phase);
      expect(writer).toMatchObject({ state: "interrupted", failureKind: "interrupted" });
      expect(first).not.toContain("request fresh approval");
      let resumed: RunRequest | undefined;
      f.dev.run = async (req, _emit, signal) => {
        resumed = req;
        const allowed = await req.confirmCommand!({ command: "git status", cwd: req.cwd }, signal);
        if (!allowed) throw new AgentFailure("permission", "No fresh approval");
        f.write("note.txt", "done");
        return "Updated note";
      };
      task = resumeAutopilot({
        run,
        store: f.store,
        adapters: f.adapters,
        publish: () => {},
        signal: AbortSignal.any([f.controller.signal, AbortSignal.timeout(5000)]),
      });
      await until(() => !!member());
      const next = member()!;
      expect(next.approval!.id).not.toBe(old.approval!.id);
      expect(resumed?.sessionId).toBe("writer");
      expect(resumed?.prompt).toContain("dev · " + phase + ": interrupted");
      expect(resumed?.prompt).toContain("Prior approvals expired");
      expect(resumed?.prompt).toContain("native command tool to request fresh approval");
      expect(resumed?.prompt).toContain("Wait for approval and the result before dependent steps");
      expect(resumed?.prompt).toContain(
        "Never replay a refused command, one already executed, or one with an unknown outcome",
      );
      expect(resumed?.prompt).not.toContain("git status");
      f.store.interveneCruise(run.root, {
        cruiseId: run.autopilot!.id!,
        runId: run.id,
        attemptId: next.attemptId,
        action: "decide",
        id: next.approval!.id,
        accept: true,
      });
      expect(await task).toMatchObject({ commits: 1 });
      expect(review).not.toContain("request fresh approval");
      expect(f.git("show", "HEAD:note.txt")).toBe("done");
    } finally {
      f.controller.abort();
      await task;
    }
  },
);

it("only hands explicitly shared, acknowledged writer guidance to the independent reviewer", async () => {
  const f = fixture();
  const desktop = new Store(f.store.directory);
  onTestFinished(() => desktop.close());
  const messages: string[] = [];
  let decision = false;
  let prompt = "";
  f.dev.run = async (req, _emit, signal) => {
    req.channel!.connect(async (text) => {
      if (text.includes("unconfirmed")) throw new Error("not delivered");
      messages.push(text);
    });
    await until(() => messages.length === 2);
    decision = await req.confirmCommand!({ command: "git status --short", cwd: req.cwd }, signal);
    f.write("note.txt", "mint");
    return "RUN_CHECKS\nUpdated note";
  };
  f.reader.run = async (req) => {
    prompt = req.prompt;
    return "PASS\nChecked note";
  };
  const task = f.start();
  try {
    const latest = () => desktop.recent()[0];
    const member = () =>
      latest() &&
      desktop
        .cruiseLive(latest()!, (label) => ({ label }))
        ?.members.find((m) => m.role === "implement");
    await until(() => !!member()?.canSteer);
    const run = latest()!;
    const target = { cruiseId: run.autopilot!.id, runId: run.id, attemptId: member()!.attemptId };
    for (const text of ["unconfirmed", "private detail", "choose mint"]) {
      desktop.interveneCruise(run.root, {
        ...target,
        action: "steer",
        text,
        ...(text !== "private detail" && { shareWithReview: true }),
      });
      await until(() => !member()?.pending);
    }
    await until(() => !!member()?.approval);
    desktop.interveneCruise(run.root, {
      ...target,
      action: "decide",
      id: member()!.approval!.id,
      accept: true,
    });
    expect(await task).toMatchObject({ commits: 1 });
    expect(decision).toBe(true);
    expect(prompt).toContain("choose mint");
    expect(prompt).toContain('"approvedCommands": 1');
    expect(prompt).toContain('"requestedProjectChecks": true');
    for (const hidden of ["private detail", "unconfirmed", "git status --short"])
      expect(prompt).not.toContain(hidden);
    expect(JSON.stringify(desktop.get(run.id))).not.toContain("private detail");
  } finally {
    f.controller.abort();
    await task;
  }
});

it("holds coordinator guidance until the same writer resumes input", async () => {
  const f = fixture();
  let paused = false;
  let queued = false;
  const received: string[] = [];
  f.lead.run = async (req) => {
    if (!req.tools) return plan("Add note.txt");
    await until(() => paused);
    const response = await call(req, "send_input", { id: "job-1", message: "write mint" });
    expect(response.success).toBe(true);
    queued = true;
    return "Waiting on writer";
  };
  f.dev.run = async (req) => {
    req.channel!.connect(async (text) => {
      received.push(text);
    });
    const resume = req.channel!.pause!();
    paused = true;
    await until(() => queued);
    expect(received).toHaveLength(0);
    resume();
    await until(() => received.length === 1);
    f.write("note.txt", "mint");
    return "Added note";
  };
  expect(await f.start()).toMatchObject({ commits: 1 });
  expect(received).toEqual([expect.stringContaining("write mint")]);
});
