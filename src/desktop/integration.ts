import { t } from "../i18n.js";
import { createHash, randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";

import { clean, type ChatWorktree, type IntegrationRecord } from "../store.js";
import { chatWorktreeKey } from "../worktree.js";
import { gitInProgress, snapshot, workspaceKey } from "../workspace.js";
import type {
  ChangeReview,
  ConflictSide,
  Resolution,
  SessionFile,
  SessionPatch,
} from "./contracts.js";
import {
  git,
  gitResult,
  parseChanges,
  previewFile,
  projectPath,
  saveProjectText,
  verifyChatWorktree,
  workingDiff,
} from "./project.js";

const oid = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const file = z.string().min(1).max(4096);
const reviewed = { id: z.uuid(), revision: z.string().regex(/^[a-f0-9]{64}$/) };
export const patchRequest = z.strictObject({ ...reviewed, path: file });
const choice = z.union([
  z.strictObject({ path: file, use: z.enum(["ours", "theirs"]) }),
  z.strictObject({
    path: file,
    use: z.literal("manual"),
    text: z
      .string()
      .max(262144)
      .refine((text) => !text.includes("\0")),
  }),
]);
export const integrationRequest = z.discriminatedUnion("action", [
  z.strictObject({
    ...reviewed,
    action: z.literal("commit"),
    message: z
      .string()
      .trim()
      .min(1)
      .max(4000)
      .refine((text) => !text.includes("\0")),
  }),
  z.strictObject({ ...reviewed, action: z.literal("merge"), choices: z.array(choice).max(1000) }),
  z.strictObject({ ...reviewed, action: z.literal("cleanup") }),
]);

export interface ReviewScope {
  id: string;
  project: string;
  cwd: string;
  worktree?: ChatWorktree;
  record?: IntegrationRecord;
}

interface Stages {
  ours?: string;
  theirs?: string;
  regular: boolean;
}
export interface ReviewPlan {
  view: ChangeReview;
  scope: ReviewScope;
  base: string;
  source: string;
  target: string;
  mergedTree: string;
  stages: Map<string, Stages>;
  pending: string[];
}

const diffOptions = ["--no-color", "--no-ext-diff", "--no-textconv", "--no-renames"];
const statusArgs = ["status", "--porcelain=v1", "--no-renames", "-z", "-uall"];
const stale = "工作区或分支已变化，请刷新后重新确认。";

function unmerged(entries: string[]) {
  const files = new Map<string, Stages>();
  for (const entry of entries) {
    if (!entry) continue;
    const parsed = /^(\d+) ([a-f0-9]+) ([123])\t(.+)$/s.exec(entry);
    if (!parsed) throw new Error(t("无法读取 Git 冲突文件列表。"));
    const path = parsed[4]!;
    const stage: Stages = files.get(path) ?? { regular: true };
    if (!["100644", "100755"].includes(parsed[1]!)) stage.regular = false;
    if (parsed[3] === "2") stage.ours = oid.parse(parsed[2]);
    if (parsed[3] === "3") stage.theirs = oid.parse(parsed[2]);
    files.set(path, stage);
  }
  return files;
}

async function branches(project: string, signal: AbortSignal) {
  const [refs, head] = await Promise.all([
    git(
      project,
      [
        "for-each-ref",
        "--format=%(refname) %(objectname) %(symref)",
        "refs/heads",
        "refs/remotes/origin/HEAD",
      ],
      signal,
    ),
    gitResult(project, ["symbolic-ref", "--quiet", "HEAD"], signal),
  ]);
  const current =
    head.code === 0
      ? head.stdout
          .toString()
          .trim()
          .replace(/^refs\/heads\//, "")
      : "";
  const local = new Map<string, string>();
  let origin = "";
  for (const line of refs.split(/\r?\n/)) {
    const [ref, hash, sym] = line.split(" ");
    if (ref?.startsWith("refs/heads/")) local.set(ref.slice(11), oid.parse(hash));
    if (ref === "refs/remotes/origin/HEAD")
      origin = sym?.replace(/^refs\/remotes\/origin\//, "") ?? "";
  }
  const target = [origin, "main", "master"].find((name) => local.has(name)) ?? current;
  return { current, target, local };
}

async function commonBase(project: string, target: string, source: string, signal: AbortSignal) {
  if (!target || !source) return "";
  const result = await gitResult(project, ["merge-base", target, source], signal);
  if (result.code === 1) return "";
  if (result.code !== 0) throw new Error(clean(result.stderr));
  return oid.parse(result.stdout.toString().trim());
}

async function emptyTree(root: string, signal: AbortSignal) {
  return oid.parse((await git(root, ["hash-object", "-t", "tree", "--stdin"], signal)).trim());
}

export async function inspectChanges(scope: ReviewScope, signal: AbortSignal): Promise<ReviewPlan> {
  const { project, worktree, record } = scope;
  const removed = !!record?.removed;
  const root = worktree?.root ?? project;
  if (worktree && !removed) await verifyChatWorktree(project, worktree, scope.cwd, signal);
  const [refs, status, projectStatus] = await Promise.all([
    branches(project, signal),
    removed ? "" : git(root, statusArgs, signal),
    worktree && !removed
      ? git(project, ["status", "--porcelain=v1", "-z", "-unormal"], signal)
      : "",
  ]);
  const changes = parseChanges(status);
  const sourceBranch = worktree?.branch ?? refs.current;
  const source = removed ? record.source : (refs.local.get(sourceBranch) ?? "");
  const target = refs.local.get(refs.target) ?? "";
  const common = worktree && !removed ? await commonBase(project, target, source, signal) : "";
  const merged = !!source && common === source;
  const base = removed
    ? record.base
    : merged && !changes.length
      ? record?.source === source
        ? record.base
        : (worktree?.base ?? common)
      : common;
  const comparison = worktree ? base || (await emptyTree(project, signal)) : source;
  const files = new Map<string, SessionFile>();
  let blocker = "";
  let mergedTree = "";
  let stages = new Map<string, Stages>();
  if (worktree && source && source !== comparison) {
    const list = (
      await git(
        project,
        ["diff", "--name-status", "-z", ...diffOptions, comparison, source, "--"],
        signal,
      )
    ).split("\0");
    for (let i = 0; i + 1 < list.length; i += 2) {
      const path = list[i + 1]!;
      files.set(path, { path, status: list[i]!, pending: false, conflict: false });
    }
  }
  for (const change of changes) {
    files.set(change.path, { ...change, pending: true, conflict: false });
  }
  const pending = changes.map((item) => item.path);
  let state: ChangeReview["state"];
  if (!worktree) state = "local";
  else if (removed) state = "removed";
  else if (pending.length) state = "pending";
  else if (!source || (merged && !record && worktree.base === source)) state = "empty";
  else state = merged ? "merged" : "ready";
  let fingerprint = "";
  if (state === "pending") {
    if (changes.some((item) => item.status.includes("U") || ["AA", "DD"].includes(item.status)))
      blocker = t("请先处理会话工作树内已有的 Git 冲突。");
    else if (
      changes.some((item) => item.status[0] !== " " && item.status !== "??") &&
      changes.some((item) => item.status[1] !== " ")
    )
      blocker = t("已有部分暂存的改动，请先在 Git 图谱中核对并提交。");
    else if (pending.length > 500 || pending.join("   ").length > 24000)
      blocker = t("文件较多，请在 Git 图谱中分批提交。");
    else fingerprint = (await snapshot(root, signal, source || comparison)).fingerprint;
  }
  if (state === "ready") {
    if (!refs.current || refs.current !== refs.target)
      blocker = t("请先在项目主目录检出 ") + (refs.target || t("主分支")) + t("。");
    else if (projectStatus) blocker = t("主目录有未提交的改动，请先保存并提交，再刷新。");
    else if (target && !common && worktree?.base !== "")
      blocker = t("会话与主分支缺少共同历史，无法自动合并。");
    if (source && target && (!blocker || common) && common !== target) {
      const result = await gitResult(
        project,
        [
          "merge-tree",
          "--write-tree",
          "--no-messages",
          "-z",
          ...(!common ? ["--allow-unrelated-histories"] : []),
          target,
          source,
        ],
        signal,
      );
      if (result.code !== 0 && result.code !== 1) throw new Error(clean(result.stderr));
      const [tree, ...entries] = result.stdout.toString().split("\0");
      mergedTree = oid.parse(tree);
      stages = unmerged(entries);
      if (result.code === 1 && !stages.size) throw new Error(t("存在无法自动解析的 Git 冲突。"));
      for (const [path, stage] of stages) {
        files.set(path, { path, status: "UU", conflict: true, pending: false });
        if (!stage.regular || (!stage.ours && !stage.theirs))
          blocker = t("符号链接、子模块等特殊冲突需在 Git 中处理。");
      }
    }
  }
  const revision = createHash("sha256")
    .update(
      JSON.stringify([
        scope.id,
        source,
        target,
        refs.current,
        refs.target,
        base,
        status,
        fingerprint,
        mergedTree,
        state,
      ]),
    )
    .digest("hex");
  const view: ChangeReview = {
    id: scope.id,
    source: sourceBranch || t("分离 HEAD"),
    target: removed ? record.target : refs.target,
    revision,
    files: [...files.values()].sort((a, b) => Number(b.conflict) - Number(a.conflict)),
    state,
    blocker,
    ...(record &&
      record.source === source &&
      (state === "merged" || removed) && { commit: record.commit }),
  };
  return { view, scope, source, target, base: comparison, mergedTree, stages, pending };
}

async function side(
  project: string,
  id: string | undefined,
  signal: AbortSignal,
): Promise<ConflictSide> {
  if (!id) return { exists: false };
  const result = await gitResult(project, ["cat-file", "blob", id], signal, true);
  if (result.code !== 0) throw new Error(t("无法读取冲突版本。"));
  if (result.stdout.length > 262144 || result.stdout.includes(0)) return { exists: true };
  try {
    return { exists: true, text: new TextDecoder("utf-8", { fatal: true }).decode(result.stdout) };
  } catch {
    return { exists: true };
  }
}

export async function readSessionPatch(
  plan: ReviewPlan,
  path: string,
  signal: AbortSignal,
): Promise<SessionPatch> {
  const { scope, view, base, source, mergedTree, stages } = plan;
  const item = view.files.find((file) => file.path === path);
  if (!item) throw new Error(t(stale));
  const root = scope.worktree?.root ?? scope.project;
  projectPath(root, path);
  if (item.pending && scope.worktree)
    await verifyChatWorktree(scope.project, scope.worktree, scope.cwd, signal);
  const conflict = stages.get(path);
  if (conflict) {
    const [ours, theirs, result] = await Promise.all([
      side(scope.project, conflict.ours, signal),
      side(scope.project, conflict.theirs, signal),
      side(scope.project, mergedTree + ":" + path, signal),
    ]);
    const editable =
      result.text !== undefined &&
      (!ours.exists || ours.text !== undefined) &&
      (!theirs.exists || theirs.text !== undefined);
    return { diff: "", conflict: { ours, theirs, ...(editable && { result: result.text! }) } };
  }
  if (item.status === "??") {
    const preview = await previewFile(root, path);
    if (preview.kind !== "text") return { diff: t("新增二进制文件") };
    return {
      diff:
        preview.text
          .split(/\r?\n/)
          .map((line) => "+" + line)
          .join("\n") + (preview.truncated ? t("\n[已截断]") : ""),
    };
  }
  if (!scope.worktree) return { diff: await workingDiff(root, path, signal) };
  if (view.commit && scope.record?.previous) {
    const loadDiff = (from: string, to: string) =>
      git(
        scope.project,
        ["diff", ...diffOptions, oid.parse(from), oid.parse(to), "--", path],
        signal,
        true,
      );
    const [diff, integratedDiff] = await Promise.all([
      loadDiff(base, source),
      loadDiff(scope.record.previous, view.commit),
    ]);
    return { diff, integratedDiff };
  }
  const diff = await git(
    item.pending ? root : scope.project,
    ["diff", ...diffOptions, base, ...(item.pending ? [] : [source]), "--", path],
    signal,
    true,
  );
  return { diff: diff || (item.pending ? await workingDiff(root, path, signal) : "") };
}

function samePaths(actual: string[], expected: string[]) {
  return actual.length === expected.length && expected.every((path) => actual.includes(path));
}

async function commitAll(plan: ReviewPlan, root: string, message: string, signal: AbortSignal) {
  if (plan.view.state !== "pending" || !plan.pending.length) throw new Error(t(stale));
  for (const path of plan.pending) projectPath(root, path);
  const unstaged = plan.view.files
    .filter((file) => file.pending && file.status[1] !== " ")
    .map((file) => file.path);
  if (unstaged.length) await git(root, ["add", "--all", "--", ...unstaged], signal);
  const staged = (
    await git(root, ["diff", "--cached", "--name-only", "--no-renames", "-z"], signal)
  )
    .split("\0")
    .filter(Boolean);
  if (!samePaths(staged, plan.pending))
    throw new Error(t("文件列表在暂存时发生变化，请在 Git 图谱中核对。"));
  await git(root, ["commit", "-m", message], signal, true);
}

async function applyChoices(
  root: string,
  plan: ReviewPlan,
  choices: Resolution[],
  signal: AbortSignal,
) {
  const current = unmerged((await git(root, ["ls-files", "--unmerged", "-z"], signal)).split("\0"));
  if (JSON.stringify([...current]) !== JSON.stringify([...plan.stages])) throw new Error(t(stale));
  for (const choice of choices) {
    const path = choice.path;
    const stage = current.get(path);
    if (!stage?.regular) throw new Error(t(stale));
    projectPath(root, path);
    if (choice.use === "manual") {
      if (/^(?:<{7,}|>{7,}|\|{7,})(?: |$)|^={7,}\r?$/m.test(choice.text))
        throw new Error(t("请先移除冲突标记，再确认合并。"));
      const prior = await previewFile(root, path);
      if (prior.kind !== "text" || !prior.revision) throw new Error(t("该文件只能选择完整版本。"));
      await saveProjectText(root, { root, path, revision: prior.revision, text: choice.text });
    } else if (stage[choice.use]) {
      await git(root, ["checkout", "--" + choice.use, "--", path], signal);
    } else {
      await git(root, ["rm", "--", path], signal);
      continue;
    }
    await git(root, ["add", "--", path], signal);
  }
  if (await git(root, ["ls-files", "-u", "-z"], signal)) throw new Error(t("仍有未解决的冲突。"));
}

// Git owns the merge index and runs the repository's hooks. A failed resolution
// stays away from the user's checkout. Only a completed commit can advance it.
async function prepareMerge(plan: ReviewPlan, choices: Resolution[], signal: AbortSignal) {
  const { project, worktree } = plan.scope;
  const temp = join(dirname(worktree!.root), "merge-" + randomUUID());
  const message = "Merge " + plan.view.source + " into " + plan.view.target;
  await git(project, ["worktree", "add", "--quiet", "--detach", temp, plan.target], signal);
  try {
    const merge = await gitResult(
      temp,
      [
        "-c",
        "rerere.enabled=false",
        "merge",
        "--no-ff",
        "--no-commit",
        "--no-edit",
        "--no-autostash",
        ...(worktree?.base === "" ? ["--allow-unrelated-histories"] : []),
        plan.source,
      ],
      signal,
      true,
    );
    if (merge.code !== 0 && !(merge.code === 1 && choices.length))
      throw new Error(clean(merge.stderr) || t("Git 合并失败。"));
    await applyChoices(temp, plan, choices, signal);
    await git(temp, ["commit", "-m", message], signal, true);
    const parents = (await git(temp, ["rev-list", "--parents", "-1", "HEAD"], signal))
      .trim()
      .split(" ");
    if (parents.length !== 3 || parents[1] !== plan.target || parents[2] !== plan.source)
      throw new Error(t(stale));
    return oid.parse(parents[0]);
  } finally {
    const cleanup = AbortSignal.timeout(30000);
    const pending = await gitResult(
      temp,
      ["rev-parse", "--quiet", "--verify", "MERGE_HEAD"],
      cleanup,
    );
    if (pending.code === 0) await git(temp, ["merge", "--abort"], cleanup);
    await git(project, ["worktree", "remove", "--", temp], cleanup);
  }
}

async function integrateBranch(plan: ReviewPlan, choices: Resolution[], signal: AbortSignal) {
  const { project, worktree, cwd } = plan.scope;
  if (
    plan.view.state !== "ready" ||
    !worktree ||
    !samePaths(
      choices.map((c) => c.path),
      [...plan.stages.keys()],
    )
  )
    throw new Error(t("请为每个冲突文件确认一个结果。"));
  const next =
    !plan.target || plan.target === plan.base
      ? plan.source
      : await prepareMerge(plan, choices, signal);
  const [refs, status] = await Promise.all([
    branches(project, signal),
    git(project, statusArgs, signal),
    verifyChatWorktree(project, worktree, cwd, signal),
  ]);
  if (
    status ||
    refs.current !== plan.view.target ||
    (refs.local.get(refs.current) ?? "") !== plan.target ||
    refs.local.get(worktree.branch) !== plan.source ||
    (await gitInProgress(project, signal))
  )
    throw new Error(t(stale));
  await git(
    project,
    ["merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", "--no-edit", next],
    signal,
    true,
  );
  const actual = (await git(project, ["rev-parse", "HEAD"], signal)).trim();
  if (actual !== next) throw new Error(t("主分支已变化，请重新核对结果。"));
  return next;
}

export async function applyIntegration(
  plan: ReviewPlan,
  action: z.infer<typeof integrationRequest>,
  signal: AbortSignal,
  inUse: (root: string) => boolean,
): Promise<IntegrationRecord | undefined> {
  const { worktree, project, record } = plan.scope;
  if (!worktree || plan.view.revision !== action.revision || plan.view.id !== action.id)
    throw new Error(t(stale));
  if (plan.view.blocker) throw new Error(plan.view.blocker);
  const root = worktree.root;
  if (await gitInProgress(root, signal)) throw new Error(t("会话内有正在进行的 Git 操作。"));
  if (action.action === "commit") {
    await commitAll(plan, root, action.message, signal);
    return;
  }
  if (action.action === "merge") {
    if (await gitInProgress(project, signal)) throw new Error(t("主目录中有正在进行的 Git 操作。"));
    const commit = await integrateBranch(plan, action.choices, signal);
    return {
      base: plan.base,
      source: plan.source,
      target: plan.view.target,
      previous: plan.target || plan.base,
      commit,
      removed: false,
    };
  }
  if (plan.view.state !== "merged" || !plan.source || !plan.target)
    throw new Error(t("仅可清理已合并的干净工作树。"));
  const key = chatWorktreeKey(worktree.branch);
  if (
    !key ||
    workspaceKey(resolve(dirname(root), key)) !== workspaceKey(root) ||
    workspaceKey(await realpath(root)) !== workspaceKey(root)
  )
    throw new Error(t("工作树身份已变化。"));
  const changes = await git(root, [...statusArgs, "--ignored=matching"], signal);
  if (changes) throw new Error(t("工作树包含未提交、未跟踪或忽略的文件，请先移出需保留的文件。"));
  await verifyChatWorktree(project, worktree, plan.scope.cwd, signal);
  const refs = await branches(project, signal);
  if (
    refs.local.get(worktree.branch) !== plan.source ||
    refs.local.get(plan.view.target) !== plan.target
  )
    throw new Error(t(stale));
  if (inUse(root)) throw new Error(t("请先关闭使用此工作树的终端或独立窗口。"));
  await git(project, ["worktree", "remove", "--", root], signal);
  if (record?.source === plan.source) return { ...record, removed: true };
  return {
    base: plan.base,
    source: plan.source,
    target: plan.view.target,
    commit: plan.target,
    removed: true,
  };
}
