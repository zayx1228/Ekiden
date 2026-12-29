import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  AgentFailure,
  type AgentAdapter,
  type AgentId,
  type PrimaryChoice,
  type Quota,
  type RunRequest,
} from "../src/adapters/types.js";
import { agentTurn } from "../src/agent.js";
import { createNativeTurn } from "./helpers/native-turn.js";
import { configSchema, type AppConfig } from "../src/config.js";
import { DesktopController } from "../src/desktop/controller.js";
import { ProcessStopped } from "../src/process.js";
import { formatRunDetail } from "../src/report.js";
import { classify, planRoute, type TurnHints } from "../src/routing.js";
import { specFor } from "./helpers/agents.js";
import { Store, type Run } from "../src/store.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

const ok = (percent = 30): Quota => ({
  status: "ok",
  windows: [{ name: "weekly", usedPercent: percent }],
});

function fixture(orchestrated = false) {
  const base = realpathSync.native(tmpdir());
  const dir = mkdtempSync(join(base, "orch-routing-"));
  const cwd = join(dir, "repo");
  const location = { cwd, root: cwd };
  mkdirSync(cwd);
  if (orchestrated) execFileSync("git", ["init", "-q"], { cwd });
  const state = join(dir, "state");
  let store = new Store(state);
  cleanups.push(() => {
    store.close();
    if (dirname(dir) === base && basename(dir).startsWith("orch-routing-"))
      rmSync(dir, { recursive: true, force: true });
  });
  const probes: AgentId[] = [];
  const calls: (RunRequest & { agent: AgentId })[] = [];
  const quotas: Record<AgentId, Quota> = { codex: ok(), opencode: ok(), zcode: ok() };
  const failures: Partial<Record<AgentId, AgentFailure>> = {};
  const adapter = (agent: AgentId): AgentAdapter => ({
    spec: specFor(agent),
    probe: async () => {
      probes.push(agent);
      return {
        authenticated: true,
        version: "fixture",
        models: ["opencode-go/deepseek-v4.1-flash"],
        quota: quotas[agent]!,
      };
    },
    run: async (request, emit) => {
      calls.push({ ...request, agent });
      const failure = failures[agent];
      if (failure) {
        delete failures[agent];
        throw failure;
      }
      emit({ type: "session", id: request.sessionId ?? "native-" + agent + "-" + calls.length });
      emit({ type: "usage", usage: { total: 25 } });
      if (orchestrated && !request.readOnlyPlanning)
        writeFileSync(join(request.cwd, "result.txt"), agent + calls.length);
      if (orchestrated)
        return JSON.stringify(
          request.readOnlyPlanning
            ? request.prompt.includes("只读审查")
              ? { kind: "answer", answer: "Read only." }
              : { kind: "quick", summary: "Update the project" }
            : { kind: "done", answer: "Saved" },
        );
      return agent + " response " + calls.length;
    },
  });
  const adapters = {
    codex: adapter("codex"),
    opencode: adapter("opencode"),
    zcode: adapter("zcode"),
  };
  const config = configSchema.parse({});
  async function turn(
    request: string,
    parent?: Pick<Run, "id">,
    selected?: PrimaryChoice,
    hints?: TurnHints,
    settings: AppConfig = config,
  ) {
    const run = createNativeTurn(
      adapters,
      store,
      location,
      request,
      settings,
      selected,
      parent?.id,
      undefined,
      hints,
    );
    return agentTurn(run, store, adapters, () => {}, AbortSignal.timeout(15000));
  }
  return {
    get store() {
      return store;
    },
    calls,
    probes,
    quotas,
    failures,
    adapter,
    adapters,
    turn,
    config,
    cwd,
    restart() {
      store.close();
      store = new Store(state);
    },
  };
}

describe("local account routing", () => {
  const id = "codex-local-1234567890abcdef";
  function setup() {
    const f = fixture();
    const account = f.adapter(id);
    Object.assign(f.adapters, {
      [id]: {
        ...account,
        spec: { ...f.adapters.codex.spec, settingsFrom: "codex", billing: { pool: id } },
      },
    });
    f.config.localAccounts = {
      codex: {
        automatic: true,
        order: [
          { id, label: "Work" },
          { id: "codex", label: "Personal" },
        ],
      },
    };
    f.config.models.codex = "gpt-6.3-astra";
    f.config.fallback = ["zcode"];
    f.quotas[id] = ok();
    return f;
  }

  it("keeps a manually named local account even when a task suggests another provider", async () => {
    const f = setup();
    const { spec } = (f.adapters as Record<string, AgentAdapter>)[id]!;
    spec.capabilities = { ...spec.capabilities, shell: false };
    f.config.fallback = ["codex"];
    const run = await f.turn("运行测试", undefined, id);
    expect(run.activeAgent).toBe(id);
    expect(f.calls.map((call) => call.agent)).toEqual([id]);
  });

  it("hands off before a turn and returns to the preferred account with its own session", async () => {
    const f = setup();
    const one = await f.turn("hello there", undefined, "codex");
    expect(one.activeAgent).toBe(id);
    expect(f.calls[0]?.model).toBe("gpt-6.3-astra");
    f.quotas[id] = ok(100);
    const two = await f.turn("continue", one);
    expect(two.activeAgent).toBe("codex");
    expect(f.calls[1]?.sessionId).toBeUndefined();
    expect(f.calls[1]?.prompt).toContain("hello");
    f.restart();
    f.quotas[id] = ok(5);
    const three = await f.turn("continue", two, "auto");
    expect(three.activeAgent).toBe(id);
    expect(f.calls[2]?.sessionId).toBe(one.sessions.agent?.[id]);
    expect(f.calls[2]?.prompt).toContain("codex response 2");
    expect(f.probes).toEqual([id, id, "codex", id]);
  });

  it("isolates both sides of a fork across account failover and recovery", async () => {
    const f = setup();
    const one = await f.turn("keep only this goal", undefined, "codex");
    f.store.rememberProject(one.root, f.cwd);
    await f.turn("never forward this later request", one, "codex");
    const fork = f.store.forkChat(one.root, one.id, one.id);
    f.quotas[id] = ok(100);
    const branch = await f.turn("different direction", { id: fork }, "codex");
    expect(branch.activeAgent).toBe("codex");
    expect(f.calls.at(-1)?.sessionId).toBeUndefined();
    expect(f.calls.at(-1)?.prompt).toContain("keep only this goal");
    f.quotas[id] = ok(1);
    const returned = await f.turn("continue", branch, "codex");
    expect(returned.activeAgent).toBe(id);
    expect(f.calls.at(-1)?.sessionId).toBeUndefined();
    expect(f.calls.at(-1)?.prompt).toContain("different direction");
    expect(f.calls.at(-1)?.prompt).not.toMatch(/later request|response 2/);
  });

  it("tries all enabled accounts before another provider, including a pre-turn 429", async () => {
    const f = setup();
    f.failures[id] = new AgentFailure("rate_limit", "429", true, true);
    f.quotas.codex = ok(100);
    const run = await f.turn("hello", undefined, "codex");
    expect(run.activeAgent).toBe("zcode");
    expect(f.probes).toEqual([id, "codex", "zcode"]);
  });

  it.each(["auth", "transport", "permission"] as const)(
    "does not rotate accounts on %s",
    async (kind) => {
      const f = setup();
      f.failures[id] = new AgentFailure(kind, "not quota", true, true);
      await f.turn("hello", undefined, "codex");
      expect(f.probes).not.toContain("codex");
    },
  );

  it("never replays an uncertain or already submitted chat turn", async () => {
    for (const stopped of [false, true]) {
      const f = setup();
      f.failures[id] = new AgentFailure("quota", "stopped after submission", stopped, false);
      const run = await f.turn("hello", undefined, "codex");
      expect(run.status).toBe(stopped ? "failed" : "blocked");
      expect(f.calls.map((call) => call.agent)).toEqual([id]);
    }
  });

  it("respects a disabled account relay even on follow-up", async () => {
    const f = setup();
    const first = await f.turn("hello", undefined, "codex");
    f.config.localAccounts!.codex!.automatic = false;
    f.failures[id] = new AgentFailure("quota", "exhausted", true, true);
    const result = await f.turn("hello", first);
    expect(result.activeAgent).toBe("zcode");
    expect(f.calls.map((call) => call.agent)).toEqual([id, id, "zcode"]);
  });
});

describe("automatic chat routing", { timeout: 20_000 }, () => {
  it("does not preflight greetings, and keeps a useful session on ambiguous follow-ups", async () => {
    const f = fixture();
    const hello = await f.turn("你好！");
    expect(f.probes).toEqual([]);
    expect(hello.activeAgent).toBe("codex");
    expect(classify("你好啊").difficulty).toBe("simple");
    expect(f.calls).toHaveLength(1);
    const edit = await f.turn("更新 README 里的命令", hello);
    const follow = await f.turn("继续", edit);
    expect(f.calls.map((x) => x.agent)).toEqual(["codex", "opencode", "opencode"]);
    expect(f.probes).toEqual(["opencode", "opencode"]);
    expect(f.calls.at(-1)).toMatchObject({ prompt: "继续", sessionId: "native-opencode-2" });
    expect(follow.transfer).toMatchObject({ mode: "resume", bytes: 0 });
  });

  it("uses role, route and difficulty overrides, and respects the shell boundary", async () => {
    const f = fixture();
    f.config.roles.review = "zcode";
    f.config.routes.documentation = "zcode";
    expect((await f.turn("Review the latest edits")).activeAgent).toBe("zcode");
    expect((await f.turn("please update README.md")).activeAgent).toBe("zcode");
    expect((await f.turn("帮我实现缓存")).activeAgent).toBe("opencode");
    expect(
      (await f.turn("帮我实现缓存", undefined, undefined, { difficulty: "complex" })).activeAgent,
    ).toBe("codex");
    expect(
      (await f.turn("处理一下", undefined, undefined, { taskType: "review" })).activeAgent,
    ).toBe("zcode");
    expect((await f.turn("补充这段代码的单元测试")).activeAgent).toBe("opencode");
    expect((await f.turn("运行测试并说明结果")).activeAgent).toBe("codex");
    f.quotas.codex = { status: "exhausted", windows: [] };
    const blocked = await f.turn("run the test suite");
    expect(blocked.status).toBe("failed");
    expect(blocked.transfer).toBeUndefined();
    expect(blocked.message).toContain("耗尽");
    expect(f.calls).toHaveLength(7);
    expect(classify("排查并发竞态")).toEqual({ taskType: "debugging", difficulty: "complex" });
  });

  it("recognizes terminal work in a README follow-up without overriding a manual choice", async () => {
    const f = fixture();
    const hello = await f.turn("你好");
    const request = "在仓库根目录创建 README.md 并完成初始提交";
    expect((await f.turn(request, hello)).activeAgent).toBe("codex");
    expect((await f.turn("创建 README.md 后 git add README.md")).activeAgent).toBe("codex");
    expect((await f.turn("把 README 补齐并提交")).activeAgent).toBe("codex");
    expect((await f.turn("更新 README，然后执行 pwd")).activeAgent).toBe("codex");
    expect((await f.turn("Update README and run `make verify`")).activeAgent).toBe("codex");
    expect((await f.turn(request, undefined, "opencode")).activeAgent).toBe("opencode");
  });

  it("keeps routine edits and approved terminal work with the implementer", async () => {
    const f = fixture();
    const previous = await f.turn("你好");
    const next = createNativeTurn(
      f.adapters,
      f.store,
      { cwd: f.cwd, root: f.cwd },
      "继续",
      f.config,
      "auto",
      previous.id,
    );
    for (const request of [
      "帮我做一个登录页",
      "写个登录页",
      "不要委派，帮我做个登录页",
      "把权限不足的文案改短一点",
      "更新 Codex 和 OpenCode 的文档",
      "运行测试",
      "git status",
      "执行 pwd",
      "建立 README.md 并完成初始提交",
    ]) {
      const run = { ...next, request, options: { ...next.options, ...classify(request) } };
      const route = planRoute(f.adapters, run, previous, true);
      expect(route.candidates, request).toEqual(["opencode", "codex"]);
      expect(route.coordinate, request).toBe(false);
    }
  });

  it("prefers a capable lead for complex development and explicit collaboration only", async () => {
    const f = fixture();
    f.config.coordinator = "opencode";
    f.config.roles.plan = f.config.roles.review = "zcode";
    const base = await f.turn("你好");
    const route = (request: string, overrides: Partial<Run["options"]> = {}) =>
      planRoute(f.adapters, {
        ...base,
        request,
        options: { ...base.options, ...classify(request), ...overrides },
      });
    const task = "跨模块重构并运行测试";
    for (const request of [
      task,
      "请委派 OpenCode 实现登录页，你负责审查",
      "请先规划，再实现登录页，最后审查改动",
    ]) {
      const plan = route(request);
      expect(plan.coordinate).toBe(true);
      expect(plan.candidates[0]).toBe("codex");
      expect(plan.teamRole).toBe("plan");
    }
    for (const request of ["规划跨模块重构", "审查跨模块重构", "只读分析并发问题"]) {
      const plan = route(request);
      expect(plan.coordinate).toBe(false);
      expect(plan.candidates[0]).toBe("zcode");
    }
    expect(route(task, { collaboration: "solo" })).toMatchObject({
      coordinate: false,
      candidates: ["codex"],
    });
    expect(route(task, { agent: "opencode" }).candidates[0]).toBe("opencode");
    const handoff = {
      from: base.id,
      recipient: "opencode",
      body: task,
      readOnly: false,
      mounts: [],
    };
    expect(route(task, { agent: "opencode", handoff })).toMatchObject({
      coordinate: false,
      candidates: ["opencode"],
    });
    base.options.config.routes.refactoring = "zcode";
    expect(route("跨模块重构").candidates[0]).toBe("zcode");
  });

  it("requires an approval channel for conditional shells, including team and fallback choices", async () => {
    const f = fixture();
    f.config.coordinator = "opencode";
    f.config.fallback = ["zcode", "opencode", "codex"];
    const run = createNativeTurn(
      f.adapters,
      f.store,
      { cwd: f.cwd, root: f.cwd },
      "git status",
      f.config,
    );
    const candidates = (approve = false) =>
      planRoute(f.adapters, run, undefined, approve).candidates;
    expect(candidates()).toEqual(["codex"]);
    expect(candidates(true)).toEqual(["opencode", "codex"]);
    run.request = "请只读执行 git status";
    expect(candidates(true)).toEqual(["codex"]);
    run.request = "执行 git status";
    const member = { agent: "opencode", model: "", fallbacks: ["zcode"] };
    run.options.team = {
      id: run.id,
      name: "test",
      revision: 1,
      members: { plan: { ...member, agent: "codex" }, implement: member, review: member },
    };
    expect(
      planRoute(f.adapters, {
        ...run,
        request: "跨模块重构",
        options: { ...run.options, ...classify("跨模块重构") },
      }),
    ).toMatchObject({ coordinate: true, teamRole: "plan", candidates: ["codex", "zcode"] });
    expect(candidates()).toEqual([]);
    expect(candidates(true)).toEqual(["opencode"]);
    member.fallbacks.push("codex");
    expect(candidates()).toEqual(["codex"]);
    member.fallbacks.pop();
    const failed = await agentTurn(run, f.store, f.adapters, () => {}, AbortSignal.timeout(5000));
    expect(failed.message).toContain("本轮没有能执行终端命令的 Agent");
    expect(f.calls).toHaveLength(0);
  });

  it("distinguishes a read-only feature from an instruction and ignores negated shell actions", async () => {
    const f = fixture();
    f.config.roles.review = "zcode";
    await f.turn("新增只读预览功能，不要运行测试");
    await f.turn("Implement a read-only file viewer. Don't run npm test.");
    await f.turn("请只读审查这次改动，不用跑单元测试");
    await f.turn("Read-only review. Do not run tests.");
    await f.turn("请只读审查 README 中的 git add 示例");
    await f.turn("创建 README.md，不要做一次初始提交");
    await f.turn("修改 README.md，请勿 `git add README.md`");
    await f.turn("请用 node --test 验收");
    expect(f.calls.map(({ agent, role }) => [agent, role])).toEqual([
      ["opencode", "implement"],
      ["opencode", "implement"],
      ["zcode", "review"],
      ["zcode", "review"],
      ["zcode", "review"],
      ["opencode", "implement"],
      ["opencode", "implement"],
      ["codex", "implement"],
    ]);
    expect(f.calls[0]?.prompt).toContain("不要运行测试");
    expect(classify("更新 README，不要运行测试").taskType).toBe("documentation");
  });

  it("does not retry another Go worker after a shared limit is reported during execution", async () => {
    const f = fixture();
    f.failures.opencode = new AgentFailure("rate_limit", "rate limited");
    const results: boolean[] = [];
    f.adapters.codex.run = async (req, emit) => {
      emit({ type: "session", id: "primary" });
      const agent = req.sessionId ? "zcode" : "opencode";
      const result = await req.tools![0]!.invoke({ agent, role: "review", task: "inspect" });
      results.push(result.success);
      return "handled locally";
    };
    const result = await f.turn("请委派审查");
    expect(result.status).toBe("succeeded");
    expect(results).toEqual([true, false]);
    expect(f.probes).toEqual(["codex", "opencode", "codex"]);
    expect(f.calls.map((call) => call.agent)).toEqual(["opencode"]);
  });

  it("honors cancellation during a worker probe before starting a delegated turn", async () => {
    const f = fixture();
    const probe = f.adapters.opencode.probe;
    f.adapters.opencode.probe = async (cwd, signal) => {
      f.store.requestCancel(f.store.list()[0]!.id);
      return probe(cwd, signal);
    };
    f.adapters.codex.run = async (req) => {
      await req.tools![0]!.invoke({ agent: "opencode", role: "implement", task: "edit" });
      return "parent completed";
    };
    const result = await f.turn("请委派任务");
    expect(result.status).toBe("cancelled");
    expect(f.calls).toHaveLength(0);
    expect(f.store.attempts(result.id).map((attempt) => attempt.agent)).toEqual(["codex"]);
  });

  it.each([new ProcessStopped(false), new AgentFailure("unavailable", "cleanup failed", false)])(
    "holds the workspace across restarts after an unconfirmed primary probe (%s)",
    async (error) => {
      const f = fixture();
      f.adapters.codex.probe = async () => {
        throw error;
      };
      const checkpoint = f.store.checkpoint.bind(f.store);
      let first: ReturnType<Store["attempts"]> | undefined;
      vi.spyOn(f.store, "checkpoint").mockImplementationOnce((record, attempt) => {
        checkpoint(record, attempt);
        first = f.store.attempts(record.id);
      });
      const run = await f.turn("请委派审查");
      expect(first).toMatchObject([
        { agent: "codex", phase: "agent", state: "running", beforeTurn: true },
      ]);
      expect(run.status).toBe("blocked");
      expect(f.calls).toHaveLength(0);
      f.restart();
      expect(f.store.attempts(run.id)).toMatchObject([
        { agent: "codex", phase: "agent", beforeTurn: true, state: "uncertain" },
      ]);
      await expect(f.turn("new request")).rejects.toThrow(/side effects/);
      f.store.acknowledgeAgentStop(run.id);
      expect((await f.turn("hello")).status).toBe("succeeded");
    },
  );

  it("blocks the coordinator when a worker probe cannot confirm cleanup during cancellation", async () => {
    const f = fixture();
    f.adapters.opencode.probe = async () => {
      f.store.requestCancel(f.store.list()[0]!.id);
      throw new AgentFailure("unknown", "cleanup failed", false);
    };
    f.adapters.codex.run = async (req) => {
      await req.tools![0]!.invoke({ agent: "opencode", role: "implement", task: "edit" });
      return "parent completed";
    };
    const run = await f.turn("请委派任务");
    expect(run.status).toBe("blocked");
    expect(f.calls).toHaveLength(0);
    expect(f.store.attempts(run.id)).toMatchObject([
      { agent: "codex", state: "interrupted" },
      { agent: "opencode", phase: "implement", beforeTurn: true, state: "uncertain" },
    ]);
    await expect(f.turn("new request")).rejects.toThrow(/side effects/);
  });

  it("includes a delegated call in usage even after a large coordinator response", async () => {
    const f = fixture();
    f.adapters.codex.run = async (req, emit) => {
      if (req.sessionId) {
        emit({ type: "usage", usage: { total: 10 } });
        return "complete";
      }
      emit({ type: "session", id: "primary" });
      emit({ type: "usage", usage: { total: 5000 } });
      await req.tools![0]!.invoke({ agent: "opencode", role: "review", task: "inspect" });
      return "complete";
    };
    const result = await f.turn("委派检查");
    expect(result).toMatchObject({ status: "succeeded", tokenSum: 5035, answer: "complete" });
    expect(f.calls.map((c) => c.agent)).toEqual(["opencode"]);
  });

  it("keeps bare continuations read-only and recognizes a new request to implement a plan", async () => {
    const f = fixture();
    const plan = await f.turn("请只读分析，制定一个计划");
    expect(plan.routing).toMatchObject({ taskType: "planning", readOnly: true });
    f.restart();
    const more = await f.turn("继续", plan);
    expect(more.transfer?.mode).toBe("resume");
    expect(f.calls.at(-1)?.role).toBe("plan");
    const edit = await f.turn("按照之前的规划实施", more);
    expect(edit.routing?.readOnly).toBeUndefined();
    expect(f.calls.at(-1)).toMatchObject({ role: "implement", agent: "opencode" });
    expect(classify("Please implement the above plan").taskType).toBe("implementation");
    expect(classify("根据审查意见修复").taskType).toBe("implementation");
    expect(classify("先规划再实施").taskType).toBe("planning");
  });

  it("uses the configured role and respects explicit models and manual choices", async () => {
    const f = fixture();
    const first = await f.turn("修改 README");
    expect(first.activeAgent).toBe("opencode");
    f.config.models.opencode = "opencode-go/glm";
    f.config.efforts.opencode = "high";
    const pinned = await f.turn("帮我重构", first, "opencode");
    const next = await f.turn("设计方案", pinned);
    expect(next.routing?.automatic).toBe(false);
    expect(f.calls.at(-1)).toMatchObject({
      agent: "opencode",
      model: "opencode-go/glm",
      effort: "high",
    });
    const auto = await f.turn("设计方案", next, "auto");
    expect(auto.activeAgent).toBe("codex");
    expect(auto.routing?.automatic).toBe(true);
  });

  it("ignores late output, usage, sessions and delegation from a replaced attempt", async () => {
    const f = fixture();
    f.config.fallback = ["opencode"];
    let late!: () => Promise<boolean>;
    f.adapters.codex.run = async (request, emit) => {
      late = async () => {
        emit({ type: "session", id: "stale" });
        emit({ type: "usage", usage: { total: 700 } });
        emit({ type: "output", text: "obsolete reply" });
        const result = await request.tools![0]!.invoke({
          agent: "zcode",
          role: "inspect",
          task: "stale worker",
        });
        return result.success;
      };
      throw new AgentFailure("unavailable", "offline", true, true);
    };
    let delegated: boolean | undefined;
    f.adapters.opencode.run = async (_request, emit) => {
      emit({ type: "session", id: "current" });
      delegated = await late();
      emit({ type: "usage", usage: { total: 21 } });
      return "replacement";
    };
    const run = await f.turn("请委派检查并实现功能", undefined, "codex");
    expect(run).toMatchObject({ status: "succeeded", tokenSum: 21, answer: "replacement" });
    expect(delegated).toBe(false);
    expect(f.store.attempts(run.id).map((a) => [a.agent, a.sessionId, a.usage?.total])).toEqual([
      ["codex", undefined, undefined],
      ["opencode", "current", 21],
    ]);
    expect(f.store.get(run.id).sessions.agent).toEqual({ opencode: "current" });
    expect(f.store.logs(run.id)).not.toContain("obsolete reply");
    await expect(late()).resolves.toBe(false);
  });

  it("closes pending command approval with its attempt before a fallback starts", async () => {
    const f = fixture();
    f.config.fallback = ["opencode"];
    const location = { cwd: f.cwd, root: f.cwd };
    const run = createNativeTurn(
      f.adapters,
      f.store,
      location,
      "implement a fix",
      f.config,
      "codex",
    );
    let stale!: () => Promise<boolean>;
    let pending!: Promise<boolean>;
    let approvalSignal!: AbortSignal;
    f.adapters.codex.run = async (request, _emit, signal) => {
      stale = () => request.confirmCommand!({ command: "example", cwd: f.cwd }, signal);
      pending = stale();
      throw new AgentFailure("unavailable", "offline", true, true);
    };
    let dismissed = false;
    f.adapters.opencode.run = async () => {
      dismissed = approvalSignal.aborted;
      return "replacement";
    };
    const confirm = vi.fn((_input, signal: AbortSignal) => {
      approvalSignal = signal;
      return new Promise<boolean>((resolve) =>
        signal.addEventListener("abort", () => resolve(false), { once: true }),
      );
    });
    await agentTurn(run, f.store, f.adapters, () => {}, AbortSignal.timeout(15000), confirm);
    expect(run.status).toBe("succeeded");
    expect(dismissed).toBe(true);
    await expect(pending).resolves.toBe(false);
    await expect(stale()).resolves.toBe(false);
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it("counts usage only on acknowledgement if the final chat checkpoint rolls back", async () => {
    const f = fixture();
    const save = f.store.saveAttempt.bind(f.store);
    vi.spyOn(f.store, "saveAttempt").mockImplementation((id, attempt) => {
      if (attempt.state === "succeeded") throw new Error("injected checkpoint failure");
      save(id, attempt);
    });
    const run = await f.turn("hello", undefined, "codex");
    const pending = f.store.describe(run.id);
    expect(pending).toMatchObject({ status: "blocked", locked: true, tokenSum: 0 });
    expect(f.store.attempts(run.id)).toMatchObject([{ state: "running", usage: { total: 25 } }]);
    f.restart();
    expect(f.store.acknowledgeAgentStop(run.id).tokenSum).toBe(25);
    expect(f.store.get(run.id)).not.toHaveProperty("locked");
    expect(f.store.describe(run.id).locked).toBeFalsy();
    expect(f.store.attempts(run.id)).toMatchObject([{ state: "interrupted" }]);
  });

  it("keeps the coordinator usage settled while a worker checkpoint awaits acknowledgement", async () => {
    const f = fixture();
    const save = f.store.saveAttempt.bind(f.store);
    vi.spyOn(f.store, "saveAttempt").mockImplementation((id, attempt) => {
      if (attempt.phase !== "agent" && attempt.state === "succeeded")
        throw new Error("worker write failed");
      save(id, attempt);
    });
    f.adapters.codex.run = async (request, emit) => {
      emit({ type: "usage", usage: { total: 5 } });
      await request.tools![0]!.invoke({ agent: "opencode", role: "inspect", task: "review" });
      return "answer";
    };
    const run = await f.turn("请委派检查并实现功能", undefined, "codex");
    expect(f.store.describe(run.id)).toMatchObject({
      status: "blocked",
      locked: true,
      tokenSum: 5,
    });
    expect(f.store.attempts(run.id).map((a) => a.state)).toEqual(["succeeded", "running"]);
    expect(f.store.acknowledgeAgentStop(run.id).tokenSum).toBe(30);
    expect(f.store.describe(run.id).locked).toBeFalsy();
    expect(f.calls).toHaveLength(1);
  });

  it("checks an automatic replacement even when the original agent was pinned", async () => {
    const f = fixture();
    f.config.fallback = ["opencode", "zcode"];
    f.failures.codex = new AgentFailure("unavailable", "offline", true, true);
    f.quotas.opencode = { status: "exhausted", windows: [] };
    const result = await f.turn("你好", undefined, "codex");
    expect(f.probes).toEqual(["opencode"]);
    expect(f.calls.map((call) => call.agent)).toEqual(["codex"]);
    expect(result.status).toBe("failed");
  });

  it("uses the configured roles independently of prior token usage", async () => {
    const f = fixture();
    f.adapters.codex.run = async (_request, emit) => {
      emit({ type: "usage", usage: { total: 22000, input: 21000 } });
      return "expensive";
    };
    f.adapters.opencode.run = async (_request, emit) => {
      emit({ type: "usage", usage: { total: 8000, input: 7300 } });
      emit({ type: "usage", usage: { total: 23000, input: 21000 } });
      return "lower startup";
    };
    await f.turn("previous", undefined, "codex");
    await f.turn("sample", undefined, "opencode");
    expect(await f.turn("解释入口")).toMatchObject({
      activeAgent: "codex",
      tokenSum: 22000,
      status: "succeeded",
    });
    expect((await f.turn("分析架构")).activeAgent).toBe("codex");
    expect((await f.turn("运行测试")).activeAgent).toBe("codex");
    f.config.models.codex = "another";
    expect((await f.turn("解释入口")).activeAgent).toBe("codex");
  });

  it("uses another subscription at low headroom but preserves the reserve when alternatives fail", async () => {
    const f = fixture();
    f.quotas.opencode = {
      status: "ok",
      windows: [...ok(5).windows, { name: "rolling", usedPercent: 96 }],
    };
    const spared = await f.turn("修改文档");
    expect(f.calls.map((c) => c.agent)).toEqual(["codex"]);
    expect(spared.routing?.reason).toContain("4%");
    f.quotas.codex = { status: "unknown", windows: [] };
    const reserve = await f.turn("修改文档");
    expect(reserve.status).toBe("succeeded");
    expect(reserve.routing?.remainingPercent).toBe(4);
    expect(f.calls.map((c) => c.agent)).toEqual(["codex", "opencode"]);
  });

  it("treats Go as one quota pool and unknown quota as opt-in", async () => {
    const f = fixture();
    f.config.fallback = ["zcode", "codex"];
    f.quotas.opencode = { status: "exhausted", windows: [] };
    f.quotas.codex = { status: "unknown", windows: [] };
    expect((await f.turn("修改文档")).status).toBe("failed");
    expect(f.probes).toEqual(["opencode", "codex"]);
    expect(f.calls).toEqual([]);
    f.config.allowUnknownQuota = true;
    const retry = await f.turn("修改文档");
    expect(retry.routing?.unknownQuota).toBe(true);
    expect(f.calls.map((c) => c.agent)).toEqual(["codex"]);
    expect(formatRunDetail(retry, [])).toContain("quota unknown");
  });

  it("loads role preferences from the desktop and reserves read-only chat for the isolated planner", async () => {
    const f = fixture(true);
    const ui = new DesktopController(new Store(join(dirname(f.cwd), "state")), f.adapters, {
      root: f.cwd,
      cwd: f.cwd,
    });
    const root = f.cwd;
    try {
      const old = ui.saveModelDefaults({ root, settings: { models: { codex: "custom" } } });
      expect(old.projectRoles?.implement).toBe("opencode");
      const custom = {
        models: { codex: "custom" },
        roles: { plan: "codex", implement: "opencode", review: "zcode" },
      };
      ui.saveModelDefaults({ root, settings: custom });
      const task = { task: "只读审查最近改动", primary: "auto" };
      const id = await ui.start(task);
      await vi.waitFor(() => expect(ui.detail(id).status).toBe("succeeded"));
      expect(ui.detail(id).modelSettings.roles).toEqual(custom.roles);
      expect(f.calls.at(-1)).toMatchObject({
        role: "plan",
        agent: "codex",
        readOnlyPlanning: true,
      });
    } finally {
      await ui.close();
    }
  });

  it("applies the project policy for unknown quota on desktop", async () => {
    const f = fixture(true);
    const ui = new DesktopController(new Store(join(dirname(f.cwd), "state")), f.adapters, {
      root: f.cwd,
      cwd: f.cwd,
    });
    try {
      f.quotas.opencode = { status: "unknown", windows: [] };
      const draft = { task: "实现一个功能", primary: "auto" };
      const file = join(f.cwd, "ekiden.json");
      const fallback = await ui.start(draft);
      await vi.waitFor(() => expect(ui.detail(fallback).status).toBe("succeeded"));
      expect(ui.detail(fallback).actualPrimary).toBe("codex");
      writeFileSync(file, JSON.stringify({ allowUnknownQuota: true }));
      const optedIn = await ui.start(draft);
      await vi.waitFor(() => expect(ui.detail(optedIn).status).toBe("succeeded"));
      expect(ui.detail(optedIn).actualPrimary).toBe("opencode");
      expect(f.calls.map((call) => call.agent)).toEqual(["codex", "codex", "codex", "opencode"]);
    } finally {
      await ui.close();
    }
  });

  it("keeps auto selected across desktop restarts", async () => {
    const f = fixture(true);
    const ui = new DesktopController(new Store(join(dirname(f.cwd), "state")), f.adapters, {
      root: f.cwd,
      cwd: f.cwd,
    });
    const draft = { task: "补充 README", primary: "auto" };
    const id = await ui.start(draft);
    await vi.waitFor(() => expect(ui.detail(id).status).toBe("succeeded"));
    await ui.close();
    const db = new Store(join(dirname(f.cwd), "state"));
    const reopened = new DesktopController(db, f.adapters, { root: f.cwd, cwd: f.cwd });
    const detail = reopened.detail(id);
    expect(detail).toMatchObject({ selection: "auto", primary: "opencode" });
    expect(detail.conversation[0]?.routing?.automatic).toBe(true);
    await reopened.close();
  });
});

describe("portable chat history", () => {
  it("accepts run --fork, rejects conflicting options, and rolls back if another task owns the checkout", async () => {
    const { program } = await import("../src/cli.js");
    const runtime = await import("../src/runtime.js");
    const f = fixture();
    execFileSync("git", ["init", "-q"], { cwd: f.cwd });
    const first = await f.turn("must keep this starting point", undefined, "codex");
    const other = await f.turn("only in source", first, "opencode");
    const run = (...args: string[]) =>
      program.parseAsync([
        "node",
        "cli.js",
        "--state-dir",
        f.store.directory,
        "run",
        "--cwd",
        f.cwd,
        "--agent",
        "opencode",
        "--solo",
        ...args,
        "new direction",
      ]);
    const adapters = vi.spyOn(runtime, "createAdapters").mockReturnValue(f.adapters);
    const output = vi.spyOn(console, "log").mockImplementation(() => {});
    const stream = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    try {
      await expect(run("--fork", first.id, "--continue", other.id)).rejects.toThrow(/--continue/);
      await expect(run("--mode", "workflow", "--fork", first.id)).rejects.toThrow(/--fork/);
      await expect(run("--fork", "not-a-run")).rejects.toThrow();
      const busy = createNativeTurn(
        f.adapters,
        f.store,
        { cwd: f.cwd, root: f.cwd },
        "busy",
        f.config,
        "codex",
      );
      try {
        await expect(run("--fork", first.id)).rejects.toThrow(/in use/);
        expect(f.store.chatHeads(first.root).map((head) => head.id)).toEqual([busy.id, other.id]);
      } finally {
        f.store.release(busy);
      }
      await run("--fork", first.id);
      const child = f.store.recent()[0]!;
      expect(child.conversation?.parent).toBe(first.id);
      expect(child.conversation?.id).not.toBe(first.id);
      expect(f.store.chatHeads(first.root)).toHaveLength(3);
      expect(f.calls.at(-1)?.sessionId).toBeUndefined();
      expect(f.calls.at(-1)?.prompt).toContain("must keep this starting point");
      expect(f.calls.at(-1)?.prompt).not.toContain("only in source");
      await run("--continue", child.id);
      expect(f.calls.at(-1)?.sessionId).toBe(child.sessions.agent?.opencode);
      expect(f.calls.at(-1)?.prompt).toBe("new direction");
    } finally {
      stream.mockRestore();
      output.mockRestore();
      adapters.mockRestore();
    }
  }, 20000);

  it("forks an earlier turn and never resumes any source sessions, including after restart", async () => {
    const f = fixture();
    const first = await f.turn("must retain this goal", undefined, "codex");
    f.store.rememberProject(first.root, f.cwd);
    const cutoff = await f.turn("the chosen step", first, "opencode");
    const later = await f.turn("must exclude this future correction", cutoff, "codex");
    const fork = f.store.forkChat(first.root, first.id, cutoff.id);
    expect(f.store.recent()).toHaveLength(3);
    f.restart();
    const next = await f.turn("my alternate plan", { id: fork }, "codex");
    expect(next.conversation?.id).toBe(fork);
    expect(next.transfer).toMatchObject({ mode: "handoff", turns: 2 });
    const sent = f.calls.at(-1)!;
    expect(sent.sessionId).toBeUndefined();
    expect(sent.prompt).toContain("must retain this goal");
    expect(sent.prompt).toContain("opencode response 2");
    expect(sent.prompt).not.toMatch(/future correction|codex response 3/);
    const parallel = await f.turn("more parent-only context", later, "codex");
    expect(f.calls.at(-1)?.sessionId).toBe(first.sessions.agent?.codex);
    expect(f.calls.at(-1)?.prompt).toBe("more parent-only context");
    await f.turn("continue just the source", parallel, "zcode");
    expect(f.calls.at(-1)?.prompt).not.toContain("my alternate plan");
    const switched = await f.turn("implement the alternative", next, "opencode");
    expect(f.calls.at(-1)?.sessionId).toBeUndefined();
    expect(f.calls.at(-1)?.prompt).toContain("my alternate plan");
    expect(f.calls.at(-1)?.prompt).not.toMatch(/future correction|parent-only|codex response 3/);
    f.restart();
    const back = await f.turn("check it", switched, "codex");
    expect(back.transfer).toMatchObject({ mode: "delta", turns: 1 });
    expect(f.calls.at(-1)?.sessionId).toBe(next.sessions.agent?.codex);
    expect(f.calls.at(-1)?.prompt).not.toMatch(/future correction|parent-only|the chosen step/);
    const nested = f.store.forkChat(first.root, fork, next.id);
    const nestedRun = await f.turn("make another choice", { id: nested }, "opencode");
    expect(nestedRun.transfer).toMatchObject({ mode: "handoff", turns: 3 });
    expect(f.calls.at(-1)?.sessionId).toBeUndefined();
    expect(f.calls.at(-1)?.prompt).toContain("the chosen step");
    expect(f.calls.at(-1)?.prompt).toContain("my alternate plan");
    expect(f.calls.at(-1)?.prompt).not.toMatch(
      /future correction|parent-only|implement the alternative/,
    );
  }, 15_000);

  it("returns to each native session after a restart with only its own unseen turns", async () => {
    const f = fixture();
    execFileSync("git", ["init", "-q"], { cwd: f.cwd });
    f.config.roles.review = "zcode";
    const a = await f.turn("先规划缓存，必须保留旧格式，token=secret-sentinel");
    writeFileSync(join(f.cwd, "other.ts"), "PRIVATE WORKING COPY");
    writeFileSync(join(f.cwd, ".env.local"), "DO NOT TRANSFER");
    const b = await f.turn("按方案实现缓存", a);
    expect(b.transfer).toMatchObject({ mode: "handoff", turns: 1 });
    expect(f.calls[1]?.prompt).toContain("必须保留旧格式");
    expect(f.calls[1]?.prompt).toContain("other.ts");
    expect(f.calls[1]?.prompt).not.toMatch(
      /secret-sentinel|PRIVATE WORKING COPY|\.env\.local|native-codex/,
    );
    expect(f.calls[1]?.sessionId).toBeUndefined();
    const c = await f.turn("审查缓存代码", b);
    expect(f.calls.at(-1)?.agent).toBe("zcode");
    expect(c.transfer).toMatchObject({ mode: "handoff", turns: 2 });
    f.restart();
    const d = await f.turn("运行测试", c);
    const returned = f.calls.at(-1)!;
    expect(d.transfer).toMatchObject({ mode: "delta", turns: 2, omitted: 0 });
    expect(returned).toMatchObject({ sessionId: "native-codex-1", agent: "codex" });
    expect(returned.prompt).toContain("按方案实现缓存");
    expect(returned.prompt).toContain("zcode response 3");
    expect(returned.prompt).not.toMatch(/先规划缓存|codex response 1/);
    expect(returned.prompt.endsWith("运行测试")).toBe(true);
    const e = await f.turn("继续", d);
    expect(f.calls.at(-1)).toMatchObject({ sessionId: "native-codex-1", prompt: "继续" });
    const g = await f.turn("更新 README", e);
    expect(g.transfer).toMatchObject({ mode: "delta", turns: 3 });
    expect(f.calls.at(-1)).toMatchObject({ sessionId: "native-opencode-2" });
    expect(f.calls.at(-1)?.prompt).not.toMatch(/先规划缓存|按方案实现缓存/);
    const fresh = await f.turn("更新文档");
    expect(fresh.transfer?.mode).toBe("new");
    expect(f.calls.at(-1)?.sessionId).toBeUndefined();
    expect(f.calls.at(-1)?.prompt).toBe("更新文档");
  }, 25000);

  it("rebuilds history once on a proven missing native session, not on a partial failure", async () => {
    const f = fixture();
    const a = await f.turn("first goal", undefined, "codex");
    const b = await f.turn("an update", a, "opencode");
    f.failures.codex = new AgentFailure("session_missing", "gone", true, true);
    const c = await f.turn("return", b, "codex");
    expect(f.calls[2]?.prompt).not.toContain("first goal");
    expect(f.calls[3]?.prompt).toContain("first goal");
    expect(f.calls[3]?.sessionId).toBeUndefined();
    expect(c.transfer).toMatchObject({ mode: "rebuild", turns: 2 });
    f.failures.codex = new AgentFailure("session_missing", "after admission", true, false);
    const failed = await f.turn("do not replay", c, "codex");
    expect(failed.status).toBe("failed");
    expect(f.calls).toHaveLength(5);
    const next = await f.turn("next message", failed, "codex");
    expect(next.status).toBe("succeeded");
    expect(f.calls[5]?.sessionId).toBeUndefined();
    expect(f.calls[5]?.prompt).toContain('"status":"failed"');
  }, 15000);

  it("reconstructs fallback input from the replacement's cursor and never replays uncertain work", async () => {
    const f = fixture();
    const a = await f.turn("base goal", undefined, "codex");
    const b = await f.turn("change one thing", a, "opencode");
    f.failures.opencode = new AgentFailure("unavailable", "before submit", true, true);
    const c = await f.turn("please finish", b, "opencode");
    expect(c).toMatchObject({
      fallbackUsed: true,
      activeAgent: "codex",
      routing: { fallbackFrom: "opencode" },
      transfer: { mode: "delta", turns: 1 },
    });
    expect(formatRunDetail(c, [])).toContain("fallback from opencode");
    expect(f.calls.at(-1)?.prompt).toContain("change one thing");
    expect(f.calls.at(-1)?.prompt).not.toContain("base goal");
    f.failures.codex = new AgentFailure("unavailable", "no confirmation", false, true);
    const blocked = await f.turn("stop", c, "codex");
    expect(blocked.status).toBe("blocked");
    expect(blocked.fallbackUsed).toBe(false);
    await expect(f.turn("continue", blocked, "codex")).rejects.toThrow();
  }, 15000);

  it("preserves explicit user constraints across many turns, trims large messages and isolates model changes", async () => {
    const f = fixture();
    f.config.models.zcode = "old";
    let last = await f.turn("Long running goal", undefined, "zcode");
    last = await f.turn("必须保留 stable-v1 的行为", last, "zcode");
    for (let i = 0; i < 70; i++)
      last = await f.turn("note" + i + " 😁 零".repeat(500), last, "zcode");
    const b = await f.turn("new instruction", last, "opencode");
    const prompt = f.calls.at(-1)!.prompt;
    expect(prompt).toContain("Long running goal");
    expect(prompt).toContain("必须保留 stable-v1 的行为");
    expect(prompt).toContain("note69");
    expect(b.transfer!.turns + b.transfer!.omitted).toBe(72);
    expect(b.transfer!.omitted).toBeGreaterThan(0);
    expect(prompt).not.toContain("�");
    expect(b.transfer?.shortened).toBe(true);
    expect(b.transfer!.bytes).toBeLessThan(12500);
    expect(f.store.logs(b.id)).not.toContain("stable-v1");
    f.config.models.zcode = "new";
    const c = await f.turn("come back", b, "zcode");
    expect(c.transfer?.mode).toBe("handoff");
    expect(f.calls.at(-1)?.sessionId).toBeUndefined();
    expect(f.calls.at(-1)?.prompt).toContain("Long running goal");
  }, 15000);

  it("keeps later constraints out of delegation and a rebuilt branch session", async () => {
    const f = fixture();
    const a = await f.turn("must keep the original contract", undefined, "codex");
    await f.turn("must delete the contract later", a, "opencode");
    const branch = f.store.forkChat(a.root, a.id, a.id);
    const original = f.adapters.codex.run;
    f.adapters.codex.run = async (req, emit) => {
      if (req.sessionId) return "worker checked";
      emit({ type: "session", id: "branch-only" });
      const result = await req.tools![0]!.invoke({
        agent: "opencode",
        role: "implement",
        task: "inspect file",
      });
      expect(result.success).toBe(true);
      return "worker checked";
    };
    const child = await f.turn("check an alternative", { id: branch }, "codex");
    expect(child.status).toBe("succeeded");
    const worker = f.calls.at(-1)!;
    expect(worker.sessionId).toBeUndefined();
    expect(worker.prompt).toContain("must keep the original contract");
    expect(worker.prompt).not.toMatch(/delete the contract|opencode response 2/);
    f.adapters.codex.run = original;
    f.failures.codex = new AgentFailure("session_missing", "expired", true, true);
    const rebuilt = await f.turn("continue the alternative", child, "codex");
    expect(rebuilt.transfer?.mode).toBe("rebuild");
    expect(f.calls.at(-2)?.sessionId).toBe("branch-only");
    expect(f.calls.at(-1)?.sessionId).toBeUndefined();
    expect(f.calls.at(-1)?.prompt).toContain("worker checked");
    expect(f.calls.at(-1)?.prompt).not.toMatch(/delete the contract|opencode response 2/);
  });

  it("passes earlier user constraints to a delegated worker without sharing its native session", async () => {
    const f = fixture();
    const a = await f.turn("必须保持 public API", undefined, "codex");
    f.adapters.codex.run = async (req, emit) => {
      if (req.prompt.includes("Worker updates")) return "inspected edits";
      emit({ type: "session", id: "native-codex-1" });
      const result = await req.tools![0]!.invoke({
        agent: "opencode",
        role: "implement",
        task: "edit file",
      });
      expect(result.success).toBe(true);
      return "inspected edits";
    };
    const b = await f.turn("delegate to OpenCode", a, "codex");
    expect(b.status).toBe("succeeded");
    expect(f.calls.at(-1)?.prompt).toContain("必须保持 public API");
    expect(f.calls.at(-1)?.prompt).toContain("edit file");
    const c = await f.turn("next", b, "opencode");
    expect(c.transfer?.mode).toBe("handoff");
    expect(f.calls.at(-1)?.sessionId).toBeUndefined();
  }, 15000);

  it("isolates sibling reports and preserves only sanitized observations on a later handoff", async () => {
    const f = fixture();
    const privateMessage = [
      "GITHUB_TOKEN=hidden-one",
      '{"apiKey":"hidden-two","password":"hidden three"}',
      "-----BEGIN PRIVATE KEY-----\nhidden four\n-----END PRIVATE KEY-----",
    ].join("\n");
    f.adapters.codex.run = async (req, emit) => {
      if (req.sessionId) return "done";
      emit({ type: "session", id: "primary" });
      for (const agent of ["opencode", "zcode"]) {
        const result = await req.tools![0]!.invoke({ agent, role: "review", task: "inspect" });
        expect(result.success).toBe(true);
      }
      return "done";
    };
    const original = f.adapters.opencode.run;
    f.adapters.opencode.run = async (_req, emit) => {
      emit({ type: "session", id: "worker-private-id" });
      emit({ type: "progress", text: "private trace" });
      return "found OLD_FORMAT " + privateMessage + "旧值".repeat(500) + " END-OF-REPORT";
    };
    const a = await f.turn("delegate to both agents, access_token=hidden-original");
    expect(a.status).toBe("succeeded");
    const observation = f.store
      .attempts(a.id)
      .find((item) => item.agent === "opencode")?.observation;
    expect(Buffer.byteLength(observation!)).toBeLessThanOrEqual(800);
    const nextWorker = f.calls.at(-1)!.prompt;
    expect(nextWorker.endsWith("Your only delegated task:\ninspect")).toBe(true);
    f.adapters.opencode.run = original;
    f.restart();
    const b = await f.turn("continue", a, "opencode");
    expect(b.status).toBe("succeeded");
    expect(f.calls.at(-1)?.sessionId).toBeUndefined();
    expect(nextWorker).not.toMatch(
      /OLD_FORMAT|END-OF-REPORT|hidden|worker-private-id|private trace|�/,
    );
    const history = f.calls.at(-1)!.prompt;
    expect(history).toContain("OLD_FORMAT");
    expect(history).toContain("END-OF-REPORT");
    expect(history).not.toMatch(/hidden|worker-private-id|private trace|�/);
    expect(f.calls.at(-1)!.prompt).toContain("zcode response");
  }, 15000);
});
