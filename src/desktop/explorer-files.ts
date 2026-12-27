import { t } from "../i18n.js";
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, open, opendir, rename } from "node:fs/promises";
import { basename, dirname, extname, join, relative, sep } from "node:path";
import { z } from "zod";
import { gitResult } from "../worktree.js";
import { projectPath, readablePath, supportedPart, textLimit } from "./project.js";

const path = z.string().max(4096);
const name = z
  .string()
  .max(255)
  .refine(
    (value) =>
      supportedPart(value) &&
      !/[/<>"|?*]|[. ]$/.test(value) &&
      !/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$)(?: *\.|$)/i.test(value),
    { error: () => t("请使用有效的文件名，不能包含路径分隔符、保留名称或结尾的空格和点。") },
  );
export const explorerTarget = z.strictObject({ root: path.min(1), path });
export const explorerComparison = explorerTarget.extend({ other: path.min(1) });
export const explorerEdit = z.discriminatedUnion("action", [
  explorerTarget.extend({ action: z.enum(["createFile", "createFolder", "rename"]), name }),
  explorerTarget.extend({ action: z.enum(["copy", "move"]), directory: path }),
  explorerTarget.extend({ action: z.literal("trash") }),
]);
export type ExplorerEdit = z.infer<typeof explorerEdit>;
export interface TrashService {
  confirm(path: string, directory: boolean, signal: AbortSignal): Promise<boolean>;
  trash(absolute: string): Promise<void>;
}

function asRelative(root: string, target: string) {
  return relative(root, target).split(sep).join("/");
}

export async function explorerPath(root: string, path: string, allowRoot = true) {
  // Refuse alternate spellings of a protected directory on Windows, including
  // trailing-dot aliases. Never resolve a junction to another workspace.
  if (
    path &&
    process.platform === "win32" &&
    path.split("/").some((part) => !name.safeParse(part).success)
  )
    throw new Error(t("无效的项目路径。"));
  return readablePath(root, path, allowRoot);
}

export async function explorerDirectory(root: string, path: string) {
  const directory = await explorerPath(root, path);
  if (!(await lstat(directory)).isDirectory()) throw new Error(t("请选择项目中的文件夹。"));
  return directory;
}

/** Compare saved files, including untracked files. Use literal relative paths
 * and disable all external diff helpers. No writes to Git's index or worktree. */
export async function compareEntries(
  root: string,
  input: z.infer<typeof explorerComparison>,
  signal: AbortSignal,
) {
  const paths = [input.path, input.other];
  for (const path of paths) {
    const file = await lstat(await explorerPath(root, path, false));
    if (!file.isFile() || file.size > textLimit)
      throw new Error(t("请选择两个不超过 256 KB 的普通文件。"));
  }
  const result = await gitResult(
    root,
    [
      "-c",
      "core.quotePath=false",
      "diff",
      "--no-index",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--",
      ...paths.map((path) => "./" + path),
    ],
    signal,
  );
  if (result.code === 0) return "";
  // git diff --no-index uses exit code 1 for differences.
  if (result.code !== 1 || !result.stdout.length)
    throw new Error(t("无法比较文件，请刷新后重试。"));
  return result.stdout.toString();
}

async function existing(target: string) {
  try {
    return await lstat(target, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}

const conflict = "此位置已有同名文件或文件夹，请换一个名称。";

async function copyName(
  directory: string,
  source: string,
  isDirectory: boolean,
  signal: AbortSignal,
) {
  const ext = isDirectory ? "" : extname(source);
  const stem = basename(source, ext);
  for (let i = 0; ; i++) {
    signal.throwIfAborted();
    const suffix = i === 0 ? "" : i === 1 ? " copy" : " copy " + i;
    const target = join(directory, stem + suffix + ext);
    if (!(await existing(target))) return target;
  }
}

/** Preflight the whole tree before copying so links, nested repositories and
 * special files cannot be followed or produce a silently incomplete copy. */
async function inspectFolder(root: string, source: string, copy: boolean, signal: AbortSignal) {
  const pending = [source];
  const children: { path: string; directory: boolean }[] = [];
  for (const folder of pending) {
    signal.throwIfAborted();
    const current = await explorerDirectory(root, asRelative(root, folder));
    for await (const item of await opendir(current)) {
      signal.throwIfAborted();
      if (item.name.toLowerCase() === ".git")
        throw new Error(t("这个文件夹包含独立 Git 仓库，操作已取消。"));
      if (copy && (!supportedPart(item.name) || (!item.isDirectory() && !item.isFile())))
        throw new Error(t("文件夹包含链接、依赖目录或特殊文件，不能直接复制。"));
      const path = join(current, item.name);
      if (item.isDirectory() && item.name !== "node_modules") pending.push(path);
      if (copy) children.push({ path, directory: item.isDirectory() });
    }
  }
  return children;
}

async function copyEntry(
  root: string,
  source: string,
  target: string,
  directory: boolean,
  signal: AbortSignal,
) {
  const children = directory ? await inspectFolder(root, source, true, signal) : [];
  for (const item of [{ path: source, directory }, ...children]) {
    const dest = join(target, relative(source, item.path));
    await explorerDirectory(root, asRelative(root, dirname(dest)));
    const original = await explorerPath(root, asRelative(root, item.path), false);
    signal.throwIfAborted();
    if (item.directory) await mkdir(dest);
    else await copyFile(original, dest, constants.COPYFILE_EXCL);
  }
}

/** Called with the workspace writer lease held. A stale target, link, root or
 * conflict must never turn into an overwrite or a permanent deletion. */
export async function editExplorer(
  root: string,
  input: ExplorerEdit,
  trash: TrashService,
  signal: AbortSignal,
): Promise<string | null> {
  signal.throwIfAborted();
  try {
    if (input.action === "createFile" || input.action === "createFolder") {
      const parent = await explorerDirectory(root, input.path);
      const target = projectPath(parent, input.name);
      signal.throwIfAborted();
      if (input.action === "createFile") await (await open(target, "wx")).close();
      else await mkdir(target);
      return asRelative(root, target);
    }
    const source = await explorerPath(root, input.path, false);
    const before = await lstat(source, { bigint: true });
    const directory = before.isDirectory();
    if (!directory && !before.isFile()) throw new Error(t("仅支持普通文件或文件夹。"));
    if (input.action === "trash") {
      if (!(await trash.confirm(input.path, directory, signal))) return null;
      if (directory) await inspectFolder(root, source, false, signal);
      const after = await lstat(await explorerPath(root, input.path, false), { bigint: true });
      if (after.dev !== before.dev || after.ino !== before.ino || after.ctimeNs !== before.ctimeNs)
        throw new Error(t("项目内容已变化，请刷新后重新确认。"));
      signal.throwIfAborted();
      await trash.trash(source);
      return input.path;
    }
    const parent =
      "directory" in input ? await explorerDirectory(root, input.directory) : dirname(source);
    const location = relative(source, parent);
    if (directory && location !== ".." && !location.startsWith(".." + sep))
      throw new Error(t("不能将文件夹放入它自身或子文件夹中。"));
    if (input.action === "copy") {
      const dest = await copyName(parent, source, directory, signal);
      await copyEntry(root, source, dest, directory, signal);
      return asRelative(root, dest);
    }
    const target = projectPath(parent, input.action === "rename" ? input.name : basename(source));
    if (target === source) return input.path;
    if (directory) await inspectFolder(root, source, false, signal);
    const taken = await existing(target);
    if (taken) {
      // On a case-insensitive volume an entry can be renamed in place.
      if (
        input.action !== "rename" ||
        source.toLowerCase() !== target.toLowerCase() ||
        taken.isSymbolicLink() ||
        taken.dev !== before.dev ||
        taken.ino !== before.ino ||
        (!directory && taken.nlink > 1n)
      )
        throw new Error(t(conflict));
    }
    await explorerPath(root, input.path, false);
    await explorerDirectory(root, asRelative(root, parent));
    signal.throwIfAborted();
    await rename(source, target);
    return asRelative(root, target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST")
      throw new Error(t(conflict), { cause: error });
    throw error;
  }
}
