import { createHash } from "node:crypto";
import { lstat, open, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, sep } from "node:path";

import { parseDocument } from "yaml";
import { parse as parseToml } from "smol-toml";
import { parse as parseJson, type ParseError } from "jsonc-parser";

import type { McpEntry, SkillDocument, SkillOrigin } from "./skills.js";
import { workspaceKey } from "./workspace.js";

export function within(parent: string, path: string) {
  const part = relative(parent, path);
  return !isAbsolute(part) && part !== ".." && !part.startsWith(".." + sep);
}

/** Never follow a manifest symlink or a project link into a different tree.
 * Check the descriptor as well, and bound the actual read even if the file grows. */
export async function localText(
  path: string,
  boundary: string,
  limit: number,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const file = await realpath(path);
  if (!within(boundary, file) || !(await lstat(path)).isFile()) throw new Error("Unsafe file");
  const before = await stat(file);
  if (!before.isFile() || before.size > limit || before.nlink > 1) throw new Error("Invalid file");
  const handle = await open(file, "r");
  try {
    const after = await handle.stat();
    if (
      !after.isFile() ||
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size
    )
      throw new Error("Changed file");
    const buffer = Buffer.alloc(after.size + 1);
    let offset = 0;
    while (offset < buffer.length) {
      signal.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== after.size || buffer.subarray(0, offset).includes(0))
      throw new Error("Invalid text");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, offset));
    return { file, text };
  } finally {
    await handle.close();
  }
}

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

const cleanLabel = (s: string) =>
  s
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();

export async function readSkill(
  path: string,
  boundary: string,
  sources: SkillOrigin[],
  signal: AbortSignal,
): Promise<SkillDocument> {
  const { file, text: content } = await localText(path, boundary, 128 * 1024, signal);
  if (basename(file).toUpperCase() !== "SKILL.MD" || !content.trim())
    throw new Error("Invalid skill");
  const lines = content.split(/\r?\n/u);
  const front = lines[0]?.trim() === "---";
  const last = front ? lines.findIndex((s, i) => i > 0 && s.trimEnd() === "---") : -1;
  let meta: Record<string, unknown> = {};
  if (front) {
    if (last < 0 || last > 512) throw new Error("Invalid front matter");
    const doc = parseDocument(lines.slice(1, last).join("\n"), {
      schema: "core",
      logLevel: "silent",
    });
    if (doc.errors.length) throw new Error("Invalid front matter");
    meta = object(doc.toJS({ maxAliasCount: 0 }));
  }
  const name = cleanLabel(typeof meta.name === "string" ? meta.name : basename(dirname(file)));
  if (!name || name.length > 128 || /[\\/]/u.test(name)) throw new Error("Invalid name");
  const description = cleanLabel(
    typeof meta.description === "string" ? meta.description : "",
  ).slice(0, 512);
  return {
    info: {
      id: digest(workspaceKey(file)),
      version: digest(content),
      file,
      name,
      description,
      sources: [...sources],
      ...(meta["disable-model-invocation"] === true ||
      object(meta.metadata)["opencode/autoinvoke"] === false
        ? { manualOnly: true }
        : {}),
    },
    content,
  };
}

export interface SkillRule {
  source: SkillOrigin;
  value: string;
  by: "name" | "path";
  enabled: boolean;
}

/** Reduce native configuration to display data here. Never expand variables,
 * execute config, or return connection settings, arguments, auth or headers. */
export function readMcp(
  text: string,
  file: string,
  sources: readonly SkillOrigin[],
  projects: string[] = [],
  rules: SkillRule[] = [],
): McpEntry[] {
  const errors: ParseError[] = [];
  const config = object(
    file.endsWith(".toml")
      ? parseToml(text)
      : parseJson(text, errors, { allowTrailingComma: true }),
  );
  if (errors.length) throw new Error("Invalid configuration");
  const rows: McpEntry[] = [];
  function collect(settings: Record<string, unknown>, source: SkillOrigin) {
    const mcp = object(settings.mcp);
    const servers =
      source.agent === "codex"
        ? settings.mcp_servers
        : source.agent === "opencode"
          ? (mcp.servers ?? mcp)
          : (settings.mcpServers ??
            mcp.servers ??
            (source.agent === "github-copilot-cli" && source.project ? settings : undefined));
    const disabled = settings.disabledMcpServers;
    for (const [name, raw] of Object.entries(object(servers)).slice(0, 256)) {
      if (
        !name ||
        name.length > 128 ||
        name !== cleanLabel(name) ||
        raw === null ||
        typeof raw !== "object" ||
        Array.isArray(raw)
      )
        continue;
      const info = object(raw);
      if (servers === settings && !("command" in info || "url" in info)) continue;
      const enabled =
        info.enabled !== false &&
        info.disabled !== true &&
        !(Array.isArray(disabled) && disabled.includes(name));
      rows.push({ ...source, file, name, enabled });
    }
  }
  for (const origin of sources) {
    if (origin.agent === "codex") {
      const entries = object(config.skills).config;
      if (Array.isArray(entries))
        for (const item of entries.slice(0, 1024)) {
          const { name, path, enabled } = object(item);
          if (typeof enabled !== "boolean") continue;
          if (typeof name === "string" && path === undefined)
            rules.push({ source: origin, by: "name", value: name, enabled });
          if (typeof path === "string" && name === undefined && isAbsolute(path))
            rules.push({ source: origin, by: "path", value: workspaceKey(path), enabled });
        }
    }
    collect(config, origin);
    if (origin.agent === "claude" && !origin.project) {
      for (const [path, entry] of Object.entries(object(config.projects))) {
        const project = projects.find((p) => workspaceKey(p) === workspaceKey(path));
        if (project) collect(object(entry), { ...origin, project });
      }
    }
  }
  return rows;
}
