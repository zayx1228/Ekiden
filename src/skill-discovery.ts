import { opendir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import { type AccountPreferences } from "./accounts.js";
import { defaultCodexHome } from "./adapters/codex.js";
import { accountHome } from "./local-accounts.js";
import type { SavedProject } from "./preferences.js";
import { localText, readMcp, readSkill, within, type SkillRule } from "./skill-files.js";
import type { McpEntry, SkillDocument, SkillOrigin } from "./skills.js";
import { workspaceKey } from "./workspace.js";

interface DiscoveryOptions {
  projects: SavedProject[];
  directory: string;
  accounts: AccountPreferences;
  env?: NodeJS.ProcessEnv;
  home?: string;
  manual?: string[];
}
export interface Inventory {
  documents: Map<string, SkillDocument>;
  mcp: McpEntry[];
  warnings: string[];
}

/** Scan only conventional local locations. Project files never supply a path
 * to scan, and cached plugin directories are identified separately. */
export async function discoverSkills(
  options: DiscoveryOptions,
  signal: AbortSignal,
): Promise<Inventory> {
  const home = options.home ?? homedir();
  const env = options.env ?? process.env;
  const documents = new Map<string, SkillDocument>();
  const mcp: McpEntry[] = [];
  const rules: SkillRule[] = [];
  const warnings = new Set<string>();
  const visited = new Set<string>();
  const configs = new Map<string, boolean>();
  const projects = options.projects.map((p) => p.root);
  const roots = new Map<string, Promise<string>>();
  const canonical = (path: string) => {
    if (!roots.has(path)) roots.set(path, realpath(path));
    return roots.get(path)!;
  };
  let visitedFolders = 0;
  let bytes = 0;
  const full = () => visitedFolders >= 4096 || documents.size >= 1024 || bytes >= 16 * 1024 * 1024;
  function problem(e: unknown, path: string) {
    signal.throwIfAborted();
    if (!missing(e) && warnings.size < 40) warnings.add(path);
  }
  function missing(e: unknown) {
    return ["ENOENT", "ENOTDIR"].includes((e as NodeJS.ErrnoException).code ?? "");
  }

  async function config(
    path: string,
    boundary: string,
    source: SkillOrigin,
    ...shared: SkillOrigin[]
  ) {
    signal.throwIfAborted();
    // A default directory and explicit overrides can name the same file.
    // Keep separate agent/account/project scopes and the fallback decision.
    try {
      const location = join(await canonical(dirname(path)), basename(path));
      const key = JSON.stringify([workspaceKey(location), source, ...shared]);
      const found = configs.get(key);
      if (found !== undefined) return found;
      const { file, text } = await localText(path, await canonical(boundary), 1024 * 1024, signal);
      const services = readMcp(text, file, [source, ...shared], projects, rules);
      mcp.push(...services);
      const present = services.some((service) => service.agent === source.agent);
      configs.set(key, present);
      return present;
    } catch (error) {
      problem(error, path);
    }
    return false;
  }

  async function folders(path: string, boundary: string, visit: (p: string) => Promise<void>) {
    signal.throwIfAborted();
    if (full()) return;
    try {
      const base = await canonical(boundary);
      const real = await realpath(path);
      if (!within(base, real)) throw new Error("External link");
      const dir = await opendir(real);
      for await (const item of dir) {
        signal.throwIfAborted();
        if (full()) break;
        if (
          !(item.isDirectory() || item.isSymbolicLink()) ||
          [".git", "node_modules"].includes(item.name)
        )
          continue;
        visitedFolders++;
        await visit(join(real, item.name));
      }
    } catch (error) {
      problem(error, path);
    }
  }

  async function skills(path: string, boundary: string, sources: SkillOrigin[], depth = 0) {
    await folders(path, boundary, async (folder) => {
      const path = join(folder, "SKILL.md");
      try {
        const base = await canonical(boundary);
        const real = await realpath(folder);
        if (!within(base, real)) throw new Error("External link");
        const key = JSON.stringify([workspaceKey(real), sources]);
        if (visited.has(key)) return;
        visited.add(key);
        const document = await readSkill(path, base, sources, signal);
        const old = documents.get(document.info.id);
        if (old) {
          const existing = new Set(old.info.sources.map((s) => JSON.stringify(s)));
          for (const source of sources)
            if (!existing.has(JSON.stringify(source))) old.info.sources.push(source);
        } else {
          bytes += Buffer.byteLength(document.content);
          documents.set(document.info.id, document);
        }
      } catch (error) {
        if (missing(error) && depth < 2) await skills(folder, boundary, sources, depth + 1);
        else problem(error, path);
      }
    });
  }

  async function native(
    root: string,
    agent: string,
    origin: Omit<SkillOrigin, "agent">,
    limit: string,
  ) {
    const from = { ...origin, agent };
    const shared =
      agent === "claude" && !origin.account ? [from, { ...origin, agent: "opencode" }] : [from];
    if (agent === "claude" && origin.project)
      shared.push({ ...origin, agent: "github-copilot-cli" });
    await skills(join(root, "skills"), limit, shared);
    if (agent === "codex") await config(join(root, "config.toml"), limit, from);
    if (agent === "opencode") {
      for (const file of ["opencode.json", "opencode.jsonc"])
        await config(join(root, file), limit, from);
    }
    if (agent === "claude" && !origin.project)
      await config(join(root, ".claude.json"), limit, from);
    if (agent === "codex" || agent === "claude") {
      if (origin.project) return;
      await folders(join(root, "plugins", "cache"), limit, async (marketplace) => {
        await folders(marketplace, limit, async (name) => {
          await folders(name, limit, async (version) => {
            await skills(join(version, "skills"), limit, [
              { ...from, plugin: basename(name) + "@" + basename(version) },
            ]);
          });
        });
      });
    }
  }

  async function common(dir: string, limit: string, project?: string) {
    const scope = project ? { project } : {};
    await skills(
      join(dir, ".agents", "skills"),
      limit,
      ["codex", "opencode", "gemini", "cursor", "qwen-code", "github-copilot-cli", "zcode"].map(
        (agent) => ({ ...scope, agent }),
      ),
    );
    for (const [agent, directory, filename] of [
      ["gemini", ".gemini", "settings.json"],
      ["cursor", ".cursor", "mcp.json"],
      ["qwen-code", ".qwen", "settings.json"],
    ] as const) {
      const root = join(dir, directory);
      const source = { ...scope, agent };
      await skills(join(root, "skills"), limit, [source]);
      await config(join(root, filename), limit, source);
    }
    const zcode = { ...scope, agent: "zcode" };
    await skills(join(dir, ".zcode", "skills"), limit, [zcode]);
    const found = await config(
      join(dir, ".zcode", project ? "" : "cli", "config.json"),
      limit,
      zcode,
    );
    if (!found) await config(join(dir, ".agents", "mcp.json"), limit, zcode);
    const copilot = { ...scope, agent: "github-copilot-cli" };
    await skills(join(dir, project ? ".github" : ".copilot", "skills"), limit, [copilot]);
    if (project) {
      if (!(await config(join(dir, ".mcp.json"), limit, copilot, { ...scope, agent: "claude" })))
        await config(join(dir, ".github", "mcp.json"), limit, copilot);
      for (const agent of ["codex", "claude", "opencode"])
        await native(join(dir, "." + agent), agent, scope, limit);
      for (const file of ["opencode.json", "opencode.jsonc"])
        await config(join(dir, file), limit, { ...scope, agent: "opencode" });
    } else await config(join(dir, ".copilot", "mcp-config.json"), limit, copilot);
  }

  await common(home, home);
  if (!options.home && process.platform !== "win32")
    await skills("/etc/codex/skills", "/etc/codex", [{ agent: "codex" }]);
  const codex = resolve(defaultCodexHome(env, home));
  const claude = resolve(env.CLAUDE_CONFIG_DIR || join(home, ".claude"));
  const opencode = resolve(env.XDG_CONFIG_HOME || join(home, ".config"), "opencode");
  await config(join(home, ".claude.json"), home, { agent: "claude" });
  for (const [agent, root] of [
    ["codex", codex],
    ["opencode", opencode],
    ["claude", claude],
  ] as const)
    await native(root, agent, {}, within(home, root) ? home : root);
  if (env.OPENCODE_CONFIG_DIR)
    await native(
      resolve(env.OPENCODE_CONFIG_DIR),
      "opencode",
      {},
      resolve(env.OPENCODE_CONFIG_DIR),
    );
  if (env.OPENCODE_CONFIG)
    await config(resolve(env.OPENCODE_CONFIG), dirname(resolve(env.OPENCODE_CONFIG)), {
      agent: "opencode",
    });
  for (const [agent, pool] of Object.entries(options.accounts)) {
    for (const { id, label } of pool.order) {
      if (id === agent) continue;
      signal.throwIfAborted();
      try {
        const dir = accountHome(options.directory, id, false);
        await native(
          agent === "opencode" ? join(dir, "config", "opencode") : dir,
          agent,
          { account: label },
          dir,
        );
      } catch (error) {
        problem(error, join(options.directory, "accounts", id));
      }
    }
  }
  const seen = new Set<string>();
  for (const { root, cwd } of options.projects) {
    signal.throwIfAborted();
    if (full()) break;
    try {
      if (workspaceKey(await canonical(root)) !== root) throw new Error("Project moved");
      for (let dir = cwd; within(root, dir) && !seen.has(workspaceKey(dir)); dir = dirname(dir)) {
        if (!within(await canonical(root), await canonical(dir)))
          throw new Error("External project");
        seen.add(workspaceKey(dir));
        await common(dir, root, root);
        if (workspaceKey(dir) === root || dirname(dir) === dir) break;
      }
    } catch (error) {
      problem(error, cwd);
    }
  }
  for (const file of options.manual ?? []) {
    signal.throwIfAborted();
    if (full()) break;
    try {
      const document = await readSkill(
        file,
        await canonical(dirname(file)),
        [{ agent: "ekiden" }],
        signal,
      );
      if (!documents.has(document.info.id)) {
        bytes += Buffer.byteLength(document.content);
        documents.set(document.info.id, document);
      }
    } catch (error) {
      problem(error, file);
    }
  }
  for (const { info } of documents.values()) {
    info.sources = info.sources.map((source) => {
      const last = rules.findLast(
        ({ source: scope, by, value }) =>
          scope.agent === source.agent &&
          scope.account === source.account &&
          (!scope.project || scope.project === source.project) &&
          (by === "name" ? value === info.name : value === workspaceKey(info.file)),
      );
      return last && !last.enabled ? { ...source, disabled: true } : source;
    });
  }
  if (full()) warnings.add("…");
  return { documents, mcp, warnings: [...warnings] };
}
