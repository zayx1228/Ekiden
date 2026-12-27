import { randomUUID } from "node:crypto";
import { join, relative, sep } from "node:path";
import { lstat, realpath } from "node:fs/promises";
import { z } from "zod";
import { t } from "../i18n.js";
import type { RunView } from "../run.js";
import type { Store } from "../store.js";
import { git, gitResult, worktreeParent } from "../worktree.js";
import { workspaceKey, gitBranchState, snapshot } from "../workspace.js";
import { hashData } from "../project-data.js";
import { readConfig } from "../config.js";
import { readablePath, supportedPart } from "../project-files.js";
import {
  assessProtections,
  confirmFiles,
  protectionFailure,
  suiteChecks,
  projectSuite,
} from "../protections.js";
import { runCommand } from "../process.js";
import { clean } from "../run-logs.js";
import { referenceRisk, type ReferenceRisk } from "./undo-references.js";
import { historyFiles } from "./git-history.js";
import { reviewVerdict } from "../autopilot-round.js";

export const undoInput = z.strictObject({
  ids: z.array(z.uuid()).min(1).max(32),
  paths: z.array(z.string().min(1).max(4096)).min(1).max(500).optional(),
  commands: z.string().length(64).optional(),
});
export type UndoInput = z.infer<typeof undoInput>;
export interface UndoPreview {
  token?: string;
  branch: string;
  head: string;
  commits: string[];
  paths: string[];
  changed: string[];
  overlaps: string[];
  references?: ReferenceRisk;
  conflicts: string[];
  checks: string[];
  blockers: string[];
  patch: string;
  suite?: { digest: string; commands: string };
}
export interface UndoPlan {
  root: string;
  cwd: string;
  tree: string;
  fingerprint: string;
  rules: string;
  summary: string;
  view: UndoPreview;
}
const stale = () => new Error(t("预览已失效。请重新检查分支、文件和验收条件。"));
const oid = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const safeDiff = ["--no-ext-diff", "--no-textconv", "--no-renames", "--no-color"];
async function branchAt(root: string, signal: AbortSignal) {
  const state = await gitBranchState(root, signal);
  if (!state.branch?.startsWith("refs/heads/") || state.inProgress)
    throw new Error(t("请切回本地分支并完成当前 Git 操作。"));
  return state.branch.slice("refs/heads/".length);
}

/** The only checkout we discard has a fresh random name in the private state
 * directory. It is never offered as a user-editable workspace. */
async function inPreview<T>(
  root: string,
  state: string,
  head: string,
  signal: AbortSignal,
  work: (dir: string) => Promise<T>,
) {
  if (!oid.test(head)) throw stale();
  const parent = await worktreeParent(root, root, state);
  const temp = join(parent, "preview-" + randomUUID());
  // Finish registering an empty worktree before checking out files. Once
  // ownership is known, cancellation can safely unwind even a slow checkout.
  signal.throwIfAborted();
  await git(
    root,
    [
      "-c",
      "core.hooksPath=.git/no-hooks",
      "worktree",
      "add",
      "--quiet",
      "--detach",
      "--no-checkout",
      temp,
      head,
    ],
    AbortSignal.timeout(30000),
  );
  const info = await lstat(temp);
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    workspaceKey(await realpath(temp)) !== workspaceKey(temp)
  )
    throw stale();
  try {
    await git(temp, ["read-tree", "-u", "--reset", head], signal);
    return await work(temp);
  } finally {
    const now = await lstat(temp);
    if (
      now.ino === info.ino &&
      now.dev === info.dev &&
      workspaceKey(await realpath(temp)) === workspaceKey(temp)
    )
      await git(
        root,
        ["-c", "core.hooksPath=.git/no-hooks", "worktree", "remove", "--force", "--", temp],
        AbortSignal.timeout(30000),
      );
  }
}

export function undoChoices(store: Store, run: RunView) {
  const cruiseId = run.autopilot?.id;
  if (!cruiseId || !run.autopilot?.commit) throw stale();
  const project = run.initial.worktree?.project ?? run.root;
  const items = [];
  for (const row of store.cruiseRuns(undefined, undefined, undefined, {
    cruiseId,
    onlyWithCommit: true,
  })) {
    if (
      (row.initial.worktree?.project ?? row.root) !== project ||
      row.status !== "succeeded" ||
      row.locked ||
      reviewVerdict(row.review) !== "PASS" ||
      !row.autopilot.commit ||
      !oid.test(row.autopilot.commit)
    )
      continue;
    items.push({
      id: row.id,
      round: row.autopilot.round,
      title: clean(row.request).slice(0, 300),
      commit: row.autopilot.commit,
    });
  }
  return items.sort((a, b) => b.round - a.round);
}

export async function previewUndo(
  store: Store,
  root: string,
  source: RunView,
  request: UndoInput,
  cwd: string,
  signal: AbortSignal,
): Promise<UndoPlan> {
  const choices = undoChoices(store, source).filter((item) => request.ids.includes(item.id));
  if (
    !choices.length ||
    choices.length !== request.ids.length ||
    workspaceKey(root) !== (source.initial.worktree?.project ?? source.root)
  )
    throw stale();
  const suite = readConfig(cwd).testCommands;
  const branch = await branchAt(root, signal);
  const base = await snapshot(root, signal);
  const commits = choices.map((item) => item.commit);
  const view: UndoPreview = {
    branch,
    head: base.head,
    commits,
    paths: [],
    changed: [],
    overlaps: [],
    conflicts: [],
    checks: [],
    blockers: [],
    patch: "",
  };
  if (base.changes.length)
    view.blockers.push(t("工作区有未提交改动。可以查看预览，应用前请先处理这些改动。"));
  const selection = projectSuite(root, cwd, suite);
  if (selection) view.suite = selection;
  const rules = store.protections(workspaceKey(root)).filter((r) => r.enabled);
  const plan = {
    root,
    cwd,
    tree: "",
    fingerprint: base.fingerprint,
    rules: hashData(JSON.stringify(rules)),
    summary: "",
    view,
  };
  const all = new Set<string>();
  const byCommit = new Map<string, string[]>();
  const overlaps = new Set<string>();
  for (const commit of commits) {
    if (
      (
        await gitResult(
          root,
          ["merge-base", "--is-ancestor", commit, base.head],
          signal,
          false,
          8192,
        )
      ).code !== 0
    )
      throw new Error(t("当前分支不包含所选提交，请切回已合入该成果的分支。"));
    const files = await historyFiles(root, { to: commit }, signal);
    const paths = files.map((entry) => entry.path);
    for (const path of paths) {
      if (!path.split("/").every(supportedPart)) throw new Error(t("无效的项目路径。"));
      all.add(path);
    }
    const picked = request.paths ? paths.filter((p) => request.paths!.includes(p)) : paths;
    if (!picked.length) continue;
    if (picked.join("").length > 18000)
      throw new Error(t("这个改动涉及太多路径，请缩小撤销范围。"));
    byCommit.set(commit, picked);
    const touched = await git(
      root,
      [
        "log",
        "--format=%H%x00%s",
        "--no-show-signature",
        "-16",
        commit + ".." + base.head,
        "--",
        ...picked,
      ],
      signal,
    );
    for (const line of touched.trim().split("\n")) {
      const [hash, subject] = line.split("\0");
      if (hash && !commits.includes(hash))
        overlaps.add(hash.slice(0, 8) + " · " + clean(subject ?? "").slice(0, 160));
    }
  }
  view.paths = [...all];
  view.overlaps = [...overlaps].slice(0, 24);
  if (!byCommit.size || request.paths?.some((p) => !all.has(p))) throw stale();
  view.commits = [...byCommit.keys()];
  plan.summary = choices
    .filter((item) => byCommit.has(item.commit))
    .map((item) => item.title.split(/\r?\n/)[0])
    .join(" · ")
    .slice(0, 180);
  return inPreview(root, store.directory, base.head, signal, async (dir) => {
    for (const [commit, paths] of byCommit) {
      const patch = await gitResult(
        root,
        ["diff", ...safeDiff, "--binary", "--full-index", commit, commit + "^1", "--", ...paths],
        signal,
        false,
        32 * 1024 * 1024,
      );
      if (patch.code !== 0 || !patch.stdout.length) throw stale();
      const applied = await gitResult(
        dir,
        ["apply", "--index", "--3way", "--whitespace=nowarn", "-"],
        signal,
        false,
        1024 * 1024,
        patch.stdout,
      );
      if (applied.code !== 0) {
        view.conflicts = (
          await git(dir, ["diff", ...safeDiff, "--name-only", "--diff-filter=U", "-z"], signal)
        )
          .split("\0")
          .filter(Boolean);
        view.blockers.push(t("无法独立撤销这些改动，请缩小范围或手动处理冲突。"));
        if (!view.conflicts.length) view.blockers.push(clean(applied.stderr).slice(0, 480));
        return plan;
      }
    }
    const changes = (
      await git(dir, ["diff", "--cached", ...safeDiff, "--name-status", "-z"], signal)
    ).split("\0");
    const removed: string[] = [];
    for (let i = 0; i + 1 < changes.length; i += 2) {
      const file = changes[i + 1]!;
      if (!file || !file.split("/").every(supportedPart)) throw stale();
      view.changed.push(file);
      if (changes[i] === "D") removed.push(file);
    }
    if (removed.length) view.references = await referenceRisk(dir, removed, signal);
    view.patch = clean(await git(dir, ["diff", "--cached", ...safeDiff], signal, true));
    if (!view.patch.trim()) view.blockers.push(t("这些改动已不存在，无需撤销。"));
    if (view.patch.endsWith(t("\n[仅显示前 512 KB]")))
      view.blockers.push(t("预览不完整，请缩小撤销范围。"));
    const verify = await gitResult(dir, ["diff", "--cached", "--check", ...safeDiff], signal);
    if (verify.code !== 0)
      view.blockers.push(clean(verify.stdout.toString() + verify.stderr).slice(0, 800));
    else view.checks.push(t("补丁和空白检查通过"));
    plan.tree = (await git(dir, ["write-tree"], signal)).trim();
    const subdirectory = relative(root, cwd).split(sep).join("/");
    const probe = {
      ...source,
      root: dir,
      cwd: join(dir, subdirectory),
      protections: rules,
      options: { ...source.options, config: { ...source.options.config, testCommands: suite } },
      autopilot: { ...source.autopilot! },
    } as RunView;
    probe.ruleChecks = [];
    const failure = await assessProtections(probe, signal);
    if (failure) view.blockers.push(failure);
    const wantsSuite = rules.some((rule) => rule.kind === "suite");
    if (request.commands && (!view.suite || request.commands !== view.suite.digest)) throw stale();
    if (wantsSuite && !request.commands)
      view.blockers.push(t("本项目要求运行检查，请确认命令后重新验证。"));
    if (request.commands && suite?.length && !view.blockers.length) {
      const workingDirectory = await readablePath(dir, subdirectory, true);
      const initial = await snapshot(dir, signal);
      for (const command of suite) {
        const result = await runCommand(command, workingDirectory, signal, () => {});
        if (result.code !== 0) {
          view.blockers.push(
            t("项目检查未通过。") +
              " " +
              clean(result.stderr || result.stdout.toString()).slice(-800),
          );
          return plan;
        }
      }
      if (
        (await snapshot(dir, signal)).fingerprint !== initial.fingerprint ||
        (await git(dir, ["write-tree"], signal)).trim() !== plan.tree
      )
        throw stale();
      view.checks.push(t("已通过配置的检查"));
      suiteChecks(probe, "passed");
      if (!(await confirmFiles(probe, signal)))
        view.blockers.push(protectionFailure(probe) ?? stale().message);
    }
    for (const item of probe.ruleChecks ?? []) {
      if (item.state !== "passed" && item.state !== "manual") continue;
      if (
        item.state === "manual" &&
        rules.some((rule) => rule.id === item.id && rule.kind === "suite")
      )
        continue;
      view.checks.push(item.title + " · " + (item.state === "passed" ? t("通过") : t("待确认")));
    }
    if (!view.blockers.length) view.token = randomUUID();
    return plan;
  });
}

/** Only fast-forward the exact branch and clean checkout the user inspected.
 * Use a new commit, never reset, stash or rewrite any existing history. */
export async function acceptUndo(store: Store, plan: UndoPlan, signal: AbortSignal) {
  const { root, view, tree } = plan;
  if (!view.token || view.blockers.length || !oid.test(tree)) throw stale();
  async function check() {
    const current = await snapshot(root, signal);
    const suite = readConfig(plan.cwd).testCommands;
    const digest = projectSuite(root, plan.cwd, suite)?.digest;
    if (
      digest !== view.suite?.digest ||
      current.changes.length ||
      current.fingerprint !== plan.fingerprint ||
      current.head !== view.head ||
      (await branchAt(root, signal)) !== view.branch ||
      hashData(JSON.stringify(store.protections(workspaceKey(root)).filter((r) => r.enabled))) !==
        plan.rules
    )
      throw stale();
  }
  await check();
  const next = await inPreview(root, store.directory, view.head, signal, async (dir) => {
    await git(dir, ["read-tree", "-u", "--reset", tree], signal);
    await git(
      dir,
      [
        "commit",
        "-m",
        "Undo: " + plan.summary,
        "-m",
        "Reverses changes from " + view.commits.join(", "),
      ],
      signal,
      true,
    );
    const [sha, actual, parent, extra] = (
      await git(dir, ["log", "--format=%H %T %P", "--no-show-signature", "-1"], signal)
    )
      .trim()
      .split(" ");
    if (actual !== tree || parent !== view.head || extra || !sha || !oid.test(sha)) throw stale();
    return sha;
  });
  await check();
  await git(
    root,
    ["merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", "--no-edit", next],
    signal,
    true,
  );
  const now = await snapshot(root, signal);
  if (now.head !== next || now.changes.length) throw new Error(t("主分支已变化，请重新核对结果。"));
  return next;
}
