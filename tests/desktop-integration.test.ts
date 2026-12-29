import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { registered, type Unregistered } from "./helpers/agents.js";
import { desktopChatProbe } from "./helpers/desktop-chat.js";
import { DesktopController } from "../src/desktop/controller.js";
import { createGitProject } from "../src/desktop/project.js";
import { Store } from "../src/store.js";

async function fixture(unborn = false) {
  const base = realpathSync(tmpdir());
  const dir = mkdtempSync(join(base, "orch-integrate-"));
  const root = await createGitProject(dir, "demo", AbortSignal.timeout(20000));
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: "pipe" }).trim();
  git("config", "user.name", "Test");
  git("config", "user.email", "fixture@example.invalid");
  git("config", "commit.gpgsign", "false");
  git("config", "core.autocrlf", "false");
  git("config", "core.hooksPath", join(dir, "disabled-hooks"));
  const set = (cwd: string, file: string, value: string) => writeFileSync(join(cwd, file), value);
  const get = (file: string) => readFileSync(join(root, file), "utf8");
  if (!unborn) {
    set(root, "code.ts", "base\n");
    set(root, ".gitignore", "ignored.txt\n");
    git("add", ".");
    git("commit", "-m", "base");
  }
  const worker: Unregistered = {
    probe: desktopChatProbe,
    run: async ({ cwd, role, readOnlyPlanning }) => {
      if (readOnlyPlanning)
        return JSON.stringify({ kind: "quick", summary: "Edit code.ts and add new file.txt." });
      expect(role).toBe("implement");
      set(cwd, "code.ts", "worker\n");
      set(cwd, "new file.txt", "added\n");
      return JSON.stringify({ kind: "done", answer: "done" });
    },
  };
  const open = async () => {
    const controller = new DesktopController(
      new Store(join(dir, "state")),
      registered({ codex: worker, opencode: worker, zcode: worker }),
    );
    await controller.select(root);
    return controller;
  };
  const app = await open();
  const input = { task: "edit", primary: "codex", placement: "worktree" };
  const id = await app.start(input);
  await vi.waitFor(() => expect(app.detail(id).status).toBe("succeeded"), { timeout: 10000 });
  const tree = app.detail(id).cwd;
  const review = () => app.reviewChanges(id);
  const commit = (revision: string) =>
    app.integrate({ id, revision, action: "commit", message: "session changes" });
  const cleanup = (revision: string) => app.integrate({ id, revision, action: "cleanup" });
  async function close() {
    await app.close();
    if (dirname(dir) === base && basename(dir).startsWith("orch-integrate-"))
      rmSync(dir, { recursive: true, force: true });
  }
  return { app, git, root, tree, id, set, get, input, open, review, commit, cleanup, close };
}

it("can integrate the first commit into a newly created project", async () => {
  const f = await fixture(true);
  try {
    const pending = await f.review();
    const ready = await f.commit(pending.revision);
    expect(ready.target).toBe("main");
    const result = await f.app.integrate({
      id: f.id,
      revision: ready.revision,
      action: "merge",
      choices: [],
    });
    expect(result.state).toBe("merged");
    expect(f.git("rev-parse", "main")).toBe(f.git("rev-parse", ready.source));
    expect(f.get("code.ts")).toBe("worker\n");
  } finally {
    await f.close();
  }
}, 90000);

it("reviews dirty and committed files, refuses stale changes and cleans only a merged checkout", async () => {
  const f = await fixture();
  const { app, git, root, tree, id, set, get, review, commit, cleanup } = f;
  try {
    const pending = await review();
    expect(pending.state).toBe("pending");
    await expect(
      app.sessionPatch({ id, revision: pending.revision, path: "../unrelated" }),
    ).rejects.toThrow(/刷新/);
    expect(
      (await app.sessionPatch({ id, revision: pending.revision, path: "new file.txt" })).diff,
    ).toContain("+added");
    expect(
      (await app.sessionPatch({ id, revision: pending.revision, path: "code.ts" })).diff,
    ).toContain("+worker");
    set(tree, "code.ts", "updated\n");
    await expect(commit(pending.revision)).rejects.toThrow(/刷新/);
    const ready = await commit((await review()).revision);
    expect(ready.state).toBe("ready");
    expect(ready.files).toHaveLength(2);
    await expect(cleanup(ready.revision)).rejects.toThrow(/仅可清理/);
    set(root, "local.txt", "keep");
    const merge = { id, revision: ready.revision, action: "merge", choices: [] };
    await expect(app.integrate(merge)).rejects.toThrow(/主目录/);
    expect(get("local.txt")).toBe("keep");
    rmSync(join(root, "local.txt"));
    const merged = await app.integrate(merge);
    expect(merged.state).toBe("merged");
    expect(get("code.ts")).toBe("updated\n");
    expect(get("new file.txt")).toBe("added\n");
    expect(git("status", "--porcelain")).toBe("");
    await expect(
      app.integrate({ id, revision: merged.revision, action: "cleanup" }, () => true),
    ).rejects.toThrow(/终端/);
    set(tree, "ignored.txt", "keep");
    await expect(cleanup(merged.revision)).rejects.toThrow(/忽略/);
    rmSync(join(tree, "ignored.txt"));
    const removed = await cleanup(merged.revision);
    expect(removed.state).toBe("removed");
    expect(existsSync(tree)).toBe(false);
    expect(git("rev-parse", ready.source)).toBe(git("rev-parse", "main"));
    const reopened = await f.open();
    try {
      expect(reopened.view().runs[0]?.removed).toBe(true);
      expect((await reopened.reviewChanges(id)).files).toHaveLength(2);
      await expect(reopened.start({ ...f.input, followUp: id })).rejects.toThrow(/清理/);
    } finally {
      await reopened.close();
    }
  } finally {
    await f.close();
  }
}, 90000);

it("resolves multiple conflicts in isolation, rejects stale heads and preserves both parents", async () => {
  const f = await fixture();
  const { app, git, root, tree, id, set, get, review, commit } = f;
  try {
    set(tree, "also.txt", "incoming\n");
    set(root, "code.ts", "main\n");
    set(root, "new file.txt", "local\n");
    set(root, "also.txt", "ours\n");
    git("add", ".");
    git("commit", "-m", "main");
    const before = await commit((await review()).revision);
    expect(before.files.filter((file) => file.conflict)).toHaveLength(3);
    const patch = await app.sessionPatch({ id, revision: before.revision, path: "code.ts" });
    expect(patch.conflict?.ours.text).toBe("main\n");
    expect(patch.conflict?.theirs.text).toBe("worker\n");
    expect(patch.conflict?.result).toContain("<<<<<<<");
    expect(get("code.ts")).toBe("main\n");
    expect(git("status", "--porcelain")).toBe("");
    const merge = {
      id,
      revision: before.revision,
      action: "merge",
      choices: [
        { path: "code.ts", use: "manual", text: "combined\n" },
        { path: "new file.txt", use: "theirs" },
        { path: "also.txt", use: "ours" },
      ],
    };
    await expect(app.integrate({ ...merge, choices: [] })).rejects.toThrow(/每个冲突/);
    git("commit", "--allow-empty", "-m", "moved head");
    await expect(app.integrate(merge)).rejects.toThrow(/刷新/);
    const current = await review();
    const target = git("rev-parse", "main");
    const source = git("rev-parse", current.source);
    const result = await app.integrate({ ...merge, revision: current.revision });
    expect(result.state).toBe("merged");
    const mergedPatch = await app.sessionPatch({ id, revision: result.revision, path: "code.ts" });
    expect(mergedPatch.diff).toContain("+worker");
    expect(mergedPatch.integratedDiff).toContain("+combined");
    expect(mergedPatch.integratedDiff).toContain("-main");
    const retained = await app.sessionPatch({ id, revision: result.revision, path: "also.txt" });
    expect(retained.integratedDiff).toBe("");
    expect(git("rev-parse", "HEAD^1")).toBe(target);
    expect(git("rev-parse", "HEAD^2")).toBe(source);
    expect(get("code.ts")).toBe("combined\n");
    expect(get("also.txt")).toBe("ours\n");
    expect(get("new file.txt")).toBe("added\n");
    expect(git("worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(2);
  } finally {
    await f.close();
  }
}, 90000);
