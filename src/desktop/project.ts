import { t } from "../i18n.js";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rmdir } from "node:fs/promises";
import { extname, join, relative, sep } from "node:path";

import { z } from "zod";

import { runCommand } from "../process.js";
import {
  pathInput,
  projectPath,
  readablePath,
  replaceVerifiedFile,
  supportedPart,
} from "../project-files.js";
export { projectPath, readablePath, supportedPart } from "../project-files.js";
import {
  git,
  verifyWorktree as verifyChatWorktree,
  worktreeParent,
  worktreeBranch,
} from "../worktree.js";
export { git, gitResult, verifyWorktree as verifyChatWorktree } from "../worktree.js";
import { workspaceKey } from "../workspace.js";
import { officeParts, artifactLimit } from "../office-archive.js";
import { DOCUMENT_IMAGE_TIMEOUT_MS } from "./document-images.js";
import { readHistory, rangeArgs, submoduleDiff } from "./git-history.js";
import { hasStaged, isUnmerged } from "./contracts.js";
import type { FilePreview, GitChange, ProjectEntry, ProjectGit, TextPreview } from "./contracts.js";

const commitInput = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const listingLimit = 600;
export const textLimit = 256 * 1024;
export const imagePreviewLimit = 8 * 1024 * 1024;
const revisionSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const saveInput = z.strictObject({
  root: pathInput,
  path: pathInput,
  revision: revisionSchema,
  text: z
    .string()
    .max(textLimit)
    .refine((text) => !text.includes("\0")),
});
export const stageInput = z.strictObject({ root: pathInput, path: pathInput, staged: z.boolean() });
export const commitDraft = z.strictObject({
  root: pathInput,
  revision: revisionSchema,
  message: z
    .string()
    .trim()
    .min(1)
    .max(4000)
    .refine((text) => !text.includes("\0")),
});
const imageTypes = new Map([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".gif", "image/gif"],
  [".webp", "image/webp"],
  [".ico", "image/x-icon"],
  [".bmp", "image/bmp"],
]);

export const projectName = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .refine(
    (name) =>
      supportedPart(name) &&
      !/[/<>"|?*]/.test(name) &&
      !name.endsWith(".") &&
      !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name),
    { error: () => t("请输入有效的项目文件夹名称。") },
  );

export async function createGitProject(parent: string, value: unknown, signal: AbortSignal) {
  const name = projectName.parse(value);
  const target = projectPath(await realpath(parent), name);
  signal.throwIfAborted();
  try {
    await mkdir(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST")
      throw new Error(t("此目录已存在，请换一个项目名称。"), { cause: error });
    throw error;
  }
  try {
    await git(target, ["init", "--quiet", "--initial-branch=main"], signal);
    return target;
  } catch (error) {
    await rmdir(target).catch(() => {});
    throw error;
  }
}

export async function listProject(root: string, value: unknown) {
  const directory = await readablePath(root, value, true);
  const prefix = relative(root, directory).split(sep).join("/");
  const items: ProjectEntry[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!supportedPart(entry.name)) continue;
    const kind = entry.isDirectory()
      ? "directory"
      : entry.isFile()
        ? "file"
        : entry.isSymbolicLink()
          ? "link"
          : undefined;
    if (kind)
      items.push({ name: entry.name, path: prefix ? prefix + "/" + entry.name : entry.name, kind });
  }
  items.sort(
    (a, b) =>
      Number(b.kind === "directory") - Number(a.kind === "directory") ||
      a.name.localeCompare(b.name, undefined, { numeric: true }),
  );
  return { entries: items.slice(0, listingLimit), truncated: items.length > listingLimit };
}

function validImageSignature(mime: string, bytes: Buffer) {
  switch (mime) {
    case "image/png":
      return (
        bytes.length >= 4 &&
        bytes[0] === 0x89 &&
        bytes[1] === 0x50 &&
        bytes[2] === 0x4e &&
        bytes[3] === 0x47
      );
    case "image/jpeg":
      return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    case "image/gif": {
      const signature = bytes.subarray(0, 6).toString("ascii");
      return bytes.length >= 6 && (signature === "GIF87a" || signature === "GIF89a");
    }
    case "image/webp":
      return (
        bytes.length >= 12 &&
        bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
        bytes.subarray(8, 12).toString("ascii") === "WEBP"
      );
    case "image/x-icon":
      return (
        bytes.length >= 4 && bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 1 && bytes[3] === 0
      );
    case "image/bmp":
      return bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d;
    default:
      return false;
  }
}

export class PreviewReadError extends Error {
  readonly bytesRead: number;
  readonly code?: string;

  constructor(message: string, bytesRead: number, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = "PreviewReadError";
    this.bytesRead = bytesRead;
    const code = (cause as NodeJS.ErrnoException | undefined)?.code;
    if (typeof code === "string") this.code = code;
  }
}

async function readProjectBytes(
  root: string,
  value: unknown,
  maxBytes?: number,
  imageOnly = false,
) {
  let length = 0;
  let file: Awaited<ReturnType<typeof open>> | undefined;
  let closing: Promise<void> | undefined;
  let reading = false;
  let expired = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const closeFile = (handle: NonNullable<typeof file>) => {
    if (!closing) {
      closing = (async () => {
        await handle.close();
      })();
    }
    return closing;
  };
  const bounded = imageOnly && maxBytes !== undefined;
  const timeoutError = () =>
    new PreviewReadError(t("图片读取超时。"), reading ? maxBytes! : length);
  const deadlineAt = bounded ? Date.now() + DOCUMENT_IMAGE_TIMEOUT_MS : undefined;
  const expire = () => {
    if (expired) return;
    expired = true;
    if (file) void closeFile(file).catch(() => {});
  };
  const ensureDeadline = () => {
    if (deadlineAt === undefined) return;
    if (!expired && Date.now() < deadlineAt) return;
    expire();
    throw timeoutError();
  };
  const deadline = bounded
    ? new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          if (expired) return;
          expire();
          reject(timeoutError());
        }, DOCUMENT_IMAGE_TIMEOUT_MS);
      })
    : undefined;
  const boundedCall = <T>(operation: Promise<T>, late?: (value: T) => void): Promise<T> => {
    if (!deadline) return operation;
    if (late) {
      void operation.then(
        (value) => {
          if (expired) late(value);
        },
        () => {},
      );
    }
    return Promise.race([operation, deadline]);
  };
  const finalize = async () => {
    if (!file) return;
    const pendingClose = closeFile(file);
    if (expired) return;
    ensureDeadline();
    try {
      await boundedCall(pendingClose);
    } catch (error) {
      if (error instanceof PreviewReadError) throw error;
      throw new PreviewReadError(
        error instanceof Error ? error.message : String(error),
        length,
        error,
      );
    }
    ensureDeadline();
  };
  try {
    ensureDeadline();
    const path = await boundedCall(readablePath(root, value));
    ensureDeadline();
    const info = await boundedCall(lstat(path));
    if (!info.isFile()) throw new Error(t("请选择项目中的普通文件。"));
    ensureDeadline();
    const handle = await boundedCall(
      open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)),
      (lateHandle) => void closeFile(lateHandle).catch(() => {}),
    );
    file = handle;
    ensureDeadline();
    const metadata = await boundedCall(handle.stat());
    ensureDeadline();
    if (!metadata.isFile() || info.ino !== metadata.ino || info.dev !== metadata.dev) {
      throw new Error(t("文件已变更，请重新打开。"));
    }
    const mime = imageTypes.get(extname(path).toLowerCase());
    if (imageOnly && !mime) {
      return {
        path,
        metadata,
        mime,
        bytes: Buffer.alloc(0),
        truncated: false,
        oversized: false,
        invalidImage: false,
        notImage: true,
        bytesRead: 0,
      };
    }
    const artifact = /\.(?:pptx|docx|xlsx|pdf)$/i.test(path);
    const limit = artifactByteLimit(path);
    const capped = mime && maxBytes !== undefined ? Math.min(limit, maxBytes) : limit;
    if ((mime || artifact) && metadata.size > capped) {
      return {
        path,
        metadata,
        mime,
        bytes: Buffer.alloc(0),
        truncated: true,
        oversized: true,
        invalidImage: false,
        notImage: false,
        bytesRead: 0,
      };
    }
    const buffer = Buffer.alloc(Math.min(metadata.size, limit));
    const readInto = async (target: number) => {
      while (length < target) {
        ensureDeadline();
        reading = true;
        try {
          const { bytesRead } = await boundedCall(
            handle.read(buffer, length, target - length, length),
          );
          if (expired) return;
          if (!bytesRead) break;
          length += bytesRead;
        } finally {
          reading = false;
        }
      }
    };
    if (mime) {
      // Verify the signature before reading the rest of a file named like an image.
      const headerLength = Math.min(buffer.length, 12);
      await readInto(headerLength);
      ensureDeadline();
      if (length < headerLength) throw new Error(t("文件正在变更，请重新读取。"));
      if (!validImageSignature(mime, buffer.subarray(0, length))) {
        return {
          path,
          metadata,
          mime,
          bytes: Buffer.alloc(0),
          truncated: false,
          oversized: false,
          invalidImage: true,
          notImage: false,
          bytesRead: length,
        };
      }
    }
    await readInto(buffer.length);
    ensureDeadline();
    const after = await boundedCall(handle.stat());
    ensureDeadline();
    if (
      after.mtimeMs !== metadata.mtimeMs ||
      after.size !== metadata.size ||
      length < buffer.length
    )
      throw new Error(t("文件正在变更，请重新读取。"));
    return {
      path,
      metadata,
      mime,
      bytes: buffer.subarray(0, length),
      truncated: metadata.size > length,
      oversized: false,
      invalidImage: false,
      notImage: false,
      bytesRead: length,
    };
  } catch (error) {
    throw error instanceof PreviewReadError
      ? error
      : new PreviewReadError(error instanceof Error ? error.message : String(error), length, error);
  } finally {
    try {
      await finalize();
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

function decodeText(bytes: Buffer, truncated: boolean) {
  const encoding =
    bytes[0] === 0xff && bytes[1] === 0xfe
      ? "utf-16le"
      : bytes[0] === 0xfe && bytes[1] === 0xff
        ? "utf-16be"
        : "utf-8";
  try {
    const text = new TextDecoder(encoding, { fatal: true }).decode(bytes, { stream: truncated });
    if (!text.includes("\0")) return { text, encoding };
  } catch {
    // Invalid text bytes fall through to the binary-file message.
  }
}

function revisionOf(bytes: Buffer) {
  return createHash("sha256").update(bytes).digest("hex");
}

export async function projectRevision(root: string, path: string) {
  const read = await readProjectBytes(root, path);
  if (read.invalidImage || read.truncated) throw new Error(t("文件正在变更，请重新读取。"));
  return revisionOf(read.bytes);
}

export async function previewFile(
  root: string,
  value: unknown,
  maxBytes?: number,
): Promise<FilePreview> {
  if (
    maxBytes !== undefined &&
    (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes > imagePreviewLimit)
  )
    throw new PreviewReadError(t("图片大小上限无效。"), 0);
  const { path, metadata, mime, bytes, truncated, oversized, invalidImage, notImage, bytesRead } =
    await readProjectBytes(root, value, maxBytes, maxBytes !== undefined);
  if (notImage)
    return {
      kind: "unavailable",
      reason: t("文档图片仅支持项目内的常见位图。"),
      bytesRead: 0,
    };
  if (invalidImage)
    return {
      kind: "unavailable",
      reason: t("此文件不是有效的图片。"),
      bytesRead,
    };
  if (mime)
    return truncated
      ? {
          kind: "unavailable",
          reason:
            oversized && metadata.size <= imagePreviewLimit
              ? t("图片超出当前可用大小上限。")
              : t("图片超过 8 MB。"),
          bytesRead: 0,
        }
      : {
          kind: "image",
          ...(maxBytes === undefined && { revision: revisionOf(bytes) }),
          src: "data:" + mime + ";base64," + bytes.toString("base64"),
          bytes: metadata.size,
          bytesRead,
        };
  return documentPreview(path, bytes, truncated, bytesRead);
}

export function artifactByteLimit(path: string) {
  return imageTypes.has(extname(path).toLowerCase())
    ? imagePreviewLimit
    : /\.(?:pptx|docx|xlsx|pdf)$/i.test(path)
      ? artifactLimit
      : textLimit;
}

/** Decode a historical object without touching the working copy or loading its dependencies. */
export function previewObject(path: string, bytes: Buffer): Promise<FilePreview> {
  if (bytes.length > artifactByteLimit(path)) throw new Error(t("文件超过预览上限。"));
  const mime = imageTypes.get(extname(path).toLowerCase());
  if (!mime) return documentPreview(path, bytes, false, bytes.length);
  if (!validImageSignature(mime, bytes)) throw new Error(t("此文件不是有效的图片。"));
  return Promise.resolve({
    kind: "image",
    src: "data:" + mime + ";base64," + bytes.toString("base64"),
    bytes: bytes.length,
    bytesRead: bytes.length,
    revision: revisionOf(bytes),
  });
}

async function documentPreview(
  path: string,
  bytes: Buffer,
  truncated: boolean,
  bytesRead: number,
): Promise<FilePreview> {
  const format = extname(path).slice(1).toLowerCase();
  if (format === "pptx" || format === "docx" || format === "xlsx" || format === "pdf") {
    if (truncated)
      return { kind: "unavailable", reason: t("文档超过 24 MB，请在外部应用中打开。"), bytesRead };
    const revision = revisionOf(bytes);
    if (format === "pdf") {
      if (bytes.subarray(0, 1024).includes("%PDF-"))
        return { kind: "pdf", data: new Uint8Array(bytes), revision, bytesRead };
    } else {
      try {
        return {
          kind: "office",
          format,
          parts: await officeParts(format, bytes, validImageSignature),
          revision,
          bytesRead,
        };
      } catch {
        // A document is never interpreted as source or HTML on parse failure.
      }
    }
    return {
      kind: "unavailable",
      reason: t("无法预览此文档。请检查文件是否损坏、已加密或超过预览限制。"),
      bytesRead,
    };
  }
  const decoded = decodeText(bytes, truncated);
  return decoded
    ? {
        kind: "text",
        text: decoded.text,
        truncated,
        ...(!truncated && { revision: revisionOf(bytes) }),
        bytesRead,
      }
    : { kind: "unavailable", reason: t("此文件格式无法在工作台内预览。"), bytesRead };
}

export async function saveProjectText(
  root: string,
  input: z.infer<typeof saveInput>,
): Promise<TextPreview> {
  const { path, metadata, mime, bytes, truncated } = await readProjectBytes(root, input.path);
  const decoded =
    !mime && !truncated && !/\.(?:pptx|docx|xlsx|pdf)$/i.test(path) && decodeText(bytes, false);
  if (!decoded) throw new Error(t("此文件无法在工作台中编辑。"));
  if (revisionOf(bytes) !== input.revision)
    throw new Error(t("磁盘文件已变更。草稿仍在编辑器中，请对照磁盘内容后重试。"));
  const { encoding } = decoded;
  const edited = input.text;
  const body = Buffer.from(edited, encoding === "utf-8" ? "utf8" : "utf16le");
  if (encoding === "utf-16be") body.swap16();
  const bomSize =
    encoding !== "utf-8" ? 2 : bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])) ? 3 : 0;
  const result = Buffer.concat([bytes.subarray(0, bomSize), body]);
  if (result.length > textLimit) throw new Error(t("可编辑文本文件的大小上限为 256 KB。"));
  if (!result.equals(bytes)) {
    await replaceVerifiedFile(path, metadata.mode, result, async () => {
      const latest = await readProjectBytes(root, input.path);
      if (
        latest.truncated ||
        revisionOf(latest.bytes) !== input.revision ||
        latest.metadata.ino !== metadata.ino ||
        latest.metadata.dev !== metadata.dev ||
        latest.metadata.mode !== metadata.mode
      ) {
        throw new Error(t("磁盘文件已变更。草稿仍在编辑器中。"));
      }
    });
  }
  return { kind: "text", text: edited, truncated: false, revision: revisionOf(result) };
}

export async function createChatWorktree(
  project: string,
  cwd: string,
  state: string,
  signal: AbortSignal,
) {
  const parent = await worktreeParent(project, cwd, state);
  const key = "chat-" + randomUUID().slice(0, 12);
  const root = join(parent, key);
  const branch = worktreeBranch(key);
  const { code, stdout } = await runCommand(
    ["git", "rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
    project,
    signal,
  );
  const head = stdout.toString().trim();
  if (code !== 0) {
    // Only an unborn branch may start an empty checkout.
    const ref = (await git(project, ["symbolic-ref", "HEAD"], signal)).trim();
    const check = await runCommand(
      ["git", "show-ref", "--verify", "--quiet", ref],
      project,
      signal,
    );
    if (check.code !== 1) throw new Error(t("无法确定并行会话的起点。"));
  } else commitInput.parse(head);
  const folder = relative(project, cwd);
  if (
    folder &&
    (!head ||
      (
        await git(project, ["cat-file", "-t", head + ":" + folder.split(sep).join("/")], signal)
      ).trim() !== "tree")
  )
    throw new Error(t("请先提交当前子目录，再创建并行会话。"));
  const worktree = { project: workspaceKey(project), root, branch, base: head };
  const directory = join(root, folder);
  const cleanup = async () => {
    // Only remove an unused, clean checkout. Preserve files if Git refuses.
    const timeout = AbortSignal.timeout(15_000);
    await git(project, ["worktree", "remove", "--", root], timeout);
    if (head) await git(project, ["branch", "-d", "--", branch], timeout);
  };
  await git(
    project,
    ["worktree", "add", "--quiet", "-b", branch, ...(head ? [root, head] : ["--orphan", root])],
    signal,
  );
  try {
    await verifyChatWorktree(project, worktree, directory, signal);
    return { workspace: { root, cwd: directory, worktree }, cleanup };
  } catch (error) {
    await cleanup().catch(() => {});
    throw error;
  }
}

export function parseChanges(status: string) {
  return status
    .split("\0")
    .filter(Boolean)
    .map((line) => ({ status: line.slice(0, 2), path: line.slice(3) }));
}

// One porcelain snapshot binds the review list to exactly the index it describes.
// --no-renames keeps each path in a single NUL-delimited record, even for moves.
async function indexSnapshot(root: string, signal: AbortSignal, includeUntracked: boolean) {
  const status = await git(
    root,
    [
      "status",
      "--porcelain=v2",
      "--branch",
      "--ahead-behind",
      "-z",
      "--no-renames",
      "--ignore-submodules=none",
      includeUntracked ? "-uall" : "-uno",
    ],
    signal,
  );
  const changes: GitChange[] = [];
  const headers = new Map<string, string>();
  const index: string[] = [];
  for (const line of status.split("\0")) {
    if (!line) continue;
    if (line.startsWith("# ")) {
      const end = line.indexOf(" ", 2);
      headers.set(line.slice(2, end), line.slice(end + 1));
      continue;
    }
    if (line.startsWith("? ")) {
      changes.push({ path: line.slice(2), status: "??" });
      continue;
    }
    const fields = line.split(" ");
    const [kind, xy] = fields;
    const path = fields.slice(kind === "u" ? 10 : 8).join(" ");
    if ((kind !== "1" && kind !== "u") || xy?.length !== 2 || !path)
      throw new Error(t("文件列表不完整。"));
    const code = xy.replaceAll(".", " ");
    changes.push({ path, status: code });
    if (kind === "u") index.push(line);
    else if (hasStaged(code)) {
      // mI and hI are the index mode and full object ID. Worktree-only edits
      // must not invalidate a partial stage, even if XY's second letter changes.
      index.push(fields[4]!, commitInput.parse(fields[7]), path);
    }
  }
  const head = headers.get("branch.oid");
  const branch = headers.get("branch.head");
  if (!head || !branch) throw new Error(t("文件列表不完整。"));
  const counts = headers.get("branch.ab")?.match(/^\+(\d+) -(\d+)$/);
  return {
    head,
    branch,
    changes,
    revision: revisionOf(Buffer.from([head, branch, ...index].join("\0"))),
    ahead: Number(counts?.[1] ?? 0),
    behind: Number(counts?.[2] ?? 0),
  };
}

export async function projectFileIndex(root: string, signal: AbortSignal): Promise<string[]> {
  const paths = await git(
    root,
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    signal,
  );
  return [...new Set(paths.split("\0"))].filter((path) => path.split("/").every(supportedPart));
}

export async function gitOverview(
  root: string,
  signal: AbortSignal,
  options?: unknown,
): Promise<ProjectGit> {
  const [snapshot, history] = await Promise.all([
    indexSnapshot(root, signal, true),
    readHistory(root, signal, options),
  ]);
  if (
    snapshot.head !== (history.head || "(initial)") ||
    snapshot.branch !== (history.current || "(detached)")
  )
    throw new Error(t("当前分支已变化，请刷新。"));
  const all = snapshot.changes;
  const staged = all.filter((item) => hasStaged(item.status));
  const changes: GitChange[] = [
    ...all.filter((item) => isUnmerged(item.status)),
    ...staged,
    ...all.filter((item) => !hasStaged(item.status) && !isUnmerged(item.status)),
  ].slice(0, 500);
  const upstream =
    history.branches.find((b) => !b.remote && b.name === history.current)?.upstream ?? "";
  return {
    ...history,
    branch: history.current || "HEAD",
    total: all.length,
    changes,
    changesTruncated: all.length > changes.length,
    stagedCount: staged.length,
    stagedRevision: snapshot.revision,
    detached: !history.current,
    conflicts: all.filter((item) => isUnmerged(item.status)).length,
    upstream,
    ahead: snapshot.ahead,
    behind: snapshot.behind,
  };
}

const patchQuery = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.enum(["staged", "unstaged", "untracked"]), path: pathInput }),
  z.strictObject({
    kind: z.literal("history"),
    path: pathInput,
    to: commitInput,
    from: commitInput.optional(),
  }),
]);
export async function filePatch(root: string, value: unknown, signal: AbortSignal) {
  const query = patchQuery.parse(value);
  const { path } = query;
  projectPath(root, path);
  if (query.kind === "history") {
    const range = { to: query.to, from: query.from };
    return git(root, [...rangeArgs(range), "--patch", "--", path], signal, true);
  }
  if (query.kind === "untracked") {
    const status = await git(root, ["status", "--porcelain=v1", "-z", "-uall", "--", path], signal);
    if (!parseChanges(status).some((item) => item.path === path && item.status === "??"))
      throw new Error(t("文件已变化，请刷新。"));
    const view = await previewFile(root, path);
    if (view.kind !== "text") return t("新增二进制文件，无法显示文本差异。");
    if (view.truncated) return t("新增文件超过 256 KB，请在文件视图中查看。");
    if (!view.text) return t("新增空文件");
    const lines = view.text.replace(/\n$/, "").split("\n");
    return "@@ -0,0 +1," + lines.length + " @@\n" + lines.map((line) => "+" + line).join("\n");
  }
  return git(
    root,
    [
      "diff",
      ...(query.kind === "staged" ? ["--cached"] : []),
      ...submoduleDiff,
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--no-renames",
      "--",
      path,
    ],
    signal,
    true,
  );
}

export async function setProjectStaged(
  root: string,
  input: z.infer<typeof stageInput>,
  signal: AbortSignal,
) {
  projectPath(root, input.path);
  const args = ["--porcelain=v1", "-z", "--no-renames", "-uall", "--", input.path];
  const change = parseChanges(await git(root, ["status", ...args], signal)).find(
    (item) => item.path === input.path,
  );
  if (!change) throw new Error(t("该文件的 Git 状态已变更，请刷新后重试。"));
  if (isUnmerged(change.status)) throw new Error(t("存在合并冲突，请在解决后通过 Git 标记。"));
  if (input.staged) {
    await git(root, ["add", "--", input.path], signal);
  } else {
    if (!hasStaged(change.status)) throw new Error(t("该文件没有已暂存的改动。"));
    const head = await runCommand(["git", "rev-parse", "--verify", "HEAD"], root, signal);
    if (head.code === 0) await git(root, ["restore", "--staged", "--", input.path], signal);
    else await git(root, ["rm", "--cached", "--force", "--", input.path], signal);
  }
}

export async function createProjectCommit(
  root: string,
  input: z.infer<typeof commitDraft>,
  signal: AbortSignal,
) {
  const branch = await runCommand(["git", "symbolic-ref", "--quiet", "HEAD"], root, signal);
  if (branch.code !== 0) throw new Error(t("当前为分离 HEAD，请先切换到分支后再提交。"));
  const snapshot = await indexSnapshot(root, signal, false);
  if (
    snapshot.revision !== input.revision ||
    snapshot.changes.some(({ status }) => isUnmerged(status))
  ) {
    throw new Error(t("暂存区已变更，请刷新 Git 图谱并重新确认。"));
  }
  await git(root, ["commit", "-m", input.message], signal, true);
  return (await git(root, ["rev-parse", "--short", "HEAD"], signal)).trim();
}

export function gitCommit(root: string, value: unknown, signal: AbortSignal) {
  const id = commitInput.parse(value);
  return git(
    root,
    [
      "show",
      ...submoduleDiff,
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--no-show-signature",
      "--no-notes",
      "--stat",
      "--format=fuller",
      "--diff-merges=first-parent",
      "--patch",
      id,
      "--",
    ],
    signal,
    true,
  );
}

export async function workingDiff(root: string, value: unknown, signal: AbortSignal) {
  projectPath(root, value);
  const path = pathInput.parse(value);
  const args = [...submoduleDiff, "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames"];
  const [staged, unstaged] = await Promise.all([
    git(root, ["diff", "--cached", ...args, "--", path], signal, true),
    git(root, ["diff", ...args, "--", path], signal, true),
  ]);
  return [staged && t("已暂存\n") + staged, unstaged && t("未暂存\n") + unstaged]
    .filter(Boolean)
    .join("\n");
}
