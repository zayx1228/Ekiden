import { existsSync, readdirSync, type Dirent } from "node:fs";
import { isAbsolute, join } from "node:path";

import { AGENTS, builtinAgentIds } from "./agents/registry.js";
import { probeAgents, type AgentProbes } from "./adapters/status.js";
import type { Adapters, AgentId, AgentSpec } from "./adapters/types.js";
import { binaryOverride } from "./brand.js";
import { existingConfig, parseConfig } from "./config.js";
import { findExecutable } from "./process.js";
import { arrangement, roleDefaults } from "./routing.js";
import type { DeclaredAgents } from "./runtime.js";

/** Detected ids are the native CLIs of the registry data, so ids are open
 * strings. ACP catalog agents are not probed here: the runtime registers the
 * installed ones and the doctor lists the rest with their launch commands. */
export type DiscoveryKind = "cli" | "desktop" | "unknown";

export interface DiscoveredAgent {
  id: string;
  installed: boolean;
  kind: DiscoveryKind;
  command?: string | undefined;
  appPath?: string | undefined;
}

export interface DiscoveryOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  macAppRoots?: readonly string[];
}

export type SuggestedConfig = ReturnType<typeof arrangement> & Record<string, unknown>;

interface DiscoverySpec {
  id: string;
  spec: AgentSpec;
}

/** Native CLIs are declared by the registry data; their probe commands double
 * as desktop app name candidates. */
const specs: DiscoverySpec[] = builtinAgentIds.map((id) => ({ id, spec: AGENTS[id] }));

export function discoverAgents(options: DiscoveryOptions): DiscoveredAgent[] {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  return specs.map((spec) => discoverOne(spec, options.cwd, env, platform, options.macAppRoots));
}

/** The agents whose probe found a signed-in account, and why the others were left out. */
export function usableAgents(
  ids: readonly string[],
  probes: AgentProbes,
): { usable: AgentId[]; errors: string[] } {
  const usable: AgentId[] = [];
  const errors: string[] = [];
  for (const id of ids) {
    const probe = probes[id];
    if (!probe) errors.push(id + ": probe failed");
    else if ("error" in probe) errors.push(id + ": " + probe.error);
    else if (!probe.authenticated) errors.push(id + ": not authenticated");
    else usable.push(id);
  }
  return { usable, errors };
}

/** Roles follow the same capability ranks as routing: the agent that fits
 * coordination plans and reviews, the one that fits implementation edits. */
export function suggestConfig(
  ids: readonly AgentId[],
  adapters: Adapters,
): SuggestedConfig | undefined {
  const defaults = roleDefaults(
    ids.filter((id) => Object.hasOwn(adapters, id)).map((id) => [id, adapters[id]!.spec]),
  );
  return defaults && arrangement(defaults.roles);
}

export interface InitPlan {
  usable: AgentId[];
  errors: string[];
  suggested: SuggestedConfig | undefined;
}

/** What init decides before writing: the adapters this machine and the project
 * assemble, each one probed, and the roles those results support. */
export async function initPlan(
  assemble: (declared: DeclaredAgents) => Adapters,
  cwd: string,
  signal: AbortSignal,
): Promise<InitPlan> {
  const { agents, settings, warning } = existingConfig(cwd);
  const adapters = assemble({ agents });
  const probes = await probeAgents(adapters, cwd, signal);
  const { usable, errors } = usableAgents(Object.keys(adapters), probes);
  if (warning) errors.push("Invalid agent settings: " + warning);
  const roles = suggestConfig(usable, adapters);
  const suggested = roles && { ...settings, ...roles };
  if (suggested) parseConfig(suggested);
  return { usable, errors, suggested };
}

function macApplicationDirectories(env: NodeJS.ProcessEnv) {
  const roots = ["/Applications"];
  if (env.HOME && isAbsolute(env.HOME)) roots.push(join(env.HOME, "Applications"));
  return roots;
}

/** Shared by doctor and the runtime. A GUI bundle alone cannot serve as a CLI. */
export function findNativeCli(
  spec: AgentSpec,
  cwd: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  macAppRoots?: readonly string[],
) {
  const search = { platform, path: env.PATH ?? "" };
  const command = spec.command?.[0];
  if (!command) return;
  const installed = findExecutable(command, cwd, true, search);
  if (installed || platform !== "darwin") return installed;
  for (const root of macAppRoots ?? macApplicationDirectories(env)) {
    for (const entry of spec.macCliPaths ?? []) {
      const found = findExecutable(join(root, entry), cwd, false, search);
      if (found) return found;
    }
  }
  return;
}

function discoverOne(
  spec: DiscoverySpec,
  cwd: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  macAppRoots?: readonly string[],
): DiscoveredAgent {
  const override = binaryOverride(spec.id, env);
  if (override && existsSync(override)) {
    return { id: spec.id, installed: true, kind: "cli", command: override };
  }
  const command = findNativeCli(spec.spec, cwd, env, platform, macAppRoots);
  if (command) return { id: spec.id, installed: true, kind: "cli", command };
  for (const alias of spec.spec.command?.slice(1) ?? []) {
    const found = findExecutable(alias, cwd, true, { path: env.PATH ?? "", platform });
    if (found) return { id: spec.id, installed: true, kind: "cli", command: found };
  }
  const appPath =
    platform === "win32"
      ? findWindowsApp(env, spec.spec.command ?? [])
      : platform === "darwin"
        ? findMacApp(spec.spec.command ?? [], macAppRoots ?? macApplicationDirectories(env))
        : undefined;
  if (appPath) return { id: spec.id, installed: true, kind: "desktop", appPath };
  return { id: spec.id, installed: false, kind: "unknown" };
}

function findWindowsApp(env: NodeJS.ProcessEnv, aliases: readonly string[]): string | undefined {
  const roots = [
    env.LOCALAPPDATA ? join(env.LOCALAPPDATA, "Programs") : undefined,
    env.ProgramFiles,
    env["ProgramFiles(x86)"],
  ].filter((root): root is string => !!root);
  for (const root of roots) {
    for (const entry of readDirectory(root)) {
      if (!entry.isDirectory()) continue;
      const directory = entry.name.toLowerCase();
      if (!aliases.some((alias) => directory.includes(alias))) continue;
      const path = join(root, entry.name);
      for (const file of readDirectory(path)) {
        if (!file.isFile()) continue;
        const name = file.name.toLowerCase();
        if (name.endsWith(".exe") && aliases.some((alias) => name.includes(alias))) {
          return join(path, file.name);
        }
      }
    }
  }
  return undefined;
}

function findMacApp(aliases: readonly string[], roots: readonly string[]): string | undefined {
  for (const root of roots) {
    for (const entry of readDirectory(root)) {
      if (!entry.isDirectory() || !entry.name.endsWith(".app")) continue;
      if (aliases.some((alias) => entry.name.toLowerCase().includes(alias))) {
        return join(root, entry.name);
      }
    }
  }
  return undefined;
}

function readDirectory(path: string): Dirent[] {
  try {
    return readdirSync(path, { withFileTypes: true });
  } catch {
    return [];
  }
}
