import { AgentFailure } from "./adapters/types.js";
import { checkoutStatus, excerpt, privatePath } from "./context.js";
import { t } from "./i18n.js";
import { localDigest } from "./project-data.js";
import { ProcessStopped } from "./process.js";
import type { Run } from "./run.js";
import { workspaceKey, workspaceLocation } from "./workspace.js";

export type ChatCheckout = NonNullable<Awaited<ReturnType<typeof checkoutStatus>>>;

/** Keep a stable checkout across role changes. A Git status can contain
 * thousands of paths, including private and already-dirty files. Only a
 * small redacted preview leaves this process. */
export async function inspectChat(
  run: Run,
  signal: AbortSignal,
  pinned?: ChatCheckout,
  mode: "inspect" | "final" | "identity" = "inspect",
) {
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
  const location = await workspaceLocation(run.cwd, bounded).catch((error: unknown) => {
    if (error instanceof ProcessStopped && !error.stopped) throw error;
    return undefined;
  });
  signal.throwIfAborted();
  const status =
    location?.root &&
    workspaceKey(location.root) === run.root &&
    workspaceKey(location.cwd) === workspaceKey(run.cwd)
      ? await checkoutStatus(run, bounded, mode !== "identity")
      : undefined;
  if (
    !status?.head ||
    !status.branch ||
    (pinned &&
      (status.branch !== pinned.branch || (mode !== "final" && status.head !== pinned.head)))
  )
    throw new AgentFailure("permission", t("当前工作区或分支已变化，请检查现场后再继续。"));
  if (mode === "identity") return status;

  // Track edits that leave the same Git XY flags. Bound both the amount of
  // user data read and the number of opens, including in untracked trees.
  let remaining = 8 * 1024 * 1024;
  let count = 0;
  for (const [path, stamp] of status.files) {
    if (!remaining || count >= 128 || bounded.aborted) break;
    if (privatePath(path)) continue;
    count++;
    try {
      const { hash, length } = await localDigest(
        run.root,
        path,
        bounded,
        Math.min(remaining, 2 * 1024 * 1024),
      );
      remaining -= length;
      stamp.digest = hash;
    } catch {
      signal.throwIfAborted();
      // Index metadata still catches removals and staged updates. Missing,
      // large or unsafe files never provide positive content evidence.
    }
  }
  return status;
}

export function changedFiles(before: ChatCheckout, after: ChatCheckout) {
  const changes: string[] = [];
  for (const [path, stamp] of before.files) {
    const now = after.files.get(path);
    if (
      !now ||
      now.index !== stamp.index ||
      (now.digest && stamp.digest && now.digest !== stamp.digest)
    )
      changes.push(path);
  }
  for (const path of after.files.keys()) if (!before.files.has(path)) changes.push(path);
  return changes;
}

export function displayChanges(paths: string[]) {
  const visible = paths.filter((path) => !privatePath(path)).slice(0, 8);
  if (visible.length < paths.length) visible.push("…");
  return excerpt(visible.join(", "), 600);
}
