import { execFileSync } from "node:child_process";
import type * as ChildProcess from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { credentialProbes, plainCandidates, plainLabel } from "./helpers/cruise-role-fixtures.js";
import { add } from "./helpers/cruise-history.js";
import { cruiseRepository, testRepository } from "./helpers/cruise-repository.js";
import { snapshot } from "../src/workspace.js";
import { applyPlan } from "../src/workflow-state.js";
import { CodexAdapter } from "../src/adapters/codex.js";
import type { AgentAdapter, AgentSpec } from "../src/adapters/types.js";
import { declaredSpec, knownSpec } from "../src/agents/registry.js";
import { requireAutopilotRoles } from "../src/autopilot-round.js";
import { configSchema } from "../src/config.js";
import { DesktopController } from "../src/desktop/controller.js";
import { cruiseCatalog, cruiseRoles, prepareTeam } from "../src/desktop/cruise-launch.js";
import { withCruiseAccounts } from "../src/runtime.js";
import { Store } from "../src/store.js";

const sampleKey = "fixture".repeat(2);

// Use the compiled supervisor only when this run built it. Standalone
// tests exercise the same path from source, ignoring any leftover dist/.
vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof ChildProcess>();
  return {
    ...original,
    fork: vi.fn((entry: string, args: string[], options: object) => {
      expect(entry).toMatch(/[/\\]cli\.js$/);
      expect(args).toEqual(["--cruise-desktop"]);
      const built = process.env.EKIDEN_TEST_BUILT_CLI === "1";
      const file = new URL(built ? "../dist/cli.js" : "../src/cli.ts", import.meta.url);
      return original.fork(fileURLToPath(file), args, {
        ...options,
        execArgv: built ? [] : ["--import", "tsx"],
      });
    }),
  };
});

it("binds only a validated map to the inspected suite, without accepting paths or old results", async () => {
  const fixture = fileURLToPath(new URL("./fixtures/cruise-acp.mjs", import.meta.url));
  const config = {
    agents: { local: { command: [process.execPath, fixture, "done"] } },
    roles: { plan: "local", implement: "local", review: "local" },
    fallback: [],
    testCommands: [[process.execPath, "--version"]],
  };
  const repo = testRepository({ "ekiden.json": JSON.stringify(config) });
  const store = new Store(join(repo.root, "state"));
  const ui = new DesktopController(store, {}, { cwd: repo.cwd, root: repo.cwd });
  const item = {
    id: "first",
    objective: "Keep the query",
    acceptanceCriteria: ["Check the arrow keys"],
  };
  const bytes = (data: unknown) => new TextEncoder().encode(JSON.stringify(data));
  try {
    const first = await ui.prepareCruise();
    const token = first.token;
    const payload = { token, file: bytes([item]) };
    const submission = {
      token,
      task: "Update search",
      duration: "1m",
      madRun: false,
      suiteDigest: first.suite!.digest,
      requireChecks: true,
    };
    await expect(ui.prepareCruise({ ...payload, path: "private sample" })).rejects.toThrow("检查");
    const exact = new TextEncoder().encode(JSON.stringify([item]).padEnd(65536));
    const selected = await ui.prepareCruise({ token, file: exact });
    expect(selected.token).toBe(token);
    expect(selected.featureMap?.items).toEqual([{ ...item, dependencies: [] }]);
    const mapId = selected.featureMap!.id;
    for (const file of [
      bytes({ feature_map: [item], testCommands: ["private sample"] }),
      bytes([{ ...item, path: "private sample" }]),
      bytes([{ ...item, verified: true }]),
      bytes([{ ...item, dependencies: ["first"] }]),
      bytes([item, item]),
      new Uint8Array([0xff]),
      new Uint8Array(65537),
    ]) {
      const rejected = await ui.prepareCruise({ token, file });
      expect(rejected.featureMap).toBeNull();
      expect(JSON.stringify(rejected)).not.toContain("private sample");
    }
    await expect(ui.startCruise(submission)).rejects.toThrow("功能清单");
    const after = await ui.prepareCruise();
    await expect(ui.prepareCruise(payload)).rejects.toThrow("检查");
    const current = await ui.prepareCruise({
      token: after.token,
      file: bytes({ feature_map: [item] }),
    });
    expect(current.featureMap?.id).not.toBe(mapId);
    await expect(
      ui.startCruise({ ...submission, token: after.token, featureMapId: mapId }),
    ).rejects.toThrow("功能清单");
    const plan = await ui.prepareCruise();
    const map = await ui.prepareCruise({ ...payload, token: plan.token });
    await expect(
      ui.startCruise({
        ...submission,
        token: plan.token,
        featureMapId: map.featureMap!.id,
        requireChecks: false,
      }),
    ).rejects.toThrow("功能清单");
    const fresh = await ui.prepareCruise();
    const before = await ui.prepareCruise({ ...payload, token: fresh.token });
    const clear = await ui.prepareCruise({ token: fresh.token, file: null });
    expect(clear.featureMap).toBeUndefined();
    await expect(
      ui.startCruise({ ...submission, token: fresh.token, featureMapId: before.featureMap!.id }),
    ).rejects.toThrow("功能清单");
    repo.write("ekiden.json", JSON.stringify({ ...config, testCommands: [] }));
    const without = await ui.prepareCruise();
    expect(without.suite).toBeUndefined();
    await expect(ui.prepareCruise({ ...payload, token: without.token })).rejects.toThrow("检查");
    expect(store.cruises()).toEqual([]);
  } finally {
    await ui.close();
  }
});

it("starts a scoped background cruise only once on the inspected checkout", async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "ekiden-start-"));
  const cwd = join(root, "测试 project");
  mkdirSync(cwd);
  const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" });
  const store = new Store(join(root, "state"));
  const desktop = new DesktopController(store, {});
  const path = join(cwd, "ekiden.json");
  const task = "完成这项任务\n保留空格 & --config other";
  const input = { task, duration: "1m", madRun: true };
  const fixture = fileURLToPath(new URL("./fixtures/cruise-acp.mjs", import.meta.url));
  const config = JSON.stringify({
    agents: {
      local: {
        command: [process.execPath, fixture, "done"],
        label: "Local",
        env: { PRIVATE: "hidden-value", EKIDEN_TEST_CHOICES: "1" },
      },
      backup: {
        command: [process.execPath, fixture, "done"],
        label: "Backup",
      },
    },
    roles: { plan: "local", implement: "local", review: "local" },
    autopilotFallbacks: { plan: ["backup"] },
    models: { local: "deepseek-v4.1-flash" },
    efforts: { local: "xhigh" },
    testCommands: [["git", "diff", "--check"]],
    autopilotFocus: "只修改示例",
  });
  try {
    git("init", "--quiet", "-b", "main");
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.invalid");
    git("config", "core.hooksPath", join(root, "no-hooks"));
    git("config", "commit.gpgsign", "false");
    writeFileSync(path, config);
    await desktop.select(cwd);
    await expect(desktop.prepareCruise()).rejects.toThrow("首次提交");
    expect(store.cruises()).toEqual([]);
    git("add", ".");
    git("commit", "--quiet", "-m", "Fixture");
    await desktop.select(cwd);
    const untracked = join(cwd, "work.txt");
    writeFileSync(untracked, "user draft");
    const dirty = await desktop.prepareCruise();
    expect(dirty.dirty).toBe(true);
    await expect(
      desktop.startCruise({ ...input, token: dirty.token, suiteDigest: dirty.suite!.digest }),
    ).rejects.toThrow("未提交");
    expect(
      git("worktree", "list", "--porcelain")
        .toString()
        .match(/^worktree /gm),
    ).toHaveLength(1);
    expect(readFileSync(untracked, "utf8")).toBe("user draft");
    rmSync(untracked);
    const first = await desktop.prepareCruise();
    expect(first.suite).toMatchObject({
      required: false,
      digest: expect.stringMatching(/^[a-f0-9]{64}$/),
      commands: expect.stringContaining('["git","diff","--check"]'),
    });
    expect(first.choices.agents[first.choices.primary.plan]?.queues).toEqual({
      plan: [
        { label: "Local", model: "deepseek-v4.1-flash", effort: "xhigh" },
        { label: "Backup", modelDefault: "default", effortDefault: "default" },
      ],
      implement: [{ label: "Local", model: "deepseek-v4.1-flash", effort: "xhigh" }],
      review: [{ label: "Local", model: "deepseek-v4.1-flash", effort: "xhigh" }],
    });
    expect(JSON.stringify(first)).not.toMatch(/hidden-value|cruise-acp|EKIDEN_TEST_CHOICES/);
    await expect(
      desktop.startCruise({ ...input, token: first.token, cwd: root }),
    ).rejects.toThrow();
    const ambiguous = await desktop.prepareCruise();
    await expect(
      desktop.startCruise({
        ...input,
        token: ambiguous.token,
        suiteDigest: ambiguous.suite!.digest,
        until: Date.now() + 120_000,
      }),
    ).rejects.toThrow();
    const beforeSwitch = await desktop.prepareCruise();
    git("switch", "-c", "other");
    await expect(
      desktop.startCruise({
        ...input,
        token: beforeSwitch.token,
        suiteDigest: beforeSwitch.suite!.digest,
      }),
    ).rejects.toThrow();
    expect(store.cruises()).toEqual([]);
    const invalid = await desktop.prepareCruise();
    const agent = invalid.choices.primary.plan;
    await expect(desktop.cruiseCatalog({ token: first.token, agent })).rejects.toThrow();
    await expect(
      desktop.startCruise({
        ...input,
        token: invalid.token,
        suiteDigest: invalid.suite!.digest,
        assignments: {
          review: { agent, model: "not-advertised" },
        },
      }),
    ).rejects.toThrow("模型选项");
    const beforeEdit = await desktop.prepareCruise();
    writeFileSync(path, config.replace("--check", "--stat"));
    await expect(
      desktop.startCruise({
        ...input,
        token: beforeEdit.token,
        suiteDigest: beforeEdit.suite!.digest,
        requireChecks: true,
      }),
    ).rejects.toThrow(/检查命令/);
    writeFileSync(path, config);
    for (const suiteDigest of [undefined, "f".repeat(64)]) {
      const { token } = await desktop.prepareCruise();
      await expect(
        desktop.startCruise({ ...input, token, suiteDigest, requireChecks: true }),
      ).rejects.toThrow(/检查命令/);
    }
    const invalidLimit = await desktop.prepareCruise();
    await expect(
      desktop.startCruise({
        ...input,
        token: invalidLimit.token,
        maxRounds: 0,
        suiteDigest: invalidLimit.suite!.digest,
      }),
    ).rejects.toThrow();
    const { token, suite } = await desktop.prepareCruise();
    const catalog = await desktop.cruiseCatalog({ token, agent });
    expect(catalog.map((entry) => entry.id)).toEqual(["deepseek-v4.1-flash", "reasoner-v2"]);
    expect(catalog[1]?.efforts).toContain("xhigh");
    const assignments = {
      plan: { agent, model: "reasoner-v2", effort: "xhigh" },
      implement: { agent, model: "deepseek-v4.1-flash" },
      review: { agent, model: "" },
    };
    const acceptance = "Cite the local sources\nPreserve citations";
    const team = desktop.editTeam({
      action: "save",
      token,
      name: "Night shift",
      assignments,
      madRun: true,
      acceptance: acceptance.replace("\n", "\r\n"),
      mounts: [],
    })!;
    const reusable = desktop.teamCatalog({ token }).presets[0]!;
    expect(reusable).toMatchObject({
      ...team,
      assignments: {
        plan: {
          agent,
          model: "reasoner-v2",
          effort: "xhigh",
          fallbacks: [first.choices.agents.findIndex((choice) => choice.label === "Backup")],
        },
        review: { agent, model: "" },
      },
    });
    expect(JSON.stringify(store.teams())).not.toContain(task);
    expect(JSON.stringify(store.teams())).not.toMatch(
      /hidden-value|cruise-acp|EKIDEN_TEST_CHOICES|testCommands|env|branch/,
    );
    expect(() =>
      desktop.editTeam({
        action: "save",
        token,
        name: "private",
        madRun: false,
        acceptance: "Bearer test123",
      }),
    ).toThrow();
    expect(() =>
      desktop.editTeam({
        action: "save",
        token,
        name: "duplicate",
        madRun: false,
        acceptance: "",
        assignments: { plan: { agent, fallbacks: [agent] } },
      }),
    ).toThrow();
    const until = Date.now() + 180_000;
    const starting = desktop.startCruise({
      task,
      collaboration: true,
      unattended: true,
      madRun: true,
      token,
      assignments: reusable.assignments,
      maxRounds: 2,
      requireChecks: true,
      suiteDigest: suite!.digest,
      mounts: reusable.mounts,
      acceptance: reusable.acceptance,
      until,
    });
    await expect(desktop.startCruise({ ...input, token })).rejects.toThrow();
    const id = await starting;
    expect(store.latestCruiseRun(id)?.options).toMatchObject({
      collaboration: "auto",
      unattended: true,
      madRun: true,
      cruiseTask: task,
      requireChecks: true,
      acceptance,
      mounts: [],
      cruiseModels: {
        plan: { model: "reasoner-v2", effort: "xhigh" },
        implement: { model: "deepseek-v4.1-flash" },
        review: {},
      },
    });
    await vi.waitFor(() => expect(store.latestCruiseRun(id)?.status).toBe("unverified"), {
      timeout: 20000,
    });
    expect(store.latestCruiseRun(id)?.verification).toBe("unverified");
    expect(store.latestCruiseRun(id)?.autopilot).toMatchObject({ noWork: true, maxRounds: 2 });
    expect(store.latestCruiseRun(id)?.autopilot?.deadline).toBe(until);
    const settings = desktop.prepareTeam();
    expect(
      desktop.teamCatalog({ token: settings.token, from: store.latestCruiseRun(id)?.id }).recent,
    ).toMatchObject({ mounts: [], acceptance, madRun: true });
    await expect(desktop.startCruise({ ...input, token: settings.token })).rejects.toThrow(/检查/);
    desktop.editTeam({ action: "rename", ref: team, name: "Publishing" });
    expect(() => desktop.editTeam({ action: "remove", ref: team })).toThrow();
    desktop.editTeam({ action: "remove", ref: { ...team, revision: team.revision + 1 } });
    expect(desktop.listTeams()).toEqual([]);
    expect(store.cruises()).toHaveLength(1);
    expect(readFileSync(path, "utf8")).toBe(config);
  } finally {
    await desktop.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 60_000);

it("resumes the stopped stage and subsequent rounds through the detached desktop supervisor", async () => {
  const repo = cruiseRepository("Local recovery example.");
  const store = new Store(join(repo.root, "state"));
  const ui = new DesktopController(store, {}, { cwd: repo.cwd, root: repo.cwd });
  const fixture = fileURLToPath(new URL("./fixtures/cruise-acp.mjs", import.meta.url));
  const roles = { plan: "done", implement: "worker", review: "reviewer" };
  const until = Date.now() + 180_000;
  const cruiseId = "desktop-stop";
  const history = () => ui.cruiseHistory({ cruiseId, page: 1, onlyWithCommit: true });
  try {
    const initial = await snapshot(repo.cwd, AbortSignal.timeout(10_000));
    const run = add(
      store,
      repo.cwd,
      cruiseId,
      1,
      {
        deadline: until,
        branch: repo.git("symbolic-ref", "HEAD"),
        maxRounds: 2,
      },
      "cancelled",
      true,
      initial,
      (run) => {
        run.options.config = configSchema.parse({
          roles,
          agents: Object.fromEntries(
            Object.values(roles).map((id) => [id, { command: [process.execPath, fixture, id] }]),
          ),
          testCommands: [[process.execPath, "--version"]],
        });
        run.options.madRun = true;
        applyPlan(
          run,
          JSON.stringify({
            subtasks: [{ id: "one", objective: "Write n.txt", acceptanceCriteria: ["Add a line"] }],
          }),
          () => {},
        );
      },
    );
    store.requestCancel(run.id);
    const first = { runId: run.id, cancelVersion: 1 };
    expect(history().rounds).toEqual([]);
    expect(history().current).toMatchObject({ resumeVersion: 1, stage: { phase: "implement" } });
    await expect(ui.resume(run.id)).rejects.toThrow();
    await expect(ui.resumeCruise({ ...first, acknowledge: true })).rejects.toThrow();
    ui.attach({ root: repo.root, cwd: repo.root });
    expect(history().current?.resumeVersion).toBeUndefined();
    await expect(ui.resumeCruise(first)).rejects.toThrow();
    ui.attach({ root: repo.cwd, cwd: repo.cwd });
    store.requestCancel(run.id);
    await expect(ui.resumeCruise(first)).rejects.toThrow();
    const current = { ...first, cancelVersion: 2 };
    const switching = ui.resumeCruise(current);
    ui.attach({ root: repo.root, cwd: repo.root });
    await expect(switching).rejects.toThrow();
    ui.attach({ root: repo.cwd, cwd: repo.cwd });
    const originalBranch = repo.git("branch", "--show-current");
    repo.git("switch", "-c", "other");
    await expect(ui.resumeCruise(current)).rejects.toThrow();
    repo.git("switch", originalBranch);
    repo.write("user.txt", "workspace changed");
    await expect(ui.resumeCruise(current)).rejects.toThrow();
    expect(readFileSync(repo.path("user.txt"), "utf8")).toBe("workspace changed");
    rmSync(repo.path("user.txt"));
    const restoring = ui.resumeCruise(current);
    await expect(ui.resumeCruise(current)).rejects.toThrow();
    await expect(restoring).resolves.toBe(cruiseId);
    await vi.waitFor(
      () => {
        expect(store.supervisorActive(cruiseId)).toBe(false);
        expect(store.latestCruiseRun(cruiseId)?.autopilot).toMatchObject({
          round: 2,
          commits: 1,
          noWork: true,
          deadline: until,
        });
      },
      { timeout: 25_000 },
    );
    expect(store.attempts(run.id).map((a) => a.phase)).toEqual([
      "implement",
      "test",
      "review",
      "commit",
    ]);
    expect(readFileSync(repo.path("n.txt"), "utf8")).toBe("done\n");
    expect(repo.git("rev-list", "--count", "HEAD")).toBe("2");
    expect(history().current?.resumeVersion).toBeUndefined();
    await expect(ui.resumeCruise(current)).rejects.toThrow();
  } finally {
    await ui.close();
  }
}, 60_000);

it("uses the project's agent labels in teams and keeps a prepared catalog on its own snapshot", async () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "ekiden-team-labels-"));
  const store = new Store(join(root, "state"));
  const desktop = new DesktopController(store, {}, { cwd: root, root });
  const configure = (label: string) =>
    writeFileSync(
      join(root, "ekiden.json"),
      JSON.stringify({
        agents: {
          codex: { command: ["private-planner"], label },
          local: { command: ["private-runner"], label: "本地实施" },
          backup: { command: ["private-backup"], label: "备用 (/private/path)" },
        },
      }),
    );
  try {
    store.writeTeam({
      name: "Project team",
      members: {
        plan: { agent: "codex", model: "v1", fallbacks: ["local"] },
        implement: { agent: "local", model: "", fallbacks: ["backup"] },
        review: { agent: "gemini", model: "", fallbacks: [] },
      },
      acceptance: "",
      madRun: false,
    });
    configure("工作室规划");
    const { token } = desktop.prepareTeam();
    const first = desktop.listTeams()[0]!.members;
    expect(first).toEqual({
      plan: "工作室规划 · v1 → 本地实施",
      implement: "本地实施 → 已隐藏",
      review: "Gemini CLI",
    });
    configure("更新后的规划");
    desktop.view();
    expect(desktop.listTeams()[0]!.members.plan).toBe("更新后的规划 · v1 → 本地实施");
    expect(desktop.teamCatalog({ token }).presets[0]!.members).toEqual(first);
    expect(store.teams()[0]!.members.plan.agent).toBe("codex");
  } finally {
    await desktop.close();
    rmSync(root, { recursive: true, force: true });
  }
});

describe("cruise role preview projection", () => {
  const base = realpathSync(tmpdir());
  let root = "";
  beforeAll(() => {
    root = mkdtempSync(join(base, "ekiden-role-preview-"));
    mkdirSync(join(root, "codex-home"));
    mkdirSync(join(root, "codex-work"));
  });
  afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  afterEach(() => vi.restoreAllMocks());

  const agents = {
    planner: { command: ["private-planner"], label: "规划审查" },
    worker: { command: ["private-worker"], label: "开发主力" },
    reviewer: { command: ["private-reviewer"], label: "审查专家" },
    backup: { command: ["private-backup"], label: "备用审查" },
    local: { command: ["private-local"], label: "本机备用 Agent 的非常非常长的名字" },
    "local-path": { command: ["private-path"], label: "本机开发 (/example/private/runner)" },
    "slash-label": { command: ["private-slash"], label: "开发/审查" },
  };
  const config = () =>
    configSchema.parse({
      agents,
      roles: { plan: "planner", implement: "worker", review: "reviewer" },
      autopilotFallbacks: {
        plan: ["codex"],
        implement: ["opencode", "zcode", "local"],
        review: ["codex", "backup"],
      },
      models: {
        planner: "deepseek-v4.1-flash",
        worker: "opencode-go/glm-5",
        reviewer: "deepseek-v4.1-flash",
        codex: "gpt-6.3-astra",
        zcode: "zcode-local-model",
        backup: "backup-model",
      },
      efforts: {
        planner: "xhigh",
        worker: "max",
        reviewer: "xhigh",
        codex: "medium",
        zcode: "xhigh",
        backup: "xhigh",
      },
      accountPools: { codex: [{ id: "work", home: join(root, "codex-work") }] },
    });

  function adapters() {
    const probe = vi.fn(async () => {
      throw new Error("preflight must not probe");
    });
    const run = vi.fn(async () => {
      throw new Error("preflight must not run");
    });
    const codexProbe = vi
      .spyOn(CodexAdapter.prototype, "probe")
      .mockRejectedValue(new Error("preflight must not probe"));
    const codexRun = vi
      .spyOn(CodexAdapter.prototype, "run")
      .mockRejectedValue(new Error("preflight must not run"));
    const fake = (spec: AgentSpec): AgentAdapter => ({ spec, probe, run });
    const baseAdapters = {
      planner: fake(declaredSpec("planner", agents.planner)),
      worker: fake(declaredSpec("worker", agents.worker)),
      reviewer: fake(declaredSpec("reviewer", agents.reviewer)),
      backup: fake(declaredSpec("backup", agents.backup)),
      local: fake(declaredSpec("local", agents.local)),
      "local-path": fake(declaredSpec("local-path", agents["local-path"])),
      "slash-label": fake(declaredSpec("slash-label", agents["slash-label"])),
      codex: new CodexAdapter("unused"),
      opencode: fake(knownSpec("opencode")!),
      zcode: fake(knownSpec("zcode")!),
    };
    return {
      probe,
      run,
      codexProbe,
      codexRun,
      adapters: withCruiseAccounts(baseAdapters, config(), {
        CODEX_HOME: join(root, "codex-home"),
      }),
    };
  }

  it("preserves account labels without treating the separator as sensitive or revealing private names", () => {
    const fixture = adapters();
    const cfg = config();
    cfg.roles.plan = "codex";
    cfg.localAccounts = { codex: { automatic: true, order: [{ id: "codex", label: "默认账号" }] } };
    expect(cruiseRoles(fixture.adapters, cfg).plan).toMatchObject([
      { label: "Codex · 默认账号" },
      { label: "Codex (codex-work)", inheritsSelection: true },
    ]);
    cfg.localAccounts.codex!.order[0]!.label = "工作 · sk-private";
    expect(cruiseRoles(fixture.adapters, cfg).plan[0]?.label).toBe("Codex · 已隐藏");
  });
  it("shows configured models, effective effort and ordered fallbacks for configured roles", () => {
    const fixture = adapters();
    const roles = cruiseRoles(fixture.adapters, config());
    expect(roles).toEqual({
      plan: [
        { label: "规划审查", model: "deepseek-v4.1-flash", effort: "xhigh" },
        { label: "Codex", model: "gpt-6.3-astra", effort: "medium" },
        { label: "Codex (codex-work)", model: "gpt-6.3-astra", effort: "medium" },
      ],
      implement: [
        { label: "开发主力", model: "opencode-go/glm-5", effort: "max" },
        { label: "OpenCode", modelDefault: "auto", effortDefault: "default" },
        { label: "ZCode", model: "zcode-local-model", effortDefault: "local" },
        {
          label: "本机备用 Agent 的非常非常长的名字",
          modelDefault: "default",
          effortDefault: "default",
        },
      ],
      review: [
        { label: "审查专家", model: "deepseek-v4.1-flash", effort: "xhigh" },
        { label: "Codex", model: "gpt-6.3-astra", effort: "medium" },
        { label: "Codex (codex-work)", model: "gpt-6.3-astra", effort: "medium" },
        { label: "备用审查", model: "backup-model", effort: "xhigh" },
      ],
    });
    expect(fixture.probe).not.toHaveBeenCalled();
    expect(fixture.run).not.toHaveBeenCalled();
    expect(fixture.codexProbe).not.toHaveBeenCalled();
    expect(fixture.codexRun).not.toHaveBeenCalled();
    const projected = JSON.stringify(roles);
    expect(projected).not.toContain(root);
    expect(projected).not.toContain(base);
    expect(projected).not.toContain("private-");
  });

  it("ignores invalid or inapplicable reasoning effort instead of presenting it as configured", () => {
    const invalid = config();
    invalid.efforts.codex = "adaptive";
    invalid.efforts.opencode = "focused";
    const roles = cruiseRoles(adapters().adapters, invalid);
    expect(roles.plan[1]).toEqual({
      label: "Codex",
      model: "gpt-6.3-astra",
      effortDefault: "default",
    });
    expect(roles.plan[2]).toEqual({
      label: "Codex (codex-work)",
      model: "gpt-6.3-astra",
      effortDefault: "default",
    });
    expect(roles.implement[1]).toEqual({
      label: "OpenCode",
      modelDefault: "auto",
      effortDefault: "default",
    });
    expect(roles.implement[2]).toEqual({
      label: "ZCode",
      model: "zcode-local-model",
      effortDefault: "local",
    });
  });

  it("shows only project-known effort levels for agents without a fixed schema", () => {
    const fixture = adapters();
    const unknown = config();
    unknown.efforts.planner = "apitoken";
    unknown.efforts.backup = "focused";
    const roles = cruiseRoles(fixture.adapters, unknown);
    expect(roles.plan[0]).toEqual({
      label: "规划审查",
      model: "deepseek-v4.1-flash",
      effortDefault: "default",
    });
    expect(roles.review[3]).toEqual({
      label: "备用审查",
      model: "backup-model",
      effortDefault: "default",
    });
    expect(JSON.stringify(roles)).not.toMatch(/apitoken|focused/);

    for (const level of ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]) {
      const known = config();
      known.efforts.planner = level;
      expect(cruiseRoles(fixture.adapters, known).plan[0]).toEqual({
        label: "规划审查",
        model: "deepseek-v4.1-flash",
        effort: level,
      });
    }
  });

  it("preserves simple labels, provider/model IDs and numeric versions", () => {
    for (const sample of plainCandidates) {
      const id = "local-path";
      const declaration = { command: ["private-runner"], label: sample.label };
      const agent = {
        spec: declaredSpec(id, declaration),
        probe: vi.fn(async () => {
          throw new Error("preview must not probe");
        }),
        run: vi.fn(async () => {
          throw new Error("preview must not run");
        }),
      } as unknown as AgentAdapter;
      const cfg = configSchema.parse({
        agents: { [id]: declaration },
        roles: { plan: id, implement: id, review: id },
        autopilotFallbacks: { plan: [], implement: [], review: [] },
        models: { [id]: sample.model },
        efforts: { [id]: sample.effort },
      });
      const roles = cruiseRoles({ [id]: agent }, cfg);
      expect(roles.plan[0]).toEqual({
        label: sample.label,
        model: sample.model,
        effort: sample.effort,
      });
      expect(JSON.stringify(roles)).not.toContain("已隐藏");
      expect(agent.probe).not.toHaveBeenCalled();
      expect(agent.run).not.toHaveBeenCalled();
    }
  });

  it("shows the first usable account's catalog without mixing accounts or changing the queue", async () => {
    const cfg = configSchema.parse({
      roles: { plan: "codex" },
      localAccounts: {
        codex: {
          automatic: true,
          order: [
            { id: "codex", label: "Main" },
            { id: "codex-local-abcdef1234567890", label: "Work" },
          ],
        },
      },
    });
    let used = 100;
    const account = (model: string): AgentAdapter => ({
      spec: { ...knownSpec("codex")!, settingsFrom: "codex" },
      probe: async () => ({
        version: "1",
        authenticated: true,
        models: [model],
        quota: {
          status: "ok",
          windows: [{ name: "weekly", usedPercent: model === "main-model" ? used : 0 }],
        },
      }),
      run: async () => {
        throw new Error("a preview cannot dispatch");
      },
    });
    const adapters = {
      codex: account("main-model"),
      "codex-local-abcdef1234567890": account("work-model"),
    };
    const team = prepareTeam(root, { config: cfg, adapters });
    const list = async () =>
      (
        await cruiseCatalog(
          team,
          { token: team.preview.token, agent: 0 },
          new AbortController().signal,
        )
      ).map((item) => item.id);
    expect(await list()).toEqual(["work-model"]);
    used = 20;
    expect(await list()).toEqual(["main-model"]);
    expect(cfg.localAccounts?.codex?.order[0]?.id).toBe("codex");
  });

  it("matches dispatch queues, standby priority and account inheritance", () => {
    const fixture = adapters();
    const cfg = config();
    cfg.standbyReviewer = "backup";
    cfg.autopilotFallbacks = {
      plan: ["codex"],
      implement: ["opencode", "zcode", "local"],
      review: ["codex"],
    };
    expect(requireAutopilotRoles(fixture.adapters, { config: cfg })).toEqual({
      plan: ["planner", "codex", "codex-work"],
      implement: ["worker", "opencode", "zcode", "local"],
      review: ["reviewer", "backup", "codex", "codex-work"],
    });
    const roles = cruiseRoles(fixture.adapters, cfg);
    expect(roles.review).toEqual([
      { label: "审查专家", model: "deepseek-v4.1-flash", effort: "xhigh" },
      { label: "备用审查", model: "backup-model", effort: "xhigh" },
      { label: "Codex", model: "gpt-6.3-astra", effort: "medium" },
      { label: "Codex (codex-work)", model: "gpt-6.3-astra", effort: "medium" },
    ]);
    expect(roles.plan).toEqual([
      { label: "规划审查", model: "deepseek-v4.1-flash", effort: "xhigh" },
      { label: "Codex", model: "gpt-6.3-astra", effort: "medium" },
      { label: "Codex (codex-work)", model: "gpt-6.3-astra", effort: "medium" },
    ]);
  });

  it("redacts local model paths while preserving provider/model identifiers", () => {
    const fixture = adapters();
    const paths = config();
    paths.models.planner = "/Users/example/models/planner.gguf";
    paths.models.reviewer = "C:\\Users\\example\\models\\reviewer.gguf";
    paths.efforts.planner = "/private/tmp/reasoning-profile";
    const roles = cruiseRoles(fixture.adapters, paths);
    expect(roles.plan[0]).toEqual({
      label: "规划审查",
      model: "已隐藏",
      effort: "已隐藏",
    });
    expect(roles.implement[0]).toEqual({
      label: "开发主力",
      model: "opencode-go/glm-5",
      effort: "max",
    });
    expect(roles.review[0]).toEqual({
      label: "审查专家",
      model: "已隐藏",
      effort: "xhigh",
    });
    const projected = JSON.stringify(roles);
    expect(projected).not.toContain("/Users/example");
    expect(projected).not.toContain("reviewer.gguf");
    expect(projected).not.toContain("reasoning-profile");
  });

  it("hides embedded local paths and traversal in labels, models and efforts", () => {
    const fixture = adapters();
    const paths = config();
    paths.roles = {
      plan: "local-path",
      implement: "local-path",
      review: "local-path",
    };
    paths.autopilotFallbacks = { plan: [], implement: [], review: [] };
    paths.models["local-path"] = "models/../private/weights.gguf";
    paths.efforts["local-path"] = "profiles/../private/effort-profile";
    const roles = cruiseRoles(fixture.adapters, paths);
    const hidden = {
      label: "已隐藏",
      model: "已隐藏",
      effort: "已隐藏",
    };
    expect(roles).toEqual({
      plan: [hidden],
      implement: [hidden],
      review: [hidden],
    });
    const projected = JSON.stringify(roles);
    expect(projected).not.toContain("private/runner");
    expect(projected).not.toContain("weights.gguf");
    expect(projected).not.toContain("effort-profile");
    expect(projected).not.toContain("../");
  });

  it("hides embedded platform paths and credentials without hiding normal candidates", () => {
    const fixture = adapters();
    const samples = [
      "/example/private-secret/runner",
      "C:\\Users\\private-secret\\runner",
      "D:/work/private-secret/runner",
      "\\\\server\\share\\private-secret\\runner",
      "//server/share/private-secret/runner",
      "~/private-secret/runner",
      "~user/private-secret/runner",
      "$HOME/private-secret/runner",
      "${HOME}/private-secret/runner",
      "%USERPROFILE%/private-secret/runner",
      "./private-secret/runner",
      "../private-secret/runner",
      "本机开发 (./private-secret/runner)",
      "本机开发 (../private-secret/runner)",
      "models/../private-secret/weights.gguf",
      "models\\..\\private-secret\\weights.gguf",
      "本机开发 (/example/private-secret/runner)",
    ];
    for (const sample of samples) {
      const paths = config();
      paths.models.planner = sample;
      const roles = cruiseRoles(fixture.adapters, paths);
      expect(roles.plan[0]).toEqual({
        label: "规划审查",
        model: "已隐藏",
        effort: "xhigh",
      });
      expect(JSON.stringify(roles)).not.toContain("private-secret");
    }

    const secrets = config();
    secrets.models.planner = "Bearer secret-token-123";
    secrets.efforts.planner = "api_key=" + sampleKey;
    const sampleToken = "12345678".repeat(2);
    secrets.models.worker = "sk-" + sampleToken;
    const redacted = cruiseRoles(fixture.adapters, secrets);
    expect(redacted.plan[0]).toEqual({
      label: "规划审查",
      model: "已隐藏",
      effort: "已隐藏",
    });
    expect(redacted.implement[0]).toEqual({
      label: "开发主力",
      model: "已隐藏",
      effort: "max",
    });
    const serialized = JSON.stringify(redacted);
    for (const probe of ["secret-token-123", sampleKey, sampleToken])
      expect(serialized).not.toContain(probe);

    const normal = config();
    normal.roles = {
      plan: "slash-label",
      implement: "slash-label",
      review: "slash-label",
    };
    normal.autopilotFallbacks = { plan: [], implement: [], review: [] };
    normal.models["slash-label"] = "hf.co/org/model";
    normal.efforts["slash-label"] = "xhigh";
    const preserved = cruiseRoles(fixture.adapters, normal);
    expect(preserved.plan[0]).toEqual({
      label: "开发/审查",
      model: "hf.co/org/model",
      effort: "xhigh",
    });
  });

  it("replaces unsafe values as a whole unless every field matches a plain allowlist", () => {
    const hidden = "已隐藏";
    const cases = [
      {
        field: "label",
        value: "本机开发「/example/private/runner」",
        leaks: ["本机开发", "example/private/runner"],
      },
      {
        field: "label",
        value: "本机开发|/example/private/runner",
        leaks: ["本机开发", "example/private/runner"],
      },
      ...Object.values(credentialProbes).map((probe) => ({
        field: "label" as const,
        value: `${plainLabel} ${probe}`,
        leaks: [plainLabel, ...probe.split(" ")],
      })),
      {
        field: "label",
        value: "Authorization: Basic dXNlcjpwYXNz",
        leaks: ["Authorization", "Basic", "dXNlcjpwYXNz"],
      },
      {
        field: "label",
        value: "--api-key example-key-123",
        leaks: ["api-key", "example-key-123"],
      },
      {
        field: "label",
        value: "Worker --auth dXNlcjpwYXNz",
        leaks: ["Worker", "--auth", "auth", "dXNlcjpwYXNz"],
      },
      {
        field: "label",
        value: "本机开发 private-weights.gguf",
        leaks: ["本机开发", "private-weights", "weights.gguf"],
      },
      {
        field: "label",
        value: "本机开发 private-weights.tflite",
        leaks: ["本机开发", "private-weights", "tflite"],
      },
      {
        field: "label",
        value: "本机开发（GITHUB_TOKEN dXNlcjpwYXNz）",
        leaks: ["本机开发", "GITHUB_TOKEN", "dXNlcjpwYXNz"],
      },
      {
        field: "label",
        value: "本机开发（Private-Weights.GGUF）",
        leaks: ["本机开发", "Private-Weights", "GGUF"],
      },
      {
        field: "label",
        value: "本机开发（-X）",
        leaks: ["本机开发", "-X"],
      },
      {
        field: "label",
        value: "开发 --AUTH dXNlcjpwYXNz",
        leaks: ["--AUTH", "AUTH", "dXNlcjpwYXNz"],
      },
      {
        field: "label",
        value: "开发 C:\\Users\\private\\runner",
        leaks: ["Users", "private", "runner"],
      },
      {
        field: "label",
        value: "开发 ../private/runner",
        leaks: ["../", "private", "runner"],
      },
      {
        field: "model",
        value: "/Users/private/models/runner.gguf",
        leaks: ["/Users", "private", "runner.gguf"],
      },
      {
        field: "model",
        value: "C:\\Users\\private\\models\\runner.gguf",
        leaks: ["Users", "private", "runner.gguf"],
      },
      {
        field: "model",
        value: "models/../private/weights.gguf",
        leaks: ["../", "private", "weights.gguf"],
      },
      {
        field: "model",
        value: "private-weights.GGUF",
        leaks: ["private-weights", "GGUF"],
      },
      {
        field: "model",
        value: "models/private-weights.tflite",
        leaks: ["models", "private-weights", "tflite"],
      },
      {
        field: "model",
        value: credentialProbes.basic,
        leaks: ["Basic", "dTpw"],
      },
      {
        field: "model",
        value: credentialProbes.auth,
        leaks: ["Auth", "dTpw"],
      },
      {
        field: "model",
        value: credentialProbes.apiToken,
        leaks: ["apiToken", "dTpw"],
      },
      {
        field: "model",
        value: credentialProbes.apiTokenUpper,
        leaks: ["APITOKEN", "dTpw"],
      },
      {
        field: "model",
        value: "Authorization: Basic dXNlcjpwYXNz",
        leaks: ["Authorization", "Basic", "dXNlcjpwYXNz"],
      },
      {
        field: "model",
        value: "--api-key example-key-123",
        leaks: ["api-key", "example-key-123"],
      },
      {
        field: "model",
        value: "sk-1234567890abcdef",
        leaks: ["sk-", "1234567890abcdef"],
      },
      {
        field: "model",
        value: "sk-abc",
        leaks: ["sk-", "abc"],
      },
      {
        field: "effort",
        value: credentialProbes.basic,
        leaks: ["Basic", "dTpw"],
      },
      {
        field: "effort",
        value: credentialProbes.auth,
        leaks: ["Auth", "dTpw"],
      },
      {
        field: "effort",
        value: credentialProbes.apiToken,
        leaks: ["apiToken", "dTpw"],
      },
      {
        field: "effort",
        value: "ApiToken dTpw",
        leaks: ["ApiToken", "dTpw"],
      },
      {
        field: "effort",
        value: "api_key=" + sampleKey,
        leaks: ["api_key", sampleKey],
      },
      {
        field: "effort",
        value: "--api-key example-key-123",
        leaks: ["api-key", "example-key-123"],
      },
      {
        field: "effort",
        value: "ghp_1234567890abcdef",
        leaks: ["ghp_", "1234567890abcdef"],
      },
      {
        field: "effort",
        value: "ghp_x",
        leaks: ["ghp_", "ghp_x"],
      },
    ] as const;
    for (const sample of cases) {
      const id = "local-path";
      const declaration = {
        command: ["private-runner"],
        label: sample.field === "label" ? sample.value : plainLabel,
      };
      const agent = {
        spec: declaredSpec(id, declaration),
        probe: vi.fn(async () => {
          throw new Error("preview must not probe");
        }),
        run: vi.fn(async () => {
          throw new Error("preview must not run");
        }),
      } as unknown as AgentAdapter;
      const cfg = configSchema.parse({
        agents: { [id]: declaration },
        roles: { plan: id, implement: id, review: id },
        autopilotFallbacks: { plan: [], implement: [], review: [] },
        ...(sample.field === "model" && { models: { [id]: sample.value } }),
        ...(sample.field === "effort" && { efforts: { [id]: sample.value } }),
      });
      const roles = cruiseRoles({ [id]: agent }, cfg);
      expect(roles.plan[0]![sample.field]).toBe(hidden);
      if (sample.field !== "label") expect(roles.plan[0]!.label).toBe(plainLabel);
      const projected = JSON.stringify(roles);
      for (const leak of sample.leaks) expect(projected).not.toContain(leak);
      expect(agent.probe).not.toHaveBeenCalled();
      expect(agent.run).not.toHaveBeenCalled();
    }
  });

  it("sanitizes label fallbacks and keeps normal fallback ids", () => {
    const fixture = adapters();
    const stub = vi.fn(async () => {
      throw new Error("preflight must not run");
    });
    const fallbackAdapters = {
      ...fixture.adapters,
      "fallback-agent": {
        spec: declaredSpec("fallback-agent", { command: ["private"], label: "   " }),
        probe: stub,
        run: stub,
      } as unknown as AgentAdapter,
      "../local-fallback": {
        spec: declaredSpec("../local-fallback", { command: ["private"], label: "" }),
        probe: stub,
        run: stub,
      } as unknown as AgentAdapter,
    };
    const fallback = config();
    fallback.roles = {
      plan: "fallback-agent",
      implement: "fallback-agent",
      review: "fallback-agent",
    };
    fallback.autopilotFallbacks = { plan: [], implement: [], review: [] };
    fallback.models = {};
    fallback.efforts = {};
    expect(cruiseRoles(fallbackAdapters, fallback).plan).toEqual([
      { label: "fallback-agent", modelDefault: "default", effortDefault: "default" },
    ]);
    fallback.roles = {
      plan: "../local-fallback",
      implement: "../local-fallback",
      review: "../local-fallback",
    };
    expect(cruiseRoles(fallbackAdapters, fallback).plan).toEqual([
      { label: "已隐藏", modelDefault: "default", effortDefault: "default" },
    ]);
  });
});
