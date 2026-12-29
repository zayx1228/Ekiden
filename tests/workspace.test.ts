import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { expect, it, vi } from "vitest";

import { autopilotBranch } from "../src/workflow-checkout.js";
import * as commands from "../src/process.js";
import { snapshot, workspaceKey, workspaceLocation } from "../src/workspace.js";
import { reuseCruiseProbes } from "./helpers/cruise-probes.js";
import { cruiseDirectory, cruiseRepository } from "./helpers/cruise-repository.js";

it("keeps cruise fixture commits and locks independent", () => {
  const first = cruiseRepository("Initial");
  first.write("docs/HANDOFF.md", "changed");
  first.git("commit", "-am", "Changed in first");
  first.write(".git/index.lock", "");
  const next = cruiseRepository("Initial");
  expect(existsSync(next.path(".git/index.lock"))).toBe(false);
  expect(next.git("status", "--porcelain")).toBe("");
  expect(next.git("log", "-1", "--format=%s")).toBe("Fixture");
});

it("keeps cruise fixture owners and hooks local to each copy", () => {
  const first = cruiseRepository("Initial");
  first.git("config", "fixture.owner", "first");
  const next = cruiseRepository("Initial");
  expect(next.git("config", "--local", "--list")).not.toContain("fixture.owner");
  expect(next.git("config", "core.hooksPath")).toBe(join(next.root, "hooks"));
});

it("materializes standalone Git objects in every copy of a cruise seed", () => {
  const first = cruiseRepository("Initial", "中文 fixture");
  const oid = first.git("rev-parse", "HEAD");
  const object = join(".git", "objects", oid.slice(0, 2), oid.slice(2));
  const second = cruiseRepository("Initial");
  expect(statSync(first.path(object)).nlink).toBe(1);
  expect(statSync(second.path(object)).nlink).toBe(1);
  expect(existsSync(second.path(".git/objects/info/alternates"))).toBe(false);
  rmSync(first.path(object), { force: true });
  expect(second.git("show", oid + ":docs/HANDOFF.md")).toBe("Initial");
  const fresh = cruiseRepository("Initial", "another copy");
  expect(fresh.git("show", oid + ":docs/HANDOFF.md")).toBe("Initial");
});

it("keys cruise seeds by content even at the same path", () => {
  expect(cruiseRepository("Initial").git("show", "HEAD:docs/HANDOFF.md")).toBe("Initial");
  expect(cruiseRepository("Other").git("show", "HEAD:docs/HANDOFF.md")).toBe("Other");
});

it("keys cruise seeds by path even for identical content", () => {
  expect(cruiseRepository("Initial").git("show", "HEAD:docs/HANDOFF.md")).toBe("Initial");
  expect(cruiseRepository("Initial", "fixture", "README.md").git("show", "HEAD:README.md")).toBe(
    "Initial",
  );
});

it("reuses only unchanged cruise probes and still fails closed", async () => {
  const f = cruiseRepository("Initial");
  const other = cruiseRepository("Other");
  reuseCruiseProbes(f.cwd);
  const signal = AbortSignal.timeout(15_000);
  const probe = vi.spyOn(commands, "runCommand");
  try {
    f.write("note.txt", "one");
    const before = await snapshot(f.cwd, signal);
    const branch = await autopilotBranch(f.cwd, signal);
    const calls = probe.mock.calls.length;
    expect(calls).toBeGreaterThan(0);
    expect(await snapshot(f.cwd, signal)).toEqual(before);
    expect(await autopilotBranch(f.cwd, signal)).toBe(branch);
    if (process.platform === "win32") expect(probe).toHaveBeenCalledTimes(calls);
    else expect(probe.mock.calls.length).toBeGreaterThan(calls);
    vi.stubEnv("GIT_INDEX_FILE", f.path(".git/index"));
    await snapshot(f.cwd, signal);
    const redirected = probe.mock.calls.length;
    await snapshot(f.cwd, signal);
    expect(probe.mock.calls.length).toBeGreaterThan(redirected);
    vi.unstubAllEnvs();
    await expect(snapshot(f.cwd, AbortSignal.abort())).rejects.toThrow();
    f.write("note.txt", "two");
    expect((await snapshot(f.cwd, signal)).fingerprint).not.toBe(before.fingerprint);
    f.git("switch", "-c", "probe-invalidation");
    expect(await autopilotBranch(f.cwd, signal)).toBe("refs/heads/probe-invalidation");
    f.write(".git/index.lock", "");
    await expect(autopilotBranch(f.cwd, signal)).rejects.toThrow("current Git operation");
    expect((await snapshot(other.cwd, signal)).root).toBe(workspaceKey(other.cwd));
    await snapshot(f.cwd, signal);
    vi.stubEnv("PATH", "");
    await expect(snapshot(f.cwd, signal)).rejects.toThrow("Executable not found: git");
    expect(await workspaceLocation(f.cwd, signal)).toEqual({ cwd: f.cwd });
    vi.unstubAllEnvs();
    symlinkSync(join(f.root, "hooks"), f.path("outside"), "junction");
    await snapshot(f.cwd, signal);
    const withLink = probe.mock.calls.length;
    await snapshot(f.cwd, signal);
    expect(probe.mock.calls.length).toBeGreaterThan(withLink);
  } finally {
    vi.unstubAllEnvs();
    probe.mockRestore();
  }
});

it("checks the operation markers of the correct worktree on every handoff", async () => {
  const f = cruiseRepository("Initial");
  const signal = AbortSignal.timeout(15_000);
  const original = f.git("symbolic-ref", "HEAD");
  const worktree = join(f.root, "任务 checkout");
  f.git("worktree", "add", "-q", "-b", "feature/任务", worktree);
  const calls = vi.spyOn(commands, "runCommand");
  try {
    expect(await autopilotBranch(worktree, signal)).toBe("refs/heads/feature/任务");
    expect(calls).toHaveBeenCalledTimes(1);
  } finally {
    calls.mockRestore();
  }
  f.write(".git/index.lock", "");
  await expect(autopilotBranch(f.cwd, signal)).rejects.toThrow("current Git operation");
  expect(await autopilotBranch(worktree, signal)).toBe("refs/heads/feature/任务");
  rmSync(f.path(".git/index.lock"));
  expect(await autopilotBranch(f.cwd, signal)).toBe(original);
});

it("rereads the branch after switches, detached HEAD and an orphan checkout", async () => {
  const f = cruiseRepository("Initial");
  const signal = AbortSignal.timeout(15_000);
  expect(await autopilotBranch(f.cwd, signal)).toBe(f.git("symbolic-ref", "HEAD"));
  f.git("switch", "-q", "-c", "next");
  f.git("tag", "next");
  expect(await autopilotBranch(f.cwd, signal)).toBe("refs/heads/next");
  f.git("switch", "-q", "--detach");
  await expect(autopilotBranch(f.cwd, signal)).rejects.toThrow("local branch");
  expect((await workspaceLocation(f.cwd, signal)).branch).toBe("detached HEAD");
  f.git("switch", "-q", "--orphan", "unborn");
  expect(await autopilotBranch(f.cwd, signal)).toBe("refs/heads/unborn");
  await expect(snapshot(f.cwd, signal)).rejects.toThrow("Git rev-parse failed: exit 128");
  f.write(".git/index.lock", "");
  await expect(autopilotBranch(f.cwd, signal)).rejects.toThrow("current Git operation");
});

it("still sees the worktree lock when a Git wrapper returns CRLF", async () => {
  const directory = cruiseDirectory();
  writeFileSync(join(directory, "index.lock"), "");
  const calls = vi.spyOn(commands, "runCommand").mockResolvedValue({
    code: 0,
    stdout: Buffer.from(directory + "\r\nrefs/heads/main\r\n"),
    stderr: "",
  });
  try {
    await expect(autopilotBranch(".", AbortSignal.timeout(5000))).rejects.toThrow(
      "current Git operation",
    );
    expect(calls).toHaveBeenCalledTimes(1);
  } finally {
    calls.mockRestore();
  }
});

it("reports silent Windows exits and signals without retrying or exposing Git output", async () => {
  const signal = AbortSignal.timeout(5000);
  const failed = { code: 0xc0000142, stdout: Buffer.alloc(0), stderr: "" };
  const calls = vi.spyOn(commands, "runCommand").mockResolvedValue(failed);
  try {
    await expect(snapshot(".", signal)).rejects.toThrow(
      "Git rev-parse failed: exit 3221225794 (0xC0000142), no stderr",
    );
    expect(calls).toHaveBeenCalledTimes(2);
    calls.mockResolvedValue({ ...failed, code: null, signal: "SIGKILL" });
    await expect(autopilotBranch(".", signal)).rejects.toThrow("signal SIGKILL");
    calls.mockResolvedValue({ ...failed, code: 1 });
    await expect(autopilotBranch(".", signal)).rejects.toThrow("exit 1, no stderr");
    calls.mockResolvedValue({
      code: 128,
      stdout: Buffer.from("private-path"),
      stderr: "fatal: https://token@host/private-path: Permission denied",
    });
    await expect(autopilotBranch(".", signal)).rejects.toThrow(
      /^Git rev-parse failed: exit 128, permission denied$/,
    );
    expect(calls).toHaveBeenCalledTimes(5);
  } finally {
    calls.mockRestore();
  }
});

it("distinguishes an ordinary folder from a failed workspace or branch lookup", async () => {
  const cwd = cruiseDirectory();
  const signal = AbortSignal.timeout(5000);
  expect(await workspaceLocation(cwd, signal)).toEqual({ cwd });
  writeFileSync(join(cwd, ".git"), "gitdir: missing-private-path\n");
  await expect(workspaceLocation(cwd, signal)).rejects.toThrow("Git rev-parse failed: exit 128");
  const failed = { code: 128, stdout: Buffer.alloc(0), stderr: "" };
  const calls = vi.spyOn(commands, "runCommand").mockResolvedValue(failed);
  try {
    calls.mockResolvedValueOnce({
      ...failed,
      stderr: "fatal: not a git repository: /private/missing\n",
    });
    await expect(workspaceLocation(cwd, signal)).rejects.toThrow(
      /^Git rev-parse failed: exit 128, not a git repository$/,
    );
    calls.mockResolvedValueOnce({
      ...failed,
      stderr:
        "fatal: not a git repository (or any parent up to mount point /mnt/work)\n" +
        "Stopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM not set).\n",
    });
    expect(await workspaceLocation(cwd, signal)).toEqual({ cwd });
    await expect(workspaceLocation(cwd, signal)).rejects.toThrow("Git rev-parse failed: exit 128");
    calls.mockResolvedValueOnce({ ...failed, code: 0, stdout: Buffer.from(cwd + "\n") });
    await expect(workspaceLocation(cwd, signal)).rejects.toThrow(
      "Git symbolic-ref failed: exit 128",
    );
  } finally {
    calls.mockRestore();
  }
});

it("reads fresh HEAD and status in two Git calls for clean and untracked-only snapshots", async () => {
  const f = cruiseRepository("Initial", "中文 project");
  const signal = AbortSignal.timeout(15_000);
  const head = f.git("rev-parse", "HEAD");
  const calls = vi.spyOn(commands, "runCommand");
  try {
    const clean = await snapshot(f.path("docs"), signal);
    expect(clean).toEqual({
      root: workspaceKey(f.cwd),
      head,
      changes: [],
      fingerprint: createHash("sha256").update(head).digest("hex"),
    });
    expect(calls).toHaveBeenCalledTimes(2);
    f.write("a b.txt", "first");
    const added = await snapshot(f.path("docs"), signal);
    expect(added.fingerprint).toBe(
      createHash("sha256")
        .update(head)
        .update("?? a b.txt\0")
        .update(createHash("sha256").update("first").digest())
        .digest("hex"),
    );
    f.write("a b.txt", "other");
    expect((await snapshot(f.cwd, signal)).fingerprint).not.toBe(added.fingerprint);
    expect(calls).toHaveBeenCalledTimes(6);
  } finally {
    calls.mockRestore();
  }
});

it("starts independent reads together and drains both before reporting a failure", async () => {
  const first = Promise.withResolvers<Awaited<ReturnType<typeof commands.runCommand>>>();
  const second = Promise.withResolvers<Awaited<ReturnType<typeof commands.runCommand>>>();
  const calls = vi
    .spyOn(commands, "runCommand")
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise);
  try {
    const read = snapshot(".", AbortSignal.timeout(5000));
    const settled = vi.fn();
    const done = read.then(settled, settled);
    first.reject(new Error("revision read failed"));
    await new Promise<void>((resolve) => setImmediate(resolve));
    const started = calls.mock.calls.length;
    const returned = settled.mock.calls.length > 0;
    second.resolve({ code: 0, stdout: Buffer.alloc(0), stderr: "" });
    await done;
    expect(started).toBe(2);
    expect(returned).toBe(false);
    await expect(read).rejects.toThrow("revision read failed");
  } finally {
    calls.mockRestore();
  }
});

function expectedFingerprint(cwd: string, ref: string) {
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, windowsHide: true, timeout: 15_000 });
  const options = ["--no-ext-diff", "--no-textconv", "--binary", ref, "--"];
  return createHash("sha256")
    .update(ref)
    .update(git("-c", "status.renames=false", "status", "--porcelain=v1", "-z", "-uall"))
    .update(git("diff", ...options))
    .update(git("diff", "--cached", ...options))
    .digest("hex");
}

it("matches persisted binary fingerprints and detects an index-only change", async () => {
  const f = cruiseRepository("Initial");
  const signal = AbortSignal.timeout(15_000);
  const original = f.git("rev-parse", "HEAD");
  f.write("docs/HANDOFF.md", "staged\0one");
  f.git("add", "-A");
  f.write("docs/HANDOFF.md", "working\0copy");
  const partial = await snapshot(f.path("docs"), signal);
  expect(partial.fingerprint).toBe(expectedFingerprint(f.cwd, original));
  f.write("docs/HANDOFF.md", "staged\0two");
  f.git("add", "-A");
  f.write("docs/HANDOFF.md", "working\0copy");
  expect((await snapshot(f.cwd, signal)).fingerprint).not.toBe(partial.fingerprint);
});

it("matches the persisted binary fingerprint against a non-HEAD commit on a clean checkout", async () => {
  const f = cruiseRepository("Initial");
  const signal = AbortSignal.timeout(15_000);
  const original = f.git("rev-parse", "HEAD");
  f.write("docs/HANDOFF.md", "working\0copy");
  f.git("commit", "-am", "Second");
  const comparison = await snapshot(f.cwd, signal, original);
  expect(comparison.changes).toEqual([]);
  expect(comparison.fingerprint).toBe(expectedFingerprint(f.cwd, original));
});
