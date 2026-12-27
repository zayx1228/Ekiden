import { createHash } from "node:crypto";
import { lstatSync, opendirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { onTestFinished, vi } from "vitest";

import * as git from "../../src/workspace.js";

const { snapshot, gitBranchState, workspaceKey } = git;

// A cruise repeatedly checks the same tiny checkout between fake agent turns.
// Compare bytes (including the index, objects, operation markers and refs),
// not mtimes. Never follow links, external Git dirs or large worktrees.
function contents(root: string) {
  // Parent hooks can redirect state to files outside this directory. IDEs
  // also set GIT_CONFIG_COUNT for ordinary credential helpers.
  if (
    Object.keys(process.env).some(
      (k) =>
        /^GIT_(?:DIR|COMMON_DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES)$/i.test(
          k,
        ) ||
        (/^GIT_CONFIG_KEY_\d+$/i.test(k) && /^core\.worktree$/i.test(process.env[k] ?? "")),
    )
  )
    return;
  try {
    if (!lstatSync(root).isDirectory() || !lstatSync(join(root, ".git")).isDirectory()) return;
    const hash = createHash("sha256").update(JSON.stringify(process.env));
    let entries = 128;
    let remaining = 256 * 1024;
    const pending = [root];
    while (pending.length) {
      const dir = opendirSync(pending.pop()!);
      try {
        for (let entry; (entry = dir.readSync());) {
          if (--entries < 0) return;
          const path = join(dir.path, entry.name);
          const info = lstatSync(path);
          hash.update(JSON.stringify([path, info.mode, info.size]));
          if (info.isDirectory()) pending.push(path);
          else if (info.isFile()) {
            remaining -= info.size;
            if (remaining < 0) return;
            hash.update(readFileSync(path));
          } else return;
        }
      } finally {
        dir.closeSync();
      }
    }
    return hash.digest("hex");
  } catch {
    // Let the real probe handle missing files, permissions and concurrent edits.
    return;
  }
}

// Only for the self-contained fixtures in the cruise suites. Keep one
// successful result per probe, not a history of earlier workspace states.
export function reuseCruiseProbes(cwd: string) {
  // Other platforms keep exercising fresh Git reads at every handoff.
  if (process.platform !== "win32") return;
  function reuse<T>(probe: (dir: string, signal: AbortSignal) => Promise<T>) {
    let last: { key: string; value: T } | undefined;
    return async (dir: string, signal: AbortSignal) => {
      signal.throwIfAborted();
      if (workspaceKey(dir) !== workspaceKey(cwd)) return probe(dir, signal);
      const key = contents(cwd);
      if (last && key === last.key) return structuredClone(last.value);
      last = undefined;
      const value = await probe(dir, signal);
      if (key && key === contents(cwd)) last = { key, value: structuredClone(value) };
      return value;
    };
  }
  const head = reuse(snapshot);
  const workspace = vi
    .spyOn(git, "snapshot")
    .mockImplementation((dir, signal, ref = "HEAD") =>
      ref === "HEAD" ? head(dir, signal) : snapshot(dir, signal, ref),
    );
  const branch = vi.spyOn(git, "gitBranchState").mockImplementation(reuse(gitBranchState));
  onTestFinished(() => {
    workspace.mockRestore();
    branch.mockRestore();
  });
}
