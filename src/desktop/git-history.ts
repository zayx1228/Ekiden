import { t } from "../i18n.js";
import { z } from "zod";
import { git, gitResult } from "../worktree.js";
import { gitInProgress, workspaceKey } from "../workspace.js";
import type { GitBranch, GitCommit, GitFileStat } from "./contracts.js";

const oid = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
export const historyQuery = z.strictObject({
  ref: z.string().max(4096),
  limit: z.number().int().min(1).max(1000),
});
export const historyRange = z.strictObject({ to: oid, from: oid.optional() });
export const branchAction = z.strictObject({
  root: z.string().min(1).max(4096),
  head: oid,
  branch: z.string().max(4096),
  name: z.string().min(1).max(1024),
  create: z.boolean(),
  tip: oid.optional(),
});

async function references(root: string, signal: AbortSignal) {
  const [raw, current, head] = await Promise.all([
    git(
      root,
      [
        "for-each-ref",
        "--sort=-committerdate",
        "--format=%(refname)%00%(objectname)%00%(upstream:short)%00%(worktreepath)%00%(symref)%00%(*objectname)",
        "refs/heads/",
        "refs/remotes/",
        "refs/tags/",
      ],
      signal,
    ),
    gitResult(root, ["symbolic-ref", "--quiet", "HEAD"], signal),
    gitResult(root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], signal),
  ]);
  const local = current.stdout
    .toString()
    .trim()
    .replace(/^refs\/heads\//, "");
  const id = head.stdout.toString().trim();
  const branches: GitBranch[] = [];
  const labels = new Map<string, string[]>();
  for (const line of raw.split(/\r?\n/)) {
    const [ref, object, upstream = "", occupied = "", symref, peeled] = line.split("\0");
    if (!ref || !object || symref) continue;
    const tip = peeled || object;
    const remote = ref.startsWith("refs/remotes/");
    const name = ref.replace(/^refs\/(?:heads|remotes|tags)\//, "");
    const tag = ref.startsWith("refs/tags/");
    if (!tag) branches.push({ ref, tip, name, remote, upstream, occupied });
    const values = labels.get(tip) ?? [];
    if (ref === "refs/heads/" + local) values.unshift("HEAD -> " + name);
    else values.push(tag ? "tag: " + name : name);
    labels.set(tip, values);
  }
  return { branches, labels, current: local, head: id };
}

export async function readHistory(root: string, signal: AbortSignal, value: unknown) {
  const { ref, limit } = historyQuery.parse(value ?? { ref: "", limit: 120 });
  const { labels, ...info } = await references(root, signal);
  const filter = info.branches.find((item) => item.ref === ref);
  if (ref && !filter) throw new Error(t("分支已变更，请返回全部分支。"));
  const log = await git(
    root,
    [
      "log",
      "--topo-order",
      "--no-color",
      "--no-show-signature",
      "--no-notes",
      "--no-decorate",
      "-z",
      "-n",
      String(limit + 1),
      "--format=%H%x00%P%x00%h%x00%an%x00%cs%x00%s",
      ...(filter ? [filter.tip] : ["--all"]),
      "--",
    ],
    signal,
  );
  const parts = log.split("\0");
  const graph: GitCommit[] = [];
  for (let i = 0; i + 5 < parts.length; i += 6) {
    const id = oid.parse(parts[i]);
    graph.push({
      id,
      parents: parts[i + 1]!.split(" ").filter(Boolean),
      short: parts[i + 2]!,
      author: parts[i + 3]!,
      date: parts[i + 4]!,
      subject: parts[i + 5]!,
      refs: labels.get(id) ?? [],
    });
  }
  const more = graph.length > limit;
  if (more) graph.pop();
  return { ...info, graph, limit, more };
}

// A gitlink changes the committed tree even when local Git settings hide
// submodule diffs. Show the pointer only, without traversing its history.
export const submoduleDiff = ["--ignore-submodules=none", "--submodule=short"];
const safeDiff = [
  ...submoduleDiff,
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--no-renames",
  "--no-notes",
  "--no-show-signature",
];
export function rangeArgs(input: unknown) {
  const { from, to } = historyRange.parse(input);
  return from
    ? ["diff", ...safeDiff, from, to]
    : ["show", ...safeDiff, "--format=", "--diff-merges=first-parent", to];
}

/** Raw records and numstat come from the same comparison. NUL framing keeps tabs and spaces intact. */
export async function historyFiles(root: string, input: unknown, signal: AbortSignal) {
  const args = rangeArgs(input);
  const out = await git(
    root,
    [...args.slice(0, 1), "--raw", "--numstat", "-z", ...args.slice(1), "--"],
    signal,
  );
  const tokens = out.split("\0");
  const files = new Map<string, GitFileStat>();
  for (let i = 0; i < tokens.length; i++) {
    const field = tokens[i]!;
    if (field.startsWith(":")) {
      const path = tokens[++i];
      if (!path) throw new Error(t("文件列表不完整。"));
      files.set(path, { path, status: field.slice(-1), added: null, deleted: null });
    } else if (field) {
      const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(field);
      const file = match && files.get(match[3]!);
      if (!match || !file) throw new Error(t("无法解析 Git 改动统计。"));
      if (match[1] !== "-" && match[2] !== "-") {
        file.added = Number(match[1]);
        file.deleted = Number(match[2]);
      }
    }
  }
  return [...files.values()];
}

export async function changeBranch(root: string, value: unknown, signal: AbortSignal) {
  const input = branchAction.parse(value);
  const { current, head, branches } = await references(root, signal);
  if (input.root !== root || current !== input.branch || head !== input.head)
    throw new Error(t("当前分支已变化，请刷新。"));
  if (
    input.name.startsWith("-") ||
    input.name === "HEAD" ||
    input.name.includes("\0") ||
    (await gitResult(root, ["check-ref-format", "refs/heads/" + input.name], signal)).code !== 0
  )
    throw new Error(t("分支名无效，请检查名称。"));
  const branch = branches.find((b) => !b.remote && b.name === input.name);
  if (input.create) {
    if (branch) throw new Error(t("同名本地分支已存在。"));
  } else {
    if (!branch || branch.tip !== input.tip) throw new Error(t("目标分支已变化，请刷新。"));
    if (branch.occupied) throw new Error(t("该分支已在工作树中打开。"));
  }
  if (await gitInProgress(root, signal)) throw new Error(t("请先完成当前 Git 操作。"));

  const pending = (
    await git(root, ["status", "--porcelain=v1", "-z", "--no-renames", "-uall"], signal)
  )
    .split("\0")
    .filter(Boolean);
  if (pending.some((line) => !line.startsWith("?? ")))
    throw new Error(t("工作区有改动，请先提交或自行保存后再切换。"));
  // With -uall Git expands ordinary directories, but reports embedded repositories
  // as a single directory. A native switch can add files inside such a repository.
  const nested = pending
    .filter((line) => line.endsWith("/"))
    .map((line) => workspaceKey(line.slice(3)));
  if (!input.create && branch && branch.tip !== head && nested.length) {
    const paths = await git(
      root,
      [
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--no-renames",
        "--name-only",
        "-z",
        head,
        branch.tip,
        "--",
      ],
      signal,
    );
    for (const path of paths.split("\0")) {
      if (!path) continue;
      const candidate = workspaceKey(path) + "/";
      if (nested.some((dir) => candidate.startsWith(dir) || dir.startsWith(candidate)))
        throw new Error(t("目标分支会改动嵌套仓库，请先移开对应目录。"));
    }
  }
  // Never guess a remote, overwrite ignored files or displace another worktree.
  await git(
    root,
    [
      "switch",
      "--no-guess",
      "--no-overwrite-ignore",
      ...(input.create ? ["-c", input.name, head] : ["--", input.name]),
    ],
    signal,
  );
}
