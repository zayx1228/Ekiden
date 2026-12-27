import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile, readFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname, basename } from "node:path";
import { it, expect } from "vitest";
import { changeBranch, historyFiles, readHistory } from "../src/desktop/git-history.js";
import { layoutHistory } from "../src/desktop/git-graph.js";
import { reviewGroups } from "../src/desktop/git-view.js";
import {
  gitOverview,
  filePatch,
  createProjectCommit,
  setProjectStaged,
} from "../src/desktop/project.js";

async function fixture() {
  const parent = await realpath(tmpdir());
  const root = await mkdtemp(join(parent, "ekiden-git-ui-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: root,
      windowsHide: true,
      encoding: "utf8",
      stdio: "pipe",
    }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Desktop");
  git("config", "user.email", "fixture@example.invalid");
  git("config", "commit.gpgsign", "false");
  git("config", "core.autocrlf", "false");
  git("config", "core.hooksPath", join(root, ".git", "no-hooks"));
  const put = (p: string, body: string | Buffer) => writeFile(join(root, p), body);
  const commit = (message: string) => {
    git("add", ".");
    git("commit", "-qm", message);
    return git("rev-parse", "HEAD");
  };
  const clean = async () => {
    if (dirname(root) === parent && basename(root).startsWith("ekiden-git-ui-"))
      await rm(root, { recursive: true, force: true });
  };
  return { root, git, put, commit, clean, signal: AbortSignal.timeout(24000) };
}

it("binds a review to every staged object even when Git hides submodule diffs", async () => {
  const { root, git, put, commit, clean, signal } = await fixture();
  try {
    const path = "review  [1].md";
    await put(path, "base\n");
    const base = commit("base");
    git("config", "diff.ignoreSubmodules", "all");
    await put(path, "reviewed\n");
    git("add", "--", path);
    const review = await gitOverview(root, signal);
    await put(path, "later draft\n");
    expect((await gitOverview(root, signal)).stagedRevision).toBe(review.stagedRevision);
    // A terminal or agent updates the index after the review, without fetching a submodule.
    git("update-index", "--add", "--cacheinfo", "160000," + base + ",dependency");
    const changed = await gitOverview(root, signal);
    expect(changed.stagedRevision).not.toBe(review.stagedRevision);
    expect(changed.stagedCount).toBe(2);
    expect(changed.changes).toContainEqual({ path, status: "MM" });
    expect(await filePatch(root, { kind: "staged", path: "dependency" }, signal)).toContain(base);
    await expect(
      createProjectCommit(
        root,
        { root, message: "stale", revision: review.stagedRevision },
        signal,
      ),
    ).rejects.toThrow(/暂存区已变更/);
    expect(git("rev-parse", "HEAD")).toBe(base);
    await put(path, "different staged content, same path\n");
    git("add", "--", path);
    expect((await gitOverview(root, signal)).stagedRevision).not.toBe(changed.stagedRevision);
    git("commit", "-qm", "reviewed update");
    const to = git("rev-parse", "HEAD");
    expect((await historyFiles(root, { to }, signal)).map((item) => item.path)).toContain(
      "dependency",
    );
    expect(await filePatch(root, { kind: "history", path: "dependency", to }, signal)).toContain(
      base,
    );
  } finally {
    await clean();
  }
}, 30000);

it("draws a topological merge and compares exact endpoints including root, binary and non-ASCII paths", async () => {
  const { root, git, put, commit, clean, signal } = await fixture();
  try {
    const path = "状态 [1].txt";
    await put(path, "first\n");
    const initial = commit("init");
    git("switch", "-c", "topic");
    await put(path, "second\n");
    await put("diagram.bin", Buffer.from([0, 1, 3]));
    const topic = commit("topic");
    git("update-ref", "refs/remotes/origin/topic", topic);
    git("switch", "main");
    await put("note.md", "note\n");
    const before = commit("note");
    git("merge", "--no-ff", "-m", "integrate", "topic");
    const { graph, head, current, branches } = await gitOverview(root, signal);
    expect(current).toBe("main");
    expect(branches).toContainEqual(
      expect.objectContaining({ remote: true, name: "origin/topic", tip: topic }),
    );
    const { width, rows } = layoutHistory(graph);
    expect(width).toBe(2);
    expect(rows[0]!.commit.parents).toEqual([before, topic]);
    expect(rows[0]!.below.map((e) => e.to)).toEqual([0, 1]);
    expect(rows.at(-1)!.below).toEqual([]);
    expect(rows.at(-1)!.color).toBe(rows[0]!.color);
    const page = await readHistory(root, signal, { ref: "refs/remotes/origin/topic", limit: 1 });
    expect(page.more).toBe(true);
    expect(page.graph.map((c) => c.id)).toEqual([topic]);
    await expect(readHistory(root, signal, { ref: "--all", limit: 1 })).rejects.toThrow(/分支/);
    expect(await historyFiles(root, { to: initial }, signal)).toEqual([
      { path, status: "A", added: 1, deleted: 0 },
    ]);
    expect(await historyFiles(root, { to: head }, signal)).toEqual(
      expect.arrayContaining([
        { path, status: "M", added: 1, deleted: 1 },
        { path: "diagram.bin", status: "A", added: null, deleted: null },
      ]),
    );
    expect(await historyFiles(root, { from: topic, to: head }, signal)).toEqual([
      { path: "note.md", status: "A", added: 1, deleted: 0 },
    ]);
    expect(await historyFiles(root, { from: head, to: topic }, signal)).toEqual([
      { path: "note.md", status: "D", added: 0, deleted: 1 },
    ]);
    expect(await filePatch(root, { kind: "history", path, to: head }, signal)).toContain("+second");
    expect(
      await filePatch(root, { kind: "history", path, from: head, to: initial }, signal),
    ).toContain("+first");
    await expect(historyFiles(root, { to: "--help" }, signal)).rejects.toThrow();
    await expect(
      filePatch(root, { kind: "history", path: "../escape", to: head }, signal),
    ).rejects.toThrow();
  } finally {
    await clean();
  }
}, 30000);

it("keeps both halves of a partial stage separate, fences commits by branch and shows only one conflict entry", async () => {
  const { root, git, put, commit, clean, signal } = await fixture();
  try {
    const path = "entry.ts";
    await put(path, "base\n");
    commit("base");
    git("branch", "other");
    await put(path, "index\n");
    git("add", path);
    await put(path, "work\n");
    await put("new.md", "title\nbody\n");
    const view = await gitOverview(root, signal);
    expect(reviewGroups(view.changes).map((f) => f.query.kind)).toEqual([
      "unstaged",
      "untracked",
      "staged",
    ]);
    const staged = await filePatch(root, { kind: "staged", path }, signal);
    expect(staged).toContain("+index");
    expect(staged).not.toContain("+work");
    const work = await filePatch(root, { kind: "unstaged", path }, signal);
    expect(work).toContain("-index");
    expect(work).toContain("+work");
    expect(work).not.toContain("-base");
    expect(await filePatch(root, { kind: "untracked", path: "new.md" }, signal)).toBe(
      "@@ -0,0 +1,2 @@\n+title\n+body",
    );
    git("switch", "other");
    await expect(
      createProjectCommit(root, { root, message: "stale", revision: view.stagedRevision }, signal),
    ).rejects.toThrow(/变更/);
    commit("work");
    git("switch", "main");
    await put(path, "ours\n");
    commit("ours");
    expect(() => git("merge", "other")).toThrow();
    const merge = await gitOverview(root, signal);
    expect(merge.conflicts).toBe(1);
    expect(merge.stagedCount).toBe(1);
    expect(
      reviewGroups(merge.changes)
        .filter((f) => f.group === "已暂存")
        .map((f) => f.path),
    ).toEqual(["new.md"]);
    expect(
      reviewGroups(merge.changes)
        .filter((f) => f.path === path)
        .map((f) => f.group),
    ).toEqual(["冲突"]);
    await expect(setProjectStaged(root, { root, path, staged: true }, signal)).rejects.toThrow(
      /冲突/,
    );
  } finally {
    await clean();
  }
}, 30000);

it("checks branch names, stale tips, local changes and ignored files before switching", async () => {
  const { root, git, put, commit, clean, signal } = await fixture();
  try {
    await put(".gitignore", "local.cfg\n");
    const head = commit("init");
    const create = { root, head, branch: "main", create: true, name: "topic/ui" };
    await expect(changeBranch(root, { ...create, name: "-f" }, signal)).rejects.toThrow(/无效/);
    await expect(changeBranch(root, { ...create, name: "@{-1}" }, signal)).rejects.toThrow(/无效/);
    await changeBranch(root, create, signal);
    expect(git("branch", "--show-current")).toBe("topic/ui");
    await expect(changeBranch(root, create, signal)).rejects.toThrow(/已变化/);
    await put("local.cfg", "tracked");
    git("add", "-f", "local.cfg");
    const tip = commit("config");
    const back = { root, head: tip, branch: "topic/ui", create: false, name: "main", tip: head };
    await expect(changeBranch(root, { ...back, tip }, signal)).rejects.toThrow(/目标分支/);
    await put("todo.md", "local");
    git("add", "todo.md");
    await expect(changeBranch(root, back, signal)).rejects.toThrow(/工作区有改动/);
    const next = commit("note");
    await put("unrelated.md", "preserve");
    await changeBranch(root, { ...back, head: next }, signal);
    expect(git("branch", "--show-current")).toBe("main");
    expect(await readFile(join(root, "unrelated.md"), "utf8")).toBe("preserve");
    await put("local.cfg", "keep");
    await expect(
      changeBranch(root, { ...create, create: false, tip: next }, signal),
    ).rejects.toThrow();
    expect(await readFile(join(root, "local.cfg"), "utf8")).toBe("keep");
    expect(git("branch", "--show-current")).toBe("main");
  } finally {
    await clean();
  }
}, 30000);

it("preserves unrelated untracked repositories but never writes into them or overwrites untracked files", async () => {
  const { root, git, put, commit, clean, signal } = await fixture();
  try {
    await put("README.md", "base");
    const head = commit("init");
    git("switch", "-c", "collision");
    await put("conflict.txt", "tracked");
    const clash = commit("tracked");
    git("switch", "main");
    git("switch", "-c", "nested");
    await mkdir(join(root, "inner"));
    await put("inner/new.ts", "tracked");
    const blocked = commit("embedded");
    git("switch", "main");
    git("init", "-q", "inner");
    await put("conflict.txt", "untracked");
    const start = { root, head, branch: "main" };
    await expect(
      changeBranch(root, { ...start, name: "collision", tip: clash, create: false }, signal),
    ).rejects.toThrow();
    expect(await readFile(join(root, "conflict.txt"), "utf8")).toBe("untracked");
    await expect(
      changeBranch(root, { ...start, name: "nested", tip: blocked, create: false }, signal),
    ).rejects.toThrow(/嵌套仓库/);
    await changeBranch(root, { ...start, name: "clean", create: true }, signal);
    expect(git("branch", "--show-current")).toBe("clean");
    expect(git("-C", "inner", "status", "--short")).toBe("");
  } finally {
    await clean();
  }
}, 30000);
