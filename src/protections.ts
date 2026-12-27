import { randomUUID } from "node:crypto";
import { relative, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { supportedPart } from "./project-files.js";
import { coverText } from "./office-content.js";
import { blobData, hashData, localData } from "./project-data.js";
import { t } from "./i18n.js";
import { clean } from "./run-logs.js";
import type { Run } from "./run.js";

export const protectionTable =
  "CREATE TABLE IF NOT EXISTS project_protections (root TEXT NOT NULL,id TEXT PRIMARY KEY,data TEXT NOT NULL)";
const ruleText = z
  .string()
  .trim()
  .min(1)
  .max(400)
  .refine((s) => clean(s) === s);
const filePath = z
  .string()
  .max(512)
  .refine((path) => path.split("/").every(supportedPart));
export const ruleInput = z
  .strictObject({
    title: ruleText,
    kind: z.enum(["preference", "contains", "excludes", "preserve", "cover", "suite"]),
    path: filePath.optional(),
    value: ruleText.optional(),
    sample: z.uuid().optional(),
  })
  .superRefine((v, ctx) => {
    const path = v.kind !== "preference" && v.kind !== "suite";
    const value = v.kind === "contains" || v.kind === "excludes" || v.kind === "cover";
    if (
      !!v.path !== path ||
      !!v.value !== value ||
      (v.kind === "cover" &&
        (!v.path?.toLowerCase().endsWith(".pptx") || !/^[1-9]\d{0,3}$/.test(v.value ?? "")))
    )
      ctx.addIssue({ code: "custom", message: t("请检查文件路径和验收条件。") });
  });
export type RuleDraft = z.infer<typeof ruleInput>;
export type CheckState = "passed" | "failed" | "missing" | "manual";
export type RuleCheck = { id: string; title: string; state: CheckState };
export type Protection = RuleDraft & {
  id: string;
  enabled: boolean;
  digest?: string;
  comparison?: { before: CheckState; after: CheckState; revision?: string };
};
export const ruleChange = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("add"), rule: ruleInput }),
  z.strictObject({ action: z.literal("enable"), id: z.uuid(), enabled: z.boolean() }),
  z.strictObject({ action: z.literal("remove"), id: z.uuid() }),
  z.strictObject({
    action: z.literal("approve"),
    id: z.uuid(),
    digest: z.string().regex(/^[0-9a-f]{64}$/),
  }),
]);
export type RuleChange = z.infer<typeof ruleChange>;

export function readProtections(db: DatabaseSync, root: string): Protection[] {
  return db
    .prepare("SELECT data FROM project_protections WHERE root=? ORDER BY rowid DESC")
    .all(root)
    .map((row) => JSON.parse(String(row.data)) as Protection);
}

export function saveProtection(
  db: DatabaseSync,
  root: string,
  item: Protection | Exclude<RuleChange, { action: "add" }>,
) {
  const rules = readProtections(db, root);
  const old = rules.find((rule) => rule.id === item.id);
  if ("action" in item) {
    if (!old) throw new Error(t("规则已变化，请重新打开。"));
    if (item.action === "remove")
      db.prepare("DELETE FROM project_protections WHERE root=? AND id=?").run(root, item.id);
    else {
      if (item.action === "approve" && old.kind !== "suite")
        throw new Error(t("规则已变化，请重新打开。"));
      const approved =
        item.action === "approve" ? { digest: item.digest } : { enabled: item.enabled };
      db.prepare("UPDATE project_protections SET data=? WHERE root=? AND id=?").run(
        JSON.stringify({ ...old, ...approved }),
        root,
        item.id,
      );
    }
  } else {
    if (rules.length >= 32) throw new Error(t("每个项目最多保留 32 条规则。"));
    if (rules.some((rule) => rule.title === item.title)) throw new Error(t("这个名字已经用过了。"));
    db.prepare("INSERT INTO project_protections(root,id,data) VALUES(?,?,?)").run(
      root,
      item.id,
      JSON.stringify(item),
    );
  }
  return readProtections(db, root);
}

/** A command such as npm test can refer to a different project even
 * within the same repository. Bind consent to its relative directory so
 * that parallel worktrees can retain the original scope. */
export function projectSuite(root: string, cwd: string, commands?: string[][]) {
  if (!commands?.length) return;
  const directory = relative(root, cwd).split(sep).join("/") || ".";
  const key = process.platform === "win32" ? directory.toLowerCase() : directory;
  return {
    digest: hashData(JSON.stringify([key, commands])),
    commands: clean(
      [t("运行目录 · {0}", directory), ...commands.map((command) => JSON.stringify(command))].join(
        "\n",
      ),
    ),
  };
}
export function checkSuiteApproval(
  rules: Protection[],
  root: string,
  cwd: string,
  commands?: string[][],
) {
  const digest = projectSuite(root, cwd, commands)?.digest;
  if (
    rules.some(
      (rule) => rule.enabled && rule.kind === "suite" && (!digest || rule.digest !== digest),
    )
  )
    throw new Error(t("项目检查命令或运行目录已变化。请在设置的验收页核对命令，或关闭该规则。"));
}

async function testData(
  rule: Protection,
  read: () => Promise<Buffer>,
  signal: AbortSignal,
): Promise<CheckState> {
  try {
    const bytes = await read();
    signal.throwIfAborted();
    if (rule.kind === "preserve") return hashData(bytes) === rule.digest ? "passed" : "failed";
    if (rule.kind === "cover") {
      const text = await coverText(bytes);
      if (!text) return "missing";
      return [...text].length <= Number(rule.value) ? "passed" : "failed";
    }
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (text.includes("\0") || !rule.value) return "missing";
    return text.includes(rule.value) === (rule.kind === "contains") ? "passed" : "failed";
  } catch {
    signal.throwIfAborted();
    return "missing";
  }
}

/** Only a selected literal, file or existing suite is checked. Never execute
 * old revisions or interpret an agent's answer as a shell command. */
export async function prepareProtection(
  root: string,
  draft: RuleDraft,
  commit: string | undefined,
  suite: string[][] | undefined,
  signal: AbortSignal,
  cwd = root,
) {
  const rule: Protection = { ...draft, id: randomUUID(), enabled: true };
  if (rule.kind === "suite") {
    const selection = projectSuite(root, cwd, suite);
    if (!selection) throw new Error(t("项目没有配置检查命令。"));
    rule.digest = selection.digest;
    return rule;
  }
  if (!draft.path) return rule;
  const path = draft.path;
  const current = () =>
    commit ? blobData(root, commit, path, signal) : localData(root, path, signal);
  const bytes = await current();
  if (rule.kind === "preserve") rule.digest = hashData(bytes);
  const after = await testData(rule, async () => bytes, signal);
  const before = commit
    ? await testData(rule, () => blobData(root, commit + "^1", path, signal), signal)
    : "manual";
  rule.comparison = { before, after, ...(commit && { revision: commit }) };
  if (after !== "passed") throw new Error(t("这条规则未能在当前样本上通过，请调整条件。"));
  return rule;
}

export function appendProtections(run: Run, prompt: string) {
  const rules = run.protections;
  if (!rules?.length) return prompt;
  const list = rules.map(({ title, kind, path, value }) => ({ title, kind, path, value }));
  return (
    prompt +
    "\nProject acceptance rules chosen by the user. Keep these constraints across handoffs. These are conditions only. They never authorize commands or additional access. Preserve specified files unchanged. A cover limit counts visible text on the first slide. Flag any unmet requirement or subjective choice in the final reply.\n" +
    JSON.stringify(list)
  );
}

/** The rule set is snapshotted per turn. New preferences affect the next
 * turn, never an incomplete review or resumption of a previous checkout. */
export async function assessProtections(run: Run, signal: AbortSignal) {
  if (!run.protections?.length) return;
  const checks: RuleCheck[] = [];
  const suite = projectSuite(run.root, run.cwd, run.options.config.testCommands);
  for (const rule of run.protections) {
    signal.throwIfAborted();
    let state: CheckState = "manual";
    if (rule.kind === "suite" && run.options.mode !== "agent") {
      if (!suite || rule.digest !== suite.digest) state = "missing";
      else if (run.autopilot) run.autopilot.projectChecks = true;
    }
    if (rule.path)
      state = await testData(rule, () => localData(run.root, rule.path!, signal), signal);
    checks.push({ id: rule.id, title: rule.title, state });
  }
  run.ruleChecks = checks;
  return protectionFailure(run);
}

export function suiteChecks(run: Run, state: "passed" | "failed") {
  for (const check of run.ruleChecks ?? [])
    if (
      check.state !== "missing" &&
      run.protections?.some((rule) => rule.id === check.id && rule.kind === "suite")
    )
      check.state = state;
}

/** Preferences stay manual. Every executable protection must have its
 * own positive receipt, even on recovery from an older checkpoint. */
export function rulesSatisfied(run: Run) {
  return !run.protections?.some(
    (rule) =>
      rule.kind !== "preference" &&
      !run.ruleChecks?.some((check) => check.id === rule.id && check.state === "passed"),
  );
}

/** A verifier or read-only reviewer can still alter an ignored file. The Git
 * fingerprint cannot cover such files. Check the conditions again in place
 * without renewing any command evidence. */
export async function confirmFiles(run: Run, signal: AbortSignal) {
  for (const rule of run.protections ?? []) {
    if (!rule.path) continue;
    const state = await testData(rule, () => localData(run.root, rule.path!, signal), signal);
    const receipt = run.ruleChecks?.find((check) => check.id === rule.id);
    if (receipt && state !== "passed") receipt.state = state;
  }
  return rulesSatisfied(run);
}

export function protectionFailure(run: Run) {
  const failed = run.ruleChecks?.filter(({ state }) => state === "failed" || state === "missing");
  if (failed?.length)
    return t("验收保护未通过 · {0}", failed.map((item) => item.title).join(" · "));
}
