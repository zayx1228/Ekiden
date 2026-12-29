import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentFailure,
  type AgentAdapter,
  type ConfirmCommand,
  type RunRequest,
} from "../src/adapters/types.js";
import { createAgentTurn, agentTurn } from "../src/agent.js";
import { configSchema } from "../src/config.js";
import { Store, type Run } from "../src/store.js";
import { workspaceKey } from "../src/workspace.js";
import { specFor } from "./helpers/agents.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanups.splice(0)) close();
});
type Reply = object | string | AgentAdapter["run"];

function project(...script: Reply[]) {
  // Match workspaceLocation even when Windows TEMP uses an 8.3 alias.
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()), "ekiden-chat-"));
  const root = join(dir, "project");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  execFileSync("git", ["init", "-qb", "main", root], { stdio: "pipe" });
  const file = join(root, "name.txt");
  writeFileSync(file, "before");
  git("add", "name.txt");
  git(
    "-c",
    "user.name=test",
    "-c",
    "user.email=fixture@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "first",
  );
  const store = new Store(join(dir, "state"));
  cleanups.push(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const events: { event: string; message: string }[] = [];
  const calls: (RunRequest & { agent: string })[] = [];
  const inspected = vi.fn(() => true);
  const controller = new AbortController();
  const agent = (id: string, planning: boolean): AgentAdapter => {
    const spec = specFor(id);
    return {
      spec: {
        ...spec,
        capabilities: {
          ...spec.capabilities,
          readOnlyPlanning: planning,
          shellRequiresApproval: false,
        },
      },
      probe: async () => ({
        version: "fixture",
        authenticated: true,
        models: ["opencode-go/fixture"],
        quota: { status: "ok", windows: [{ name: "test", usedPercent: 25 }] },
      }),
      run: async (request, emit, signal) => {
        calls.push({ ...request, agent: id });
        if (request.readOnlyPlanning && inspected())
          emit({ type: "progress", text: "Fixture read", inspection: true });
        emit({ type: "usage", usage: { total: 37 } });
        emit({ type: "session", id: "native-" + id + "-" + calls.length });
        const step = script.shift();
        if (!step) throw new AgentFailure("unknown", "unexpected request");
        const raw =
          typeof step === "function"
            ? await step(request, emit, signal)
            : typeof step === "string"
              ? step
              : JSON.stringify(step);
        emit({ type: "output", text: raw });
        return raw;
      },
    };
  };
  const adapters = { codex: agent("codex", true), opencode: agent("opencode", false) };
  const config = configSchema.parse({
    roles: { plan: "codex", implement: "opencode" },
    fallback: [],
  });
  let current: Run;
  async function send(
    text: string,
    parent?: string,
    discuss = false,
    confirm?: ConfirmCommand,
    selected?: string,
  ) {
    current = createAgentTurn(
      adapters,
      store,
      { root, cwd: root },
      text,
      config,
      selected,
      parent,
      undefined,
      {},
      undefined,
      { discuss },
    );
    return agentTurn(
      current,
      store,
      adapters,
      (event) => events.push(event),
      controller.signal,
      confirm,
    );
  }
  function steer(text: string) {
    const live = store.cruiseLive(store.describe(current.id), (agent) => ({ label: agent }));
    const target = live?.members.find((member) => member.canSteer);
    if (!target) throw new Error("No live receiver");
    const input = { action: "steer", runId: current.id, attemptId: target.attemptId, text };
    store.steerTask(workspaceKey(root), input);
    return input;
  }
  return {
    root,
    store,
    inspected,
    send,
    steer,
    calls,
    events,
    file,
    controller,
    adapters,
    config,
    cancel: () => store.requestCancel(current.id),
  };
}

const quick = { kind: "quick", summary: "只修改 name.txt 的名称。" };
const plan = {
  kind: "plan",
  summary: "修改名称并验证。",
  files: ["name.txt"],
  steps: ["修改名称", "核对差异"],
  checks: ["git diff --check"],
  replanIf: ["已有修改时重新检查"],
};
const done = {
  kind: "done",
  answer: "已修改名称",
  checks: [{ command: "git diff --check", status: "passed", detail: "没有空白错误" }],
};

const edit: AgentAdapter["run"] = async ({ cwd }) => {
  writeFileSync(join(cwd, "name.txt"), "after");
  return JSON.stringify(done);
};

describe("planner-first project chat", () => {
  it("finishes a code explanation in an isolated read-only call, suppressing the wire format", async () => {
    const projectState = project({ kind: "answer", answer: "name.txt 是名称文件" });
    const { send, calls, events, store } = projectState;
    const probe = vi.spyOn(projectState.adapters.codex, "probe");
    const run = await send("解释一下 name.txt");
    expect(probe).toHaveBeenCalledWith(projectState.root, expect.any(AbortSignal), {
      readOnlyPlanning: true,
    });
    expect(calls.map((c) => [c.agent, c.role, c.readOnlyPlanning])).toEqual([
      ["codex", "plan", true],
    ]);
    expect(calls[0]?.tools).toBeUndefined();
    expect(calls[0]?.confirmCommand).toBeUndefined();
    expect(calls[0]?.channel).toBeUndefined();
    expect(run.answer).toBe("name.txt 是名称文件");
    expect(run.status).toBe("succeeded");
    expect(run.sessions).toEqual({});
    expect(run.orchestration?.executor).toBeUndefined();
    expect(store.attempts(run.id).map((a) => a.phase)).toEqual(["plan"]);
    expect(events.filter((e) => e.event === "output").map((e) => e.message)).toEqual([run.answer]);
  });
  it.each(["probe", "answer"])(
    "rejects a read-only answer after checkout drift during %s",
    async (stage) => {
      const switchBranch = () =>
        execFileSync("git", ["switch", "-qc", "elsewhere"], { cwd: root, stdio: "pipe" });
      const { adapters, send, root, calls, events } = project(async () => {
        if (stage === "answer") switchBranch();
        return JSON.stringify({ kind: "answer", answer: "Stale answer" });
      });
      if (stage === "probe") {
        const original = adapters.codex.probe;
        adapters.codex.probe = async (...args) => {
          switchBranch();
          return original(...args);
        };
      }
      const turn = await send("Explain name.txt");
      expect(turn.status).toBe("failed");
      expect(turn.message).toMatch(/分支|branch/);
      expect(turn.answer).toBeUndefined();
      expect(calls).toHaveLength(stage === "probe" ? 0 : 1);
      expect(events.some((item) => item.message.includes("Stale answer"))).toBe(false);
    },
  );

  it("hands a one-sentence plan and transcript to the configured writer without sharing native session IDs", async () => {
    const { send, calls, store } = project({ kind: "answer", answer: "文件名保留" }, quick, edit);
    const first = await send("只读解释代码，必须保留格式");
    const next = await send("请改一下名称", first.id);
    expect(calls.map((c) => c.role)).toEqual(["plan", "plan", "implement"]);
    expect(calls.map((c) => c.agent)).toEqual(["codex", "codex", "opencode"]);
    expect(calls.every((c) => !c.sessionId)).toBe(true);
    for (const call of calls.slice(1)) expect(call.prompt).toContain("必须保留格式");
    expect(calls[2]?.prompt).toContain(quick.summary);
    expect(next.orchestration).toMatchObject({ stage: "done", plan: quick, history: [] });
    expect(next.tokenSum).toBe(74);
    expect(store.describe(next.id).answer).toBe(done.answer);
  });
  it("rejects a complex plan backed only by a progress string", async () => {
    const f = project(async (_, emit) => {
      emit({ type: "progress", text: "Codex tool read_file" });
      return JSON.stringify(plan);
    }, edit);
    f.inspected.mockReturnValue(false);
    const result = await f.send("重构名称");
    expect(result.status).toBe("failed");
    expect(result.message).toMatch(/只读检查|inspection/);
    expect(f.calls).toHaveLength(1);
    expect(readFileSync(f.file, "utf8")).toBe("before");
  });
  it("requires a fresh inspection when a completed attempt returns control", async () => {
    const f = project(quick, { kind: "blocked", progress: "The name moved." }, quick, edit);
    f.inspected.mockReturnValueOnce(true).mockReturnValue(false);
    const result = await f.send("修改名称");
    expect(result.status).toBe("failed");
    expect(result.message).toMatch(/只读检查|inspection/);
    expect(f.calls.map((item) => item.role)).toEqual(["plan", "implement", "plan"]);
    expect(readFileSync(f.file, "utf8")).toBe("before");
  });
  it("keeps a self-contained explanation and a small follow-up fast", async () => {
    const f = project(
      { kind: "answer", answer: "No project information was needed." },
      quick,
      edit,
    );
    f.inspected.mockReturnValue(false);
    const answer = await f.send("What is UTF-8?");
    expect(answer.status).toBe("succeeded");
    expect((await f.send("更新名称", answer.id)).status).toBe("succeeded");
    expect(f.calls).toHaveLength(3);
  });
  it("records a complex plan and agent-reported checks without certifying a local pass", async () => {
    const { send, file, calls, store } = project(plan, async () => {
      writeFileSync(file, "after");
      return JSON.stringify(done);
    });
    const run = await send("重构名称存储方案");
    expect(run.status).toBe("succeeded");
    expect(run.verification).toBe("agent");
    expect(store.get(run.id).orchestration?.plan).toEqual(plan);
    expect(calls[1]?.prompt).toContain(plan.replanIf[0]);
    expect(readFileSync(file, "utf8")).toBe("after");
  });
  it.each([
    ["只读审查这次重构", plan],
    ["解释一下这个模块", quick],
    ["重构一个模块", quick],
    ["重构一个模块", { ...plan, replanIf: [] }],
    ["重构一个模块", { ...plan, checks: [] }],
    ["重构一个模块", { ...plan, files: ["../outside"] }],
    ["重构一个模块", { ...plan, files: ["C:\\outside"] }],
    ["修改名称", '{"kind":"quick","summary":"x"} {"kind":"answer","answer":"y"}'],
  ] as const)(
    "does not start a writer for forbidden or invalid decisions (%s)",
    async (text, decision) => {
      const { send, calls } = project(decision, done);
      const run = await send(text);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.readOnlyPlanning).toBe(true);
      expect(run.status).toBe("failed");
      expect(run.answer).toBeUndefined();
    },
  );
  it("fails closed before sending user data when no isolated planner is available", async () => {
    const { send, calls, adapters } = project(quick, done);
    adapters.codex.spec.capabilities.readOnlyPlanning = false;
    const run = await send("修改名称");
    expect(run.status).toBe("failed");
    expect(calls).toHaveLength(0);
  });
});

describe("planner and executor handbacks", () => {
  it("sends a mismatch back for a new plan and inspects the actual dirty checkout", async () => {
    const changed = { ...plan, summary: "保留既有行再改名称" };
    const { send, calls, file, store } = project(
      plan,
      async () => {
        writeFileSync(file, "partial");
        return JSON.stringify({ kind: "mismatch", progress: "目标包含未预期的第二行" });
      },
      changed,
      done,
    );
    const run = await send("重构名称读取");
    expect(run.status).toBe("succeeded");
    expect(calls.map((c) => c.role)).toEqual(["plan", "implement", "plan", "implement"]);
    expect(calls[2]?.prompt).toContain("目标包含未预期的第二行");
    expect(calls[2]?.prompt).toContain(".M name.txt");
    expect(calls[2]?.sessionId).toBeUndefined();
    expect(calls[3]?.prompt).toContain(changed.summary);
    expect(store.get(run.id).orchestration?.history).toMatchObject([{ reason: "mismatch" }]);
  });
  it("preempts an active writer, waits for a confirmed stop and persists corrections in branch history", async () => {
    let stopped = false;
    let stale: ReturnType<typeof steer>;
    const { send, calls, store, steer, file, root } = project(
      quick,
      async (_request, emit, signal) => {
        writeFileSync(file, "partial");
        stale = steer("保留第一行，必须改成山岳");
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
        emit({ type: "output", text: "stale reply" });
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(calls).toHaveLength(2);
        stopped = true;
        throw new AgentFailure("interrupted", "confirmed interruption");
      },
      async (request) => {
        expect(stopped).toBe(true);
        expect(request.prompt).toContain("保留第一行，必须改成山岳");
        expect(request.prompt).toContain("name.txt");
        expect(() => store.steerTask(workspaceKey(root), stale)).toThrow();
        return JSON.stringify({ ...quick, summary: "改成山岳" });
      },
      done,
      { kind: "answer", answer: "名称是山岳" },
    );
    const run = await send("更新名称");
    expect(run.status).toBe("succeeded");
    expect(calls[3]?.prompt).toContain("保留第一行，必须改成山岳");
    expect(calls[3]?.sessionId).toBeUndefined();
    expect(store.attempts(run.id).map((a) => a.state)).toEqual([
      "succeeded",
      "interrupted",
      "succeeded",
      "succeeded",
    ]);
    expect(run.orchestration?.history).toMatchObject([
      { reason: "steer", steer: "保留第一行，必须改成山岳" },
    ]);
    await send("现在叫什么", run.id);
    expect(calls[4]?.prompt).toContain("保留第一行，必须改成山岳");
  });
  it.each(["plan", "implement"])(
    "drains a steer at the exact end of %s and prevents a stale completion",
    async (phase) => {
      const closing: AgentAdapter["run"] = async () => {
        steer("停止修改，只解释现状");
        return JSON.stringify(phase === "plan" ? quick : done);
      };
      const { send, steer, calls, events } = project(
        ...(phase === "plan" ? [] : [quick]),
        closing,
        { kind: "answer", answer: "已停下" },
      );
      const run = await send("改名称");
      expect(run.answer).toBe("已停下");
      expect(calls.at(-1)?.readOnlyPlanning).toBe(true);
      expect(calls.at(-1)?.prompt).toContain("停止修改，只解释现状");
      expect(events.filter((e) => e.event === "output")).toEqual([
        { event: "output", message: "已停下" },
      ]);
    },
  );
  it("holds a checkout on an uncertain interruption without replay", async () => {
    const { send, steer, calls, store } = project(
      quick,
      async () => {
        steer("更新为另一个名称");
        throw new AgentFailure("interrupted", "still running", false);
      },
      quick,
      done,
    );
    const run = await send("更新名称");
    expect(run.status).toBe("blocked");
    expect(calls).toHaveLength(2);
    expect(store.describe(run.id).locked).toBe(true);
    expect(store.attempts(run.id).at(-1)?.state).toBe("uncertain");
    expect(run.orchestration?.history[0]?.steer).toBe("更新为另一个名称");
  });
  it("respects explicit cancellation even when the writer returns a positive result", async () => {
    const { send, calls, controller } = project(
      quick,
      async () => {
        controller.abort();
        return JSON.stringify(done);
      },
      quick,
    );
    const run = await send("更新名称");
    expect(run.status).toBe("cancelled");
    expect(calls).toHaveLength(2);
    expect(run.answer).toBeUndefined();
  });
  it("does not replan around a denied permission", async () => {
    const { send, calls, steer } = project(
      quick,
      async () => {
        steer("现在继续");
        throw new AgentFailure("permission", "explicit denial");
      },
      quick,
      done,
    );
    const run = await send("更新名称");
    expect(run.status).toBe("failed");
    expect(calls).toHaveLength(2);
    expect(run.message).toContain("denial");
  });
  it("does not accept a done result that omits a complex verification command", async () => {
    const { send, calls } = project(plan, { ...done, checks: [] }, plan, edit);
    const run = await send("重构名称");
    expect(run.status).toBe("succeeded");
    expect(calls[2]?.prompt).toContain("git diff --check");
    expect(run.orchestration?.history).toMatchObject([{ reason: "verification" }]);
    expect(run.verification).toBe("agent");
  });
  it("rejects a revised plan that silently drops the failing check", async () => {
    const { send, calls } = project(
      plan,
      {
        ...done,
        checks: [{ command: "git diff --check", detail: "trailing whitespace", status: "failed" }],
      },
      { ...plan, checks: ["git status"] },
      done,
    );
    const run = await send("重构名称");
    expect(run.status).toBe("failed");
    expect(run.verification).toBe("failed");
    expect(calls[2]?.prompt).toContain("trailing whitespace");
    expect(calls).toHaveLength(3);
  });
  it("forces a review when a reported success changes a file outside the plan", async () => {
    const { send, root, calls } = project(
      plan,
      async () => {
        writeFileSync(join(root, "other.txt"), "unplanned");
        return JSON.stringify(done);
      },
      { ...plan, files: ["name.txt", "other.txt"] },
      done,
    );
    const run = await send("重构名称");
    expect(run.status).toBe("succeeded");
    expect(calls[2]?.prompt).toContain("other.txt");
    expect(run.orchestration?.history).toMatchObject([{ reason: "mismatch" }]);
  });
  it("bounds repeated handbacks at three planner and executor pairs", async () => {
    const wait = { kind: "blocked", progress: "缺少前置文件" };
    const { send, calls } = project(quick, wait, quick, wait, quick, wait, quick, done);
    const run = await send("更新名称");
    expect(run.status).toBe("failed");
    expect(calls).toHaveLength(6);
    expect(calls.map((call) => call.role)).toEqual([
      "plan",
      "implement",
      "plan",
      "implement",
      "plan",
      "implement",
    ]);
  }, 15_000);
  it("never silently retries an unparseable executor response", async () => {
    const malformed = project(quick, "Looks fine.", quick, done);
    expect((await malformed.send("更新名称")).status).toBe("failed");
    expect(malformed.calls).toHaveLength(2);
  });
  it("re-plans at a bounded progress checkpoint even if the executor claimed completion", async () => {
    const { send, calls } = project({ ...plan, steps: ["a", "b", "c", "d"] }, done, plan, edit);
    const run = await send("重构名称");
    expect(run.status).toBe("succeeded");
    expect(calls[1]?.instructions).toContain("first 3 steps");
    expect(run.orchestration?.history).toMatchObject([{ reason: "checkpoint" }]);
  });
});

describe("message policy within one user turn", () => {
  it("keeps a private discussion on the selected provider when isolation is unavailable", async () => {
    const f = project({ kind: "answer", answer: "wrong recipient" });
    const run = createAgentTurn(
      f.adapters,
      f.store,
      { cwd: f.root, root: f.root },
      "private discussion",
      f.config,
      "opencode",
      undefined,
      "solo",
      {},
      undefined,
      { discuss: true },
    );
    await agentTurn(run, f.store, f.adapters, () => {}, f.controller.signal);
    expect(f.calls).toHaveLength(0);
    expect(run.status).toBe("failed");
  });
  it.each(["请帮我重构自动规划模块", "Add a unit test for the plan parser", "请更新审查页面"])(
    "does not confuse the subject of an edit with a read-only request: %s",
    async (text) => {
      const { send, calls } = project(plan, edit);
      const run = await send(text);
      expect(run.status).toBe("succeeded");
      expect(calls.map((c) => c.role)).toEqual(["plan", "implement"]);
    },
  );
  it("keeps a previous read-only correction through a second steer", async () => {
    const { send, calls, steer } = project(
      quick,
      async () => {
        steer("只读，不要修改代码");
        return JSON.stringify(done);
      },
      async () => {
        steer("好的");
        return JSON.stringify({ kind: "answer", answer: "not visible" });
      },
      quick,
      done,
    );
    const run = await send("修改名称");
    expect(calls.map((c) => c.role)).toEqual(["plan", "implement", "plan", "plan"]);
    expect(run.status).toBe("failed");
  });
  it("retains the complexity floor on a small clarification", async () => {
    const { send, calls, steer } = project(
      async () => {
        steer("中文回答");
        return JSON.stringify(plan);
      },
      quick,
      done,
    );
    const run = await send("重构模块并运行测试");
    expect(calls.map((c) => c.role)).toEqual(["plan", "plan"]);
    expect(run.status).toBe("failed");
  });
});

describe("observable progress", () => {
  it.each([false, true])(
    "fences a checkout switch, including a late interrupt %s",
    async (stop) => {
      const { root, send, calls, steer } = project(
        stop ? plan : quick,
        async () => {
          execFileSync("git", ["switch", "-qc", "unexpected"], { cwd: root, stdio: "pipe" });
          if (stop) steer("保留格式");
          return JSON.stringify(done);
        },
        plan,
        done,
      );
      const run = await send("修改名称");
      expect(run.status).toBe("failed");
      expect(run.message).toContain("分支");
      expect(calls).toHaveLength(2);
    },
  );
  it("checks scope outside the first 12 display paths and keeps paths out of public output", async () => {
    const { root, send, calls } = project(
      plan,
      async () => {
        writeFileSync(join(root, "z-last.txt"), "new text");
        return JSON.stringify(done);
      },
      { kind: "ask", question: "需要保留新增文件吗？" },
    );
    for (let i = 0; i < 14; i++) writeFileSync(join(root, "a-" + i + ".txt"), "untouched");
    const run = await send("重构名称");
    expect(run.orchestration?.history).toMatchObject([
      { reason: "mismatch", progress: expect.stringContaining("z-last.txt") },
    ]);
    expect(calls).toHaveLength(3);
    expect(calls[2]?.prompt).not.toContain("a-9.txt");
  });
  it.each([quick, { ...plan, steps: ["1", "2", "3", "4"] }])(
    "preserves a reported failed command even outside the required list",
    async (initial) => {
      const { send, calls } = project(
        initial,
        { ...done, checks: [{ command: "npm test", status: "failed", detail: "broken" }] },
        initial,
        done,
      );
      const run = await send("修改名称");
      expect(run.verification).toBe("failed");
      expect(run.orchestration?.history.at(-1)?.reason).toBe("verification");
      expect(run.status).toBe("failed");
      expect(calls).toHaveLength(3);
    },
  );
  it("does not present a self-reported implementation with zero file changes as delivered", async () => {
    const { send } = project(plan, done);
    const run = await send("重构名称");
    expect(run.status).toBe("unverified");
    expect(run.message).toContain("未检测到");
  });
});
describe("turn evidence and verified interrupts", () => {
  it("reports a changed dirty file even if the Git status flags are unchanged", async () => {
    const { file, send } = project(plan, edit);
    writeFileSync(file, "user edit");
    const run = await send("重构名称读取");
    expect(run.status).toBe("succeeded");
  });
  it("sees an off-plan edit to an already dirty file, including a sensitive name", async () => {
    const { root, send, calls } = project(
      plan,
      async () => {
        writeFileSync(join(root, "dirty.txt"), "second");
        writeFileSync(join(root, ".env.private"), "value");
        return JSON.stringify(done);
      },
      { kind: "ask", question: "需要保留吗？" },
    );
    writeFileSync(join(root, "dirty.txt"), "first");
    const run = await send("重构名称读取");
    expect(run.orchestration?.history.at(-1)?.reason).toBe("mismatch");
    expect(calls.at(-1)?.prompt).toContain("dirty.txt");
    expect(calls.at(-1)?.prompt).not.toContain(".env.private");
  });
  it("hands a stopped executor's structured failure and observed changes to the new planner", async () => {
    const { file, send, steer, calls } = project(
      quick,
      async () => {
        writeFileSync(file, "partial");
        steer("再看一下问题，然后继续");
        throw new AgentFailure(
          "interrupted",
          "stopped",
          true,
          false,
          JSON.stringify({ kind: "verification", progress: "pnpm test failed, fixture missing" }),
        );
      },
      plan,
      edit,
    );
    const run = await send("修改名称");
    expect(calls[2]?.prompt).toContain("pnpm test failed, fixture missing");
    expect(run.orchestration?.history[0]?.progress).toContain("name.txt");
    expect(run.status).toBe("succeeded");
  });
  it("never takes a stale done as positive evidence, but keeps the failed command", async () => {
    const { send, steer, calls } = project(
      quick,
      async () => {
        steer("继续处理");
        return JSON.stringify({
          ...done,
          answer: "stale completion",
          checks: [{ command: "npm test", status: "failed", detail: "unexpected data" }],
        });
      },
      plan,
      edit,
    );
    const run = await send("修改名称");
    expect(calls[2]?.prompt).toContain("unexpected data");
    expect(calls[2]?.prompt).not.toContain("stale completion");
    expect(calls).toHaveLength(3);
    expect(run.status).toBe("failed");
  });
});
describe("durable corrections and command approval races", () => {
  it("keeps accepted corrections across another connection's cancellation before the next host poll", async () => {
    const correction = "保留第一行，禁止更改名称";
    let savedAtAcceptance: unknown;
    const { store, send, steer, calls } = project(
      quick,
      async (_request, emit) => {
        const current = steer(correction);
        const observer = new Store(store.directory);
        try {
          savedAtAcceptance = observer.get(current.runId).orchestration?.history;
          emit({ type: "usage", usage: { total: 12 } });
          observer.requestCancel(current.runId);
        } finally {
          observer.close();
        }
        return JSON.stringify(done);
      },
      { kind: "answer", answer: "已记录。" },
    );
    const run = await send("修改名称");
    expect(run.status).toBe("cancelled");
    expect(savedAtAcceptance).toMatchObject([{ reason: "steer", steer: correction }]);
    expect(run.orchestration?.history).toMatchObject([{ reason: "steer", steer: correction }]);
    expect(store.get(run.id).orchestration?.history).toEqual(run.orchestration?.history);
    await send("解释当前状态", run.id);
    expect(calls).toHaveLength(3);
    expect(calls.at(-1)?.prompt).toContain(correction);
  });
  it.each(["steer", "cancel"])("revokes a delayed approval synchronously on %s", async (action) => {
    let granted: boolean | undefined;
    const { send, steer, cancel, calls, adapters } = project(
      quick,
      async (request, _emit, signal) => {
        granted = await request.confirmCommand!({ command: "npm test", cwd: request.cwd }, signal);
        return JSON.stringify(done);
      },
      { kind: "answer", answer: "已停止" },
    );
    adapters.opencode.spec.capabilities.commandApproval = true;
    const run = await send("修改名称", undefined, false, async () => {
      if (action === "steer") steer("停止修改，只解释当前状态");
      else cancel();
      return true;
    });
    expect(granted).toBe(false);
    if (action === "steer") expect(run.answer).toBe("已停止");
    else expect(run.status).toBe("cancelled");
    expect(calls).toHaveLength(action === "steer" ? 3 : 2);
  });
  it("does not even present a new approval after a correction was accepted", async () => {
    let shown = false;
    const { send, steer, adapters } = project(
      quick,
      async (request, _emit, signal) => {
        steer("停止修改，只解释当前状态");
        await request.confirmCommand!({ command: "npm test", cwd: request.cwd }, signal);
        return JSON.stringify(done);
      },
      { kind: "answer", answer: "已停止" },
    );
    adapters.opencode.spec.capabilities.commandApproval = true;
    const run = await send("修改名称", undefined, false, async () => {
      shown = true;
      return true;
    });
    expect(shown).toBe(false);
    expect(run.answer).toBe("已停止");
  });
});
describe("provider limits on a managed turn", () => {
  it("never turns role preferences into a second provider when the fallback list is empty", async () => {
    const f = project({ kind: "answer", answer: "wrong planner" });
    const run = await f.send("解释 name.txt", undefined, false, undefined, "opencode");
    expect(f.calls).toHaveLength(0);
    expect(run.status).toBe("failed");
  });
  it("does not replace a pinned planner with the writer role just to get a shell", async () => {
    const f = project(plan, edit);
    f.adapters.codex.spec.capabilities.shell = false;
    const run = await f.send("重构名称", undefined, false, undefined, "codex");
    expect(f.calls.map((c) => c.agent)).toEqual(["codex"]);
    expect(run.status).toBe("failed");
  });
  it.each([true, false])(
    "checks a selected or configured fallback planner's quota before sharing the message (%s)",
    async (direct) => {
      const f = project({ kind: "answer", answer: "wrong planner" });
      if (!direct) f.config.fallback = ["codex"];
      let probes = 0;
      f.adapters.codex.probe = async () => {
        probes++;
        return {
          version: "fixture",
          authenticated: true,
          models: [],
          quota: { status: "ok", windows: [{ name: "main", usedPercent: 100 }] },
        };
      };
      const run = await f.send(
        "解释 name.txt",
        undefined,
        false,
        undefined,
        direct ? "codex" : "opencode",
      );
      expect(probes).toBe(1);
      expect(f.calls).toHaveLength(0);
      expect(run.status).toBe("failed");
      expect(run.message).toContain("额度");
    },
  );
  it("marks a permitted capability replacement as an automatic handoff", async () => {
    const f = project({ kind: "answer", answer: "名称" });
    f.config.fallback = ["codex"];
    const run = await f.send("解释 name.txt", undefined, false, undefined, "opencode");
    expect(f.calls.map((c) => c.agent)).toEqual(["codex"]);
    expect(run.routing).toMatchObject({
      automatic: true,
      fallbackFrom: "opencode",
      remainingPercent: 75,
    });
    expect(run.fallbackUsed).toBe(true);
  });
});
describe("actions and reported outcomes", () => {
  it.each([
    "重构名称并运行测试",
    "请帮我重构自动规划模块",
    "请更新审查页面",
    "请把 name.txt 改成新名称",
    "麻烦将名称替换为新值",
    "按刚才的方案修复报错",
    "Add a unit test for the plan parser",
    "Implement foo and test it",
  ])("does not infer an edit from its routing topic · %s", async (text) => {
    const f = project(plan, done);
    const run = await f.send(text);
    expect(run.status).toBe("unverified");
    expect(run.message).toContain("未检测到");
    expect(run.answer).toContain(done.answer);
  });
  it("retains a write expectation when a user adds a check during execution", async () => {
    const { send, steer, calls } = project(
      quick,
      async () => {
        steer("另外运行测试");
        throw new AgentFailure("interrupted", "stopped");
      },
      plan,
      done,
    );
    const run = await send("请修改名称");
    expect(run.status).toBe("unverified");
    expect(calls).toHaveLength(4);
  });
  it("keeps a planning-only suggestion distinct from requested work", async () => {
    const f = project({ kind: "answer", answer: "建议改为大写。" });
    const run = await f.send("请重构 name.txt");
    expect(run.status).toBe("unverified");
    expect(run.answer).toBe("建议改为大写。");
    expect(f.calls).toHaveLength(1);
  });
  it("does not attest to a user-requested test without a check receipt or repeat it", async () => {
    const f = project(quick, { kind: "done", answer: "测试通过" });
    const run = await f.send("运行 npm test");
    expect(run.status).toBe("unverified");
    expect(run.verification).toBe("unverified");
    expect(run.message).toContain("命令");
    expect(f.calls).toHaveLength(2);
  });
  it.each(["What does npm test do?", "Explain how to refactor name.txt", "解释一下如何修复名称"])(
    "still answers pure questions about edits and commands · %s",
    async (text) => {
      const f = project({ kind: "answer", answer: "说明" });
      expect((await f.send(text)).status).toBe("succeeded");
      expect(f.calls).toHaveLength(1);
    },
  );
});
describe("local constraints on ambiguous messages", () => {
  it.each([
    "请你只解释，不执行任何命令",
    "麻烦你不要动任何文件，给我讲讲这段代码",
    "先看看代码，暂时不要改",
    "只解释 name.txt，不要写文件",
    "暂时停止",
    "Please don't change anything, just explain it.",
    "怎么修复这个错误？",
    "这个类是做什么的？",
    "a.txt 这个文件为什么每次会重写？",
    "给我一个重构方案",
    "先写一份实施计划",
    "分析原因，不要做任何修改",
    "先看看，不用写代码",
    "暂不落地，梳理一下现状",
    "Write a plan for the fix",
    "Please propose a fix without changing any files",
    "Do not implement yet. Just outline the change.",
    "Keep explaining",
    "Continue explaining the previous change",
    "继续解释刚才的方案",
    "请你只说说，别动手",
  ])("vetoes writer activation for %s", async (text) => {
    const f = project(plan, edit);
    const run = await f.send(text);
    expect(f.calls).toHaveLength(1);
    expect(run.status).toBe("failed");
    expect(readFileSync(f.file, "utf8")).toBe("before");
  });
  it.each([
    "先别提交，只修复登录问题",
    "不要改 API，只给这个函数加测试",
    "取消弹窗的默认动画",
    "直接修改名称，不用等我确认",
    "不要等我确认，直接修复问题",
    "No need to wait for my approval. Update name.txt.",
    "Stop rendering the loading spinner when ready",
    "先只读分析，再修复报错并跑测试",
    "先解释问题，然后实现修改",
    "Explain the behavior and then update name.txt.",
    "能不能把 name.txt 改成新名称？",
    "可以帮我把名称更新一下吗？",
    "先给一个计划，再按计划修复报错",
    "Write a plan and implement it",
    "Write a plan to docs/plan.md",
    "Update the planning module without changing the public API",
  ])("keeps scoped constraints without overriding a requested action · %s", async (text) => {
    const f = project(plan, edit);
    const run = await f.send(text);
    expect(f.calls).toHaveLength(2);
    expect(run.status).toBe("succeeded");
  });
  it.each([
    "这个类是做什么的？",
    "a.txt 这个文件为什么每次会重写？",
    "Could you explain why the worker didn't start?",
  ])(
    "accepts a plain explanation but never prose posing as a structured action · %s",
    async (text) => {
      const f = project("它负责存储名称。");
      const run = await f.send(text);
      expect(run.status).toBe("succeeded");
      expect(run.answer).toContain("存储");
      expect(f.calls).toHaveLength(1);
    },
  );
});
describe("pending review obligations", () => {
  const pending = { ...plan, checks: ["pnpm test", "pnpm lint"] };
  const checkResults = pending.checks.map((command) => ({
    command,
    status: "passed",
    detail: "No errors",
  }));
  const verified: AgentAdapter["run"] = async ({ cwd }) => {
    writeFileSync(join(cwd, "name.txt"), "fixed");
    return JSON.stringify({ ...done, checks: checkResults });
  };
  it.each(["checkpoint", "mismatch", "blocked"])(
    "keeps planned checks after %s even with a replacement plan",
    async (kind) => {
      const f = project(pending, { kind, progress: "完成第一步，检查未执行" }, plan, edit);
      const run = await f.send("重构名称并运行测试");
      expect(f.calls[2]?.prompt).toContain("requiredChecks");
      expect(f.calls).toHaveLength(3);
      expect(run.status).toBe("failed");
      expect(run.verification).not.toBe("failed");
    },
  );
  it.each(["继续", "可以，按方案继续"])(
    "restores the plan, check failures and implementation intent after a real question · %s",
    async (confirmation) => {
      const f = project(
        pending,
        { kind: "verification", progress: "缺少模拟数据，测试失败" },
        { kind: "ask", question: "可以新增测试数据吗？" },
        pending,
        verified,
      );
      const first = await f.send("重构名称并运行测试");
      expect(first.status).toBe("unverified");
      expect(first.verification).toBe("failed");
      const result = await f.send(confirmation, first.id);
      expect(result.status).toBe("succeeded");
      expect(f.calls.map((c) => c.role)).toEqual([
        "plan",
        "implement",
        "plan",
        "plan",
        "implement",
      ]);
      for (const call of f.calls.slice(3)) {
        expect(call.prompt).toContain("pnpm lint");
        expect(call.prompt).toContain("缺少模拟数据");
        expect(call.prompt).toContain("可以新增测试数据吗");
      }
    },
  );
  it("rejects a rewrite that erases outstanding commands after an ask", async () => {
    const f = project(
      pending,
      { kind: "blocked", progress: "缺少模拟数据" },
      { kind: "ask", question: "可以新增测试数据吗？" },
      plan,
      edit,
    );
    const first = await f.send("重构名称并运行测试");
    const second = await f.send("可以，按方案继续", first.id);
    expect(f.calls).toHaveLength(4);
    expect(second.status).toBe("failed");
    expect(second.message).toContain("验证");
  });
  it("does not attach an old check requirement to a new task or grant a silent writer on a discussion", async () => {
    const f = project(
      pending,
      { kind: "verification", progress: "测试失败" },
      { kind: "ask", question: "可以新增测试数据吗？" },
      quick,
      edit,
    );
    const first = await f.send("重构名称并运行测试");
    const next = await f.send("修改项目名称", first.id);
    expect(next.status).toBe("succeeded");
    expect(f.calls[3]?.prompt).not.toContain("requiredChecks");
    const other = project({ kind: "answer", answer: "只读建议" }, quick, edit);
    const discussion = await other.send("重构名称", undefined, true);
    expect((await other.send("继续", discussion.id)).status).toBe("failed");
    expect(other.calls).toHaveLength(2);
  });
});
describe("submission and checkout identity", () => {
  function switchCheckout(root: string) {
    execFileSync("git", ["switch", "-qc", "during-quota"], { cwd: root, stdio: "pipe" });
  }
  it("does not submit the writer after a branch change during a quota probe", async () => {
    const f = project(quick, edit);
    const probe = f.adapters.opencode.probe;
    f.adapters.opencode.probe = async (...args) => {
      switchCheckout(f.root);
      return probe(...args);
    };
    const run = await f.send("修改名称");
    expect(run.status).toBe("failed");
    expect(run.message).toContain("分支");
    expect(f.calls.map((x) => x.role)).toEqual(["plan"]);
    expect(readFileSync(f.file, "utf8")).toBe("before");
  });
  it("rechecks a native submission after opening an inline session", async () => {
    let submitted = false;
    const f = project(quick, async (request) => {
      request.checkQuota?.({ status: "ok", windows: [{ name: "fixture", usedPercent: 30 }] });
      switchCheckout(f.root);
      await request.beforeSubmit?.();
      submitted = true;
      return JSON.stringify(done);
    });
    f.adapters.opencode = { ...f.adapters.opencode, inlineQuota: true };
    const run = await f.send("修改名称");
    expect(submitted).toBe(false);
    expect(run.message).toContain("分支");
    expect(f.store.attempts(run.id).at(-1)?.beforeTurn).toBe(true);
  });
  it("denies a stale command after switching branches in its approval window", async () => {
    let granted: boolean | undefined;
    const f = project(quick, async (req, _emit, signal) => {
      granted = await req.confirmCommand!({ command: "node --test", cwd: req.cwd }, signal);
      return JSON.stringify(done);
    });
    f.adapters.opencode.spec.capabilities.commandApproval = true;
    const run = await f.send("修改名称", undefined, false, async () => {
      switchCheckout(f.root);
      return true;
    });
    expect(granted).toBe(false);
    expect(run.status).toBe("failed");
  });
  it("keeps a receipt of a changed HEAD rather than encouraging replay of an already committed change", async () => {
    const f = project(quick, async () => {
      writeFileSync(f.file, "committed");
      const git = (...args: string[]) => execFileSync("git", args, { cwd: f.root, stdio: "pipe" });
      git("add", "name.txt");
      git(
        "-c",
        "user.name=test",
        "-c",
        "user.email=fixture@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-qm",
        "rename",
      );
      return JSON.stringify({
        ...done,
        answer: "已提交名称修改。",
        checks: [{ command: "git commit", status: "passed", detail: "rename" }],
      });
    });
    const run = await f.send("修改名称并创建提交");
    expect(run.status).toBe("unverified");
    expect(run.message).toContain("HEAD");
    expect(run.message).toContain("不要重复");
    expect(run.answer).toContain("已提交名称修改");
    expect(f.calls).toHaveLength(2);
  });
});

describe("clarifying an interrupted implementation", () => {
  const request = "重构名称存储并运行 pnpm test";
  const initial = { ...plan, checks: ["pnpm test"] };
  const failure = { kind: "verification", progress: "pnpm test 失败，缺少模拟数据" };
  const ask = { kind: "ask", question: "可以新增模拟数据吗？" };
  it("keeps questions read-only across several interruptions before an explicit resumption", async () => {
    const f = project(
      initial,
      failure,
      ask,
      { kind: "answer", answer: "原因一。" },
      { kind: "answer", answer: "原因二。" },
      plan,
      edit,
    );
    const result = await f.send(request + "，不要委派");
    const why = await f.send("为什么需要模拟数据？", result.id);
    const more = await f.send("继续", why.id);
    expect(more.status).toBe("succeeded");
    expect(f.calls.slice(-2).every((c) => c.readOnlyPlanning)).toBe(true);
    const final = await f.send("按上次的方案继续原任务", more.id);
    expect(final.status).toBe("failed");
    expect(f.calls.at(-1)?.prompt).toContain('"requiredChecks":["pnpm test"]');
    expect(f.calls.every((c) => c.agent === "codex")).toBe(true);
  });
  it.each([
    ["可以，新增模拟数据后继续原任务", false],
    ["可以，继续原任务", true],
  ] as const)(
    "preserves the failing command when the user clarifies %s",
    async (reply, discussFirst) => {
      const f = project(
        initial,
        failure,
        ask,
        ...(discussFirst ? [{ kind: "answer", answer: "用例依赖这份数据。" }] : []),
        plan,
        edit,
      );
      let previous = await f.send(request);
      expect(previous.verification).toBe("failed");
      expect(previous.orchestration?.pending?.awaitingInput).toBe(true);
      if (discussFirst) {
        previous = await f.send("为什么需要模拟数据？", previous.id);
        expect(previous.status).toBe("succeeded");
        expect(f.calls.at(-1)?.readOnlyPlanning).toBe(true);
      }
      const nextCall = f.calls.length;
      const result = await f.send(reply, previous.id);
      expect(result.status).not.toBe("succeeded");
      expect(f.calls[nextCall]?.prompt).toContain('"requiredChecks":["pnpm test"]');
      expect(f.calls.slice(nextCall).map((call) => call.role)).toEqual(["plan"]);
    },
  );
});

describe("pausing active work for clarification", () => {
  it.each([
    "先别改了，等我确认",
    "先不要执行，等我确认后再继续",
    "Stop working. Wait for my confirmation.",
  ])("cannot restart the writer after the user steers %s", async (correction) => {
    const f = project(
      quick,
      async () => {
        f.steer(correction);
        throw new AgentFailure("interrupted", "stopped");
      },
      plan,
      edit,
    );
    const result = await f.send("请修改名称");
    expect(result.orchestration?.history[0]?.steer).toBe(correction);
    expect(f.calls.map((call) => call.role)).toEqual(["plan", "implement", "plan"]);
    expect(readFileSync(f.file, "utf8")).toBe("before");
  });
});

describe("evidence for commands requested by the user", () => {
  it("keeps an unreported command through a clarification and never executes its text", async () => {
    const f = project(quick, done, plan, edit);
    const first = await f.send("执行 `pnpm test --filter ui`");
    expect(first.status).toBe("unverified");
    expect(first.verification).toBe("unverified");
    expect(first.orchestration?.pending?.checks).toEqual(["pnpm test --filter ui"]);
    expect(first.message).toContain("pnpm test --filter ui");
    const second = await f.send("继续", first.id);
    expect(f.calls.at(-1)?.prompt).toContain('"requiredChecks":["pnpm test --filter ui"]');
    expect(second.status).toBe("failed");
    expect(f.calls).toHaveLength(3);
  });

  it("ignores a command the user said not to run", async () => {
    const f = project(quick, edit);
    const result = await f.send("修改 name.txt，不要运行 `npm test`");
    expect(result.status).toBe("succeeded");
    expect(f.calls).toHaveLength(2);
  });
  it("still accepts the exact command reported as passed by the executor", async () => {
    const f = project(
      { ...plan, checks: ["pnpm test"] },
      {
        ...done,
        checks: [{ command: "pnpm test", status: "passed", detail: "12 tests passed" }],
      },
    );
    const result = await f.send("运行 `pnpm test`");
    expect(result.status).toBe("succeeded");
    expect(result.verification).toBe("agent");
  });
  it.each([
    ["请运行 pnpm test", quick, done],
    ["Please run `node --test src/one.test.mjs`", quick, done],
    ["运行 `pnpm test`", { ...quick, summary: "运行 pnpm test 并汇报。" }, done],
    ["重构名称并运行 `pnpm test`", plan, edit],
  ] as const)("rejects an unrelated passing check for %s", async (request, proposal, reply) => {
    const f = project(proposal, reply);
    const result = await f.send(request);
    expect(result.status).not.toBe("succeeded");
    expect(f.calls.filter((call) => call.role === "implement").length).toBeLessThanOrEqual(1);
  });
});

it("keeps a no-delegation constraint while resuming the same requested change", async () => {
  const direct = project(quick, edit);
  const request = "请修改名称，不要委派";
  expect((await direct.send(request)).status).toBe("succeeded");
  expect(direct.calls.map((call) => call.agent)).toEqual(["codex", "codex"]);
  const f = project({ kind: "ask", question: "名称可以改为 after 吗？" }, quick, edit);
  const first = await f.send(request);
  expect(first.orchestration?.pending?.awaitingInput).toBe(true);
  const next = await f.send("可以，继续", first.id);
  expect(next.status).toBe("succeeded");
  expect(f.calls.map((call) => [call.role, call.agent])).toEqual([
    ["plan", "codex"],
    ["plan", "codex"],
    ["implement", "codex"],
  ]);
});

it.each(["先给我实施计划，等我确认后再执行", "先解释改动，得到我的批准后再改"])(
  "a later conditional action cannot authorize a writer now · %s",
  async (text) => {
    const f = project(plan, edit);
    await f.send(text);
    expect(f.calls.map((call) => call.role)).toEqual(["plan"]);
    expect(readFileSync(f.file, "utf8")).toBe("before");
  },
);
