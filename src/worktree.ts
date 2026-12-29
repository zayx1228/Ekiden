import { t } from "./i18n.js";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

import { BRAND } from "./brand.js";
import { ProcessStopped, runCommand } from "./process.js";
import { clean } from "./run-logs.js";
import type { ChatWorktree, Run } from "./run.js";
import { workspaceKey } from "./workspace.js";

export const worktreeBranch = (key: string) => BRAND.id + "/" + key;
const legacyBranch = (key: string) => "codex/" + key;

/** Only app-created names are eligible for cleanup. Old worktrees keep their refs. */
export function chatWorktreeKey(branch: string) {
  const key = branch.slice(branch.indexOf("/") + 1);
  return /^chat-[a-f0-9-]+$/.test(key) &&
    (branch === worktreeBranch(key) || branch === legacyBranch(key))
    ? key
    : undefined;
}

const diffLimit = 512 * 1024;
export async function gitResult(
  root: string,
  args: string[],
  signal: AbortSignal,
  preview = false,
  objectLimit?: number,
  input?: string | Buffer,
) {
  return runCommand(
    [
      "git",
      "--no-pager",
      "--no-optional-locks",
      "--literal-pathspecs",
      "-c",
      "core.fsmonitor=false",
      ...args,
    ],
    root,
    signal,
    preview ? () => {} : undefined,
    preview ? diffLimit : (objectLimit ?? 4 * 1024 * 1024),
    {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      ...(objectLimit !== undefined && { GIT_NO_LAZY_FETCH: "1", GIT_NO_REPLACE_OBJECTS: "1" }),
    },
    input,
  );
}

export async function git(root: string, args: string[], signal: AbortSignal, preview = false) {
  const { code, stdout, stderr } = await gitResult(root, args, signal, preview);
  if (code === null) throw new ProcessStopped(false);
  if (code !== 0) throw new Error(clean(stderr.trim()) || t("Git 读取失败。"));
  return (
    stdout.toString() + (preview && stdout.length === diffLimit ? t("\n[仅显示前 512 KB]") : "")
  );
}

function inside(root: string, target: string) {
  const path = relative(root, target);
  return !isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep);
}

export async function verifyWorktree(
  project: string,
  worktree: ChatWorktree,
  cwd: string,
  signal: AbortSignal,
) {
  const { root, branch } = worktree;
  const [directory, top, parent] = await Promise.all([
    realpath(cwd),
    realpath(root),
    realpath(project),
  ]);
  if (
    workspaceKey(project) !== worktree.project ||
    workspaceKey(parent) !== workspaceKey(project) ||
    workspaceKey(top) !== workspaceKey(root) ||
    workspaceKey(directory) !== workspaceKey(cwd) ||
    !inside(top, directory)
  )
    throw new Error(t("会话工作树或分支已变化，请检查 ") + root);

  // Do not return on one rejected probe while another Git process is still
  // running. In particular an unconfirmed stop must reach the workflow.
  const probe = ["rev-parse", "--path-format=absolute", "--git-common-dir", "--show-toplevel"];
  const listing = await git(project, ["worktree", "list", "--porcelain", "-z"], signal);
  const linked = await git(root, probe, signal);
  const [common, projectRoot] = (await git(project, probe, signal)).trimEnd().split(/\r?\n/);
  const [linkedCommon, linkedRoot] = linked.trim().split(/\r?\n/);
  const registered = listing.split("\0\0").some((entry) => {
    const [path, ...attributes] = entry.split("\0");
    return (
      path?.startsWith("worktree ") &&
      workspaceKey(resolve(path.slice(9))) === workspaceKey(resolve(root)) &&
      attributes.includes("branch refs/heads/" + branch)
    );
  });
  if (
    !common ||
    !projectRoot ||
    workspaceKey(resolve(projectRoot)) !== workspaceKey(resolve(project)) ||
    !registered ||
    !linkedRoot ||
    !linkedCommon ||
    workspaceKey(resolve(linkedRoot)) !== workspaceKey(resolve(root)) ||
    workspaceKey(resolve(linkedCommon)) !== workspaceKey(resolve(common))
  ) {
    throw new Error(t("会话工作树或分支已变化，请检查 ") + root);
  }
}

export async function worktreeParent(project: string, cwd: string, state: string) {
  const parent = join(await realpath(state), "worktrees");
  if (inside(project, parent) || !inside(project, cwd))
    throw new Error(t("工作树需要位于项目之外的状态目录。"));
  await mkdir(parent, { recursive: true, mode: 0o700 });
  if (workspaceKey(await realpath(parent)) !== workspaceKey(parent))
    throw new Error(t("工作树目录不能是符号链接。"));
  return parent;
}

/** Never move, stash, reset or copy a failed checkout. A stable name lets a
 * replacement worker recognize a worktree created just before a crash. */
export async function isolateCheckout(
  run: Pick<Run, "id" | "root" | "cwd"> & { initial: Pick<Run["initial"], "head" | "worktree"> },
  state: string,
  signal: AbortSignal,
) {
  const project = run.initial.worktree?.project ?? run.root;
  const cwd = await realpath(run.cwd);
  const parent = await worktreeParent(run.root, cwd, state);
  if (inside(project, parent) || !/^[a-f0-9-]{36}$/.test(run.id))
    throw new Error("Invalid isolation destination");
  const key = "cruise-" + run.id;
  const root = join(parent, key);
  const branch = worktreeBranch(key);
  const worktree = { project, root, branch, base: run.initial.head };
  const folder = relative(run.root, cwd);
  if (
    folder &&
    (
      await git(
        run.root,
        ["cat-file", "-t", run.initial.head + ":" + folder.split(sep).join("/")],
        signal,
      )
    ).trim() !== "tree"
  )
    throw new Error(t("请先提交当前子目录，再创建并行会话。"));
  const directory = join(root, folder);
  const existing = await lstat(root).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (!existing) {
    await git(
      run.root,
      ["worktree", "add", "--quiet", "-b", branch, root, run.initial.head],
      signal,
    );
  } else if (existing.isDirectory()) {
    // A previous build may have created the checkout just before interruption.
    const ref = await git(root, ["symbolic-ref", "HEAD"], signal);
    if (ref.trim() === "refs/heads/" + legacyBranch(key)) worktree.branch = legacyBranch(key);
  }
  await verifyWorktree(project, worktree, directory, signal);
  return { cwd: directory, worktree };
}
