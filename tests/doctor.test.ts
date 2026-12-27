import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import * as statusModule from "../src/adapters/status.js";
import { program } from "../src/cli.js";
import * as discovery from "../src/discovery.js";
import * as runtime from "../src/runtime.js";
import { registered, type Unregistered } from "./helpers/agents.js";

const base = realpathSync(tmpdir());
const dirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true });
});

function tempDir(prefix = "ekiden-doctor-"): string {
  const dir = mkdtempSync(join(base, prefix));
  dirs.push(dir);
  return dir;
}

it("parses script arguments when an Electron executable hosts the CLI as Node", () => {
  // Match the packaged runtime without requiring a downloaded Electron binary in CI.
  const script = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--import",
      'data:text/javascript,Object.defineProperty(process.versions,"electron",{value:"44.0.0"})',
      script,
      "--state-dir",
      join(tempDir(), "中文 state"),
      "doctor",
      "--runtime-only",
      "--json",
    ],
    {
      encoding: "utf8",
      windowsHide: true,
      timeout: 15_000,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    },
  );
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toMatchObject({ runtime: { sqliteAvailable: true } });
});

/** A project directory, optionally already holding a ekiden.json. */
function project(config?: unknown): string {
  const root = tempDir();
  if (config !== undefined) {
    const text = typeof config === "string" ? config : JSON.stringify(config, null, 2);
    writeFileSync(join(root, "ekiden.json"), text);
  }
  return root;
}

interface CliResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

async function cli(args: string[]): Promise<CliResult> {
  const out: string[] = [];
  const err: string[] = [];
  const log = vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => {
    out.push(parts.map(String).join(" "));
  });
  const error = vi.spyOn(console, "error").mockImplementation((...parts: unknown[]) => {
    err.push(parts.map(String).join(" "));
  });
  const previous = process.exitCode;
  process.exitCode = undefined;
  try {
    await program.parseAsync(["node", "cli.js", ...args]);
    return {
      stdout: out.join("\n"),
      stderr: err.join("\n"),
      exitCode: process.exitCode === undefined ? 0 : Number(process.exitCode),
    };
  } finally {
    process.exitCode = previous;
    log.mockRestore();
    error.mockRestore();
  }
}

interface ConfigCheckOutput {
  ok: boolean;
  path: string;
  error?: string;
  issues?: { path: string; message: string }[];
}

describe("doctor --config-only", () => {
  it("checks the default project config and reports the checked path", async () => {
    const root = project({
      roles: { plan: "codex", implement: "opencode", review: "codex" },
      testCommands: [["pnpm", "check"]],
    });
    const target = join(root, "ekiden.json");

    const human = await cli(["doctor", "--config-only", "--cwd", root]);
    expect(human.exitCode).toBe(0);
    expect(human.stderr).toBe("");
    expect(human.stdout).toContain(target);
    expect(human.stdout).toMatch(/Configuration OK/);

    const json = await cli(["doctor", "--config-only", "--cwd", root, "--json"]);
    expect(json.exitCode).toBe(0);
    expect(json.stderr).toBe("");
    expect(JSON.parse(json.stdout)).toEqual({ ok: true, path: target });
  });

  it("accepts a custom ACP declaration and hides config values and secrets", async () => {
    const secret = "fixture-secret-token-value";
    const root = project({
      agents: {
        "my-acp": {
          label: "My ACP",
          command: ["my-acp-server", "--acp"],
          env: { MY_AGENT_TOKEN: secret },
          permission: "allow",
        },
      },
      coordinator: "my-acp",
      roles: { plan: "my-acp", implement: "my-acp", review: "codex" },
      fallback: ["my-acp", "codex"],
      routes: { debugging: "my-acp" },
      models: { "my-acp": "fixture-model" },
    });
    const target = join(root, "ekiden.json");

    const result = await cli(["doctor", "--config-only", "--cwd", root, "--json"]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ ok: true, path: target });
    expect(result.stdout).not.toContain(secret);
    expect(result.stdout).not.toContain("my-acp-server");
    expect(result.stdout).not.toContain("MY_AGENT_TOKEN");
    expect(result.stdout).not.toContain("fixture-model");
  });

  it("checks an explicit --config path instead of the project default", async () => {
    const root = project("{ damaged default");
    const explicit = join(tempDir(), "cruise.json");
    writeFileSync(explicit, JSON.stringify({ timeoutSeconds: 60 }));

    const result = await cli([
      "doctor",
      "--config-only",
      "--cwd",
      root,
      "--config",
      explicit,
      "--json",
    ]);
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ ok: true, path: explicit });
  });

  it("fails on unknown Agent references with a locatable error and no secrets", async () => {
    const secret = "fixture-secret-token-value";
    const root = project({
      agents: {
        "my-acp": {
          command: ["my-acp-server"],
          env: { MY_AGENT_TOKEN: secret },
        },
      },
      roles: { plan: "codex", implement: "opencode", review: "codex" },
      fallback: ["does-not-exist"],
    });
    const target = join(root, "ekiden.json");

    const human = await cli(["doctor", "--config-only", "--cwd", root]);
    expect(human.exitCode).toBe(1);
    expect(human.stdout).toBe("");
    expect(human.stderr).toContain(target);
    expect(human.stderr).toContain("does-not-exist");
    expect(human.stderr).toContain("fallback");
    expect(human.stderr).not.toContain(secret);

    const json = await cli(["doctor", "--config-only", "--cwd", root, "--json"]);
    expect(json.exitCode).toBe(1);
    const report = JSON.parse(json.stdout) as ConfigCheckOutput;
    expect(report.ok).toBe(false);
    expect(report.path).toBe(target);
    expect(report.error).toContain("does-not-exist");
    expect(report.error).toContain("fallback");
    expect(json.stdout).not.toContain(secret);
    expect(json.stdout).not.toContain("my-acp-server");
  });

  it("enforces field boundaries through the shared config schema", async () => {
    const root = tempDir();
    const target = join(root, "ekiden.json");
    const valid: unknown[] = [
      { timeoutSeconds: 1 },
      { timeoutSeconds: 86_400 },
      { autopilotRepairLimit: 1 },
      { autopilotRepairLimit: 5 },
      { testCommands: [["pnpm", "check"]] },
    ];
    for (const config of valid) {
      writeFileSync(target, JSON.stringify(config));
      const result = await cli(["doctor", "--config-only", "--cwd", root, "--json"]);
      expect(result.exitCode, JSON.stringify(config)).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({ ok: true, path: target });
    }

    const invalid: [unknown, string][] = [
      [{ timeoutSeconds: 0 }, "timeoutSeconds"],
      [{ timeoutSeconds: 1.5 }, "timeoutSeconds"],
      [{ timeoutSeconds: 86_401 }, "timeoutSeconds"],
      [{ autopilotRepairLimit: 0 }, "autopilotRepairLimit"],
      [{ autopilotRepairLimit: 6 }, "autopilotRepairLimit"],
      [{ autopilotRepairLimit: 2.5 }, "autopilotRepairLimit"],
      [{ agents: { custom: { command: [] } } }, "agents.custom.command"],
      [{ testCommands: [[""]] }, "testCommands.0.0"],
    ];
    for (const [config, path] of invalid) {
      writeFileSync(target, JSON.stringify(config));
      const result = await cli(["doctor", "--config-only", "--cwd", root, "--json"]);
      expect(result.exitCode, JSON.stringify(config)).toBe(1);
      const report = JSON.parse(result.stdout) as ConfigCheckOutput;
      expect(report.ok).toBe(false);
      expect(report.path).toBe(target);
      expect(report.error).toBe("Configuration validation failed");
      expect(report.issues?.some((issue) => issue.path === path)).toBe(true);
    }
  });

  it("reports missing and malformed files without creating or modifying config", async () => {
    const missingRoot = project();
    const defaultTarget = join(missingRoot, "ekiden.json");
    const missingHuman = await cli(["doctor", "--config-only", "--cwd", missingRoot]);
    expect(missingHuman.exitCode).toBe(1);
    expect(missingHuman.stderr).toContain(defaultTarget);
    expect(missingHuman.stderr).toMatch(/not found/i);
    expect(existsSync(defaultTarget)).toBe(false);

    const explicit = join(missingRoot, "explicit.json");
    const missingJson = await cli([
      "doctor",
      "--config-only",
      "--cwd",
      missingRoot,
      "--config",
      explicit,
      "--json",
    ]);
    expect(missingJson.exitCode).toBe(1);
    expect(JSON.parse(missingJson.stdout)).toEqual({
      ok: false,
      path: explicit,
      error: "Configuration file not found",
    });
    expect(existsSync(explicit)).toBe(false);

    const secret = "fixture-secret-token-value";
    const broken = `{"agents":{"x":{"command":["my-acp-server"],"env":{"API_TOKEN":"${secret}"}}`;
    const root = project(broken);
    const target = join(root, "ekiden.json");
    const result = await cli(["doctor", "--config-only", "--cwd", root, "--json"]);
    expect(result.exitCode).toBe(1);
    const report = JSON.parse(result.stdout) as ConfigCheckOutput;
    expect(report.ok).toBe(false);
    expect(report.path).toBe(target);
    expect(report.error).toMatch(/Invalid JSON/);
    expect(result.stdout).not.toContain(secret);
    expect(result.stdout).not.toContain("my-acp-server");
    expect(readFileSync(target, "utf8")).toBe(broken);
  });

  it("does not leak raw JSON parse diagnostics in human or JSON output", async () => {
    const echo = "abcXYZ";
    const broken = `{"KEY":${echo}}`;
    const root = project(broken);
    const target = join(root, "ekiden.json");

    const human = await cli(["doctor", "--config-only", "--cwd", root]);
    expect(human.exitCode).toBe(1);
    expect(human.stdout).toBe("");
    expect(human.stderr).toContain(target);
    expect(human.stderr).toMatch(/Invalid JSON/);
    expect(human.stderr).not.toContain(echo);
    expect(human.stderr).not.toContain("KEY");

    const json = await cli(["doctor", "--config-only", "--cwd", root, "--json"]);
    expect(json.exitCode).toBe(1);
    const report = JSON.parse(json.stdout) as ConfigCheckOutput;
    expect(report.ok).toBe(false);
    expect(report.path).toBe(target);
    expect(report.error).toMatch(/^Invalid JSON\b/);
    expect(report.error).not.toContain(echo);
    expect(report.error).not.toContain("KEY");
    expect(json.stdout).not.toContain(echo);
    expect(json.stdout).not.toContain("KEY");
    expect(readFileSync(target, "utf8")).toBe(broken);
  });

  it.each(["line 1234", "column 5678", "position 9012", "position 42 (line 1 column 43)"])(
    "never treats echoed configuration values as parser locations (%s)",
    async (value) => {
      const root = project('{"agents":{"x":{"env":{"PIN":' + value + "}}}}");
      const human = await cli(["doctor", "--config-only", "--cwd", root]);
      expect(human.exitCode).toBe(1);
      expect(human.stderr.trim().split("\n").at(-1)?.trim()).toBe("Invalid JSON");
      const json = await cli(["doctor", "--config-only", "--cwd", root, "--json"]);
      expect(json.exitCode).toBe(1);
      expect(JSON.parse(json.stdout).error).toBe("Invalid JSON");
    },
  );

  it("rejects combining --config-only with --runtime-only before initializing Agents", async () => {
    const root = project({ timeoutSeconds: 60 });
    const createAdapters = vi.spyOn(runtime, "createAdapters").mockImplementation(() => {
      throw new Error("Config-only checks must not initialize agents");
    });

    await expect(cli(["doctor", "--config-only", "--runtime-only", "--cwd", root])).rejects.toThrow(
      /cannot be combined/,
    );
    await expect(
      cli(["doctor", "--runtime-only", "--config-only", "--cwd", root, "--json"]),
    ).rejects.toThrow(/cannot be combined/);
    expect(createAdapters).not.toHaveBeenCalled();
  });

  it("is read-only and avoids adapters, probes, discovery, network and state files", async () => {
    const secret = "fixture-secret-token-value";
    const root = project({
      agents: {
        "my-acp": {
          command: ["my-acp-server"],
          env: { MY_AGENT_TOKEN: secret },
        },
      },
      roles: { plan: "my-acp", implement: "my-acp", review: "codex" },
    });
    const target = join(root, "ekiden.json");
    const stateRoot = tempDir("ekiden-doctor-state-");
    const stateDir = join(stateRoot, "state");
    const entries = readdirSync(root).sort();
    const content = readFileSync(target, "utf8");
    const modified = statSync(target).mtimeMs;

    const createAdapters = vi.spyOn(runtime, "createAdapters").mockImplementation(() => {
      throw new Error("Config-only checks must not initialize agents");
    });
    const probeAgents = vi.spyOn(statusModule, "probeAgents").mockImplementation(async () => {
      throw new Error("Config-only checks must not probe agents");
    });
    const discoverAgents = vi.spyOn(discovery, "discoverAgents").mockImplementation(() => {
      throw new Error("Config-only checks must not discover agents");
    });
    const fetchMock = vi.fn(() => Promise.reject(new Error("network must not be used")));
    vi.stubGlobal("fetch", fetchMock);

    const valid = await cli([
      "--state-dir",
      stateDir,
      "doctor",
      "--config-only",
      "--cwd",
      root,
      "--json",
    ]);
    expect(valid.exitCode).toBe(0);
    expect(createAdapters).not.toHaveBeenCalled();
    expect(probeAgents).not.toHaveBeenCalled();
    expect(discoverAgents).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(readdirSync(root).sort()).toEqual(entries);
    expect(readFileSync(target, "utf8")).toBe(content);
    expect(statSync(target).mtimeMs).toBe(modified);
    expect(existsSync(stateDir)).toBe(false);
    expect(readdirSync(stateRoot)).toEqual([]);

    const broken = await cli([
      "--state-dir",
      stateDir,
      "doctor",
      "--config-only",
      "--cwd",
      root,
      "--config",
      join(root, "missing.json"),
      "--json",
    ]);
    expect(broken.exitCode).toBe(1);
    expect(readdirSync(root).sort()).toEqual(entries);
    expect(readFileSync(target, "utf8")).toBe(content);
    expect(existsSync(stateDir)).toBe(false);
    expect(readdirSync(stateRoot)).toEqual([]);
  });

  it("keeps doctor --runtime-only and doctor JSON output compatible", async () => {
    const root = tempDir();
    const createAdapters = vi.spyOn(runtime, "createAdapters").mockImplementation(() => ({}));
    const discovered = vi
      .spyOn(discovery, "discoverAgents")
      .mockReturnValue([{ id: "codex", installed: true, kind: "cli", command: "/fixture/codex" }]);

    const runtimeOnly = await cli(["doctor", "--runtime-only", "--cwd", root, "--json"]);
    expect(runtimeOnly.exitCode).toBe(0);
    const runtimeReport = JSON.parse(runtimeOnly.stdout) as {
      runtime: { nodeVersion: string; isLts: boolean; sqliteAvailable: boolean };
      discovered: unknown[];
      agents: Record<string, unknown>;
      catalog: { registered: boolean }[];
    };
    expect(Object.keys(runtimeReport).sort()).toEqual([
      "agents",
      "catalog",
      "discovered",
      "runtime",
    ]);
    expect(runtimeReport.discovered).toEqual([]);
    expect(runtimeReport.agents).toEqual({});
    expect(typeof runtimeReport.runtime.nodeVersion).toBe("string");
    expect(typeof runtimeReport.runtime.isLts).toBe("boolean");
    expect(typeof runtimeReport.runtime.sqliteAvailable).toBe("boolean");
    expect(runtimeReport.catalog.length).toBeGreaterThan(0);
    expect(runtimeReport.catalog.every((entry) => entry.registered === false)).toBe(true);

    const human = await cli(["doctor", "--runtime-only", "--cwd", root]);
    expect(human.exitCode).toBe(0);
    expect(human.stdout).toContain("Runtime");
    expect(human.stdout).toContain("Node.js:");
    expect(human.stdout).toContain("SQLite:");
    expect(human.stdout).not.toContain("Agents discovered");
    expect(discovered).not.toHaveBeenCalled();

    const probed: string[] = [];
    const ran: string[] = [];
    const codex: Unregistered = {
      probe: async () => {
        probed.push("codex");
        return {
          version: "fixture",
          authenticated: true,
          models: [],
          quota: { status: "ok", windows: [] },
        };
      },
      run: async () => {
        ran.push("codex");
        return "";
      },
    };
    createAdapters.mockImplementation(() => registered({ codex }));
    const report = await cli(["doctor", "--cwd", root, "--json"]);
    expect(report.exitCode).toBe(0);
    const parsed = JSON.parse(report.stdout) as {
      runtime: unknown;
      discovered: unknown[];
      agents: Record<string, { version: string }>;
      catalog: unknown[];
    };
    expect(parsed.agents.codex?.version).toBe("fixture");
    expect(parsed.discovered).toEqual([
      { id: "codex", installed: true, kind: "cli", command: "/fixture/codex" },
    ]);
    expect(Array.isArray(parsed.catalog)).toBe(true);
    expect(discovered).toHaveBeenCalledOnce();
    expect(probed).toEqual(["codex"]);
    expect(ran).toEqual([]);
  });
});
