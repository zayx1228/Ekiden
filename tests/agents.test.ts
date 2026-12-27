import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ACP_CATALOG } from "../src/agents/acp-catalog.js";
import { catalogSpec, knownAgentIds, knownSpec, quotaTitleOf } from "../src/agents/registry.js";
import { AcpAdapter } from "../src/adapters/acp.js";
import { configSchema, modelEffort, readConfig } from "../src/config.js";
import { planRoute, quotaGate } from "../src/routing.js";
import { createAdapters, declaredAcpAdapters } from "../src/runtime.js";
import { registered, specFor, type Unregistered } from "./helpers/agents.js";
import type { Run } from "../src/store.js";

const base = tmpdir();
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true });
});

function project(config: unknown) {
  const root = mkdtempSync(join(base, "ekiden-agents-"));
  dirs.push(root);
  writeFileSync(join(root, "ekiden.json"), JSON.stringify(config));
  return root;
}

const idle: Unregistered = {
  probe: async () => ({
    version: "fixture",
    authenticated: true,
    models: [],
    quota: { status: "unknown", windows: [] },
  }),
  run: async () => "",
};

describe("ACP catalog and registry", () => {
  it("ships launchable catalog entries as capability-declared specs", () => {
    for (const entry of ACP_CATALOG) {
      expect(entry.command.length).toBeGreaterThan(0);
      expect(entry.command[0]).toMatch(/^[a-z][a-z0-9._-]*$/i);
      const spec = catalogSpec(entry);
      expect(spec.kind).toBe("acp");
      expect(spec.models).toBe("catalog");
      expect(spec.billing).toMatchObject({
        pool: entry.id,
        requiresKnownQuota: false,
      });
      expect(spec.capabilities).toMatchObject({ delegate: false, shell: true, streaming: true });
    }
    expect(knownAgentIds).toContain("claude");
    // Runner entries stay opt-in: the catalog marks what downloads on use.
    expect(ACP_CATALOG.find((entry) => entry.id === "claude")?.runner).toBe(true);
    expect(ACP_CATALOG.find((entry) => entry.id === "antigravity")?.runner).toBeUndefined();
  });

  it("gives a locally declared agent the catalog's capabilities", () => {
    // Every catalog entry declares itself the same way, whether it arrives from
    // the catalog or from ekiden.json.
    const adapters = createAdapters(
      {
        agents: Object.fromEntries(
          ACP_CATALOG.map((entry) => [entry.id, { command: entry.command, label: entry.label }]),
        ),
      },
      { cwd: base, env: { PATH: "" } },
    );
    for (const entry of ACP_CATALOG) {
      expect(adapters[entry.id]!.spec).toEqual(catalogSpec(entry));
      // A pool of its own, so the title is the label alone.
      expect(quotaTitleOf(adapters, entry.id)).toBe(entry.label);
    }
  });

  it("names a declared agent after its id when it has no label", () => {
    const bare = declaredAcpAdapters({ remote: { command: ["remote-acp"] } });
    expect(bare["remote"]!.spec.label).toBe("remote");
    expect(bare["remote"]!.spec.capabilities.shell).toBe(true);
  });

  it("never blocks a catalog agent on an unreadable quota", () => {
    const adapters = registered({ claude: idle });
    const config = configSchema.parse({});
    const quotas = quotaGate(adapters, config);
    expect(quotas.inspect("claude", { status: "unknown", windows: [] })).toBeUndefined();
    // A quota the agent actually reported exhausted still stops the turn.
    expect(() => quotas.inspect("claude", { status: "exhausted", windows: [] })).toThrow(
      /额度已耗尽/,
    );
  });

  it("uses the same unknown quota policy across required pools and respects exhaustion", () => {
    const adapters = registered({ codex: idle, opencode: idle, zcode: idle });
    const unknown = { status: "unknown" as const, windows: [] };
    const config = configSchema.parse({});
    const strict = quotaGate(adapters, config);
    const gate = quotaGate(adapters, { ...config, allowUnknownQuota: true });
    for (const id of ["codex", "opencode", "zcode"]) {
      expect(() => strict.inspect(id, unknown)).toThrow(/额度未知/);
      expect(gate.inspect(id, unknown)).toBeUndefined();
    }
    expect(() => gate.inspect("opencode", { status: "exhausted", windows: [] })).toThrow(/已耗尽/);
    expect(() => gate.inspect("zcode", unknown)).toThrow(/已耗尽/);
  });

  it("takes a thought level without pinning a model", () => {
    const settings = { models: {}, efforts: { claude: "high", opencode: "high" } };
    expect(modelEffort("claude", knownSpec("claude"), settings)).toBe("high");
    // A Go variant still requires its model first.
    expect(modelEffort("opencode", specFor("opencode"), settings)).toBeUndefined();
  });

  it("uses the configured implementer for shell work when it can execute commands", () => {
    const agents = {
      local: { command: ["local-acp"], capabilities: { shellRequiresApproval: true } },
    };
    const adapters = {
      ...registered({ codex: idle, opencode: idle, zcode: idle, claude: idle }),
      ...declaredAcpAdapters(agents),
    };
    const shellRun = (implement: string, canApprove = false) =>
      planRoute(
        adapters,
        {
          request: "运行测试并修复失败",
          options: {
            config: configSchema.parse({ roles: { implement }, agents }),
            agent: undefined,
            difficulty: "normal",
            taskType: "general",
            collaboration: "auto",
          },
        } as unknown as Run,
        undefined,
        canApprove,
      );
    expect(shellRun("claude").candidates[0]).toBe("claude");
    expect(shellRun("zcode", true).candidates[0]).toBe("codex");
    // A native adapter and a project declaration follow the same rule.
    for (const implement of ["opencode", "local"]) {
      expect(shellRun(implement).candidates[0]).toBe("codex");
      expect(shellRun(implement, true).candidates[0]).toBe(implement);
    }
  });
});

describe("ekiden.json agents", () => {
  it("accepts catalog and locally declared ids in every role field", () => {
    const root = project({
      coordinator: "gemini",
      roles: { plan: "claude", implement: "goose", review: "my-acp" },
      fallback: ["codex", "claude"],
      agents: { "my-acp": { command: ["my-acp-server"], label: "Mine" } },
    });
    const config = readConfig(root);
    expect(config.coordinator).toBe("gemini");
    expect(config.agents["my-acp"]).toMatchObject({ command: ["my-acp-server"], label: "Mine" });
  });

  it("rejects an id that is neither native, cataloged nor declared", () => {
    const root = project({ fallback: ["does-not-exist"] });
    expect(() => readConfig(root)).toThrow(/未知 Agent "does-not-exist"（fallback）/);
  });

  it("honors native model constraints only for the native launch command", () => {
    const efforts = { codex: "adaptive", opencode: "focused" };
    const models = { opencode: "local/model" };
    expect(configSchema.safeParse({ efforts, models }).success).toBe(false);
    const agents = { codex: { command: ["custom"] }, opencode: { command: ["other"] } };
    expect(configSchema.parse({ agents, models, efforts })).toMatchObject({ models, efforts });
    expect(
      configSchema.safeParse({
        agents: { restricted: { command: ["test"], capabilities: { delegate: true } } },
      }).success,
    ).toBe(false);
    expect(configSchema.safeParse({ agents: { auto: { command: ["auto"] } } }).success).toBe(false);
  });

  it("validates the declared entry shape itself", () => {
    const root = project({ agents: { bad: { command: [] } } });
    expect(() => readConfig(root)).toThrow();
  });

  it("registers a native CLI only where it is installed, and every declared agent", () => {
    const bin = mkdtempSync(join(base, "ekiden-agents-bin-"));
    dirs.push(bin);
    // Every spelling a platform resolves, so the result does not depend on the host.
    for (const name of ["codex", "codex.exe", "codex.cmd"])
      writeFileSync(join(bin, name), "", { mode: 0o755 });
    const adapters = createAdapters(
      {
        agents: {
          "my-acp": { command: ["my-acp-server"], label: "Mine", permission: "allow" },
        },
      },
      { cwd: bin, env: { PATH: bin }, macAppRoots: [] },
    );
    expect(adapters["codex"]).toBeDefined();
    expect(adapters["opencode"]).toBeUndefined();
    expect(adapters["my-acp"]).toBeInstanceOf(AcpAdapter);
    expect(adapters["my-acp"]!.spec.label).toBe("Mine");
    // An empty PATH leaves the natives out; a pinned executable is taken as given.
    expect(
      Object.keys(createAdapters({}, { cwd: bin, env: { PATH: "" }, macAppRoots: [] })),
    ).toEqual([]);
    const pinned = createAdapters(
      {},
      { cwd: bin, env: { PATH: "", EKIDEN_CODEX_BIN: join(bin, "codex") }, macAppRoots: [] },
    );
    expect(pinned["codex"]).toBeDefined();
  });
});
