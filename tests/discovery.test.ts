import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { AgentStatus } from "../src/adapters/types.js";
import {
  discoverAgents,
  suggestConfig,
  usableAgents,
  type DiscoveredAgent,
} from "../src/discovery.js";
import { registered, type Unregistered } from "./helpers/agents.js";
import { createAdapters } from "../src/runtime.js";

const base = realpathSync(tmpdir());
const dirs: string[] = [];

afterEach(() => {
  for (const path of dirs.splice(0)) {
    if (dirname(path) === base && basename(path).startsWith("ekiden-discovery-")) {
      rmSync(path, { force: true, recursive: true });
    }
  }
});

const idle: Unregistered = {
  probe: async () => ({
    version: "fixture",
    authenticated: true,
    models: [],
    quota: { status: "ok", windows: [] },
  }),
  run: async () => "",
};
/** What `init` sees: the given agents registered, each with its own declaration. */
const registry = (...ids: string[]) => registered(Object.fromEntries(ids.map((id) => [id, idle])));

function fixture() {
  const root = mkdtempSync(join(base, "ekiden-discovery-"));
  dirs.push(root);
  const bin = join(root, "bin");
  const local = join(root, "local");
  const program = join(root, "program");
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(local, "Programs", "Antigravity"), { recursive: true });
  mkdirSync(join(program, "ZCode"), { recursive: true });
  writeFileSync(join(bin, "codex.cmd"), "");
  writeFileSync(join(bin, "opencode.exe"), "");
  writeFileSync(join(local, "Programs", "Antigravity", "Antigravity.exe"), "");
  writeFileSync(join(program, "ZCode", "ZCode.exe"), "");
  const env: NodeJS.ProcessEnv = {
    PATH: bin,
    LOCALAPPDATA: local,
    ProgramFiles: program,
    "ProgramFiles(x86)": join(root, "program86"),
  };
  return { root, bin, local, program, env, cwd: join(root, "project") };
}

describe("discoverAgents", () => {
  it("finds executable Mac bundle CLIs without starting GUI applications", () => {
    const f = fixture();
    const apps = join(f.root, "用户 Applications");
    const make = (file: string, mode = 0o755) => {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "", { mode });
      return file;
    };
    const codex = make(join(apps, "ChatGPT.app/Contents/Resources/codex-cli/bin/codex"));
    const opencode = make(join(apps, "OpenCode.app/Contents/Resources/opencode-cli"));
    make(join(apps, "ZCode.app/Contents/MacOS/ZCode"));
    const host = { cwd: f.cwd, env: { PATH: "" }, macAppRoots: [apps] };
    const discover = (env: NodeJS.ProcessEnv) =>
      discoverAgents({ ...host, env, platform: "darwin" });
    expect(discover(host.env)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "codex", kind: "cli", command: codex }),
        expect.objectContaining({ id: "opencode", kind: "cli", command: opencode }),
        expect.objectContaining({ id: "zcode", kind: "desktop" }),
      ]),
    );
    if (process.platform === "darwin") {
      const adapters = createAdapters({}, host);
      expect(adapters.codex).toMatchObject({ binary: codex });
      expect(adapters.opencode).toMatchObject({ binary: opencode });
      expect(adapters.zcode).toBeUndefined();
    }
    const installed = make(join(f.bin, "opencode"));
    const pinned = make(join(f.root, "custom CLI"));
    const fromPath = { PATH: f.bin };
    expect(discover(fromPath).find((a) => a.id === "opencode")?.command).toBe(installed);
    const env = { ...fromPath, EKIDEN_OPENCODE_BIN: pinned };
    expect(discover(env).find((a) => a.id === "opencode")?.command).toBe(pinned);
    if (process.platform !== "win32") {
      make(join(f.bin, "codex"), 0o644);
      expect(discover(fromPath).find((a) => a.id === "codex")?.command).toBe(codex);
    }
    expect(discoverAgents({ ...host, platform: "linux" }).every((a) => !a.installed)).toBe(true);
  });

  it("finds PATH commands and bounded Windows app locations", () => {
    const f = fixture();
    const found = discoverAgents({ cwd: f.cwd, env: f.env, platform: "win32" });

    expect(found).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "codex", installed: true, kind: "cli" }),
        expect.objectContaining({ id: "opencode", installed: true, kind: "cli" }),
        expect.objectContaining({ id: "zcode", installed: true, kind: "desktop" }),
      ]),
    );
    expect(found.find((agent) => agent.id === "codex")?.command).toBe(join(f.bin, "codex.cmd"));
    expect(found.find((agent) => agent.id === "zcode")?.appPath).toContain("ZCode.exe");
    // Antigravity arrives through the ACP catalog, which the runtime registers
    // when its command is installed; it is not a native discovery entry.
    expect(found.some((agent) => agent.id === "antigravity")).toBe(false);
  });

  it("reports missing agents and honors executable overrides", () => {
    const f = fixture();
    const missing = discoverAgents({
      cwd: f.cwd,
      env: { PATH: join(f.root, "empty") },
      platform: "win32",
    });
    expect(missing.every((agent) => !agent.installed)).toBe(true);

    const override = join(f.root, "zcode-custom.exe");
    writeFileSync(override, "");
    const found = discoverAgents({
      cwd: f.cwd,
      env: { PATH: "", EKIDEN_ZCODE_BIN: override },
      platform: "win32",
    });
    expect(found.find((agent) => agent.id === "zcode")).toMatchObject({
      installed: true,
      kind: "cli",
      command: override,
    });
  });

  it("uses platform-specific PATH extensions", () => {
    const f = fixture();
    const linuxBin = join(f.root, "linux-bin");
    mkdirSync(linuxBin, { recursive: true });
    writeFileSync(join(linuxBin, "codex"), "");
    writeFileSync(join(linuxBin, "opencode"), "");
    const found = discoverAgents({
      cwd: f.cwd,
      env: { PATH: linuxBin },
      platform: "linux",
    });

    expect(found.find((agent) => agent.id === "codex")).toMatchObject({
      installed: true,
      command: join(linuxBin, "codex"),
    });
    expect(found.find((agent) => agent.id === "opencode")).toMatchObject({
      installed: true,
      command: join(linuxBin, "opencode"),
    });
    expect(found.every((agent) => agent.id !== "antigravity")).toBe(true);
  });
});

function discoveredAgents(ids: DiscoveredAgent["id"][]): DiscoveredAgent[] {
  return ["codex", "opencode", "zcode"].map((id) => ({
    id: id as DiscoveredAgent["id"],
    installed: ids.includes(id as DiscoveredAgent["id"]),
    kind: "cli" as const,
  }));
}

describe("suggestConfig", () => {
  it("prefers Codex for planning/review and OpenCode for implementation", () => {
    const config = suggestConfig(["codex", "opencode"], registry("codex", "opencode"));
    expect(config?.roles).toEqual({
      plan: "codex",
      implement: "opencode",
      review: "codex",
    });
    // A generated config names its main agent and substitutes itself.
    expect(config).toMatchObject({
      coordinator: "codex",
      fallback: ["codex", "opencode"],
    });
  });

  it("falls back to the only installed supported agent", () => {
    expect(suggestConfig(["codex"], registry("codex"))?.roles).toEqual({
      plan: "codex",
      implement: "codex",
      review: "codex",
    });
    expect(suggestConfig(["opencode"], registry("opencode"))?.roles).toEqual({
      plan: "opencode",
      implement: "opencode",
      review: "opencode",
    });
    expect(suggestConfig(["codex"], registry("codex"))?.fallback).toEqual(["codex"]);
  });

  it("assigns every role to the only installed agent, a batch CLI included", () => {
    // ZCode does not stream and cannot delegate, but it is the one agent here.
    expect(suggestConfig(["zcode"], registry("zcode"))?.roles).toEqual({
      plan: "zcode",
      implement: "zcode",
      review: "zcode",
    });
    // Native discovery never reports an agent that is not installed.
    const installed = discoveredAgents([]).filter((agent) => agent.installed);
    expect(
      suggestConfig(
        installed.map((agent) => agent.id),
        registry(),
      ),
    ).toBeUndefined();
  });

  it("leaves implementation to a registered ACP worker and ranks the planner first", () => {
    const config = suggestConfig(["claude", "codex"], registry("claude", "codex"));
    expect(config?.roles).toEqual({ plan: "codex", implement: "claude", review: "codex" });
  });
});

describe("usableAgents", () => {
  const status: AgentStatus = {
    version: "fixture",
    authenticated: true,
    models: [],
    quota: { status: "ok", windows: [] },
  };

  it("removes installed agents that fail the adapter probe", () => {
    const filtered = usableAgents(["codex", "opencode"], {
      codex: { ...status, authenticated: false },
      opencode: status,
    });

    expect(filtered.errors).toEqual(["codex: not authenticated"]);
    expect(filtered.usable).toEqual(["opencode"]);
    expect(suggestConfig(filtered.usable, registry("codex", "opencode"))?.roles).toEqual({
      plan: "opencode",
      implement: "opencode",
      review: "opencode",
    });
  });

  it("reports probe errors and returns no config when every agent fails", () => {
    const filtered = usableAgents(["codex", "opencode"], {
      codex: { error: "missing login" },
      opencode: { error: "server failed" },
    });

    expect(filtered.errors).toEqual(["codex: missing login", "opencode: server failed"]);
    expect(suggestConfig(filtered.usable, registry("codex", "opencode"))).toBeUndefined();
  });
});
