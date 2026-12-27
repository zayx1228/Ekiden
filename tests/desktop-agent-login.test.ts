import { mkdirSync, mkdtempSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, it, vi } from "vitest";
import { spawn } from "node-pty";

import { CodexAdapter } from "../src/adapters/codex.js";
import { OpenCodeAdapter } from "../src/adapters/opencode.js";
import { OpenCodeServer } from "../src/adapters/opencode-server.js";
import { AgentFailure, quotaUnavailable } from "../src/adapters/types.js";
import { DesktopController } from "../src/desktop/controller.js";
import { runAgentLogin } from "../src/desktop/agent-login.js";
import { Store } from "../src/store.js";
import { accountProject, restoreAccounts } from "../src/local-accounts.js";
import { accountQueue } from "../src/accounts.js";
import { parseConfig } from "../src/config.js";
import { autopilotRoles } from "../src/autopilot-round.js";
import { declaredAcpAdapters } from "../src/runtime.js";
import { registered } from "./helpers/agents.js";

vi.mock("node-pty", () => ({ spawn: vi.fn() }));

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

function fakeTerminal() {
  let output: (text: string) => void;
  let exit: (event: { exitCode: number }) => void;
  const kill = vi.fn(() => exit({ exitCode: 1 }));
  vi.mocked(spawn, { partial: true }).mockReturnValue({
    onData: (listener) => {
      output = listener;
      return { dispose: () => (output = vi.fn()) };
    },
    onExit: (listener) => {
      exit = listener;
      return { dispose: vi.fn() };
    },
    write: vi.fn(),
    kill,
  });
  return {
    write: (text: string) => output(text),
    end: (exitCode: number) => exit({ exitCode }),
    kill,
  };
}

it("discovers local tools on request and signs in before the first project", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ekiden-setup-"));
  const controller = new DesktopController(new Store(dir), {});
  const loginCommand = vi.fn(() => ({ file: "local", args: ["login"] }));
  const probe = vi.fn(async () => ({
    version: "1",
    authenticated: false,
    models: [],
    quota: quotaUnavailable("Sign in", true),
  }));
  const run = vi.fn();
  const local = registered({ relay: { probe, loginCommand, run } });
  try {
    // Even a project declaration in the state directory must not be loaded.
    writeFileSync(join(dir, "ekiden.json"), "{bad");
    expect(controller.view().agents).toHaveLength(0);
    await expect(controller.quotas()).resolves.toMatchObject({ probes: {} });
    controller.discoverLocalAgents(() => local);
    expect(controller.lightAgents().map((a) => a.id)).toEqual(["relay"]);
    expect(controller.view().workspace).toBeNull();
    expect(controller.view().agents.map((a) => a.id)).toEqual(["relay"]);
    expect(probe).not.toHaveBeenCalled();
    expect(await controller.loginAgent("relay", vi.fn())).toBe("unavailable");
    const { probes } = await controller.quotas();
    expect(probes.relay?.canLogin).toBe(true);
    expect(probe).toHaveBeenCalledWith(dir, expect.any(AbortSignal));
    const replacement = vi.fn();
    controller.discoverLocalAgents(() =>
      registered({
        relay: { probe, loginCommand: replacement, run },
        other: { probe, run },
      }),
    );
    const terminal = fakeTerminal();
    const pending = controller.loginAgent("relay", vi.fn());
    terminal.end(0);
    expect(await pending).toBe("completed");
    expect(loginCommand).toHaveBeenCalledWith(dir);
    expect(replacement).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(controller.view().projects).toHaveLength(0);
  } finally {
    await controller.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("rejects stale Welcome and project account requests before invoking any adapter", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ekiden-account-scope-"));
  const controller = new DesktopController(new Store(dir), {});
  const invoke = vi.fn();
  try {
    controller.withAccountScope({ root: null }, invoke);
    expect(invoke).toHaveBeenCalledExactlyOnceWith(undefined);
    invoke.mockClear();
    controller.attach({ cwd: dir, root: dir });
    for (const input of [
      { root: null },
      { root: null, payload: "relay" },
      { root: "other" },
      {},
      undefined,
    ]) {
      expect(() => controller.withAccountScope(input, invoke)).toThrow();
    }
    expect(invoke).not.toHaveBeenCalled();
    controller.withAccountScope({ root: dir, payload: "relay" }, invoke);
    expect(invoke).toHaveBeenCalledExactlyOnceWith("relay");
  } finally {
    await controller.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("only the adapter that offered login can launch it, even after project overrides", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "ekiden-login-"));
  const loginCommand = vi.fn(() => ({
    file: "trusted-agent",
    args: ["connect"],
    deviceCode: /Code: ([A-Z0-9-]+)/,
  }));
  const probe = vi.fn(async () => ({
    version: "1",
    authenticated: true,
    models: ["local"],
    quota: quotaUnavailable("连接工作区", true),
  }));
  const fake = { loginCommand, probe, run: vi.fn() };
  const adapters = registered({
    relay: fake,
    blocked: {
      ...fake,
      probe: async () => {
        throw new AgentFailure("permission", "private error");
      },
    },
    expired: {
      ...fake,
      probe: async () => {
        throw new AgentFailure("auth", "private error");
      },
    },
    manual: { probe, run: vi.fn() },
  });
  const controller = new DesktopController(new Store(join(cwd, "state")), adapters, {
    cwd,
    root: cwd,
  });
  const code = vi.fn();
  try {
    expect(await controller.loginAgent("relay", code)).toBe("unavailable");
    const { probes } = await controller.quotas();
    expect(probes.relay?.canLogin).toBe(true);
    expect(probes.expired?.canLogin).toBe(true);
    expect(probes.blocked?.canLogin).toBeUndefined();
    expect(probes.manual?.canLogin).toBeUndefined();
    for (const agent of ["constructor", "blocked", "manual", "invalid"])
      expect(await controller.loginAgent(agent, code)).toBe("unavailable");
    await expect(
      controller.loginAgent({ agent: "relay", command: "wrong" }, code),
    ).rejects.toThrow();
    const terminal = fakeTerminal();
    const pending = controller.loginAgent("relay", code);
    terminal.write("Code: ABCD-1234\n");
    expect(code).toHaveBeenCalledExactlyOnceWith("relay", "ABCD-1234");
    expect(await controller.loginAgent("relay", code)).toBe("busy");
    controller.cancelAgentLogin("expired");
    expect(terminal.kill).not.toHaveBeenCalled();
    terminal.end(0);
    expect(await pending).toBe("completed");
    expect(await controller.loginAgent("relay", code)).toBe("unavailable");
    await controller.quotas();
    writeFileSync(
      join(cwd, "ekiden.json"),
      JSON.stringify({ agents: { relay: { command: ["another"] } } }),
    );
    expect(await controller.loginAgent("relay", code)).toBe("unavailable");
    expect(loginCommand).toHaveBeenCalledExactlyOnceWith(cwd);
    expect(fake.run).not.toHaveBeenCalled();
  } finally {
    await controller.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});

it("runs the Console device flow in a private terminal and forwards only the device code", async () => {
  const term = fakeTerminal();
  const code = vi.fn();
  const abort = new AbortController();
  const adapter = new OpenCodeAdapter(process.execPath);
  const login = () => runAgentLogin("console", adapter, process.cwd(), abort.signal, code);
  const pending = login();
  expect(await login()).toBe("busy");
  expect(vi.mocked(spawn).mock.calls[0]?.slice(0, 2)).toEqual([
    process.execPath,
    ["auth", "login", "opencode", "--method", "device", "--standalone"],
  ]);
  term.write("Authorization: secret\nEnter co");
  term.write("de: \x1b[32mABCD-1234\x1b[0m\r\nhttps://example.invalid/private\n");
  term.write("Enter code: ABCD-9999\n");
  expect(code).toHaveBeenCalledExactlyOnceWith("ABCD-1234");
  abort.abort();
  expect(await pending).toBe("cancelled");
  expect(term.kill).toHaveBeenCalledOnce();
});

it("manages isolated logins across windows and restores the original order without sharing credentials", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "ekiden-accounts-"));
  const dir = join(cwd, "state");
  const store = new Store(dir);
  const second = new Store(dir);
  const adapters = { codex: new CodexAdapter(process.execPath) };
  const controller = new DesktopController(store, adapters, { cwd, root: cwd });
  const edit = (action: object) =>
    controller.changeAccount({ provider: "codex", ...action }, vi.fn());
  const probe = vi.spyOn(CodexAdapter.prototype, "probe").mockResolvedValue({
    authenticated: true,
    models: [],
    version: "fixture",
    quota: { status: "ok", windows: [{ name: "weekly", usedPercent: 42 }] },
  });
  try {
    vi.stubEnv("OPENAI_API_KEY", "never-forward");
    await expect(edit({ action: "add", label: "Work", home: cwd })).rejects.toThrow();
    expect(spawn).not.toHaveBeenCalled();
    const tty = fakeTerminal();
    const cancelled = edit({ action: "add", label: "Work" });
    controller.cancelAgentLogin("codex");
    tty.end(1);
    expect(await cancelled).toBe("cancelled");
    expect(store.accounts()).toEqual({});
    const pending = edit({ action: "add", label: "Work" });
    expect(second.accounts()).toEqual({});
    tty.end(0);
    expect(await pending).toBe("completed");
    const [row] = second.accounts().codex!.order;
    const id = row!.id;
    const env = vi.mocked(spawn).mock.calls.at(-1)![2]?.env;
    // Account homes use the resolved location, including when macOS aliases /var.
    expect(env?.CODEX_HOME).toBe(await realpath(join(dir, "accounts", id)));
    expect(env?.OPENAI_API_KEY).toBeUndefined();
    const reading = await controller.quotas();
    expect(reading.accounts?.codex?.order[0]).toEqual({ id, label: "Work" });
    expect(Object.keys(reading.probes).sort()).toEqual(["codex", id]);
    expect(JSON.stringify(reading)).not.toContain(JSON.stringify(dir).slice(1, -1));
    expect(JSON.stringify(reading)).not.toContain("never-forward");
    const config = parseConfig({
      roles: { plan: "codex" },
      autopilotFallbacks: { plan: ["zcode"] },
    });
    const launch = accountProject(second, { config, adapters });
    expect(autopilotRoles(launch).plan).toEqual([id, "codex", "zcode"]);
    expect(() => parseConfig(launch.config)).toThrow(/localAccounts/);
    expect(launch.adapters[id]!.spec.settingsFrom).toBe("codex");
    await edit({ action: "prefer", id: "codex" });
    second.changeAccount({ provider: "codex", action: "rename", id, label: "Other" });
    await edit({ action: "automatic", enabled: false });
    expect(store.accounts().codex!.order[1]!.label).toBe("Other");
    expect(accountQueue(accountProject(store, { config, adapters }).config, "codex")).toEqual([
      "codex",
    ]);
    expect(restoreAccounts(second, adapters, launch.config)[id]!.spec.label).toContain("Work");
    rmdirSync(join(dir, "accounts", id));
    expect(() => restoreAccounts(second, {}, launch.config)).toThrow(/不支持独立登录/);
    const missing = restoreAccounts(second, adapters, launch.config);
    expect(missing[id]!.spec.settingsFrom).toBe("codex");
    await expect(missing[id]!.probe(cwd)).rejects.toMatchObject({ kind: "configuration" });
    expect(missing[id]!.loginCommand).toBeUndefined();
    expect(missing.codex).toBe(adapters.codex);
    await expect(edit({ action: "remove", id: "codex" })).rejects.toThrow();
    await edit({ action: "remove", id });
    expect(() => restoreAccounts(second, adapters, launch.config)).toThrow(/已移除/);
    writeFileSync(
      join(cwd, "ekiden.json"),
      JSON.stringify({ agents: { codex: { command: ["untrusted"] } } }),
    );
    expect(await edit({ action: "add", label: "No" })).toBe("unavailable");
    expect(spawn).toHaveBeenCalledTimes(2);
  } finally {
    probe.mockRestore();
    second.close();
    await controller.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});

it("scopes Claude Code sign-in to the trusted catalog integration and filters inherited tokens", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "ekiden-claude-"));
  const store = new Store(join(cwd, "state"));
  const bin = join(cwd, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, process.platform === "win32" ? "claude.exe" : "claude"), "", {
    mode: 0o700,
  });
  vi.stubEnv("PATH", bin);
  vi.stubEnv("ANTHROPIC_API_KEY", "private");
  vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "private");
  const agents = { claude: { command: ["npx", "@agentclientprotocol/claude-agent-acp"] } };
  writeFileSync(join(cwd, "ekiden.json"), JSON.stringify({ agents }));
  const controller = new DesktopController(store, {}, { cwd, root: cwd });
  const add = () =>
    controller.changeAccount({ provider: "claude", action: "add", label: "Team" }, vi.fn());
  try {
    const tty = fakeTerminal();
    const pending = add();
    tty.end(0);
    expect(await pending).toBe("completed");
    const id = store.accounts().claude!.order[0]!.id;
    const launch = accountProject(store, {
      config: parseConfig({ agents }),
      adapters: declaredAcpAdapters(agents),
    });
    const command = launch.adapters[id]!.loginCommand!(cwd);
    expect(command.args).toEqual(["auth", "login"]);
    expect(command.env?.CLAUDE_CONFIG_DIR).toBe(
      await realpath(join(store.directory, "accounts", id)),
    );
    expect(command.env?.ANTHROPIC_API_KEY).toBeUndefined();
    expect(command.env?.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(launch.adapters[id]!.spec.billing.pool).toBe(id);
    writeFileSync(
      join(cwd, "ekiden.json"),
      JSON.stringify({ agents: { claude: { ...agents.claude, env: { CLAUDE_CONFIG_DIR: cwd } } } }),
    );
    expect(await add()).toBe("unavailable");
    expect(spawn).toHaveBeenCalledOnce();
  } finally {
    await controller.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});

it("uses the same private OpenCode database for device login and the execution server", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "ekiden-go-"));
  const store = new Store(join(cwd, "state"));
  const adapters = { opencode: new OpenCodeAdapter(process.execPath) };
  const controller = new DesktopController(store, adapters, { cwd, root: cwd });
  const server = vi.spyOn(OpenCodeServer, "open").mockRejectedValue(new Error("stop before model"));
  try {
    vi.stubEnv("OPENCODE_DB", join(cwd, "shared.db"));
    vi.stubEnv("OPENCODE_AUTH_CONTENT", "private");
    const tty = fakeTerminal();
    const code = vi.fn();
    const pending = controller.changeAccount(
      { provider: "opencode", action: "add", label: "Team" },
      code,
    );
    tty.write("Enter code: ABCD-1234\n");
    expect(code).toHaveBeenCalledWith("opencode", "ABCD-1234");
    tty.end(0);
    expect(await pending).toBe("completed");
    const id = store.accounts().opencode!.order[0]!.id;
    const launch = accountProject(store, { config: parseConfig({}), adapters });
    const profile = launch.adapters[id]!;
    const home = await realpath(join(store.directory, "accounts", id));
    const scoped = {
      OPENCODE_DB: join(home, "opencode.db"),
      XDG_DATA_HOME: join(home, "data"),
      XDG_CONFIG_HOME: join(home, "config"),
    };
    const env = vi.mocked(spawn).mock.calls[0]![2]?.env;
    expect(env).toMatchObject(scoped);
    expect(env?.OPENCODE_AUTH_CONTENT).toBeUndefined();
    expect(profile.spec.billing.pool).toBe(id);
    expect(launch.adapters.opencode?.spec.billing.pool).toBe("opencode-go");
    await expect(
      profile.run({ cwd, role: "implement", prompt: "test" }, vi.fn(), AbortSignal.timeout(3000)),
    ).rejects.toThrow("stop before model");
    expect(server.mock.calls[0]?.[3]).toMatchObject(scoped);
  } finally {
    server.mockRestore();
    await controller.close();
    rmSync(cwd, { recursive: true, force: true });
  }
});

it("keeps Codex account selection and aborts an expired login without exposing CLI errors", async () => {
  vi.stubEnv("OPENAI_API_KEY", "sentinel");
  const adapter = new CodexAdapter(process.execPath).forAccount("review", tmpdir());
  const command = adapter.loginCommand(process.cwd());
  expect(command.args).toEqual(["login"]);
  expect(command.env.CODEX_HOME).toBe(tmpdir());
  expect(command.env.OPENAI_API_KEY).toBeUndefined();
  const term = fakeTerminal();
  const timer = new AbortController();
  const pending = runAgentLogin("review", adapter, process.cwd(), timer.signal, vi.fn());
  timer.abort(new DOMException("private detail", "TimeoutError"));
  expect(await pending).toBe("timeout");
  expect(term.kill).toHaveBeenCalledOnce();
});
