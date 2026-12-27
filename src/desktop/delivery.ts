import { mkdir, mkdtemp, realpath, rm, writeFile, lstat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { reviewTarget, reviewVerdict } from "../autopilot-round.js";
import { t } from "../i18n.js";
import { windowsPathAlias } from "../project-files.js";
import { rulesSatisfied } from "../protections.js";
import type { RunView } from "../run.js";
import type { Store } from "../store.js";
import { gitResult } from "../worktree.js";
import { workspaceKey } from "../workspace.js";
import type { Delivery, DeliveryWindow } from "./contracts.js";

export function certified(run: RunView): Delivery | undefined {
  const round = run.autopilot;
  const receipt = round?.delivery;
  const target = reviewTarget(run);
  if (
    !receipt ||
    !rulesSatisfied(run) ||
    !round?.id ||
    !round.commit ||
    run.status !== "succeeded" ||
    !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(round.commit) ||
    !Number.isSafeInteger(receipt.at) ||
    !Number.isSafeInteger(round.deadline) ||
    !target ||
    target !== run.checkpoint?.fingerprint ||
    target !== round.reviewedFingerprint ||
    target !== run.subtasks?.[0]?.implemented ||
    reviewVerdict(run.review) !== "PASS" ||
    (run.verification !== "agent" && run.verification !== "passed")
  )
    return;
  return {
    runId: run.id,
    round: round.round,
    commit: round.commit,
    at: receipt.at,
    retained: receipt.retained,
    checks: run.verification,
    late: receipt.at > round.deadline,
  };
}

export function deliveryWindow(store: Store, root: string, cruiseId: string) {
  const result: DeliveryWindow = {};
  const project = workspaceKey(root);
  // The all-projects list also contains cruises without a first commit.
  // Check ownership before reporting a missing handoff to the viewer.
  const [latest] = store.cruiseRuns(1, 0, undefined, { cruiseId });
  if (latest && (latest.initial?.worktree?.project ?? latest.root) !== project) {
    result.otherProject = true;
    return result;
  }
  for (const run of store.cruiseRuns(undefined, undefined, undefined, {
    cruiseId,
    onlyWithCommit: true,
  })) {
    if ((run.initial?.worktree?.project ?? run.root) !== project) continue;
    const item = certified(run);
    if (!item) continue;
    if (item.late) result.after ??= item;
    else {
      result.onTime = item;
      break;
    }
  }
  return result;
}

const unsupported = () =>
  new Error(t("这个版本包含链接、子模块、过大的文件或无法安全导出的路径。请在 Git 中查看提交。"));
const batchSize = 16 * 1024 * 1024;
interface Entry {
  path: string;
  hash: string;
  size: number;
  executable: boolean;
}
function entries(raw: Buffer) {
  const source = new TextDecoder("utf-8", { fatal: true }).decode(raw);
  const items: Entry[] = [];
  for (const line of source.split("\0")) {
    if (!line) continue;
    const match = /^(100644|100755) blob ([0-9a-f]{40}(?:[0-9a-f]{24})?) +(\d+)\t(.+)$/u.exec(line);
    if (!match || !match[4] || !match[2]) throw unsupported();
    const path = match[4];
    const size = Number(match[3]);
    if (
      size > 256 * 1024 * 1024 ||
      path
        .split("/")
        .some(
          (part) =>
            !part || windowsPathAlias(part) || /^(?:\.git|\.{1,2})$|[\\:]|\p{Cc}/iu.test(part),
        )
    )
      throw unsupported();
    items.push({ path, size, hash: match[2], executable: match[1] === "100755" });
  }
  return items;
}

/** Read raw committed blobs in bounded batches. git archive can substitute
 * text or omit files, while checkout may invoke project-defined filters. */
export async function exportDelivery(
  root: string,
  destination: string,
  commit: string,
  signal: AbortSignal,
) {
  if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(commit)) throw unsupported();
  const parent = await realpath(destination);
  const distance = relative(await realpath(root), parent);
  if (!isAbsolute(distance) && distance !== ".." && !distance.startsWith(".." + sep))
    throw new Error(t("请选择当前项目以外的文件夹，避免改动工作区。"));
  const list = await gitResult(root, ["ls-tree", "-rlz", commit], signal, false, 32 * 1024 * 1024);
  if (list.code !== 0) throw new Error(t("本地找不到这次提交。"));
  const rows = entries(list.stdout);
  const folder = await mkdtemp(join(parent, "Ekiden-" + commit.slice(0, 8) + "-"));
  const identity = await lstat(folder);
  const created = new Set([folder]);
  try {
    for (let i = 0; i < rows.length;) {
      let size = 0;
      const group: Entry[] = [];
      while (
        i < rows.length &&
        group.length < 512 &&
        (size === 0 || size + rows[i]!.size <= batchSize)
      ) {
        const entry = rows[i++]!;
        group.push(entry);
        size += entry.size + 100;
      }
      const data = await gitResult(
        root,
        ["cat-file", "--batch"],
        signal,
        false,
        size,
        group.map((e) => e.hash + "\n").join(""),
      );
      if (data.code !== 0) throw unsupported();
      let cursor = 0;
      for (const row of group) {
        signal.throwIfAborted();
        const header = row.hash + " blob " + row.size + "\n";
        if (data.stdout.toString("ascii", cursor, cursor + header.length) !== header)
          throw unsupported();
        cursor += header.length;
        const bytes = data.stdout.subarray(cursor, cursor + row.size);
        cursor += row.size;
        if (data.stdout[cursor++] !== 10) throw unsupported();
        const path = join(folder, row.path);
        const dir = dirname(path);
        if (!created.has(dir)) {
          const parts = relative(folder, dir).split(sep);
          let path = folder;
          for (const part of parts) {
            path = join(path, part);
            if (!created.has(path)) {
              await mkdir(path);
              created.add(path);
            }
          }
        }
        if (relative(dir, await realpath(dir))) throw unsupported();
        await writeFile(path, bytes, { flag: "wx", mode: row.executable ? 0o755 : 0o644, signal });
      }
    }
    return folder;
  } catch (error) {
    const now = await lstat(folder).catch(() => undefined);
    if (now?.isDirectory() && now.ino === identity.ino && now.dev === identity.dev)
      await rm(folder, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}
