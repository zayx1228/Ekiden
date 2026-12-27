import { t } from "./i18n.js";
import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { ACP_CATALOG } from "./agents/acp-catalog.js";
import {
  AGENTS,
  builtinAgentIds,
  catalogSpec,
  declaredSpec,
  type DeclaredAgent,
  type BuiltinAgentId,
} from "./agents/registry.js";
import { BRAND, binaryOverride } from "./brand.js";
import type { Adapters, AgentAdapter, AgentSpec } from "./adapters/types.js";
import { AcpAdapter } from "./adapters/acp.js";
import { CodexAdapter, defaultCodexHome } from "./adapters/codex.js";
import { OpenCodeAdapter } from "./adapters/opencode.js";
import { ZCodeAdapter } from "./adapters/zcode.js";
import { findExecutable } from "./process.js";
import { findNativeCli } from "./discovery.js";
import { accountId } from "./accounts.js";
import type { AppConfig } from "./config.js";

export interface DeclaredAgents {
  /** Local ACP declarations from ekiden.json, keyed by agent id. */
  agents?: Record<string, DeclaredAgent> | undefined;
  accountPools?: AppConfig["accountPools"];
}

/** Native adapters by registered id. A new native agent is a row here plus its spec in
 * the registry data. */
const native: Record<BuiltinAgentId, new (binary: string) => AgentAdapter> = {
  codex: CodexAdapter,
  opencode: OpenCodeAdapter,
  zcode: ZCodeAdapter,
};

export interface AdapterHost {
  /** Resolves relative launch paths; PATH lookup ignores it. */
  cwd?: string | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  macAppRoots?: readonly string[];
  cruise?: boolean;
}

/** One adapter per locally declared ACP agent, keyed by its id. */
export function declaredAcpAdapters(agents: Record<string, DeclaredAgent>): Adapters {
  return Object.fromEntries(
    Object.entries(agents).map(([id, entry]) => [
      id,
      new AcpAdapter({
        command: entry.command,
        env: entry.env,
        spec: declaredSpec(id, entry),
        ...(entry.permission && { permission: entry.permission }),
      }),
    ]),
  );
}

/** One adapter per agent this machine can launch: native CLIs found on PATH or
 * pinned by their override variable, catalog ACP agents whose command is
 * installed, and every locally declared ACP agent. Runner commands download a
 * package on first use, so they stay opt-in via ekiden.json. */
export function createAdapters(declared: DeclaredAgents = {}, host: AdapterHost = {}): Adapters {
  const env = host.env ?? process.env;
  const cwd = host.cwd ?? process.cwd();
  const path = env.PATH;
  const installed = (spec: AgentSpec) =>
    findExecutable(spec.command?.[0] ?? "", cwd, true, path === undefined ? {} : { path });
  const adapters: Record<string, AgentAdapter> = {};
  for (const id of builtinAgentIds) {
    const spec = AGENTS[id];
    const override = binaryOverride(id, env);
    // A pinned executable is taken as given; only an unpinned CLI is looked up.
    const binary = override || findNativeCli(spec, cwd, env, process.platform, host.macAppRoots);
    if (!binary) continue;
    const command = process.platform === "darwin" ? binary : override || spec.command[0];
    adapters[id] = new native[id](command);
  }
  for (const entry of ACP_CATALOG) {
    if (entry.runner || !installed(catalogSpec(entry))) continue;
    adapters[entry.id] = new AcpAdapter({
      command: entry.command,
      env: entry.env,
      spec: catalogSpec(entry),
    });
  }
  // A local declaration overrides a catalog entry of the same id.
  const all = { ...adapters, ...declaredAcpAdapters(declared.agents ?? {}) };
  return host.cruise ? withCruiseAccounts(all, declared, env) : all;
}

/** Only cruises can dispatch additional accounts. Keep them out of ordinary
 * agent selection and rebuild the same identities from the saved config. */
export function withCruiseAccounts(
  base: Adapters,
  config: DeclaredAgents,
  env = process.env,
): Adapters {
  const profiles = config.accountPools?.codex;
  if (!profiles?.length) return base;
  const adapters = { ...base };
  const resolveHome = (id: string, path: string) => {
    const home = realpathSync.native(path);
    if (!statSync(home).isDirectory()) throw new Error(id + t(" 的 CODEX_HOME 必须是目录"));
    return home;
  };
  // Resolve even the default home once, before the child changes its cwd.
  const primary = resolveHome("codex", defaultCodexHome(env));
  if (!(base.codex instanceof CodexAdapter)) throw new Error(t("账号池需要原生 Codex"));
  adapters.codex = base.codex.forAccount("codex", primary);
  for (const profile of profiles) {
    const id = accountId("codex", profile.id);
    const home = resolveHome(id, profile.home);
    if (base[id]) throw new Error(t("账号与现有 Agent 冲突: ") + id);
    adapters[id] = base.codex.forAccount(id, home);
  }
  CodexAdapter.assertDistinctHomes(adapters);
  return adapters;
}

export function stateDirectory(override = process.env.EKIDEN_STATE_DIR): string {
  if (override) return resolve(override);
  const base =
    process.platform === "win32"
      ? (process.env.LOCALAPPDATA ?? homedir())
      : (process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"));
  return join(base, BRAND.id);
}
