import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readlink, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

import { ExecutableNotFound, runCommand } from "./process.js";
import type { Workspace } from "./run.js";

export function workspaceKey(path: string): string {
  return process.platform === "win32" ? path.toLowerCase() : path;
}

type GitResult = Awaited<ReturnType<typeof runCommand>>;

// Git can exit silently (including a Windows loader failure). Report its
// status without copying paths, remote URLs or helper output into run logs.
function gitFailure(command: string, { code, signal, stderr }: GitResult) {
  let status = code === null ? (signal ? "signal " + signal : "unknown exit") : "exit " + code;
  if (code !== null && (code < 0 || code > 0x7fffffff))
    status += " (0x" + (code >>> 0).toString(16).toUpperCase() + ")";
  const text = stderr.trim().toLowerCase();
  const reason = [
    "not a git repository",
    "gitfile does not point to a valid repository",
    "dubious ownership",
    "permission denied",
    "needed a single revision",
    "out of memory",
  ].find((message) => text.includes(message));
  return new Error(
    "Git " + command + " failed: " + status + (reason ? ", " + reason : text ? "" : ", no stderr"),
  );
}

function gitDirectory(directory: string) {
  if (!isAbsolute(directory)) throw new Error("Git rev-parse did not return an absolute directory");
  return directory;
}

function directoryOutput(output: Buffer) {
  // A trailing CR is a legal part of a Unix directory name.
  return output.toString().replace(process.platform === "win32" ? /\r?\n$/ : /\n$/, "");
}

/** A clean status can still be in the middle of a merge, rebase or bisect. */
export async function gitInProgress(root: string, signal: AbortSignal) {
  const result = await runCommand(
    ["git", "--no-optional-locks", "rev-parse", "--absolute-git-dir"],
    root,
    signal,
  );
  if (result.code !== 0) throw gitFailure("rev-parse", result);
  return hasOperationMarker(gitDirectory(directoryOutput(result.stdout)));
}

async function hasOperationMarker(dir: string) {
  const names = [
    "MERGE_HEAD",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "rebase-merge",
    "rebase-apply",
    "sequencer",
    "BISECT_START",
    "index.lock",
  ];
  const present = await Promise.all(
    names.map((name) =>
      lstat(join(dir, name)).catch((err: NodeJS.ErrnoException) => {
        if (err.code !== "ENOENT") throw err;
        return undefined;
      }),
    ),
  );
  return present.some(Boolean);
}

/** rev-parse prints a path followed by one verified object id or symbolic ref.
 * Only split the final line: a worktree path can itself contain newlines. */
function parseGitRevision(output: Buffer) {
  // Use the revision's terminator to distinguish a CRLF wrapper from an
  // embedded CR in a path. A stray CR here could hide a real index.lock.
  const raw = output.toString();
  const separator = raw.endsWith("\r\n") ? "\r\n" : "\n";
  const text = raw.endsWith(separator) ? raw.slice(0, -separator.length) : raw;
  const boundary = text.lastIndexOf(separator);
  if (boundary < 1) throw new Error("Git rev-parse did not return a directory and revision");
  return {
    directory: gitDirectory(text.slice(0, boundary)),
    revision: text.slice(boundary + separator.length),
  };
}

/** Inspect the branch and the per-worktree Git directory in one process.
 * An unborn branch has a symbolic HEAD but no revision to verify. */
export async function gitBranchState(root: string, signal: AbortSignal) {
  const result = await runCommand(
    [
      "git",
      "--no-optional-locks",
      "rev-parse",
      "--absolute-git-dir",
      "--symbolic-full-name",
      "--verify",
      "--quiet",
      "HEAD",
    ],
    root,
    signal,
  );
  // --quiet reports a missing revision with 1 after printing the Git dir.
  // A crash must not be converted into a successful symbolic-ref fallback.
  if (result.code !== 0) {
    const directory = directoryOutput(result.stdout);
    if (result.code !== 1 || result.stderr.trim() || !isAbsolute(directory))
      throw gitFailure("rev-parse", result);
    return { inProgress: await hasOperationMarker(directory), branch: undefined };
  }
  const { directory, revision } = parseGitRevision(result.stdout);
  return { inProgress: await hasOperationMarker(directory), branch: revision };
}

export interface WorkspaceLocation {
  cwd: string;
  root?: string;
  branch?: string;
}

// "not a git repository: <path>" instead identifies a broken Git directory.
// Only ordinary discovery failures mean that the folder can stand alone.
function outsideWorktree(stderr: string) {
  return (
    stderr.startsWith("fatal: not a git repository (or any of the parent directories)") ||
    stderr.startsWith("fatal: not a git repository (or any parent up to mount point ") ||
    stderr.startsWith("fatal: this operation must be run in a work tree")
  );
}

export async function workspaceLocation(
  cwd: string,
  signal: AbortSignal,
): Promise<WorkspaceLocation> {
  const directory = await realpath(cwd);
  // Discovery is optional outside a checkout. Pin the diagnostic language
  // so a real Git failure never looks like an ordinary standalone folder.
  const result = await runCommand(
    ["git", "--no-optional-locks", "rev-parse", "--show-toplevel"],
    directory,
    signal,
    undefined,
    undefined,
    { ...process.env, LC_ALL: "C" },
  ).catch((error: unknown) => {
    if (error instanceof ExecutableNotFound) return undefined;
    throw error;
  });
  signal.throwIfAborted();
  if (!result || (result.code === 128 && outsideWorktree(result.stderr))) return { cwd: directory };
  if (result.code !== 0) throw gitFailure("rev-parse", result);
  const root = await realpath(gitDirectory(directoryOutput(result.stdout)));
  const branch = await runCommand(
    ["git", "--no-optional-locks", "symbolic-ref", "--quiet", "--short", "HEAD"],
    directory,
    signal,
  );
  if (branch.code !== 0 && (branch.code !== 1 || branch.stderr.trim()))
    throw gitFailure("symbolic-ref", branch);
  return {
    cwd: directory,
    root,
    branch: branch.code === 0 ? branch.stdout.toString().trim() : "detached HEAD",
  };
}

/** Run two read-only probes together, preserving byte order for the
 * fingerprint. Even on failure, join both processes before the caller
 * can give the workspace to the next writer. */
async function readPair(first: Promise<Buffer>, second: Promise<Buffer>) {
  const [left, right] = await Promise.allSettled([first, second]);
  if (left.status === "rejected") throw left.reason;
  if (right.status === "rejected") throw right.reason;
  return [left.value, right.value] as const;
}

async function checkoutStatus(cwd: string, signal: AbortSignal, reference: string) {
  async function git(args: string[], directory = cwd): Promise<Buffer> {
    const result = await runCommand(
      ["git", "--no-optional-locks", ...args],
      directory,
      signal,
      undefined,
      32 * 1024 * 1024,
    );
    if (result.code !== 0) throw gitFailure(args[0] === "-c" ? "status" : args[0]!, result);
    return result.stdout;
  }

  // Porcelain v1 always reports repository-relative paths, even from a subdirectory.
  const [revision, status] = await readPair(
    git(["rev-parse", "--show-toplevel", "--verify", "--end-of-options", reference]),
    git(["-c", "status.renames=false", "status", "--porcelain=v1", "-z", "-uall"]),
  );
  const { directory, revision: head } = parseGitRevision(revision);
  const root = await realpath(directory);
  return { head, root, status, git };
}

/** Preflight reads Git status only. Uncommitted files are outside the scope
 * of a cruise started from HEAD in a separate worktree. */
export async function inspectCheckout(cwd: string, signal: AbortSignal) {
  const { head, root, status } = await checkoutStatus(cwd, signal, "HEAD");
  return { head, root: workspaceKey(root), dirty: status.length > 0 };
}

export async function snapshot(
  cwd: string,
  signal: AbortSignal,
  reference = "HEAD",
): Promise<Workspace> {
  const { head, root, status, git } = await checkoutStatus(cwd, signal, reference);
  const paths = status.toString().split("\0").filter(Boolean);
  const hash = createHash("sha256").update(head).update(status);
  // Porcelain compares the index and worktree against HEAD. With no tracked
  // changes both diffs are empty. Other bases still need both, even if clean.
  if (reference !== "HEAD" || paths.some((entry) => !entry.startsWith("?? "))) {
    const options = ["--no-ext-diff", "--no-textconv", "--binary", head, "--"];
    const [worktree, index] = await readPair(
      git(["diff", ...options], root),
      git(["diff", "--cached", ...options], root),
    );
    hash.update(worktree).update(index);
  }
  for (const entry of paths.filter((entry) => entry.startsWith("?? "))) {
    const path = join(root, entry.slice(3));
    const info = await lstat(path);
    const fileHash = createHash("sha256");
    if (info.isSymbolicLink()) fileHash.update(await readlink(path));
    else if (info.isFile()) {
      for await (const block of createReadStream(path, { signal }))
        fileHash.update(block as Buffer);
    }
    hash.update(fileHash.digest());
  }
  return {
    head,
    root: workspaceKey(root),
    fingerprint: hash.digest("hex"),
    changes: paths.slice(0, 60),
  };
}
