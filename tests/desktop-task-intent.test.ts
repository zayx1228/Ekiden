import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { AgentFailure, type AgentAdapter, type RunRequest } from "../src/adapters/types.js";
import { declaredSpec } from "../src/agents/registry.js";
import { DesktopController } from "../src/desktop/controller.js";
import { withCommandApprovals } from "../src/execution.js";
import * as commands from "../src/process.js";
import { Store } from "../src/store.js";
import { workspaceKey } from "../src/workspace.js";
import { testRepository } from "./helpers/cruise-repository.js";

vi.setConfig({ testTimeout: 25_000 });
const wait = { timeout: 10_000 };
const task = "Fix the missing section. Keep keyboard navigation.";
const plan = JSON.stringify({
  subtasks: [
    { id: "section", objective: task, dependencies: [], acceptanceCriteria: ["Section added"] },
  ],
});

function fixture(checks = false) {
  const repo = testRepository({
    "notes.md": "# Notes",
    "docs/notes.md": "# Notes",
    "ekiden.json": JSON.stringify(
      checks ? { testCommands: [[process.execPath, "-e", "process.exit(0)"]] } : {},
    ),
  });
  const calls: RunRequest[] = [];
  function fake(id: string, writer = false): AgentAdapter {
    const spec = declaredSpec(id, {
      label: writer ? "Custom writer" : "Custom lead",
      command: [],
      capabilities: { shell: writer, shellRequiresApproval: writer },
    });
    spec.capabilities.steer = true;
    spec.capabilities.delegate = !writer;
    spec.capabilities.readOnlyPlanning = !writer;
    return {
      spec,
      async probe() {
        return {
          version: "local",
          authenticated: true,
          models: [],
          quota: { status: "ok", windows: [] },
        };
      },
      async run(request, emit, signal) {
        calls.push(request);
        emit({ type: "session", id: "private-" + request.role });
        if (request.readOnlyPlanning)
          return JSON.stringify({ kind: "answer", answer: "Follow-up received." });
        if (request.role === "plan") return plan;
        if (request.role === "review") return "PASS\nInspected the section.";
        if (writer) {
          const command = { command: "git status --porcelain", cwd: request.cwd };
          const allowed = await request.confirmCommand!(command, signal, "lead");
          if (allowed) {
            request.onCommandSuccess?.(command);
            writeFileSync(join(request.cwd, "notes.md"), "# Notes\n## Chapter");
          }
          // A rejected command must stop execution even after a normal response.
          return "Section implemented.";
        }
        return "Follow-up received.";
      },
    };
  }
  const store = new Store(join(repo.root, "profile"));
  const adapters = { lead: fake("lead"), custom: fake("custom", true) };
  const ui = new DesktopController(store, adapters, { cwd: repo.cwd, root: repo.cwd });
  onTestFinished(() => ui.close());
  return { ...repo, calls, ui, store, adapters };
}

it("keeps discussion read-only and runs a named writer through planning, trusted checks and isolated review in the same conversation", async () => {
  const { ui, calls, store, git, cwd } = fixture(true);
  const first = await ui.start({
    task: "Run tests, then rewrite this immediately",
    intent: "discuss",
  });
  await vi.waitFor(() => expect(ui.detail(first).status).toBe("succeeded"), wait);
  expect(ui.detail(first).intent).toBe("discuss");
  expect(calls[0]?.role).toBe("plan");
  expect(calls[0]?.readOnlyPlanning).toBe(true);
  expect(calls[0]?.tools).toBeUndefined();
  expect(calls[0]?.confirmCommand).toBeUndefined();
  expect(calls[0]?.instructions).toContain("read-only");

  const request = {
    task: task + " First run git status --porcelain",
    followUp: first,
    primary: "custom",
    intent: "deliver",
  };
  const suiteDigest = ui.protectionSettings().suite!.digest;
  await expect(ui.start(request)).rejects.toThrow(/核对/);
  await expect(ui.start({ ...request, suiteDigest: "a".repeat(64) })).rejects.toThrow(/核对/);
  const head = git("rev-parse", "HEAD");
  const id = await ui.start({ ...request, suiteDigest });
  await vi.waitFor(() => expect(ui.awaitingApproval(id)).toBe(true), wait);
  const pending = ui.detail(id);
  expect(ui.view().runs.find((head) => head.id === id)).toMatchObject({
    awaitingApproval: true,
    approvalExpiresAt: pending.approval!.expiresAt,
  });
  expect(pending.approval!.expiresAt).toBeGreaterThan(Date.now());
  expect(pending).toMatchObject({
    intent: "deliver",
    mode: "workflow",
    conversationId: first,
    phase: "implement",
    approval: { agent: "Custom writer", cwd, command: "git status --porcelain" },
  });
  expect(calls[2]?.channel).toBeDefined();
  expect(calls[2]?.channel?.post).toBeUndefined();
  expect(calls[2]?.prompt).toContain("Do not stage, commit, push");
  expect(calls[2]?.prompt).not.toContain("rewrite this immediately");
  ui.decideCommand({ run: id, id: pending.approval!.id, accept: true });
  await vi.waitFor(() => expect(ui.detail(id).status).toBe("succeeded"), wait);
  const done = ui.detail(id);
  expect(done.verification).toBe("passed");
  expect(done.review).toContain("PASS");
  expect(done.attempts.map((a) => a.phase)).toEqual(["plan", "implement", "test", "review"]);
  expect(done.conversation.at(-1)?.workers).toEqual(done.attempts);
  expect(calls.slice(1).every((r) => !r.sessionId)).toBe(true);
  expect(calls[3]?.channel).toBeUndefined();
  expect(calls[3]?.confirmCommand).toBeUndefined();
  expect(calls[3]?.prompt).toContain("exited 0");
  expect(calls[3]?.prompt).toContain('"matchedRequestText": "git status --porcelain"');
  expect(store.get(id).subtasks?.[0]?.commandEvidence).toEqual({
    approvedCommands: 1,
    firstRequested: {
      start: request.task.indexOf("git status"),
      length: "git status --porcelain".length,
      atProjectRoot: true,
      unchangedAtApproval: true,
      toolSucceeded: true,
    },
  });
  expect(store.get(id).initial.identityOnly).toBeUndefined();
  expect(git("rev-parse", "HEAD")).toBe(head);
  expect(git("status", "--porcelain")).toContain("M notes.md");
  const next = await ui.start({ primary: "lead", followUp: id, task: "Explain the update" });
  await vi.waitFor(() => expect(ui.detail(next).status).toBe("succeeded"), wait);
  expect(ui.detail(next).conversation.map((item) => item.id)).toEqual([first, id, next]);
  expect(calls.at(-1)?.prompt).toContain("Section implemented.");
  expect(calls.at(-1)?.prompt).toContain("Inspected the section.");
});

it("locks delivery after a terminated check until the user confirms the stop and resumes", async () => {
  const { ui, calls, store } = fixture(true);
  const execute = commands.runCommand;
  let checks = 0;
  const spy = vi.spyOn(commands, "runCommand").mockImplementation(async (...args) => {
    if (args[0][0] === process.execPath && ++checks === 1)
      return { code: null, stdout: Buffer.alloc(0), stderr: "" };
    return execute(...args);
  });
  onTestFinished(() => spy.mockRestore());
  const id = await ui.start({
    intent: "deliver",
    primary: "lead",
    task,
    suiteDigest: ui.protectionSettings().suite!.digest,
  });
  await vi.waitFor(() => expect(ui.detail(id).status).not.toBe("running"), wait);
  expect(ui.detail(id)).toMatchObject({ status: "blocked", locked: true, verification: "failed" });
  expect(store.attempts(id).at(-1)).toMatchObject({ phase: "test", state: "uncertain" });
  await expect(ui.resume(id)).rejects.toThrow(/acknowledge-unknown/);
  await ui.acknowledge(id);
  expect(ui.detail(id)).toMatchObject({ status: "blocked", locked: false });
  expect(checks).toBe(1);
  await ui.resume(id);
  await vi.waitFor(() => expect(ui.detail(id).status).toBe("succeeded"), wait);
  expect(checks).toBe(2);
  expect(calls.map((r) => r.role)).toEqual(["plan", "implement", "review"]);
});

it("binds check approval to the actual subdirectory when continuing an existing worktree", async () => {
  const { ui, cwd, path, store, calls } = fixture(true);
  ui.attach({ root: cwd, cwd: path("docs") });
  const first = await ui.start({ task: "Discuss", intent: "discuss", placement: "worktree" });
  await vi.waitFor(() => expect(ui.detail(first).status).toBe("succeeded"), wait);
  ui.attach({ root: cwd, cwd });
  const request = { task, intent: "deliver", primary: "custom", followUp: first };
  const rootSuite = ui.protectionSettings().suite!;
  await expect(ui.start({ ...request, suiteDigest: rootSuite.digest })).rejects.toThrow(/核对/);
  expect(calls).toHaveLength(1);
  const suite = ui.protectionSettings(first).suite!;
  expect(suite.commands).toContain("docs");
  expect(suite.digest).not.toBe(rootSuite.digest);
  const run = await ui.start({ ...request, suiteDigest: suite.digest });
  await vi.waitFor(() => expect(ui.awaitingApproval(run)).toBe(true), wait);
  const approval = ui.detail(run).approval!;
  expect(workspaceKey(approval.cwd)).toBe(join(store.get(first).root, "docs"));
  ui.decideCommand({ run, id: approval.id, accept: true });
  await vi.waitFor(() => expect(ui.detail(run).status).toBe("succeeded"), wait);
});

it("keeps team model choices and asks again after a confirmed interruption, without replaying the plan or changing the main checkout", async () => {
  const { ui, calls, store, path, git } = fixture();
  const { id, revision } = store.writeTeam({
    name: "Editorial",
    members: {
      plan: { agent: "lead", model: "think", fallbacks: [] },
      implement: { agent: "custom", model: "write", fallbacks: [] },
      review: { agent: "lead", model: "audit", fallbacks: [] },
    },
    acceptance: "Keep the opening paragraph",
    madRun: false,
  })!;
  const run = await ui.start({
    intent: "deliver",
    task,
    team: { id, revision },
    placement: "worktree",
  });
  await vi.waitFor(() => expect(ui.awaitingApproval(run)).toBe(true), wait);
  const first = ui.detail(run).approval!;
  ui.cancel(run);
  await vi.waitFor(() => expect(ui.detail(run).status).toBe("cancelled"), wait);
  expect(store.attempts(run).at(-1)).toMatchObject({
    phase: "implement",
    state: "interrupted",
    failureKind: "interrupted",
  });
  expect(ui.detail(run).approval).toBeUndefined();
  const branch = git("-C", first.cwd, "branch", "--show-current");
  git("-C", first.cwd, "switch", "-c", "unrelated");
  await expect(ui.resume(run)).rejects.toThrow(/工作树/);
  git("-C", first.cwd, "switch", branch);
  await ui.resume(run);
  await vi.waitFor(() => expect(ui.awaitingApproval(run)).toBe(true), wait);
  const second = ui.detail(run).approval!;
  expect(second.id).not.toBe(first.id);
  expect(calls[2]?.prompt).toContain("native command tool to request fresh approval");
  expect(() => ui.decideCommand({ run, id: first.id, accept: true })).toThrow();
  ui.decideCommand({ run, id: second.id, accept: true });
  await vi.waitFor(() => expect(ui.detail(run).status).toBe("unverified"), wait);
  expect(calls.map((r) => r.model)).toEqual(["think", "write", "write", "audit"]);
  expect(calls[3]?.prompt).toContain("Keep the opening paragraph");
  expect(calls[3]?.prompt).toContain('"approvedCommands": 1');
  expect(calls[3]?.prompt).not.toContain("git status --porcelain");
  expect(calls[3]?.prompt).not.toContain('"toolSucceeded": true');
  expect(readFileSync(path("notes.md"), "utf8")).toBe("# Notes");
  expect(readFileSync(join(second.cwd, "notes.md"), "utf8")).toContain("## Chapter");
  expect(ui.detail(run).review).toContain("PASS");
});

it.each([
  ["cancel", new AgentFailure("interrupted", "Turn stopped"), "interrupted"],
  ["cancel", new AgentFailure("permission", "Prompt closed"), "interrupted"],
  ["cancel-pending", new AgentFailure("permission", "Stopped before reply"), "interrupted"],
  ["refuse", new AgentFailure("interrupted", "Stopped after denial"), "permission"],
  ["cancel", new AgentFailure("unknown", "Stop unconfirmed", false), "unknown"],
  ["pending", new AgentFailure("unavailable", "Failed preflight", true, true), "unavailable"],
] as const)("preserves %s semantics when an adapter reports %s", async (action, error, kind) => {
  const control = new AbortController();
  const decision = Promise.withResolvers<boolean>();
  const command = { command: "git status", cwd: process.cwd() };
  const request: RunRequest = {
    role: "implement",
    cwd: command.cwd,
    prompt: task,
    confirmCommand: async () => decision.promise,
  };
  let approval: Promise<boolean> | undefined;
  const turn = withCommandApprovals("custom", request, control.signal, async () => {
    approval = request.confirmCommand!(command, control.signal);
    if (action === "cancel" || action === "cancel-pending") control.abort();
    if (action === "cancel" || action === "refuse") {
      decision.resolve(false);
      await approval;
      control.abort();
    }
    throw error;
  });
  await expect(turn).rejects.toMatchObject({
    kind,
    stopped: error.stopped,
    beforeTurn: error.beforeTurn,
  });
  decision.resolve(true);
  expect(await approval).toBe(false);
});

it("does not allow an implementation to ignore a denial or reuse a command callback after settlement", async () => {
  const { ui, calls, git } = fixture();
  const run = await ui.start({
    task: "Run tests",
    intent: "deliver",
    modelSettings: {
      models: {},
      efforts: {},
      roles: { plan: "lead", implement: "lead", review: "lead" },
    },
  });
  await vi.waitFor(() => expect(ui.awaitingApproval(run)).toBe(true), wait);
  const approval = ui.detail(run).approval!;
  expect(approval.agent).toBe("Custom writer");
  ui.decideCommand({ run, id: approval.id, accept: false });
  await vi.waitFor(() => expect(ui.detail(run).status).toBe("blocked"), wait);
  expect(calls.map((r) => r.role)).toEqual(["plan", "implement"]);
  expect(await calls[1]!.confirmCommand!(approval, AbortSignal.timeout(1_000))).toBe(false);
  expect(ui.awaitingApproval(run)).toBe(false);
  expect(git("status", "--porcelain")).toBe("");
  const next = await ui.start({ task: "Discuss alternatives", intent: "discuss", followUp: run });
  await vi.waitFor(() => expect(ui.detail(next).status).toBe("succeeded"), wait);
  await expect(ui.resume(run)).rejects.toThrow(/最新/);
});

it("declines a substituted command even when the original single-task prompt is accepted", async () => {
  const { ui, adapters, cwd } = fixture();
  const original = { cwd, command: "git status" };
  let allowed: boolean | undefined;
  adapters.custom.run = async (request, _emit, signal) => {
    allowed = await request.confirmCommand!(original, signal);
    return "Finished";
  };
  const run = await ui.start({ task, intent: "deliver", primary: "custom" });
  await vi.waitFor(() => expect(ui.awaitingApproval(run)).toBe(true), wait);
  const prompt = ui.detail(run).approval!;
  original.command = "git status --ignored";
  expect(prompt.command).toBe("git status");
  ui.decideCommand({ run, id: prompt.id, accept: true });
  await vi.waitFor(() => expect(ui.detail(run).status).toBe("blocked"), wait);
  expect(allowed).toBe(false);
});

it("expires a pending executor approval as soon as new guidance is accepted, before the next poll", async () => {
  const { ui, adapters, git, path } = fixture();
  const correction = "Keep the heading and update the text only.";
  const decisions: boolean[] = [];
  const plans: string[] = [];
  adapters.lead.run = async (request, emit) => {
    expect(request.readOnlyPlanning).toBe(true);
    expect(request.confirmCommand).toBeUndefined();
    expect(readFileSync(join(request.cwd, "notes.md"), "utf8")).toBe("# Notes");
    emit({ type: "progress", text: "Read notes.md", inspection: true });
    plans.push(request.prompt);
    return JSON.stringify({ kind: "quick", summary: "Update the section." });
  };
  adapters.custom.run = async (request, _emit, signal) => {
    const command = { command: "git status --porcelain", cwd: request.cwd };
    const accepted = await request.confirmCommand!(command, signal);
    decisions.push(accepted);
    if (accepted)
      writeFileSync(join(request.cwd, "notes.md"), "# Notes\nKeep keyboard navigation.\n");
    return JSON.stringify({ kind: "done", answer: "Updated the text." });
  };
  const run = await ui.start({ task, primary: "custom" });
  await vi.waitFor(() => expect(ui.awaitingApproval(run)).toBe(true), wait);
  const before = ui.detail(run);
  const first = before.approval!.id;
  const attemptId = before.live!.members[0]!.attemptId;
  const input = { runId: run, action: "steer", attemptId, text: correction };
  ui.steerTask(input);
  // These calls share the same stack. The old adapter has not yet seen its abort.
  expect(ui.awaitingApproval(run)).toBe(false);
  expect(ui.detail(run).approval).toBeUndefined();
  expect(ui.view().runs[0]?.awaitingApproval).toBeFalsy();
  expect(() => ui.decideCommand({ run, id: first, accept: true })).toThrow(/过期/);
  await vi.waitFor(() => {
    const current = ui.detail(run);
    expect(current.approval).toBeDefined();
    expect(current.approval!.id).not.toBe(first);
  }, wait);
  expect(decisions).toEqual([false]);
  expect(git("status", "--porcelain")).toBe("");
  expect(plans).toHaveLength(2);
  expect(plans[1]).toContain(correction);
  expect(() => ui.steerTask(input)).toThrow();
  expect(() => ui.decideCommand({ run, id: first, accept: true })).toThrow(/过期/);
  ui.decideCommand({ run, id: ui.detail(run).approval!.id, accept: true });
  await vi.waitFor(() => expect(ui.detail(run).status).toBe("succeeded"), wait);
  expect(decisions).toEqual([false, true]);
  expect(ui.detail(run).conversation).toMatchObject([
    {
      reportedChecks: null,
      orchestration: { history: [{ reason: "steer", steer: correction }] },
    },
  ]);
  expect(readFileSync(path("notes.md"), "utf8")).toBe("# Notes\nKeep keyboard navigation.\n");
});

it("routes new instructions to one active desktop attempt only and never into its review", async () => {
  const { ui, store, adapters } = fixture();
  const finish = Promise.withResolvers<void>();
  const delivered = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
  adapters.custom.run = async (request) => {
    const close = request.channel!.connect(delivered);
    try {
      await finish.promise;
      return "Done";
    } finally {
      close();
    }
  };
  const id = await ui.start({ task, primary: "custom", collaboration: "solo" });
  try {
    const member = () => ui.detail(id).live?.members.at(0);
    await vi.waitFor(() => expect(member()?.canSteer).toBe(true), wait);
    const input = {
      action: "steer",
      runId: id,
      attemptId: member()!.attemptId,
      text: "Keep headings",
    };
    expect(() => store.steerTask("other-project", input)).toThrow();
    expect(() => ui.steerTask({ ...input, shareWithReview: true })).toThrow();
    expect(() => ui.steerTask({ ...input, attemptId: id })).toThrow();
    ui.steerTask(input);
    expect(() => ui.steerTask(input)).toThrow();
    await vi.waitFor(
      () => expect(ui.detail(id).live?.messages.at(-1)?.direction).toBe("user"),
      wait,
    );
    expect(delivered).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/not command approval\.\nKeep headings$/),
    );
    finish.resolve();
    await vi.waitFor(() => expect(ui.detail(id).status).toBe("succeeded"), wait);
    expect(ui.detail(id).live).toBeUndefined();
    expect(() => ui.steerTask(input)).toThrow();
  } finally {
    finish.resolve();
  }
});
