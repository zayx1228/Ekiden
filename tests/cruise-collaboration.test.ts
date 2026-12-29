import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";

import { AgentFailure, type AgentAdapter, type RunRequest } from "../src/adapters/types.js";
import { declaredSpec } from "../src/agents/registry.js";
import { resumeAutopilot, runAutopilot } from "../src/autopilot.js";
import { Store } from "../src/store.js";
import { DesktopController } from "../src/desktop/controller.js";
import { cruiseDeadlineHint } from "../src/desktop/cruise-deadline.js";
import { reportSummary } from "../src/desktop/cruise-records.js";
import { cruiseScene } from "../src/desktop/cruise-scene.js";
import { cruiseEvidence } from "../src/desktop/cruise-report.js";
import { cruiseContext } from "../src/cli-cruise-ending.js";
import { formatRunDetail } from "../src/report.js";
import { setLanguage } from "../src/i18n.js";
import { workspaceKey } from "../src/workspace.js";
import { config, plan, signedIn } from "./helpers/cruise-agents.js";
import { cruiseRepository } from "./helpers/cruise-repository.js";

vi.setConfig({ testTimeout: 30_000 });

function fixture(task?: string) {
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
  const start = (madRun = false, collaboration = true, unattended = false) =>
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
      task,
      collaboration,
      unattended,
      madRun,
      maxRounds: 1,
      duration: 60_000,
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(25_000)]),
      publish: () => {},
    });
  return { ...repo, ...adapters, adapters, store, start, controller };
}

function observeLive(f: ReturnType<typeof fixture>) {
  const ui = new DesktopController(new Store(f.store.directory), {}, { cwd: f.cwd, root: f.cwd });
  onTestFinished(() => ui.close());
  return () => {
    const run = f.store.recent()[0]!;
    const row = ui.cruiseHistory({ cruiseId: run.autopilot!.id, page: 0 }).current!;
    const listed = ui.cruises({ page: 0 }).cruises[0]!;
    const now = Date.now();
    const scene = cruiseScene(row, cruiseDeadlineHint(row, now), now);
    expect(listed.live).toBeUndefined();
    expect(listed.stage).toEqual(row.stage);
    expect(cruiseScene(listed, cruiseDeadlineHint(listed, now), now)).toEqual(scene);
    const status = formatRunDetail(
      run,
      f.store.attempts(run.id),
      [],
      undefined,
      cruiseContext(f.store, run),
    );
    return { ui, run, row, scene, status };
  };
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
    expect(run.autopilot?.journey?.messages).toEqual({ toWriter: 1, fromWriter: 1 });
    expect(f.store.attempts(run.id).every((attempt) => attempt.state === "succeeded")).toBe(true);
    expect(f.git("show", "HEAD:note.txt")).toBe("format: YAML");
  },
);

it("keeps a last report without waking a sleeping coordinator just as the unattended writer returns", async () => {
  const f = fixture();
  const idle = Promise.withResolvers<void>();
  let turns = 0;
  f.lead.run = async (req, emit) => {
    if (!req.tools) return plan("Add note.txt");
    turns++;
    emit({ type: "session", id: "one-lead" });
    setImmediate(idle.resolve);
    return "Idle";
  };
  f.dev.run = async (req) => {
    await idle.promise;
    f.write("note.txt", "finished");
    expect(await req.channel!.post!("Ready for project checks")).toBe(true);
    // OpenCode can emit its last text event before its execution stop receipt.
    await new Promise<void>((resolve) => setImmediate(resolve));
    return "Added note";
  };
  expect(await f.start(false, true, true)).toMatchObject({ commits: 1 });
  const run = f.store.recent()[0]!;
  expect(turns).toBe(1);
  expect(f.store.attempts(run.id).filter((t) => t.phase === "agent")).toHaveLength(1);
  expect(f.store.logs(run.id, undefined, undefined, undefined, "delegate-message")).toContain(
    "Ready for project checks",
  );
  expect(run.autopilot?.collaborationEvidence?.writerReports).toBe(1);
});

it.each([
  { unattended: true, resume: false },
  { unattended: true, resume: true },
  { unattended: false, resume: false },
  { unattended: false, resume: true },
])(
  "gates late inspections when the writer has returned (unattended=$unattended, resume=$resume)",
  async ({ unattended, resume }) => {
    const f = fixture();
    const connected = Promise.withResolvers<void>();
    const returned = Promise.withResolvers<void>();
    const events: string[] = [];
    const inspect = { agent: "reader", role: "inspect", task: "Look at note.txt" };
    let accepted: boolean | undefined;
    f.lead.run = async (req) => {
      if (!req.tools) return plan("Add note.txt");
      req.channel!.connect(async (message) => {
        if (message.includes("Inspection")) connected.resolve();
        if (message.includes("job-1 returned")) returned.resolve();
      });
      if (resume) expect((await call(req, "delegate_agent", inspect)).success).toBe(true);
      else connected.resolve();
      await returned.promise;
      const status = await call(req, "get_agent_status", { id: "job-1" });
      expect(JSON.parse(status.text).state).toBe("succeeded");
      if (resume) {
        const previous = await call(req, "get_agent_status", { id: "job-2" });
        expect(JSON.parse(previous.text)).toMatchObject({
          state: "succeeded",
          canResume: !unattended,
        });
        accepted = (
          await call(req, "send_input", { id: "job-2", message: "Look again", resume: true })
        ).success;
      } else accepted = (await call(req, "delegate_agent", inspect)).success;
      return "Handover";
    };
    f.dev.run = async () => {
      await connected.promise;
      f.write("note.txt", "finished");
      events.push("writer");
      if (!unattended) setImmediate(returned.resolve);
      return "Added note";
    };
    f.reader.run = async (req, emit) => {
      events.push(req.role);
      if (req.role === "plan") emit({ type: "session", id: "early-inspection" });
      return req.role === "review" ? "PASS\nVerified note" : "Inspection";
    };
    expect(await f.start(false, true, unattended)).toMatchObject({ commits: 1 });
    expect(accepted).toBe(!unattended);
    expect(events).toEqual([
      ...(resume ? ["plan"] : []),
      "writer",
      ...(!unattended ? ["plan"] : []),
      "review",
    ]);
  },
);

it.each([false, true])(
  "wakes the idle coordinator for a question without resubmitting the writer (unattended=%s)",
  async (unattended) => {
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
    expect(await f.start(false, true, unattended)).toMatchObject({ commits: 1 });
    expect(edits).toBe(1);
    expect(f.git("show", "HEAD:note.txt")).toBe("alpha");
  },
);

it.each(["consent", "delegation", "steering"])(
  "keeps sequential stages without %s",
  async (missing) => {
    const f = fixture();
    f.lead.spec.capabilities.delegate = missing !== "delegation";
    f.dev.spec.capabilities.steer = missing !== "steering";
    if (missing === "steering") {
      const observe = observeLive(f);
      const implement = f.dev.run;
      f.dev.run = async (req, emit, signal) => {
        expect(req.channel).toBeUndefined();
        const { ui, run, row, scene, status } = observe();
        const member = row.live!.members[0]!;
        expect(member).toMatchObject({
          role: "implement",
          canSteer: false,
          inputLimit: "unsupported",
        });
        expect(() =>
          ui.interveneCruise({
            cruiseId: row.cruiseId,
            runId: run.id,
            attemptId: member.attemptId,
            action: "steer",
            text: "Unsupported",
          }),
        ).toThrow();
        expect(row.stage?.agent?.label).toBe("dev");
        expect(scene.title).toBe("dev 在执行任务");
        expect(status).toContain("dev (implement, live input unsupported)");
        expect(status).toContain("implement  dev  running");
        return implement(req, emit, signal);
      };
    }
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
    // This writer has no connected input. An accepted queue entry is not delivery.
    await call(req, "send_input", { id: "job-1", message: "never received" });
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
  const saved = f.store.recent()[0]!;
  expect(saved.autopilot?.journey?.messages).toBeUndefined();
  const warnings = f.store.logs(saved.id, undefined, undefined, undefined, ["warning"]);
  expect(warnings.match(/Pending instructions were not delivered/g)).toHaveLength(2);
  expect(warnings).not.toContain("never received");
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

it.each([
  { task: "Confirm keyboard shortcuts", unattended: true, live: true, inspect: true },
  { task: undefined, unattended: true, live: true, inspect: false },
  { task: "Confirm keyboard shortcuts", unattended: true, live: false, inspect: false },
  { task: "Confirm keyboard shortcuts", unattended: false, live: true, inspect: false },
])(
  "scopes planning to the original task (live=$live, unattended=$unattended, task=$task)",
  async ({ task, unattended, live, inspect }) => {
    const f = fixture(task);
    const planner = vi.fn(async () => '{"subtasks":[]}');
    f.lead.run = planner;
    const result = await f.start(false, live, unattended);
    expect(result).toMatchObject({ stopReason: task ? "goal unverified" : "no work", commits: 0 });
    expect(planner).toHaveBeenCalledOnce();
    const [request] = vi.mocked(f.lead.run).mock.calls[0]!;
    expect(request.role).toBe("plan");
    expect(request.confirmCommand).toBeUndefined();
    expect(request.tools).toBeUndefined();
    expect(request.prompt).not.toContain("editing tools");
    if (inspect) {
      expect(request.prompt).not.toContain("Do not use any tools");
      expect(request.prompt).toContain("built-in read-only file search");
      expect(request.prompt).toContain("Before stopping for insufficient evidence");
      expect(request.prompt).toContain("verify the symptom before editing");
      expect(request.prompt).toContain("noTaskReason");
      expect(request.prompt).toContain("Never edit, run commands, delegate, access the network");
      expect(request.prompt).toContain("Confirm keyboard shortcuts");
    } else expect(request.prompt).toContain("Do not use any tools");
    expect(f.store.attempts(f.store.recent()[0]!.id).map((a) => a.phase)).toEqual(["plan"]);
  },
);

it.each([
  ["insufficient-evidence", "could not verify the reported issue", "无法核实问题"],
  ["already-covered", "believes the requested change is already covered", "认为已有改动覆盖了目标"],
  ["low-impact", "found no remaining change worth making", "判断剩余改动收益有限"],
])(
  "reports why a scoped cruise stopped without a second planner call (%s)",
  async (reason, en, zh) => {
    const f = fixture("Check the keyboard shortcut reported in keys.ts");
    const current = observeLive(f);
    const planner = vi.fn(async () => JSON.stringify({ subtasks: [], noTaskReason: reason }));
    f.lead.run = planner;
    const result = await f.start(true, true, true);
    expect(result).toMatchObject({ rounds: 1, commits: 0, stopReason: "goal unverified" });
    expect(planner).toHaveBeenCalledOnce();
    const { run, row, status, scene, ui } = current();
    expect(f.store.attempts(run.id).map((item) => item.phase)).toEqual(["plan"]);
    expect(run.autopilot?.noTaskReason).toBe(reason);
    expect(row.stage?.noTaskReason).toBe(reason);
    expect(status).toContain(en);
    expect(status.toLowerCase()).toContain("no verification ran");
    expect(scene.story).toContain(zh);
    expect(scene.story).toContain("未运行验证");
    const report = ui.cruiseBrief(run.autopilot!.id)!;
    expect(reportSummary(report).next).toEqual(scene.story);
    expect(reportSummary({ ...report, missingHistory: true }).next).toContain("巡航历史");
    expect(reportSummary({ ...report, unlinkedAcceptance: "pending" }).next).toContain(
      "核对的条件",
    );
    expect(f.git("status", "--porcelain")).toBe("");
  },
);

it.each([
  { subtasks: [], noTaskReason: "private note" },
  { subtasks: [], noTaskReason: "already-covered", needsInput: "Private question" },
  { subtasks: [{ id: "one", objective: "Add a note" }], noTaskReason: "low-impact" },
])("does not accept untrusted or contradictory no-work reasons %#", async (reply) => {
  const f = fixture("Verify shortcuts");
  f.lead.run = async () => JSON.stringify(reply);
  await f.start(false, true, true);
  const run = f.store.recent()[0]!;
  expect(run.status).toBe("blocked");
  expect(run.autopilot?.noTaskReason).toBeUndefined();
  expect(run.autopilot?.noWork).toBeUndefined();
  expect(f.store.attempts(run.id).map((item) => item.phase)).toEqual(["plan"]);
});

it("keeps collaboration active without an approval channel during unattended repairs", async () => {
  const f = fixture();
  const calls: RunRequest[] = [];
  const leads: string[] = [];
  f.lead.run = async (req) => {
    if (!req.tools) return plan("Add note.txt");
    if (leads.push(req.prompt) === 1)
      await call(req, "send_input", { id: "job-1", message: "private implementation guidance" });
    return "Standing by";
  };
  let delivered = false;
  f.dev.run = async (req) => {
    calls.push(req);
    if (calls.length === 1) {
      req.channel!.connect(async (text) => {
        delivered = text.includes("private implementation guidance");
      });
      await until(() => delivered);
    }
    f.write("note.txt", calls.length === 1 ? "first" : "done");
    return "Saved";
  };
  let reviews = 0;
  f.reader.run = async () => (++reviews === 1 ? "BLOCK\nCorrect the text" : "PASS\nReviewed");
  expect(await f.start(true, true, true)).toMatchObject({ commits: 1 });
  expect(calls).toHaveLength(2);
  expect(leads.length).toBeGreaterThan(0);
  for (const lead of leads) expect(lead).toMatch(/Round timer · \d+s remaining/);
  for (const req of calls) {
    expect(req.channel).toBeDefined();
    expect(req.confirmCommand).toBeUndefined();
    expect(req.prompt).toContain("No interactive command approvals");
  }
  const [run] = f.store.recent();
  expect(run?.options.unattended).toBe(true);
  expect(run?.autopilot?.collaborationEvidence).toMatchObject({
    approvedCommands: 0,
    coordinatorReplies: 0,
    writerReports: 0,
  });
  const [saved] = f.store.cruiseRuns(1, 0, undefined, {});
  const evidence = cruiseEvidence(f.store, saved!);
  expect(evidence.messages).toEqual({ toWriter: 1, fromWriter: 0 });
  expect(JSON.stringify(evidence)).not.toContain("private implementation guidance");
  const detail = () => formatRunDetail(saved!, f.store.attempts(saved!.id));
  expect(detail()).toContain("执行者收到 1 条协调消息，提交了 0 条报告");
  expect(detail()).not.toContain("private implementation guidance");
  try {
    setLanguage("en", "en");
    expect(detail()).toContain("Delivered to writers · 1 · Reports from writers · 0");
    const counters = saved!.autopilot.journey!.messages!;
    Object.assign(counters, { privateText: "not part of the receipt" });
    expect(cruiseEvidence(f.store, saved!).messages).toEqual({ toWriter: 1, fromWriter: 0 });
    counters.toWriter = -1;
    expect(detail()).not.toContain("Delivered to writers");
    expect(cruiseEvidence(f.store, saved!).messages).toBeUndefined();
  } finally {
    setLanguage("zh-CN", "zh-CN");
  }
});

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

it.each(["connected", "refused", "gone", "interactive"])(
  "closes the unattended coordination loop without a new turn (%s)",
  async (mode) => {
    const f = fixture();
    const connected = Promise.withResolvers<void>();
    const settle = Promise.withResolvers<void>();
    const notices: string[] = [];
    const steps: string[] = [];
    f.dev.run = async () => {
      await connected.promise;
      f.write("note.txt", "private writer detail");
      steps.push("writer");
      return "RUN_CHECKS\nPrivate implementation report";
    };
    f.lead.run = async (req) => {
      if (!req.tools) return plan("Add note.txt");
      steps.push("lead");
      const disconnect = req.channel!.connect(async (message) => {
        notices.push(message);
        if (mode === "refused") throw new Error("Turn already closing");
      });
      if (mode === "gone") disconnect();
      connected.resolve();
      await settle.promise;
      steps.push("lead settled");
      return "No further guidance";
    };
    f.reader.run = async () => {
      steps.push("review");
      return "PASS\nVerified note";
    };
    const task = f.start(false, true, mode !== "interactive");
    try {
      await until(() => {
        const run = f.store.recent()[0];
        const members = run && f.store.cruiseLive(run, (label) => ({ label }))?.members;
        return steps.includes("writer") && members?.length === 1 && members[0]?.role === "lead";
      });
      expect(steps).toEqual(["lead", "writer"]);
      if (mode === "connected" || mode === "refused") {
        expect(notices).toHaveLength(1);
        expect(notices[0]).toContain("job-1 returned");
        expect(notices[0]).not.toMatch(/private|note\.txt|PASS/i);
      } else expect(notices).toEqual([]);
    } finally {
      settle.resolve();
      await task;
    }
    expect(await task).toMatchObject({ commits: 1 });
    expect(steps).toEqual(["lead", "writer", "lead settled", "review"]);
    const run = f.store.recent()[0]!;
    expect(run.autopilot?.journey?.messages).toBeUndefined();
    expect(f.store.logs(run.id, undefined, undefined, undefined, "delegate-message")).toBe("");
  },
);

it("does not report a finished writer as active while the read-only coordinator is still live", async () => {
  const f = fixture();
  const observe = observeLive(f);
  const gate = Promise.withResolvers<void>();
  f.dev.run = async (req) => {
    req.channel!.connect(async () => {});
    f.write("note.txt", "done");
    return "RUN_CHECKS\nUpdated note";
  };
  f.lead.run = async (req) => {
    if (!req.tools) return plan("Add note.txt");
    req.channel!.connect(async () => {});
    await gate.promise;
    return "Coordinator finished";
  };
  const task = f.start();
  try {
    await until(() => {
      const current = f.store.recent()[0];
      const members = current && f.store.cruiseLive(current, (label) => ({ label }))?.members;
      return members?.length === 1 && members[0]?.role === "lead" && members[0].canSteer;
    });
    const { run, row, scene, status } = observe();
    expect(run.status).toBe("running");
    expect(run.activeAgent).toBe("dev");
    expect(row.live?.members).toEqual([
      expect.objectContaining({ role: "lead", label: "lead", canSteer: true }),
    ]);
    expect(row.stage?.agent).toBeUndefined();
    expect(row.stage?.lineup?.find((item) => item.phase === "implement")?.active).toBeUndefined();
    expect(scene.title).toContain("仍在工作（只读）");
    expect(scene.story).toContain("暂时无法确认执行者");
    expect(scene.title).not.toContain("正在准备下一棒");
    expect(status).toContain("Live team: lead (lead, can receive messages)");
    expect(status).not.toContain("dev (implement");
    expect(run).not.toHaveProperty("live");
    gate.resolve();
    expect(await task).toMatchObject({ commits: 1 });
  } finally {
    gate.resolve();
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
