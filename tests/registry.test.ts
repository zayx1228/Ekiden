import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { specOf } from "../src/agents/registry.js";
import { agentTurn } from "../src/agent.js";
import { createNativeTurn } from "./helpers/native-turn.js";
import { resolveModel, type Adapters, type AgentStatus } from "../src/adapters/types.js";
import { configSchema, optionsSchema, readProject } from "../src/config.js";
import { DesktopController } from "../src/desktop/controller.js";
import { createGitProject } from "../src/desktop/project.js";
import { classify, planRoute } from "../src/routing.js";
import { createAdapters, declaredAcpAdapters } from "../src/runtime.js";
import { Store, type Run } from "../src/store.js";
import { workflow } from "../src/workflow.js";
import { chatWorktreeKey } from "../src/worktree.js";
import { snapshot, workspaceLocation } from "../src/workspace.js";
import { registered, type Unregistered } from "./helpers/agents.js";

// Real Git fixtures, as in the workflow tests.
vi.setConfig({ testTimeout: 25_000 });

// The registry is the set of adapters this machine assembled. Every test here
// names agents the author's setup does not have, with fakes only.

const base = realpathSync(tmpdir());
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    try {
      cleanup();
    } catch {
      /* A store the controller already closed. */
    }
  }
});

const signedIn: AgentStatus = {
  version: "fixture",
  authenticated: true,
  models: ["fixture-model"],
  quota: { status: "ok", windows: [] },
};

/** A fake that answers every probe and records that its agent ran. */
function fake(log: string[], id: string): Unregistered {
  return {
    probe: async () => signedIn,
    run: async (_request, emit) => {
      log.push(id);
      emit({ type: "session", id: "native-" + id });
      return id + " response";
    },
  };
}
const registry = (log: string[], ...ids: string[]) =>
  registered(Object.fromEntries(ids.map((id) => [id, fake(log, id)])));

async function project() {
  const root = mkdtempSync(join(base, "ekiden-registry-"));
  const cwd = join(root, "repo");
  const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" });
  execFileSync("git", ["init", "--quiet", cwd], { stdio: "pipe" });
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "--allow-empty",
    "--quiet",
    "-m",
    "Fixture",
  );
  const store = new Store(join(root, "state"));
  const signal = AbortSignal.timeout(15_000);
  const [location, workspace] = await Promise.all([
    workspaceLocation(cwd, signal),
    snapshot(cwd, signal),
  ]);
  cleanups.push(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, cwd, store, location, workspace };
}

/** An automatic chat turn's routing over a registry, without running it. */
function route(
  adapters: Adapters,
  request: string,
  config = configSchema.parse({}),
  state: Partial<Run> = {},
) {
  const run = {
    request,
    options: { config, agent: undefined, collaboration: "auto", ...classify(request) },
    ...state,
  } as unknown as Run;
  return planRoute(adapters, run);
}

describe("a role whose agent is not installed", () => {
  it("goes to the closest installed agent, and the routing record says so", async () => {
    const f = await project();
    const log: string[] = [];
    const adapters = registry(log, "codex");
    const run = createNativeTurn(
      adapters,
      f.store,
      f.location,
      "实现一个新的辅助函数",
      configSchema.parse({}),
    );
    const result = await agentTurn(run, f.store, adapters, () => {}, AbortSignal.timeout(15_000));

    expect(result).toMatchObject({
      status: "succeeded",
      activeAgent: "codex",
      fallbackUsed: false,
    });
    expect(result.routing?.reason).toBe("opencode 未安装，改用 Codex");
    expect(log).toEqual(["codex"]);
  });

  it("uses the installed implementation role alongside other registered agents", async () => {
    const f = await project();
    const log: string[] = [];
    const adapters = registry(log, "codex", "opencode", "antigravity");
    const run = createNativeTurn(
      adapters,
      f.store,
      f.location,
      "实现一个新的辅助函数",
      configSchema.parse({}),
    );
    const result = await agentTurn(run, f.store, adapters, () => {}, AbortSignal.timeout(15_000));

    expect(result).toMatchObject({ status: "succeeded", activeAgent: "opencode" });
    expect(result.routing?.reason).toBe("常规任务优先项目实施角色");
    expect(log).toEqual(["opencode"]);
  });

  it("runs on the only installed agent", async () => {
    const f = await project();
    const log: string[] = [];
    const adapters = registry(log, "codex");
    const run = createNativeTurn(
      adapters,
      f.store,
      f.location,
      "实现一个新的辅助函数",
      configSchema.parse({}),
    );
    const result = await agentTurn(run, f.store, adapters, () => {}, AbortSignal.timeout(15_000));

    expect(result).toMatchObject({ status: "succeeded", activeAgent: "codex" });
    expect(result.routing?.reason).toBe("opencode 未安装，改用 Codex");
    expect(log).toEqual(["codex"]);
  });

  it("names the quota setting when the only agent cannot report its quota", async () => {
    const f = await project();
    const log: string[] = [];
    const unreadable: AgentStatus = { ...signedIn, quota: { status: "unknown", windows: [] } };
    const adapters = registered({
      codex: { ...fake(log, "codex"), probe: async () => unreadable },
    });
    const turn = (config: object) =>
      createNativeTurn(
        adapters,
        f.store,
        f.location,
        "实现一个新的辅助函数",
        configSchema.parse(config),
      );
    const blocked = await agentTurn(
      turn({}),
      f.store,
      adapters,
      () => {},
      AbortSignal.timeout(15_000),
    );

    // A native agent needs a readable quota unless the project says otherwise,
    // and the turn says which setting that is.
    expect(blocked).toMatchObject({
      status: "failed",
      message: "codex 额度未知，已按项目设置跳过",
    });
    expect(log).toEqual([]);

    const permitted = await agentTurn(
      turn({ allowUnknownQuota: true }),
      f.store,
      adapters,
      () => {},
      AbortSignal.timeout(15_000),
    );
    expect(permitted).toMatchObject({ status: "succeeded", activeAgent: "codex" });
    expect(log).toEqual(["codex"]);
  });

  it("lets an ACP agent serve when no native CLI is installed at all", async () => {
    const f = await project();
    const log: string[] = [];
    const adapters = registry(log, "claude", "gemini");
    const run = createNativeTurn(
      adapters,
      f.store,
      f.location,
      "实现一个新的辅助函数",
      configSchema.parse({}),
    );
    const result = await agentTurn(run, f.store, adapters, () => {}, AbortSignal.timeout(15_000));

    expect(result).toMatchObject({ status: "succeeded", activeAgent: "claude" });
    expect(result.routing?.reason).toBe("opencode 未安装，改用 Claude Agent");
    // An ACP agent's unreadable quota does not stop the turn.
    expect(result.routing?.unknownQuota).toBe(true);
    expect(log).toEqual(["claude"]);
  });

  it("is never replaced when the user chose it by hand", async () => {
    const f = await project();
    const adapters = registry([], "codex");
    const config = configSchema.parse({});
    expect(() =>
      createNativeTurn(adapters, f.store, f.location, "实现一个新的辅助函数", config, "opencode"),
    ).toThrow(/opencode 未安装/);
    // Nothing was started and no other agent took the turn.
    expect(f.store.recent()).toEqual([]);
    // A package-runner agent names the declaration it is waiting for.
    expect(() =>
      createNativeTurn(
        adapters,
        f.store,
        f.location,
        "实现一个新的辅助函数",
        configSchema.parse({}),
        "claude",
      ),
    ).toThrow(/claude 按需下载/);
  });
});

describe("stand-ins follow the role", () => {
  it("prefers a worker to implement and another agent to review", () => {
    const config = configSchema.parse({});
    // ZCode takes orders and does not delegate; Codex is the planner.
    const implement = route(registry([], "codex", "zcode"), "实现一个新的辅助函数", config);
    expect(implement.candidates[0]).toBe("zcode");
    expect(implement.decision.reason).toBe("opencode 未安装，改用 ZCode");

    // The reviewer is not the agent that implemented, when another one can.
    const review = route(
      registry([], "claude", "gemini"),
      "审查最近的改动",
      configSchema.parse({}),
      {
        executor: "claude",
      },
    );
    expect(review.candidates[0]).toBe("gemini");
  });

  it("lets a workflow role run on its closest registered agent", async () => {
    const f = await project();
    // The run starts from this snapshot, so the file is written first.
    writeFileSync(join(f.cwd, "value.txt"), "wrong\n");
    const start = await snapshot(f.cwd, AbortSignal.timeout(15_000));
    const log: string[] = [];
    const adapters = registered({
      codex: {
        probe: async () => signedIn,
        run: async (request) =>
          request.role === "plan" ? "acceptance: file contains right" : "PASS",
      },
      zcode: {
        probe: async () => signedIn,
        run: async (_request, emit) => {
          log.push("zcode");
          emit({ type: "session", id: "zcode-session" });
          writeFileSync(join(f.cwd, "value.txt"), "right\n");
          return "ZCode implemented";
        },
      },
    });
    const run = f.store.create(
      f.cwd,
      start,
      "Fix the fixture",
      optionsSchema.parse({
        difficulty: "complex",
        review: "never",
        config: {
          testCommands: [
            [
              process.execPath,
              "-e",
              "process.exitCode = require('node:fs').readFileSync('value.txt', 'utf8').trim() === 'right' ? 0 : 1",
            ],
          ],
        },
      }),
    );
    const result = await workflow(run, f.store, adapters, () => {}, AbortSignal.timeout(15_000));

    // The default implementer is OpenCode, which this machine does not have.
    expect(result).toMatchObject({
      status: "succeeded",
      executor: "zcode",
      verification: "passed",
    });
    expect(log).toEqual(["zcode"]);
    expect(f.store.logs(run.id)).toContain(
      "zcode selected for implement (configured implement · standing in for opencode)",
    );
    expect(
      f.store
        .attempts(run.id)
        .filter((attempt) => attempt.agent)
        .map(({ phase, agent }) => [phase, agent]),
    ).toEqual([
      ["plan", "codex"],
      ["implement", "zcode"],
    ]);
  });
});

describe("agents declared in ekiden.json", () => {
  it("take terminal work like any ACP agent", () => {
    const adapters = createAdapters(
      { agents: { "my-agent": { command: ["my-agent", "acp"] } } },
      { cwd: base, env: { PATH: "" } },
    );
    expect(specOf(adapters, "my-agent")?.capabilities.shell).toBe(true);
    const routed = route(
      adapters,
      "运行测试并修复失败",
      configSchema.parse({ coordinator: "my-agent" }),
    );
    expect(routed.candidates[0]).toBe("my-agent");
  });

  it("belong to the open project in the desktop window", async () => {
    const parent = mkdtempSync(join(base, "ekiden-registry-desktop-"));
    const store = new Store(join(parent, "state"));
    cleanups.push(() => rmSync(parent, { recursive: true, force: true }));
    const open = async (name: string, agent: string) => {
      const cwd = await createGitProject(parent, name, AbortSignal.timeout(20_000));
      writeFileSync(
        join(cwd, "ekiden.json"),
        JSON.stringify({ agents: { [agent]: { command: [agent] } } }),
      );
      return cwd;
    };
    const first = await open("first", "alpha");
    const second = await open("second", "beta");
    const controller = new DesktopController(store, registry([], "codex"));
    cleanups.push(() => controller.close());
    await controller.select(first);
    expect(controller.view().agents.map(({ id }) => id)).toEqual(["codex", "alpha"]);
    // The first project's declaration does not follow the window.
    await controller.select(second);
    expect(controller.view().agents.map(({ id }) => id)).toEqual(["codex", "beta"]);
  });
});

describe("capability-driven defaults", () => {
  it("fills missing roles from the project while preserving explicit preferences and empty lists", async () => {
    const f = await project();
    const agents = {
      planner: { command: ["plan"], capabilities: { shell: false, streaming: false } },
      editor: { command: ["edit"], capabilities: { resumeSameModel: true } },
    };
    const load = () => readProject(f.cwd, (config) => declaredAcpAdapters(config.agents));
    writeFileSync(join(f.cwd, "ekiden.json"), JSON.stringify({ agents }));
    const { config, adapters } = load();
    expect(config).toMatchObject({
      coordinator: "planner",
      roles: { plan: "planner", implement: "editor", review: "planner" },
      fallback: ["planner", "editor"],
      delegates: ["editor"],
    });
    expect(specOf(adapters, "editor")?.capabilities.resumeSameModel).toBe(true);
    expect(route(adapters, "运行测试", config).candidates).toEqual(["editor"]);
    writeFileSync(
      join(f.cwd, "ekiden.json"),
      JSON.stringify({
        agents,
        coordinator: "editor",
        roles: { review: "claude" },
        fallback: [],
        delegates: [],
      }),
    );
    expect(load().config).toMatchObject({
      coordinator: "editor",
      roles: { plan: "planner", implement: "editor", review: "claude" },
      fallback: [],
      delegates: [],
    });
  });

  it("matches distinct registered ids and literal display names, even in Chinese messages", () => {
    const agents = {
      lead: { command: ["lead"] },
      "my-worker": { command: ["work"], label: "Work (v2)+" },
      code: { command: ["code"] },
    };
    const adapters = declaredAcpAdapters(agents);
    const config = configSchema.parse({
      agents,
      coordinator: "lead",
      roles: { implement: "my-worker" },
    });
    const first = (text: string) => route(adapters, text, config).candidates[0];
    expect(first("让Work (v2)+和CODE一起实现")).toBe("lead");
    expect(first("让my-worker和code实现")).toBe("lead");
    expect(first("请my-worker用Work (v2)+实现")).toBe("my-worker");
    expect(first("请my-worker实现opencode和codex的导入")).toBe("my-worker");
  });

  it("ranks a streaming worker above a batch worker regardless of protocol", () => {
    const adapters = registry([], "codex", "zcode", "claude");
    expect(route(adapters, "实现一个函数").candidates[0]).toBe("claude");
  });

  it("uses the advertised default or first available model, and rejects a missing pin", () => {
    const spec = {
      ...specOf(registry([], "claude"), "claude")!,
      models: "required-catalog" as const,
    };
    const models = ["custom/small", "custom/large"];
    const catalog = models.map((id, index) => ({
      id,
      name: id,
      isDefault: index === 1,
      efforts: [],
    }));
    const status = { ...signedIn, models, catalog };
    expect(resolveModel(spec, undefined, status)).toBe("custom/large");
    expect(resolveModel(spec, "custom/small", status)).toBe("custom/small");
    expect(resolveModel(spec, undefined, { ...signedIn, models })).toBe("custom/small");
    expect(() => resolveModel(spec, "missing", status)).toThrow(/missing/);
  });

  it("allows only current and legacy app-managed chat branches for cleanup", () => {
    expect(chatWorktreeKey("ekiden/chat-ab39")).toBe("chat-ab39");
    expect(chatWorktreeKey("codex/chat-ab39")).toBe("chat-ab39");
    for (const other of [
      "user/chat-ab39",
      "ekiden/cruise-123",
      "codex/../chat-ab39",
      "ekiden/chat-a/other",
    ])
      expect(chatWorktreeKey(other)).toBeUndefined();
  });
});
