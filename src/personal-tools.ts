import { randomUUID } from "node:crypto";
import { opendir } from "node:fs/promises";
import { extname } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { agentId } from "./adapters/types.js";
import { readablePath, supportedPart } from "./project-files.js";
import { t } from "./i18n.js";
import { lightTask } from "./light-task.js";
import { localDigest, hashData } from "./project-data.js";
import { mountSelection } from "./relay.js";
import { clean } from "./run-logs.js";
import { teamName, teamRef } from "./teams.js";

export const toolsTable =
  "CREATE TABLE IF NOT EXISTS personal_tools (id TEXT NOT NULL, revision INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(id,revision))";
const formats = z.array(z.string().regex(/^[a-z0-9]{1,12}$/)).max(16);
function content(size: number) {
  return z
    .string()
    .trim()
    .max(size)
    .refine(
      (text) =>
        clean(text) === text &&
        !/(?:[A-Z]:[\\/]|\/(?:home|Users)\/|\\\\[^\\]+\\|:\/\/[^/\s]+:[^/\s]+@)/i.test(text),
    );
}
export const toolDraft = z.strictObject({
  name: teamName,
  recipe: content(4000).refine((text) => text.length > 0),
  checks: content(800),
  decisions: content(600),
  kind: lightTask.shape.kind,
  trial: z.boolean(),
  inputs: formats,
  outputs: formats,
});
const binding = z.strictObject({
  primary: agentId.optional(),
  model: z.string().max(200).optional(),
  team: teamRef.extend({ name: teamName }).optional(),
  mounts: mountSelection.optional(),
  skills: z.array(z.string().max(200)).max(64),
});
export type ToolDraft = z.infer<typeof toolDraft>;
export type ToolBinding = z.infer<typeof binding>;
export type SampleCheck = "matched" | "changed" | "missing" | "format" | "pending";
const record = toolDraft.extend(teamRef.shape).extend({
  source: z.uuid(),
  captured: z.number(),
  binding,
  sample: z.strictObject({ inputs: formats, outputs: formats, digest: z.string().optional() }),
  check: z.enum(["matched", "changed", "missing", "format", "pending"]),
});
export type PersonalTool = z.infer<typeof record>;
export type ToolRef = z.infer<typeof teamRef>;
export const toolEdit = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("save"),
    draft: toolDraft,
    source: z.uuid(),
    reuse: z.boolean(),
    restore: z.number().int().positive().optional(),
    ref: teamRef.optional(),
  }),
  z.strictObject({ action: z.literal("delete"), ref: teamRef }),
]);
export type ToolEdit = z.infer<typeof toolEdit>;

export const fileTypes = (names: string[]) =>
  [
    ...new Set(
      names
        .map((name) => extname(name).slice(1).toLowerCase())
        .filter((value) => /^[a-z0-9]{1,12}$/.test(value)),
    ),
  ]
    .sort()
    .slice(0, 16);

/** The results pane and sample comparison must see the same files.
 * Limit both breadth and depth, skip private metadata and never follow links. */
export async function taskFiles(root: string, dir: "Inputs" | "Results", signal: AbortSignal) {
  const queue = [{ prefix: "", depth: 0 }];
  const names: string[] = [];
  let complete = true;
  let entries = 0;
  outer: for (const { prefix, depth } of queue) {
    signal.throwIfAborted();
    const path = await readablePath(root, prefix ? dir + "/" + prefix : dir);
    const directory = await opendir(path);
    for await (const entry of directory) {
      signal.throwIfAborted();
      if (++entries > 512) {
        complete = false;
        break outer;
      }
      if (dir === "Results" && entry.name.startsWith(".")) continue;
      const name = prefix ? prefix + "/" + entry.name : entry.name;
      if (!supportedPart(entry.name) || name.length > 4000) {
        complete = false;
        continue;
      }
      if (entry.isFile()) {
        if (names.length === 200) {
          complete = false;
          break outer;
        }
        names.push(name);
      } else if (entry.isDirectory() && queue.length < 64 && depth < 8) {
        queue.push({ prefix: name, depth: depth + 1 });
      } else complete = false;
    }
  }
  return { names: names.sort(), complete };
}

async function manifest(root: string, dir: "Inputs" | "Results", signal: AbortSignal) {
  const listing = await taskFiles(root, dir, signal);
  const { names } = listing;
  let complete = listing.complete;
  let remaining = 256 * 1024 * 1024;
  const seen = new Map<string, string>();
  const nonEmpty: string[] = [];
  for (const name of names) {
    signal.throwIfAborted();
    try {
      const { hash, length } = await localDigest(root, dir + "/" + name, signal, remaining);
      remaining -= length;
      seen.set(name, hash);
      if (length) nonEmpty.push(name);
    } catch {
      signal.throwIfAborted();
      complete = false;
    }
  }
  return { types: fileTypes(dir === "Results" ? nonEmpty : names), seen, nonEmpty, complete };
}

export async function existingOutputs(root: string, signal: AbortSignal) {
  const { seen, complete } = await manifest(root, "Results", signal);
  if (!complete) throw new Error(t("无法核对已有成果。请检查文件类型、数量和大小。"));
  return seen;
}

export async function sampleFiles(
  root: string,
  signal: AbortSignal,
  outputsByName?: Map<string, string>,
): Promise<PersonalTool["sample"]> {
  const output = await manifest(root, "Results", signal);
  for (const name of output.nonEmpty) outputsByName?.set(name, output.seen.get(name)!);
  const input = await manifest(root, "Inputs", signal);
  return {
    inputs: input.types,
    outputs: output.types,
    ...(input.complete &&
      output.complete &&
      output.types.length && {
        digest: hashData(JSON.stringify([[...input.seen], [...output.seen]])),
      }),
  };
}
export function sampleCheck(
  original: PersonalTool["sample"],
  current: PersonalTool["sample"] | undefined,
  draft: ToolDraft,
): SampleCheck {
  if (!current) return "missing";
  if (!original.digest || !current.digest) return "pending";
  if (original.digest !== current.digest) return "changed";
  if (
    draft.inputs.some((ext) => !current.inputs.includes(ext)) ||
    draft.outputs.some((ext) => !current.outputs.includes(ext))
  )
    return "format";
  return "matched";
}
export function toolRecords(db: DatabaseSync, id?: string) {
  const rows = id
    ? db.prepare("SELECT data FROM personal_tools WHERE id=? ORDER BY revision DESC").all(id)
    : db
        .prepare(
          "SELECT data FROM personal_tools WHERE (id, revision) IN (SELECT id, MAX(revision) FROM personal_tools GROUP BY id) ORDER BY rowid DESC",
        )
        .all();
  return rows.map((row) => record.parse(JSON.parse(String(row.data))));
}
export function requireTool(db: DatabaseSync, ref: ToolRef) {
  const latest = toolRecords(db, ref.id)[0];
  if (!latest || latest.revision !== ref.revision) throw new Error(t("工具已更新，请重新选择。"));
  return latest;
}
export function writeTool(
  db: DatabaseSync,
  ref: ToolRef | undefined,
  data?: Omit<PersonalTool, "id" | "revision">,
) {
  if (ref) requireTool(db, ref);
  if (!data) {
    if (ref) db.prepare("DELETE FROM personal_tools WHERE id=?").run(ref.id);
    return;
  }
  const next = record.parse({
    ...data,
    id: ref?.id ?? randomUUID(),
    revision: (ref?.revision ?? 0) + 1,
  });
  db.prepare("INSERT INTO personal_tools(id,revision,data) VALUES(?,?,?)").run(
    next.id,
    next.revision,
    JSON.stringify(next),
  );
  return next;
}
export function toolPrompt(tool: PersonalTool) {
  return [
    tool.recipe,
    tool.outputs.length ? t("交付格式 · {0}", tool.outputs.join(", ")) : "",
    tool.checks ? t("验收要求 · {0}", tool.checks) : "",
    tool.decisions ? t("遇到以下情况请先询问我 · {0}", tool.decisions) : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}
