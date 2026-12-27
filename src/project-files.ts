import { randomUUID } from "node:crypto";
import { lstat, open, realpath, rename, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { BRAND } from "./brand.js";
import { t } from "./i18n.js";

const omitted = new Set([".git", "node_modules"]);
export const pathInput = z.string().max(4096);

// Trailing dots, spaces, DOS devices and common short aliases can refer
// to a different file than the one the user reviewed on Windows.
const windowsAlias =
  /[. ]$|[<>"|?*]|^git~[1-9]$|^(?:con(?:in\$|out\$)?|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i;
export function windowsPathAlias(part: string) {
  return windowsAlias.test(part);
}
// eslint-disable-next-line no-control-regex -- fail closed on unrepresentable path names
const invalidPathPart = /[\\:\x00-\x1f]/;

export function supportedPart(part: string) {
  return (
    !!part &&
    part !== "." &&
    part !== ".." &&
    !invalidPathPart.test(part) &&
    (process.platform !== "win32" || !windowsPathAlias(part)) &&
    !omitted.has(part.toLowerCase())
  );
}

export function projectPath(root: string, value: unknown, allowRoot = false) {
  const path = pathInput.parse(value);
  if (path === "" && allowRoot) return root;
  const parts = path.split("/");
  if (!parts.every(supportedPart)) throw new Error(t("无效的项目路径。"));
  const target = resolve(root, ...parts);
  const within = relative(root, target);
  if (!within || isAbsolute(within) || within === ".." || within.startsWith(".." + sep)) {
    throw new Error(t("路径不在当前工作区。"));
  }
  return target;
}

export async function readablePath(root: string, value: unknown, allowRoot = false) {
  const target = projectPath(root, value, allowRoot);
  if (relative(target, await realpath(target)) || (await lstat(target)).isSymbolicLink()) {
    throw new Error(t("文件浏览器不会跟随符号链接。"));
  }
  return target;
}

/** Stage and sync a sibling on the same volume. The caller must recheck
 * both the user's content and the destination identity before replacement. */
export async function replaceVerifiedFile(
  path: string,
  mode: number,
  result: Buffer,
  confirm: () => Promise<void>,
) {
  const temp = join(dirname(path), "." + BRAND.id + "-save-" + randomUUID());
  const handle = await open(temp, "wx", mode & 0o777);
  try {
    try {
      await handle.writeFile(result);
      // chmod restores the executable bit and permissions masked by the process umask.
      if (process.platform !== "win32") await handle.chmod(mode & 0o777);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await confirm();
    await rename(temp, path);
  } finally {
    await unlink(temp).catch(() => {});
  }
}
