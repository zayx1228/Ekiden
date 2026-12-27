import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { createHash, type Hash } from "node:crypto";
import { readablePath } from "./project-files.js";
import { artifactLimit } from "./office-archive.js";
import { gitResult } from "./worktree.js";
import { t } from "./i18n.js";

export const hashData = (bytes: Buffer | string) =>
  createHash("sha256").update(bytes).digest("hex");

/** Read from the checked handle. A link, device or incomplete read is never
 * valid evidence. Content checks use the same size ceiling as previews. */
async function readLocal(
  root: string,
  path: string,
  signal: AbortSignal,
  limit: number,
  digest?: Hash,
) {
  signal.throwIfAborted();
  const file = await open(
    await readablePath(root, path),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile() || before.size > limit) throw new Error(t("文件超过预览上限。"));
    const length = Number(before.size);
    const bytes = Buffer.alloc(digest ? Math.min(256 * 1024, length) : length);
    let pos = 0;
    while (pos < length) {
      signal.throwIfAborted();
      const { bytesRead } = await file.read(
        bytes,
        digest ? 0 : pos,
        Math.min(bytes.length, length - pos),
        pos,
      );
      if (!bytesRead) break;
      digest?.update(bytes.subarray(0, bytesRead));
      pos += bytesRead;
    }
    const after = await file.stat({ bigint: true });
    if (
      pos !== length ||
      after.mtimeNs !== before.mtimeNs ||
      after.ctimeNs !== before.ctimeNs ||
      after.size !== before.size
    )
      throw new Error(t("文件内容已变化，请重新打开。"));
    return { bytes, length };
  } finally {
    await file.close();
  }
}

export async function localData(
  root: string,
  path: string,
  signal: AbortSignal,
  limit = artifactLimit,
) {
  return (await readLocal(root, path, signal, limit)).bytes;
}

/** A personal tool can receive files larger than the preview ceiling.
 * Hash them through one bounded buffer rather than loading entire documents. */
export async function localDigest(root: string, path: string, signal: AbortSignal, limit: number) {
  const digest = createHash("sha256");
  const { length } = await readLocal(root, path, signal, limit, digest);
  return { length, hash: digest.digest("hex") };
}

/** Read an exact, regular Git blob. Never resolve revision:path from user input. */
export async function blobData(
  root: string,
  ref: string,
  path: string,
  signal: AbortSignal,
  limit = artifactLimit,
) {
  if (!/^[a-f0-9]{40}(?:[a-f0-9]{24})?(?:\^1)?$/.test(ref)) throw new Error(t("Git 读取失败。"));
  const entry = await gitResult(root, ["ls-tree", "-zl", ref, "--", path], signal, false, 8192);
  const text = entry.stdout.toString("utf8");
  const meta = /^100(?:644|755) blob ([a-f0-9]{40}(?:[a-f0-9]{24})?) +(\d+)\t/.exec(text);
  if (entry.code !== 0 || !meta || text.slice(meta[0].length) !== path + "\0")
    throw new Error(t("未找到对应提交里的文件。"));
  const length = Number(meta[2]);
  if (length > limit) throw new Error(t("文件超过预览上限。"));
  const data = await gitResult(root, ["cat-file", "blob", meta[1]!], signal, false, length);
  if (data.code !== 0 || data.stdout.length !== length) throw new Error(t("Git 读取失败。"));
  return data.stdout;
}
