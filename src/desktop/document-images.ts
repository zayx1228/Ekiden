import { t } from "../i18n.js";
import type { FilePreview } from "./contracts.js";
import { errorMessage } from "./ui-text.js";

export const DOCUMENT_IMAGE_LIMIT = 20;
export const DOCUMENT_IMAGE_BYTES_LIMIT = 8 * 1024 * 1024;
export const DOCUMENT_IMAGE_TIMEOUT_MS = 10_000;

export interface MarkdownImage {
  src: string;
  alt: string;
}

export type DocumentImagePath = { ok: true; path: string } | { ok: false; reason: string };

// eslint-disable-next-line no-control-regex -- reject characters that cannot appear in project paths
const invalidCharacters = /[\\:\x00-\x1f]/;
const schemePrefix = /^[a-z][a-z0-9+.-]*:/i;
const imageExtension = /\.(?:png|jpe?g|gif|webp|ico|bmp)$/i;
const safeImageSource = /^data:image\/(?:png|jpeg|gif|webp|x-icon|bmp);base64,[a-z0-9+/]+={0,2}$/i;

function rejected(reason: string): DocumentImagePath {
  return { ok: false, reason };
}

/** Resolve a Markdown image reference relative to the document, inside the project. */
export function resolveDocumentImagePath(documentPath: string, source: string): DocumentImagePath {
  const raw = source.trim();
  if (!raw) return rejected(t("缺少图片路径。"));
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return rejected(t("图片路径编码无效。"));
  }
  const value = decoded;
  if (!value) return rejected(t("缺少图片路径。"));
  if (
    value.endsWith("/") ||
    value.endsWith("/.") ||
    value.slice(value.lastIndexOf("/") + 1) === ".."
  )
    return rejected(t("不支持目录形式的图片路径。"));
  if (value.startsWith("/")) return rejected(t("不支持绝对路径图片。"));
  if (schemePrefix.test(value)) return rejected(t("不支持外部或带协议的图片。"));
  if (invalidCharacters.test(value) || /[?#]/.test(value)) {
    return rejected(t("图片路径包含不支持的字符。"));
  }
  const parts = documentPath.split("/").slice(0, -1);
  for (const part of value.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!parts.length) return rejected(t("图片路径超出项目范围。"));
      parts.pop();
      continue;
    }
    const normalizedPart = part
      .trim()
      .replace(/[. ]+$/u, "")
      .toLowerCase();
    if (normalizedPart === ".git" || normalizedPart === "node_modules") {
      return rejected(t("图片不在可预览的项目文件范围。"));
    }
    parts.push(part);
  }
  const path = parts.join("/");
  if (!path) return rejected(t("缺少图片路径。"));
  if (!imageExtension.test(path)) return rejected(t("仅支持项目内的常见位图。"));
  return { ok: true, path };
}

function validBytes(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** Consumption is only read from explicit fields reported by the real read module. */
function previewBytesRead(value: FilePreview) {
  if (value.kind === "image") return validBytes(value.bytesRead) ?? validBytes(value.bytes);
  return validBytes(value.bytesRead);
}

function errorBytesRead(error: unknown) {
  if (typeof error !== "object" || error === null) return undefined;
  return validBytes((error as { bytesRead?: unknown }).bytesRead);
}

/** Human-readable failure reason; never used to infer read consumption. */
export function previewFailureReason(error: unknown) {
  const cause = (error as { cause?: unknown } | null)?.cause;
  const code =
    (error as NodeJS.ErrnoException | undefined)?.code ??
    (cause as NodeJS.ErrnoException | undefined)?.code;
  const message = errorMessage(error).trim();
  if (code === "ENOENT" || /ENOENT|no such file/i.test(message)) return t("图片不存在或无法读取。");
  if (code === "EACCES" || code === "EPERM" || /EACCES|EPERM|permission denied/i.test(message))
    return t("没有读取该图片的权限。");
  return message ? message.slice(0, 160) : t("图片不存在或无法读取。");
}

type ImageOutcome =
  { kind: "loaded"; src: string; bytes: number | undefined } | { kind: "fallback"; reason: string };

interface PendingEntry {
  kind: "pending";
  pending: PendingRead;
}

interface PendingRead {
  path: string;
  reservation: number;
  settled: boolean;
  outcome: ImageOutcome | undefined;
  done: Promise<void>;
}

type CacheEntry = ImageOutcome | PendingEntry;

interface OutcomeSettlement {
  outcome: ImageOutcome;
  consumed: number;
}

function outcomeOf(value: FilePreview, reservation: number): OutcomeSettlement {
  const reported = previewBytesRead(value);
  const overBudget = reported !== undefined && reported > reservation;
  if (overBudget) {
    return {
      outcome: {
        kind: "fallback",
        reason: t("超出单篇文档的图片累计大小上限（8 MiB）。"),
      },
      consumed: reservation,
    };
  }
  if (value.kind === "unavailable") {
    return {
      outcome: { kind: "fallback", reason: value.reason || t("图片无法使用。") },
      consumed: reported ?? reservation,
    };
  }
  if (value.kind !== "image") {
    return {
      outcome: { kind: "fallback", reason: t("目标文件不是可显示的图片。") },
      consumed: reported ?? reservation,
    };
  }
  if (!safeImageSource.test(value.src)) {
    return {
      outcome: { kind: "fallback", reason: t("图片数据无效。") },
      consumed: reported ?? reservation,
    };
  }
  return {
    outcome: { kind: "loaded", src: value.src, bytes: reported },
    consumed: reported ?? reservation,
  };
}

/**
 * One read state belongs to one rendered document version. It keeps consumed and
 * reserved bytes plus path outcomes (including pending reads) while the preview is
 * hidden, so returning to the same render reuses work instead of reading again.
 */
export class DocumentImageReadState {
  private readonly cache = new Map<string, CacheEntry>();
  private consumed = 0;
  private reserved = 0;

  get consumedBytes() {
    return this.consumed;
  }

  get reservedBytes() {
    return this.reserved;
  }

  get remainingBytes() {
    return Math.max(0, DOCUMENT_IMAGE_BYTES_LIMIT - this.consumed - this.reserved);
  }

  cached(path: string) {
    return this.cache.get(path);
  }

  start(path: string, preview: (maxBytes: number) => Promise<FilePreview>) {
    const reservation = this.remainingBytes;
    this.reserved += reservation;
    let finish!: () => void;
    const done = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const pending: PendingRead = {
      path,
      reservation,
      settled: false,
      outcome: undefined,
      done,
    };
    const entry: PendingEntry = { kind: "pending", pending };
    this.cache.set(path, entry);
    let request: Promise<FilePreview>;
    try {
      request = Promise.resolve(preview(reservation));
    } catch (error) {
      request = Promise.reject(error);
    }
    void request.then(
      (value) => {
        this.settle(entry, pending, value, undefined);
        finish();
      },
      (error: unknown) => {
        this.settle(entry, pending, undefined, error);
        finish();
      },
    );
    return pending;
  }

  expire(path: string, pending: PendingRead) {
    if (pending.outcome) return pending.outcome;
    const current = this.cache.get(path);
    if (current?.kind === "pending" && current.pending === pending) {
      this.cache.set(path, { kind: "fallback", reason: t("图片加载超时。") });
    }
    return undefined;
  }

  private settle(
    entry: PendingEntry,
    pending: PendingRead,
    value: FilePreview | undefined,
    error: unknown,
  ) {
    if (pending.settled) return;
    pending.settled = true;
    let outcome: ImageOutcome;
    let consumed: number;
    if (value !== undefined) {
      const settled = outcomeOf(value, pending.reservation);
      outcome = settled.outcome;
      consumed = settled.consumed;
    } else {
      const reported = errorBytesRead(error);
      consumed =
        reported === undefined ? pending.reservation : Math.min(pending.reservation, reported);
      outcome = { kind: "fallback", reason: previewFailureReason(error) };
    }
    this.reserved -= pending.reservation;
    this.consumed += Math.min(pending.reservation, Math.max(0, consumed));
    pending.outcome = outcome;
    if (this.cache.get(pending.path) === entry) this.cache.set(pending.path, outcome);
  }
}

export interface LoadDocumentImagesOptions {
  images: readonly MarkdownImage[];
  documentPath: string;
  root: string | undefined;
  preview(path: string, root?: string, maxBytes?: number): Promise<FilePreview>;
  isCurrent(): boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Shared state for the same rendered document version. */
  readState?: DocumentImageReadState;
  onImage(index: number, image: { src: string; path: string }): void;
  onFallback(index: number, reason: string): void;
}

type WaitResult =
  { status: "aborted" } | { status: "timeout" } | { status: "done"; outcome: ImageOutcome };

function waitForPending(
  pending: PendingRead,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<WaitResult> {
  return new Promise<WaitResult>((resolve) => {
    if (signal?.aborted) {
      resolve({ status: "aborted" });
      return;
    }
    let settled = false;
    const finish = (result: WaitResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };
    const onAbort = () => finish({ status: "aborted" });
    const timer = setTimeout(() => {
      if (pending.outcome) finish({ status: "done", outcome: pending.outcome });
      else finish({ status: "timeout" });
    }, timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    void pending.done.then(() => {
      finish({
        status: "done",
        outcome: pending.outcome ?? { kind: "fallback", reason: t("图片无法使用。") },
      });
    });
  });
}

/** Resolve images in document order; overflow, unsafe references and stale results stay inert. */
export async function loadDocumentImages(options: LoadDocumentImagesOptions) {
  const timeoutMs = options.timeoutMs ?? DOCUMENT_IMAGE_TIMEOUT_MS;
  const state = options.readState ?? new DocumentImageReadState();
  const active = () => !options.signal?.aborted && options.isCurrent();
  const apply = (index: number, path: string, outcome: ImageOutcome) => {
    if (outcome.kind === "loaded") options.onImage(index, { src: outcome.src, path });
    else options.onFallback(index, outcome.reason);
  };
  for (let index = 0; index < options.images.length; index++) {
    if (!active()) return;
    if (index >= DOCUMENT_IMAGE_LIMIT) {
      options.onFallback(index, t("单篇文档最多显示 {0} 张图片。", DOCUMENT_IMAGE_LIMIT));
      continue;
    }
    const image = options.images[index]!;
    const resolved = resolveDocumentImagePath(options.documentPath, image.src);
    if (!resolved.ok) {
      options.onFallback(index, resolved.reason);
      continue;
    }
    const cached = state.cached(resolved.path);
    let pending: PendingRead;
    if (cached && cached.kind === "pending") {
      pending = cached.pending;
    } else if (cached) {
      apply(index, resolved.path, cached);
      continue;
    } else {
      pending = state.start(resolved.path, (maxBytes) =>
        options.preview(resolved.path, options.root, maxBytes),
      );
    }
    const wait = await waitForPending(pending, timeoutMs, options.signal);
    if (wait.status === "aborted") return;
    if (!active()) return;
    if (wait.status === "timeout") {
      const outcome = state.expire(resolved.path, pending);
      if (!outcome) {
        options.onFallback(index, t("图片加载超时。"));
        continue;
      }
      apply(index, resolved.path, outcome);
      continue;
    }
    apply(index, resolved.path, wait.outcome);
  }
}
