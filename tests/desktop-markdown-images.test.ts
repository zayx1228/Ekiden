/// <reference lib="dom" />
import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import type * as FsPromisesModule from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { fakeViews } from "./helpers/desktop-editor.js";

import type { Adapters } from "../src/adapters/types.js";
import type {
  DesktopApi,
  DesktopSnapshot,
  FilePreview,
  RunDetail,
  TextPreview,
} from "../src/desktop/contracts.js";
import {
  DOCUMENT_IMAGE_BYTES_LIMIT,
  DOCUMENT_IMAGE_LIMIT,
  DOCUMENT_IMAGE_TIMEOUT_MS,
  DocumentImageReadState,
  loadDocumentImages,
  resolveDocumentImagePath,
} from "../src/desktop/document-images.js";
import { DesktopController } from "../src/desktop/controller.js";
import { markdownBody, markdownDocumentBody } from "../src/desktop/markup.js";
import { PreviewReadError, previewFile, saveProjectText } from "../src/desktop/project.js";
import { mountTranscript } from "../src/desktop/transcript.js";
import { mountWorkbench } from "../src/desktop/workbench.js";
import { Store } from "../src/store.js";
import { descendants, FakeElement, installFakeDom } from "./helpers/desktop-dom.js";

const fsHooks = vi.hoisted(() => ({
  open: undefined as ((path: unknown) => Promise<FileHandle> | undefined) | undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromisesModule>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const hooked = fsHooks.open?.(args[0]);
      if (hooked) return hooked;
      return actual.open(...args);
    },
  };
});

function readError(message: string, bytesRead: number, code?: string) {
  const error = new Error(message) as Error & { code?: string; bytesRead: number };
  error.bytesRead = bytesRead;
  if (code !== undefined) error.code = code;
  return error;
}

async function flush() {
  for (let index = 0; index < 64; index++) await Promise.resolve();
}

const imagePreview = (src = "data:image/png;base64,AAAA", bytes = 4): FilePreview => ({
  kind: "image",
  src,
  bytes,
});

describe("Markdown document images", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("resolves same-directory, child and in-project parent references against the document", () => {
    expect(resolveDocumentImagePath("docs/README.md", "diagram.png")).toEqual({
      ok: true,
      path: "docs/diagram.png",
    });
    expect(resolveDocumentImagePath("docs/README.md", "./diagram.png")).toEqual({
      ok: true,
      path: "docs/diagram.png",
    });
    expect(resolveDocumentImagePath("docs/README.md", "images/shot.png")).toEqual({
      ok: true,
      path: "docs/images/shot.png",
    });
    expect(resolveDocumentImagePath("docs/README.md", "../assets/logo.png")).toEqual({
      ok: true,
      path: "assets/logo.png",
    });
    expect(resolveDocumentImagePath("docs/guide/README.md", "../../img/demo.PNG")).toEqual({
      ok: true,
      path: "img/demo.PNG",
    });
    expect(resolveDocumentImagePath("README.md", "docs/my%20shot.png")).toEqual({
      ok: true,
      path: "docs/my shot.png",
    });
    expect(resolveDocumentImagePath("README.md", "%20docs/assets/workspace-dark.png")).toEqual({
      ok: true,
      path: " docs/assets/workspace-dark.png",
    });
  });

  it("does not remap encoded filename spaces and rejects directory-form references", async () => {
    for (const source of [
      "docs/assets/workspace-dark.png/",
      "docs/assets/workspace-dark.png%2F",
      "docs/assets/workspace-dark.png%2f",
      "docs/assets/workspace-dark.png/.",
      "docs/assets/workspace-dark.png/nested/..",
      "docs/assets/workspace-dark.png/nested/%2e%2e",
      "docs/assets/workspace-dark.png%2Fnested%2F%2e%2e",
    ]) {
      expect(resolveDocumentImagePath("README.md", source), source).toMatchObject({ ok: false });
    }
    const preview = vi.fn(async (path: string) =>
      imagePreview("data:image/png;base64,AAAA", 4 + path.length),
    );
    const loaded: string[] = [];
    const fallbacks: number[] = [];
    await loadDocumentImages({
      images: [
        { src: "%20docs/assets/workspace-dark.png", alt: "空格" },
        { src: "docs/assets/workspace-dark.png/", alt: "目录" },
        { src: "docs/assets/workspace-dark.png%2F", alt: "编码目录" },
        { src: "docs/assets/workspace-dark.png/.", alt: "点目录" },
        { src: "docs/assets/workspace-dark.png/nested/..", alt: "上级目录" },
        { src: "docs/assets/workspace-dark.png/nested/%2e%2e", alt: "编码上级" },
        { src: "docs/assets/workspace-dark.png%2Fnested%2F%2e%2e", alt: "编码斜杠上级" },
      ],
      documentPath: "README.md",
      root: "D:/proj",
      preview,
      isCurrent: () => true,
      onImage: (_index, image) => loaded.push(image.path),
      onFallback: (index) => fallbacks.push(index),
    });
    expect(preview.mock.calls.map((call) => call[0])).toEqual([" docs/assets/workspace-dark.png"]);
    expect(loaded).toEqual([" docs/assets/workspace-dark.png"]);
    expect(fallbacks).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("rejects traversal, absolute, external, dangerous and unsupported image references", async () => {
    const invalid = [
      ["README.md", "../secret.png"],
      ["docs/README.md", "../../secret.png"],
      ["docs/README.md", "%2e%2e/%2e%2e/secret.png"],
      ["docs/README.md", "/etc/passwd.png"],
      ["docs/README.md", "C:/secret.png"],
      ["docs/README.md", "\\\\server\\share\\secret.png"],
      ["docs/README.md", "//example.invalid/tracker.png"],
      ["docs/README.md", "https://example.invalid/tracker.png"],
      ["docs/README.md", "http://example.invalid/tracker.png"],
      ["docs/README.md", "data:image/png;base64,AAAA"],
      ["docs/README.md", "javascript:alert(1).png"],
      ["docs/README.md", "file:///secret.png"],
      ["docs/README.md", ".git/config.png"],
      ["docs/README.md", "diagram.svg"],
      ["docs/README.md", "assets/workspace-dark.png/"],
      ["docs/README.md", "assets/workspace-dark.png%2F"],
      ["docs/README.md", "assets/workspace-dark.png/."],
    ] as const;
    for (const [documentPath, source] of invalid) {
      expect(resolveDocumentImagePath(documentPath, source), source).toMatchObject({
        ok: false,
      });
    }

    const preview = vi.fn(async () => imagePreview());
    const fallbacks: Array<{ index: number; reason: string }> = [];
    const loaded: number[] = [];
    await loadDocumentImages({
      images: [
        { src: "../../secret.png", alt: "越界" },
        { src: "https://example.invalid/tracker.png", alt: "外网" },
        { src: "javascript:alert(1).png", alt: "协议" },
        { src: "/etc/passwd.png", alt: "绝对" },
        { src: "diagram.svg", alt: "格式" },
        { src: "assets/workspace-dark.png/", alt: "目录" },
      ],
      documentPath: "docs/README.md",
      root: "D:/proj",
      preview,
      isCurrent: () => true,
      onImage: (index) => loaded.push(index),
      onFallback: (index, reason) => fallbacks.push({ index, reason }),
    });
    expect(preview).not.toHaveBeenCalled();
    expect(loaded).toEqual([]);
    expect(fallbacks.map((fallback) => fallback.index)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(fallbacks.every((fallback) => fallback.reason.length > 0)).toBe(true);
  });

  it("does not follow symlinks out of the project or read traversal targets", async () => {
    const temp = await realpath(tmpdir());
    const fixture = await mkdtemp(join(temp, "ekiden-md-img-"));
    try {
      const root = join(fixture, "project");
      await mkdir(join(root, "docs"), { recursive: true });
      await writeFile(join(fixture, "secret.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
      try {
        await symlink(join(fixture, "secret.png"), join(root, "docs", "link.png"));
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "EPERM" || code === "EACCES" || code === "ENOSYS") return;
        throw error;
      }
      const previewed: string[] = [];
      const preview = vi.fn((path: string, targetRoot?: string) => {
        previewed.push(path);
        return previewFile(targetRoot!, path);
      });
      const fallbacks: string[] = [];
      const loaded: string[] = [];
      await loadDocumentImages({
        images: [
          { src: "link.png", alt: "链接" },
          { src: "../../secret.png", alt: "越界" },
          { src: "missing.png", alt: "缺失" },
        ],
        documentPath: "docs/README.md",
        root,
        preview,
        isCurrent: () => true,
        onImage: (_index, image) => loaded.push(image.src),
        onFallback: (_index, reason) => fallbacks.push(reason),
      });
      expect(previewed).toEqual(["docs/link.png", "docs/missing.png"]);
      expect(loaded).toEqual([]);
      expect(fallbacks).toHaveLength(3);
      expect(fallbacks.join("\n")).not.toContain("data:image");
      expect(fallbacks.join("\n")).not.toContain("secret.png");
      expect(fallbacks[1]).toContain("超出项目范围");
    } finally {
      if (dirname(fixture) === temp && basename(fixture).startsWith("ekiden-md-img-"))
        await rm(fixture, { recursive: true, force: true });
    }
  });

  it("bounds previewFile with the remaining budget before reading image content", async () => {
    const temp = await realpath(tmpdir());
    const fixture = await mkdtemp(join(temp, "ekiden-md-limit-"));
    try {
      const root = join(fixture, "project");
      await mkdir(root);
      const bytes = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        Buffer.alloc(24, 7),
      ]);
      await writeFile(join(root, "shot.png"), bytes);
      await writeFile(join(root, "fake.png"), "not an image");
      await expect(previewFile(root, "shot.png", 16)).resolves.toEqual({
        kind: "unavailable",
        reason: "图片超出当前可用大小上限。",
        bytesRead: 0,
      });
      await expect(previewFile(root, "shot.png", 32)).resolves.toMatchObject({
        kind: "image",
        bytes: 32,
        bytesRead: 32,
      });
      await expect(previewFile(root, "shot.png", -1)).rejects.toThrow(/上限/);
      const tooLarge = previewFile(root, "shot.png", DOCUMENT_IMAGE_BYTES_LIMIT + 1);
      await expect(tooLarge).rejects.toThrow(/上限/);
      await expect(previewFile(root, "fake.png")).resolves.toEqual({
        kind: "unavailable",
        reason: "此文件不是有效的图片。",
        bytesRead: 12,
      });
      await expect(previewFile(root, "fake.png", 64)).resolves.toEqual({
        kind: "unavailable",
        reason: "此文件不是有效的图片。",
        bytesRead: 12,
      });
    } finally {
      if (dirname(fixture) === temp && basename(fixture).startsWith("ekiden-md-limit-"))
        await rm(fixture, { recursive: true, force: true });
    }
  });

  it("enforces the per-document image count at and beyond the limit", async () => {
    const images = Array.from({ length: DOCUMENT_IMAGE_LIMIT + 1 }, (_, index) => ({
      src: `shot-${index}.png`,
      alt: `图${index}`,
    }));
    const preview = vi.fn(async () => imagePreview());
    const loaded: number[] = [];
    const fallbacks: Array<{ index: number; reason: string }> = [];
    await loadDocumentImages({
      images,
      documentPath: "docs/README.md",
      root: "D:/proj",
      preview,
      isCurrent: () => true,
      onImage: (index) => loaded.push(index),
      onFallback: (index, reason) => fallbacks.push({ index, reason }),
    });
    expect(preview).toHaveBeenCalledTimes(DOCUMENT_IMAGE_LIMIT);
    expect(loaded).toEqual(Array.from({ length: DOCUMENT_IMAGE_LIMIT }, (_, index) => index));
    expect(fallbacks).toEqual([
      { index: DOCUMENT_IMAGE_LIMIT, reason: expect.stringContaining("最多显示") },
    ]);
  });

  it("allows the cumulative byte limit exactly and rejects the image that exceeds it", async () => {
    const preview = vi.fn(async (path: string) =>
      path === "docs/full.png"
        ? imagePreview("data:image/png;base64,QUFB", DOCUMENT_IMAGE_BYTES_LIMIT)
        : imagePreview("data:image/png;base64,Qg==", 1),
    );
    const loaded: string[] = [];
    const fallbacks: Array<{ index: number; reason: string }> = [];
    await loadDocumentImages({
      images: [
        { src: "full.png", alt: "满额" },
        { src: "one-more.png", alt: "超出" },
      ],
      documentPath: "docs/README.md",
      root: "D:/proj",
      preview,
      isCurrent: () => true,
      onImage: (_index, image) => loaded.push(image.path),
      onFallback: (index, reason) => fallbacks.push({ index, reason }),
    });
    expect(loaded).toEqual(["docs/full.png"]);
    expect(fallbacks).toEqual([{ index: 1, reason: expect.stringContaining("累计") }]);
  });

  it("reads repeated references once and reuses the cached image without extra budget", async () => {
    const preview = vi.fn(async (_path: string, _root?: string, _maxBytes?: number) =>
      imagePreview("data:image/png;base64,AAAA", 1024 * 1024),
    );
    const loaded: number[] = [];
    const fallbacks: Array<{ index: number; reason: string }> = [];
    await loadDocumentImages({
      images: Array.from({ length: 20 }, () => ({ src: "same.png", alt: "同图" })),
      documentPath: "docs/README.md",
      root: "D:/proj",
      preview,
      isCurrent: () => true,
      onImage: (index) => loaded.push(index),
      onFallback: (index, reason) => fallbacks.push({ index, reason }),
    });
    expect(preview).toHaveBeenCalledTimes(1);
    expect(preview.mock.calls[0]?.[2]).toBe(DOCUMENT_IMAGE_BYTES_LIMIT);
    expect(loaded).toHaveLength(20);
    expect(fallbacks).toEqual([]);
  });

  it("passes the remaining budget to preview before reading each distinct image", async () => {
    const preview = vi.fn(
      async (path: string, _root?: string, maxBytes?: number): Promise<FilePreview> => {
        if (path === "docs/c.png")
          return maxBytes! < 2
            ? {
                kind: "unavailable",
                reason: "图片超出当前可用大小上限。",
                bytesRead: 0,
              }
            : imagePreview("data:image/png;base64,AAAA", 2);
        return imagePreview(
          "data:image/png;base64,AAAA",
          path === "docs/a.png" ? DOCUMENT_IMAGE_BYTES_LIMIT - 2 : 1,
        );
      },
    );
    const loaded: string[] = [];
    const fallbacks: Array<{ index: number; reason: string }> = [];
    await loadDocumentImages({
      images: [
        { src: "a.png", alt: "甲" },
        { src: "b.png", alt: "乙" },
        { src: "c.png", alt: "丙" },
      ],
      documentPath: "docs/README.md",
      root: "D:/proj",
      preview,
      isCurrent: () => true,
      onImage: (_index, image) => loaded.push(image.path),
      onFallback: (index, reason) => fallbacks.push({ index, reason }),
    });
    expect(preview.mock.calls.map((call) => [call[0], call[1], call[2]])).toEqual([
      ["docs/a.png", "D:/proj", DOCUMENT_IMAGE_BYTES_LIMIT],
      ["docs/b.png", "D:/proj", 2],
      ["docs/c.png", "D:/proj", 1],
    ]);
    expect(loaded).toEqual(["docs/a.png", "docs/b.png"]);
    expect(fallbacks).toEqual([{ index: 2, reason: expect.stringContaining("上限") }]);
  });

  it("times out a stalled preview, holds its budget and continues with later images", async () => {
    vi.useFakeTimers();
    try {
      const stalled = Promise.withResolvers<FilePreview>();
      const preview = vi.fn((path: string, _root?: string, _maxBytes?: number) =>
        path === "docs/stalled.png" ? stalled.promise : Promise.resolve(imagePreview()),
      );
      const loaded: number[] = [];
      const fallbacks: Array<{ index: number; reason: string }> = [];
      const loading = loadDocumentImages({
        images: [
          { src: "stalled.png", alt: "慢图" },
          { src: "next.png", alt: "后图" },
        ],
        documentPath: "docs/README.md",
        root: "D:/proj",
        preview,
        isCurrent: () => true,
        timeoutMs: 100,
        onImage: (index) => loaded.push(index),
        onFallback: (index, reason) => fallbacks.push({ index, reason }),
      });
      await vi.advanceTimersByTimeAsync(100);
      await loading;
      expect(preview.mock.calls.map((call) => call[0])).toEqual([
        "docs/stalled.png",
        "docs/next.png",
      ]);
      expect(preview.mock.calls[1]?.[2]).toBe(0);
      expect(loaded).toEqual([]);
      expect(fallbacks).toEqual([
        { index: 0, reason: "图片加载超时。" },
        { index: 1, reason: expect.stringContaining("上限") },
      ]);
      stalled.resolve(imagePreview());
      await Promise.resolve();
      expect(loaded).toEqual([]);
      expect(fallbacks).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("charges a timed-out read when it returns late within the budget", async () => {
    vi.useFakeTimers();
    try {
      const MiB = 1024 * 1024;
      const stalled = Promise.withResolvers<FilePreview>();
      const middle = Promise.withResolvers<FilePreview>();
      const bounds: Array<number | undefined> = [];
      const loaded: number[] = [];
      const fallbacks: Array<{ index: number; reason: string }> = [];
      let actualRead = 0;
      const preview = vi.fn((path: string, _root?: string, maxBytes?: number) => {
        bounds.push(maxBytes);
        if (path === "docs/slow.png")
          return stalled.promise.then((value) => {
            actualRead += 5 * MiB;
            return value;
          });
        if (path === "docs/mid.png") return middle.promise;
        if (path === "docs/tail.png" && (maxBytes ?? 0) >= 3 * MiB) {
          actualRead += 3 * MiB;
          return Promise.resolve(imagePreview("data:image/png;base64,AAAA", 3 * MiB));
        }
        return Promise.resolve({
          kind: "unavailable" as const,
          reason: "图片超出当前可用大小上限。",
          bytesRead: 0,
        });
      });
      const loading = loadDocumentImages({
        images: [
          { src: "slow.png", alt: "慢图" },
          { src: "mid.png", alt: "等待" },
          { src: "tail.png", alt: "尾图" },
          { src: "extra.png", alt: "额外" },
        ],
        documentPath: "docs/README.md",
        root: "D:/proj",
        preview,
        isCurrent: () => true,
        timeoutMs: 100,
        onImage: (index) => loaded.push(index),
        onFallback: (index, reason) => fallbacks.push({ index, reason }),
      });
      await vi.advanceTimersByTimeAsync(100);
      expect(bounds).toEqual([DOCUMENT_IMAGE_BYTES_LIMIT, 0]);
      stalled.resolve(imagePreview("data:image/png;base64,AAAA", 5 * MiB));
      await flush();
      middle.resolve({
        kind: "unavailable",
        reason: "图片超出当前可用大小上限。",
        bytesRead: 0,
      });
      await loading;
      expect(bounds).toEqual([DOCUMENT_IMAGE_BYTES_LIMIT, 0, 3 * MiB, 0]);
      expect(actualRead).toBe(DOCUMENT_IMAGE_BYTES_LIMIT);
      expect(loaded).toEqual([2]);
      expect(fallbacks.map((fallback) => fallback.index)).toEqual([0, 1, 3]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts an invalid image header read before allowing a full-budget image", async () => {
    const temp = await realpath(tmpdir());
    const fixture = await mkdtemp(join(temp, "ekiden-md-header-"));
    try {
      const root = join(fixture, "project");
      await mkdir(root);
      await writeFile(join(root, "fake.png"), "not an image");
      const full = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        Buffer.alloc(DOCUMENT_IMAGE_BYTES_LIMIT - 8, 1),
      ]);
      await writeFile(join(root, "full.png"), full);
      const bounds: Array<number | undefined> = [];
      const preview = vi.fn((path: string, targetRoot?: string, maxBytes?: number) => {
        bounds.push(maxBytes);
        return previewFile(targetRoot!, path, maxBytes);
      });
      const loaded: number[] = [];
      const fallbacks: Array<{ index: number; reason: string }> = [];
      await loadDocumentImages({
        images: [
          { src: "fake.png", alt: "无效" },
          { src: "full.png", alt: "满额" },
        ],
        documentPath: "README.md",
        root,
        preview,
        isCurrent: () => true,
        onImage: (index) => loaded.push(index),
        onFallback: (index, reason) => fallbacks.push({ index, reason }),
      });
      expect(bounds).toEqual([DOCUMENT_IMAGE_BYTES_LIMIT, DOCUMENT_IMAGE_BYTES_LIMIT - 12]);
      expect(loaded).toEqual([]);
      expect(fallbacks).toEqual([
        { index: 0, reason: "此文件不是有效的图片。" },
        { index: 1, reason: "图片超出当前可用大小上限。" },
      ]);
    } finally {
      if (dirname(fixture) === temp && basename(fixture).startsWith("ekiden-md-header-"))
        await rm(fixture, { recursive: true, force: true });
    }
  });

  it("charges a failed read conservatively and keeps zero-read failures free", async () => {
    const bounds: Array<number | undefined> = [];
    let actualRead = 0;
    const fallbacks: Array<{ index: number; reason: string }> = [];
    const loaded: number[] = [];
    const preview = vi.fn(async (path: string, _root?: string, maxBytes?: number) => {
      bounds.push(maxBytes);
      if (path === "docs/changing.png") {
        actualRead += maxBytes ?? 0;
        throw new Error("文件正在变更，请重新读取。");
      }
      if (path === "docs/missing.png") {
        const error = new Error("图片不存在或无法读取。") as NodeJS.ErrnoException;
        error.code = "EACCES";
        throw error;
      }
      if (path === "docs/good.png") {
        if ((maxBytes ?? 0) < 4)
          return {
            kind: "unavailable" as const,
            reason: "图片超出当前可用大小上限。",
          };
        actualRead += 4;
        return imagePreview("data:image/png;base64,AAAA", 4);
      }
      return {
        kind: "unavailable" as const,
        reason: "图片超出当前可用大小上限。",
      };
    });
    await loadDocumentImages({
      images: [
        { src: "changing.png", alt: "变更" },
        { src: "missing.png", alt: "拒绝" },
        { src: "good.png", alt: "好图" },
      ],
      documentPath: "docs/README.md",
      root: "D:/proj",
      preview,
      isCurrent: () => true,
      onImage: (index) => loaded.push(index),
      onFallback: (index, reason) => fallbacks.push({ index, reason }),
    });
    expect(bounds).toEqual([DOCUMENT_IMAGE_BYTES_LIMIT, 0, 0]);
    expect(actualRead).toBeLessThanOrEqual(DOCUMENT_IMAGE_BYTES_LIMIT);
    expect(loaded).toEqual([]);
    expect(fallbacks.map((fallback) => fallback.index)).toEqual([0, 1, 2]);
    expect(fallbacks[0]?.reason).toContain("变更");

    bounds.length = 0;
    const zeroReadFallbacks: string[] = [];
    const zeroReadPreview = vi.fn(async (path: string, _root?: string, _maxBytes?: number) => {
      if (path === "docs/missing.png") throw readError("ENOENT: no such file", 0, "ENOENT");
      if (path === "docs/denied.png") throw readError("EACCES: permission denied", 0, "EACCES");
      return imagePreview("data:image/png;base64,QUJD", 3);
    });
    await loadDocumentImages({
      images: [
        { src: "missing.png", alt: "缺失" },
        { src: "denied.png", alt: "拒绝" },
        { src: "ok.png", alt: "好图" },
      ],
      documentPath: "docs/README.md",
      root: "D:/proj",
      preview: zeroReadPreview,
      isCurrent: () => true,
      onImage: () => {},
      onFallback: (_index, reason) => zeroReadFallbacks.push(reason),
    });
    expect(zeroReadPreview.mock.calls.map((call) => call[0])).toEqual([
      "docs/missing.png",
      "docs/denied.png",
      "docs/ok.png",
    ]);
    expect(zeroReadPreview.mock.calls[2]?.[2]).toBe(DOCUMENT_IMAGE_BYTES_LIMIT);
    expect(zeroReadFallbacks).toEqual(["图片不存在或无法读取。", "没有读取该图片的权限。"]);

    bounds.length = 0;
    const conservativeFallbacks: string[] = [];
    const conservativePreview = vi.fn(async (path: string, _root?: string, maxBytes?: number) => {
      bounds.push(maxBytes);
      if (path === "docs/unknown.png") {
        const error = new Error("EACCES: permission denied") as NodeJS.ErrnoException;
        error.code = "EACCES";
        throw error;
      }
      return {
        kind: "unavailable" as const,
        reason: "图片超出当前可用大小上限。",
        bytesRead: 0,
      };
    });
    await loadDocumentImages({
      images: [
        { src: "unknown.png", alt: "未知消耗" },
        { src: "blocked.png", alt: "被预留阻止" },
      ],
      documentPath: "docs/README.md",
      root: "D:/proj",
      preview: conservativePreview,
      isCurrent: () => true,
      onImage: () => {},
      onFallback: (index, reason) => conservativeFallbacks.push(index + ":" + reason),
    });
    expect(bounds).toEqual([DOCUMENT_IMAGE_BYTES_LIMIT, 0]);
    expect(conservativeFallbacks).toEqual([
      "0:没有读取该图片的权限。",
      "1:图片超出当前可用大小上限。",
    ]);
  });

  it("caches failed paths within a render and across resumed reads", async () => {
    const readState = new DocumentImageReadState();
    const preview = vi.fn(async () => {
      throw readError("ENOENT: no such file", 0, "ENOENT");
    });
    const fallbacks: Array<{ index: number; reason: string }> = [];
    const images = [{ src: "missing.png", alt: "缺失" }];
    await loadDocumentImages({
      images: [images[0]!, images[0]!],
      documentPath: "docs/README.md",
      root: "D:/proj",
      preview,
      readState,
      isCurrent: () => true,
      onImage: () => {},
      onFallback: (index, reason) => fallbacks.push({ index, reason }),
    });
    expect(preview).toHaveBeenCalledTimes(1);
    expect(fallbacks).toEqual([
      { index: 0, reason: "图片不存在或无法读取。" },
      { index: 1, reason: "图片不存在或无法读取。" },
    ]);
    fallbacks.length = 0;
    await loadDocumentImages({
      images,
      documentPath: "docs/README.md",
      root: "D:/proj",
      preview,
      readState,
      isCurrent: () => true,
      onImage: () => {},
      onFallback: (index, reason) => fallbacks.push({ index, reason }),
    });
    expect(preview).toHaveBeenCalledTimes(1);
    expect(fallbacks).toEqual([{ index: 0, reason: "图片不存在或无法读取。" }]);
  });

  it("reports a second-read failure after the header without refunding the read bytes", async () => {
    const temp = await realpath(tmpdir());
    const fixture = await mkdtemp(join(temp, "ekiden-md-partial-"));
    const root = join(fixture, "project");
    const partialPath = join(root, "partial.png");
    let closed = 0;
    try {
      await mkdir(root);
      const header = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
      await writeFile(partialPath, Buffer.concat([header, Buffer.alloc(52, 5)]));
      const good = Buffer.concat([header, Buffer.alloc(20, 7)]);
      await writeFile(join(root, "good.png"), good);
      const info = await lstat(partialPath);
      fsHooks.open = (path) => {
        if (String(path) !== partialPath) return undefined;
        let reads = 0;
        const handle = {
          async stat() {
            return {
              isFile: () => true,
              ino: info.ino,
              dev: info.dev,
              size: info.size,
              mtimeMs: info.mtimeMs,
              mode: info.mode,
            };
          },
          async read(buffer: Buffer, offset: number, length: number, position: number) {
            reads++;
            if (reads > 1) {
              throw Object.assign(new Error("EACCES: permission denied"), {
                code: "EACCES",
              });
            }
            const count = Math.min(length, header.length - position);
            header.copy(buffer, offset, position, position + count);
            return { bytesRead: count, buffer };
          },
          async close() {
            closed++;
          },
        };
        return Promise.resolve(handle as unknown as FileHandle);
      };
      const failed = previewFile(root, "partial.png", DOCUMENT_IMAGE_BYTES_LIMIT);
      await expect(failed).rejects.toBeInstanceOf(PreviewReadError);
      await expect(failed).rejects.toMatchObject({
        bytesRead: header.length,
        code: "EACCES",
      });
      expect(closed).toBe(1);

      const bounds: Array<number | undefined> = [];
      const loaded: number[] = [];
      const fallbacks: Array<{ index: number; reason: string }> = [];
      await loadDocumentImages({
        images: [
          { src: "partial.png", alt: "中途失败" },
          { src: "good.png", alt: "好图" },
        ],
        documentPath: "README.md",
        root,
        preview: vi.fn((path: string, targetRoot?: string, maxBytes?: number) => {
          bounds.push(maxBytes);
          return previewFile(targetRoot!, path, maxBytes);
        }),
        isCurrent: () => true,
        onImage: (index) => loaded.push(index),
        onFallback: (index, reason) => fallbacks.push({ index, reason }),
      });
      expect(bounds).toEqual([
        DOCUMENT_IMAGE_BYTES_LIMIT,
        DOCUMENT_IMAGE_BYTES_LIMIT - header.length,
      ]);
      expect(loaded).toEqual([1]);
      expect(fallbacks).toEqual([{ index: 0, reason: "没有读取该图片的权限。" }]);
      expect(closed).toBeGreaterThanOrEqual(2);
    } finally {
      fsHooks.open = undefined;
      if (dirname(fixture) === temp && basename(fixture).startsWith("ekiden-md-partial-"))
        await rm(fixture, { recursive: true, force: true });
    }
  });

  it("stops project image reads at the deadline, closes once and keeps late results inert", async () => {
    const temp = await realpath(tmpdir());
    const fixture = await mkdtemp(join(temp, "ekiden-md-timeout-"));
    const root = join(fixture, "project");
    const imagePath = join(root, "slow.png");
    try {
      await mkdir(root);
      const header = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
      await writeFile(imagePath, Buffer.concat([header, Buffer.alloc(64, 5)]));
      const info = await lstat(imagePath);
      const fileStat = () => ({
        isFile: () => true,
        ino: info.ino,
        dev: info.dev,
        size: info.size,
        mtimeMs: info.mtimeMs,
        mode: info.mode,
      });
      vi.useFakeTimers();
      try {
        for (const lateFailure of [false, true]) {
          let reads = 0;
          let closed = 0;
          const started = Promise.withResolvers<void>();
          const pending = Promise.withResolvers<{ bytesRead: number; buffer: Buffer }>();
          fsHooks.open = (path) => {
            if (String(path) !== imagePath) return undefined;
            return Promise.resolve({
              async stat() {
                return fileStat();
              },
              read(buffer: Buffer, offset: number, length: number, position: number) {
                reads++;
                if (reads === 1) {
                  const count = Math.min(length, header.length - position);
                  header.copy(buffer, offset, position, position + count);
                  return Promise.resolve({ bytesRead: count, buffer });
                }
                if (reads === 2) {
                  started.resolve();
                  return pending.promise;
                }
                throw new Error("超时后仍在读取。");
              },
              async close() {
                closed++;
              },
            } as unknown as FileHandle);
          };
          const failed = previewFile(root, "slow.png", DOCUMENT_IMAGE_BYTES_LIMIT);
          const rejection = failed.then(
            () => {
              throw new Error("预期读取超时。");
            },
            (error: unknown) => error,
          );
          await started.promise;
          await vi.advanceTimersByTimeAsync(DOCUMENT_IMAGE_TIMEOUT_MS);
          await expect(rejection).resolves.toMatchObject({
            name: "PreviewReadError",
            message: "图片读取超时。",
            bytesRead: DOCUMENT_IMAGE_BYTES_LIMIT,
          });
          expect(reads).toBe(2);
          expect(closed).toBe(1);
          if (lateFailure) pending.reject(new Error("迟到失败"));
          else pending.resolve({ bytesRead: 8, buffer: Buffer.alloc(0) });
          await flush();
          expect(reads).toBe(2);
          expect(closed).toBe(1);
        }

        {
          let reads = 0;
          let closed = 0;
          let copied = 0;
          const copiedHeader = Promise.withResolvers<void>();
          const firstRead = Promise.withResolvers<void>();
          fsHooks.open = (path) => {
            if (String(path) !== imagePath) return undefined;
            return Promise.resolve({
              async stat() {
                return fileStat();
              },
              read(buffer: Buffer, offset: number, length: number, position: number) {
                reads++;
                if (reads > 1) throw new Error("超时后仍在读取。");
                const count = Math.min(length, header.length - position);
                header.copy(buffer, offset, position, position + count);
                copied += count;
                copiedHeader.resolve();
                return firstRead.promise.then(() => ({ bytesRead: count, buffer }));
              },
              async close() {
                closed++;
              },
            } as unknown as FileHandle);
          };
          const failed = previewFile(root, "slow.png", DOCUMENT_IMAGE_BYTES_LIMIT);
          const rejection = failed.then(
            () => {
              throw new Error("预期读取超时。");
            },
            (error: unknown) => error,
          );
          await copiedHeader.promise;
          expect(copied).toBe(header.length);
          vi.setSystemTime(Date.now() + DOCUMENT_IMAGE_TIMEOUT_MS);
          expect(reads).toBe(1);
          expect(closed).toBe(0);
          firstRead.resolve();
          await expect(rejection).resolves.toMatchObject({
            name: "PreviewReadError",
            message: "图片读取超时。",
            bytesRead: header.length,
          });
          expect(reads).toBe(1);
          expect(copied).toBe(header.length);
          expect(closed).toBe(1);
          await flush();
          expect(reads).toBe(1);
          expect(copied).toBe(header.length);
          expect(closed).toBe(1);
        }

        let closed = 0;
        let reads = 0;
        const openStarted = Promise.withResolvers<void>();
        const opened = Promise.withResolvers<FileHandle>();
        fsHooks.open = (path) => {
          if (String(path) !== imagePath) return undefined;
          openStarted.resolve();
          return opened.promise;
        };
        const failedOpen = previewFile(root, "slow.png", DOCUMENT_IMAGE_BYTES_LIMIT);
        const openRejection = failedOpen.catch((error: unknown) => error);
        await openStarted.promise;
        await vi.advanceTimersByTimeAsync(DOCUMENT_IMAGE_TIMEOUT_MS);
        await expect(openRejection).resolves.toMatchObject({
          name: "PreviewReadError",
          bytesRead: 0,
        });
        expect(closed).toBe(0);
        opened.resolve({
          async stat() {
            return fileStat();
          },
          read() {
            reads++;
            throw new Error("超时后仍在读取。");
          },
          async close() {
            closed++;
          },
        } as unknown as FileHandle);
        await flush();
        expect(reads).toBe(0);
        expect(closed).toBe(1);
      } finally {
        vi.useRealTimers();
      }
    } finally {
      fsHooks.open = undefined;
      if (dirname(fixture) === temp && basename(fixture).startsWith("ekiden-md-timeout-"))
        await rm(fixture, { recursive: true, force: true });
    }
  });

  it("bounds the final close wait by the same deadline and keeps actual byte accounting", async () => {
    const temp = await realpath(tmpdir());
    const fixture = await mkdtemp(join(temp, "ekiden-md-close-"));
    const root = join(fixture, "project");
    const imagePath = join(root, "close.png");
    try {
      await mkdir(root);
      const header = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
      const bytes = Buffer.concat([header, Buffer.alloc(52, 5)]);
      await writeFile(imagePath, bytes);
      const good = Buffer.concat([header, Buffer.alloc(20, 7)]);
      await writeFile(join(root, "good.png"), good);
      const info = await lstat(imagePath);
      const fileStat = () => ({
        isFile: () => true,
        ino: info.ino,
        dev: info.dev,
        size: info.size,
        mtimeMs: info.mtimeMs,
        mode: info.mode,
      });
      vi.useFakeTimers();
      try {
        for (const lateFailure of [false, true]) {
          let reads = 0;
          let closed = 0;
          const closeStarted = Promise.withResolvers<void>();
          const closeGate = Promise.withResolvers<void>();
          fsHooks.open = (path) => {
            if (String(path) !== imagePath) return undefined;
            return Promise.resolve({
              async stat() {
                return fileStat();
              },
              read(buffer: Buffer, offset: number, length: number, position: number) {
                reads++;
                const count = Math.min(length, bytes.length - position);
                bytes.copy(buffer, offset, position, position + count);
                return Promise.resolve({ bytesRead: count, buffer });
              },
              async close() {
                closed++;
                closeStarted.resolve();
                await closeGate.promise;
              },
            } as unknown as FileHandle);
          };
          const failed = previewFile(root, "close.png", DOCUMENT_IMAGE_BYTES_LIMIT);
          const rejection = failed.then(
            () => {
              throw new Error("预期读取超时。");
            },
            (error: unknown) => error,
          );
          await closeStarted.promise;
          expect(reads).toBe(2);
          expect(closed).toBe(1);
          let settled = false;
          void rejection.then(() => {
            settled = true;
          });
          await vi.advanceTimersByTimeAsync(DOCUMENT_IMAGE_TIMEOUT_MS - 1000);
          await flush();
          expect(settled).toBe(false);
          expect(closed).toBe(1);
          await vi.advanceTimersByTimeAsync(1000);
          await expect(rejection).resolves.toMatchObject({
            name: "PreviewReadError",
            message: "图片读取超时。",
            bytesRead: bytes.length,
          });
          expect(closed).toBe(1);
          if (lateFailure) closeGate.reject(new Error("迟到关闭失败"));
          else closeGate.resolve();
          await flush();
          expect(closed).toBe(1);
        }

        {
          let closed = 0;
          const closeStarted = Promise.withResolvers<void>();
          const closeGate = Promise.withResolvers<void>();
          fsHooks.open = (path) => {
            if (String(path) !== imagePath) return undefined;
            return Promise.resolve({
              async stat() {
                return fileStat();
              },
              read(buffer: Buffer, offset: number, length: number, position: number) {
                const count = Math.min(length, bytes.length - position);
                bytes.copy(buffer, offset, position, position + count);
                return Promise.resolve({ bytesRead: count, buffer });
              },
              async close() {
                closed++;
                closeStarted.resolve();
                await closeGate.promise;
              },
            } as unknown as FileHandle);
          };
          const failed = previewFile(root, "close.png", DOCUMENT_IMAGE_BYTES_LIMIT);
          const rejection = failed.then(
            () => {
              throw new Error("预期读取超时。");
            },
            (error: unknown) => error,
          );
          await closeStarted.promise;
          vi.setSystemTime(Date.now() + DOCUMENT_IMAGE_TIMEOUT_MS);
          closeGate.resolve();
          await expect(rejection).resolves.toMatchObject({
            name: "PreviewReadError",
            message: "图片读取超时。",
            bytesRead: bytes.length,
          });
          expect(closed).toBe(1);
          await flush();
          expect(closed).toBe(1);
        }

        let closed = 0;
        const closeStarted = Promise.withResolvers<void>();
        const closeGate = Promise.withResolvers<void>();
        fsHooks.open = (path) => {
          if (String(path) !== imagePath) return undefined;
          return Promise.resolve({
            async stat() {
              return fileStat();
            },
            read(buffer: Buffer, offset: number, length: number, position: number) {
              const count = Math.min(length, bytes.length - position);
              bytes.copy(buffer, offset, position, position + count);
              return Promise.resolve({ bytesRead: count, buffer });
            },
            async close() {
              closed++;
              closeStarted.resolve();
              await closeGate.promise;
            },
          } as unknown as FileHandle);
        };
        const bounds: Array<number | undefined> = [];
        const loaded: string[] = [];
        const fallbacks: Array<{ index: number; reason: string }> = [];
        const loading = loadDocumentImages({
          images: [
            { src: "close.png", alt: "挂起关闭" },
            { src: "good.png", alt: "后图" },
          ],
          documentPath: "README.md",
          root,
          preview: vi.fn((path: string, targetRoot?: string, maxBytes?: number) => {
            bounds.push(maxBytes);
            return previewFile(targetRoot!, path, maxBytes);
          }),
          isCurrent: () => true,
          timeoutMs: DOCUMENT_IMAGE_TIMEOUT_MS + 1000,
          onImage: (_index, image) => loaded.push(image.path),
          onFallback: (index, reason) => fallbacks.push({ index, reason }),
        });
        await closeStarted.promise;
        await vi.advanceTimersByTimeAsync(DOCUMENT_IMAGE_TIMEOUT_MS);
        await loading;
        expect(bounds).toEqual([
          DOCUMENT_IMAGE_BYTES_LIMIT,
          DOCUMENT_IMAGE_BYTES_LIMIT - bytes.length,
        ]);
        expect(loaded).toEqual(["good.png"]);
        expect(fallbacks).toHaveLength(1);
        expect(fallbacks[0]?.index).toBe(0);
        expect(fallbacks[0]?.reason).toContain("超时");
        expect(closed).toBe(1);
        closeGate.resolve();
        await flush();
        expect(closed).toBe(1);
      } finally {
        vi.useRealTimers();
      }
    } finally {
      fsHooks.open = undefined;
      if (dirname(fixture) === temp && basename(fixture).startsWith("ekiden-md-close-"))
        await rm(fixture, { recursive: true, force: true });
    }
  });

  it("waits for close on ordinary previews and propagates sync and async close failures", async () => {
    const temp = await realpath(tmpdir());
    const fixture = await mkdtemp(join(temp, "ekiden-md-close-text-"));
    const root = join(fixture, "project");
    const notePath = join(root, "note.txt");
    try {
      await mkdir(root);
      const bytes = Buffer.from("hello world\n", "utf8");
      await writeFile(notePath, bytes);
      const info = await lstat(notePath);
      const fileStat = () => ({
        isFile: () => true,
        ino: info.ino,
        dev: info.dev,
        size: info.size,
        mtimeMs: info.mtimeMs,
        mode: info.mode,
      });
      let closed = 0;
      const installHandle = (close: () => Promise<void>) => {
        fsHooks.open = (path) => {
          if (String(path) !== notePath) return undefined;
          return Promise.resolve({
            async stat() {
              return fileStat();
            },
            async read(buffer: Buffer, offset: number, length: number, position: number) {
              const count = Math.max(0, Math.min(length, bytes.length - position));
              bytes.copy(buffer, offset, position, position + count);
              return { bytesRead: count, buffer };
            },
            close,
          } as unknown as FileHandle);
        };
      };

      const closeStarted = Promise.withResolvers<void>();
      const closeGate = Promise.withResolvers<void>();
      installHandle(async () => {
        closed++;
        closeStarted.resolve();
        await closeGate.promise;
      });
      let settled = false;
      const pendingPreview = previewFile(root, "note.txt").then((value) => {
        settled = true;
        return value;
      });
      await Promise.race([
        closeStarted.promise,
        pendingPreview.then(() => {
          throw new Error("预期预览等待关闭。");
        }),
      ]);
      expect(settled).toBe(false);
      expect(closed).toBe(1);
      closeGate.resolve();
      await expect(pendingPreview).resolves.toMatchObject({
        kind: "text",
        text: "hello world\n",
      });
      expect(settled).toBe(true);
      expect(closed).toBe(1);

      for (const mode of ["sync", "async"] as const) {
        closed = 0;
        installHandle(
          mode === "sync"
            ? () => {
                closed++;
                throw new Error("关闭失败");
              }
            : async () => {
                closed++;
                throw new Error("关闭失败");
              },
        );
        const failed = previewFile(root, "note.txt");
        await expect(failed).rejects.toBeInstanceOf(PreviewReadError);
        await expect(failed).rejects.toMatchObject({
          message: "关闭失败",
          bytesRead: bytes.length,
        });
        expect(closed).toBe(1);
      }
    } finally {
      fsHooks.open = undefined;
      if (dirname(fixture) === temp && basename(fixture).startsWith("ekiden-md-close-text-"))
        await rm(fixture, { recursive: true, force: true });
    }
  });

  it("propagates close failures before saving and leaves the original file untouched", async () => {
    const temp = await realpath(tmpdir());
    const fixture = await mkdtemp(join(temp, "ekiden-md-close-save-"));
    const root = join(fixture, "project");
    const filePath = join(root, "save.md");
    try {
      await mkdir(root);
      const original = Buffer.from("# 原稿\n", "utf8");
      await writeFile(filePath, original);
      const info = await lstat(filePath);
      const revision = createHash("sha256").update(original).digest("hex");
      const fileStat = () => ({
        isFile: () => true,
        ino: info.ino,
        dev: info.dev,
        size: info.size,
        mtimeMs: info.mtimeMs,
        mode: info.mode,
      });
      let opens = 0;
      let closed = 0;
      const install = (mode: "sync" | "async", failOnRead: number) => {
        opens = 0;
        closed = 0;
        fsHooks.open = (path) => {
          if (String(path) !== filePath) return undefined;
          opens++;
          const fail = opens === failOnRead;
          return Promise.resolve({
            async stat() {
              return fileStat();
            },
            async read(buffer: Buffer, offset: number, length: number, position: number) {
              const count = Math.max(0, Math.min(length, original.length - position));
              original.copy(buffer, offset, position, position + count);
              return { bytesRead: count, buffer };
            },
            close:
              mode === "sync"
                ? () => {
                    closed++;
                    if (fail) throw new Error("保存前关闭失败");
                    return Promise.resolve();
                  }
                : async () => {
                    closed++;
                    if (fail) throw new Error("保存前关闭失败");
                  },
          } as unknown as FileHandle);
        };
      };
      const save = () =>
        saveProjectText(root, {
          root,
          path: "save.md",
          revision,
          text: "# 修改后\n",
        });

      for (const mode of ["sync", "async"] as const) {
        install(mode, 1);
        const failed = save();
        await expect(failed).rejects.toBeInstanceOf(PreviewReadError);
        await expect(failed).rejects.toMatchObject({
          message: "保存前关闭失败",
          bytesRead: original.length,
        });
        expect(opens).toBe(1);
        expect(closed).toBe(1);
        expect(await readFile(filePath)).toEqual(original);
      }

      install("async", 2);
      await expect(save()).rejects.toMatchObject({
        message: "保存前关闭失败",
        bytesRead: original.length,
      });
      expect(opens).toBe(2);
      expect(closed).toBe(2);
      expect(await readFile(filePath)).toEqual(original);
    } finally {
      fsHooks.open = undefined;
      if (dirname(fixture) === temp && basename(fixture).startsWith("ekiden-md-close-save-"))
        await rm(fixture, { recursive: true, force: true });
    }
  });

  it("charges actual bytes read when an image close fails and keeps the remaining budget", async () => {
    const temp = await realpath(tmpdir());
    const fixture = await mkdtemp(join(temp, "ekiden-md-close-budget-"));
    const root = join(fixture, "project");
    const fakePath = join(root, "fake.png");
    try {
      await mkdir(root);
      const fake = Buffer.from("not an image", "utf8");
      await writeFile(fakePath, fake);
      const header = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const good = Buffer.concat([header, Buffer.alloc(20, 7)]);
      await writeFile(join(root, "good.png"), good);
      const info = await lstat(fakePath);
      const fileStat = () => ({
        isFile: () => true,
        ino: info.ino,
        dev: info.dev,
        size: info.size,
        mtimeMs: info.mtimeMs,
        mode: info.mode,
      });

      for (const mode of ["sync", "async"] as const) {
        let closed = 0;
        fsHooks.open = (path) => {
          if (String(path) !== fakePath) return undefined;
          return Promise.resolve({
            async stat() {
              return fileStat();
            },
            async read(buffer: Buffer, offset: number, length: number, position: number) {
              const count = Math.max(0, Math.min(length, fake.length - position));
              fake.copy(buffer, offset, position, position + count);
              return { bytesRead: count, buffer };
            },
            close:
              mode === "sync"
                ? () => {
                    closed++;
                    throw new Error("图片关闭失败");
                  }
                : async () => {
                    closed++;
                    throw new Error("图片关闭失败");
                  },
          } as unknown as FileHandle);
        };
        const bounds: Array<number | undefined> = [];
        const loaded: number[] = [];
        const fallbacks: Array<{ index: number; reason: string }> = [];
        await loadDocumentImages({
          images: [
            { src: "fake.png", alt: "无效" },
            { src: "good.png", alt: "好图" },
          ],
          documentPath: "README.md",
          root,
          preview: vi.fn((path: string, targetRoot?: string, maxBytes?: number) => {
            bounds.push(maxBytes);
            return previewFile(targetRoot!, path, maxBytes);
          }),
          isCurrent: () => true,
          onImage: (index) => loaded.push(index),
          onFallback: (index, reason) => fallbacks.push({ index, reason }),
        });
        expect(bounds).toEqual([
          DOCUMENT_IMAGE_BYTES_LIMIT,
          DOCUMENT_IMAGE_BYTES_LIMIT - fake.length,
        ]);
        expect(closed).toBe(1);
        expect(loaded).toEqual([1]);
        expect(fallbacks).toEqual([{ index: 0, reason: "图片关闭失败" }]);
      }
    } finally {
      fsHooks.open = undefined;
      if (dirname(fixture) === temp && basename(fixture).startsWith("ekiden-md-close-budget-"))
        await rm(fixture, { recursive: true, force: true });
    }
  });

  it("reports a pre-read ENAMETOOLONG failure as zero bytes and keeps the full budget", async () => {
    const temp = await realpath(tmpdir());
    const fixture = await mkdtemp(join(temp, "ekiden-md-name-"));
    const root = join(fixture, "project");
    try {
      await mkdir(root);
      const good = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        Buffer.alloc(24, 9),
      ]);
      await writeFile(join(root, "good.png"), good);
      const longName = "a".repeat(300) + ".png";
      const failure = previewFile(root, longName, DOCUMENT_IMAGE_BYTES_LIMIT);
      await expect(failure).rejects.toBeInstanceOf(PreviewReadError);
      await expect(failure).rejects.toMatchObject({ bytesRead: 0 });

      const bounds: Array<number | undefined> = [];
      const loaded: number[] = [];
      const fallbacks: Array<{ index: number; reason: string }> = [];
      await loadDocumentImages({
        images: [
          { src: longName, alt: "过长" },
          { src: "good.png", alt: "好图" },
        ],
        documentPath: "README.md",
        root,
        preview: vi.fn((path: string, targetRoot?: string, maxBytes?: number) => {
          bounds.push(maxBytes);
          return previewFile(targetRoot!, path, maxBytes);
        }),
        isCurrent: () => true,
        onImage: (index) => loaded.push(index),
        onFallback: (index, reason) => fallbacks.push({ index, reason }),
      });
      expect(bounds).toEqual([DOCUMENT_IMAGE_BYTES_LIMIT, DOCUMENT_IMAGE_BYTES_LIMIT]);
      expect(loaded).toEqual([1]);
      expect(fallbacks).toHaveLength(1);
      expect(fallbacks[0]?.index).toBe(0);
    } finally {
      if (dirname(fixture) === temp && basename(fixture).startsWith("ekiden-md-name-"))
        await rm(fixture, { recursive: true, force: true });
    }
  });

  it("accepts a real temporary image exactly at the 8 MiB boundary and rejects one byte less", async () => {
    const temp = await realpath(tmpdir());
    const fixture = await mkdtemp(join(temp, "ekiden-md-exact-"));
    const root = join(fixture, "project");
    try {
      await mkdir(root);
      const bytes = Buffer.alloc(DOCUMENT_IMAGE_BYTES_LIMIT, 6);
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes);
      await writeFile(join(root, "exact.png"), bytes);
      await expect(
        previewFile(root, "exact.png", DOCUMENT_IMAGE_BYTES_LIMIT),
      ).resolves.toMatchObject({
        kind: "image",
        bytes: DOCUMENT_IMAGE_BYTES_LIMIT,
        bytesRead: DOCUMENT_IMAGE_BYTES_LIMIT,
      });
      await expect(previewFile(root, "exact.png", DOCUMENT_IMAGE_BYTES_LIMIT - 1)).resolves.toEqual(
        {
          kind: "unavailable",
          reason: "图片超出当前可用大小上限。",
          bytesRead: 0,
        },
      );
    } finally {
      if (dirname(fixture) === temp && basename(fixture).startsWith("ekiden-md-exact-"))
        await rm(fixture, { recursive: true, force: true });
    }
  }, 10_000);

  it("cancels a pending preview without callbacks when the document view is aborted", async () => {
    const controller = new AbortController();
    const pending = Promise.withResolvers<FilePreview>();
    const preview = vi.fn(() => pending.promise);
    const onImage = vi.fn();
    const onFallback = vi.fn();
    const loading = loadDocumentImages({
      images: [{ src: "slow.png", alt: "慢图" }],
      documentPath: "docs/README.md",
      root: "D:/proj",
      preview,
      isCurrent: () => true,
      signal: controller.signal,
      timeoutMs: 60_000,
      onImage,
      onFallback,
    });
    controller.abort();
    await loading;
    pending.resolve(imagePreview());
    await Promise.resolve();
    expect(preview).toHaveBeenCalledTimes(1);
    expect(onImage).not.toHaveBeenCalled();
    expect(onFallback).not.toHaveBeenCalled();
  });

  it("reports missing, unavailable, non-image and unsafe image data without hiding other content", async () => {
    const preview = vi.fn(async (path: string): Promise<FilePreview> => {
      if (path === "docs/missing.png") throw readError("文件不存在：docs/missing.png", 0, "ENOENT");
      if (path === "docs/large.png")
        return { kind: "unavailable", reason: "图片超过 8 MB。", bytesRead: 0 };
      if (path === "docs/text.png")
        return { kind: "text", text: "not image", truncated: false, bytesRead: 0 };
      if (path === "docs/remote.png")
        return { kind: "image", src: "https://example.invalid/tracker.png", bytes: 0 };
      return imagePreview("data:image/png;base64,R09PRA==", 4);
    });
    const loaded: Array<{ index: number; path: string }> = [];
    const fallbacks: Array<{ index: number; reason: string }> = [];
    await loadDocumentImages({
      images: [
        { src: "missing.png", alt: "缺失" },
        { src: "large.png", alt: "过大" },
        { src: "text.png", alt: "文本" },
        { src: "remote.png", alt: "伪造外网" },
        { src: "good.png", alt: "好图" },
      ],
      documentPath: "docs/README.md",
      root: "D:/proj",
      preview,
      isCurrent: () => true,
      onImage: (index, image) => loaded.push({ index, path: image.path }),
      onFallback: (index, reason) => fallbacks.push({ index, reason }),
    });
    expect(loaded).toEqual([{ index: 4, path: "docs/good.png" }]);
    expect(fallbacks.map((fallback) => fallback.index)).toEqual([0, 1, 2, 3]);
    expect(fallbacks[0]?.reason).toContain("不存在");
    expect(fallbacks[1]?.reason).toContain("8 MB");
    expect(fallbacks[2]?.reason).toContain("不是可显示的图片");
    expect(fallbacks[3]?.reason).toContain("无效");
  });

  it("keeps chat and Agent Markdown strictly inert while document previews use placeholders", () => {
    vi.stubGlobal("document", {
      createElement: (tag: string) => ({
        tagName: tag,
        className: "",
        innerHTML: "",
        textContent: "",
        querySelectorAll: () => [],
      }),
    });
    vi.stubGlobal("window", { ekiden: { copy: async () => undefined } });

    const chat = markdownBody(
      "![远程](https://example.invalid/tracker.png) 和 ![本地](docs/pic.png)",
    ) as unknown as { innerHTML: string };
    expect(chat.innerHTML).not.toContain("<img");
    expect(chat.innerHTML).not.toContain("src=");
    expect(chat.innerHTML).not.toContain("data-document-image");
    expect(chat.innerHTML).not.toContain("example.invalid");
    expect(chat.innerHTML).toContain("远程");
    expect(chat.innerHTML).toContain("本地");

    const documentView = markdownDocumentBody(
      "## 标题\n\n[跳转](#标题)\n\n正文 ![图一](img/a.png) 与 ![图二](../b.png)",
    );
    const documentArticle = documentView.article as unknown as { innerHTML: string };
    expect(documentArticle.innerHTML).toContain('data-document-heading="标题"');
    expect(documentArticle.innerHTML).toContain('data-document-anchor="标题"');
    expect(documentView.images).toEqual([
      { src: "img/a.png", alt: "图一" },
      { src: "../b.png", alt: "图二" },
    ]);
    expect(documentArticle.innerHTML).toContain('data-document-image="0"');
    expect(documentArticle.innerHTML).toContain('data-document-image="1"');
    expect(documentArticle.innerHTML).not.toContain("<img");
  });

  it("renders blocked-protocol document images as inert placeholders without changing chat or code", () => {
    vi.stubGlobal("document", {
      createElement: (tag: string) => ({
        tagName: tag,
        className: "",
        innerHTML: "",
        textContent: "",
        querySelectorAll: () => [],
      }),
    });
    vi.stubGlobal("window", { ekiden: { copy: async () => undefined } });

    const blocked = [
      "![文件](file:///secret.png)",
      "![脚本](javascript:alert(1))",
      "![矢量](data:image/svg+xml;base64,PHN2Zz4=)",
    ].join("\n\n");
    const documentView = markdownDocumentBody(blocked);
    const html = (documentView.article as unknown as { innerHTML: string }).innerHTML;
    expect(documentView.images).toEqual([
      { src: "blocked:unsafe", alt: "文件" },
      { src: "blocked:unsafe", alt: "脚本" },
      { src: "blocked:unsafe", alt: "矢量" },
    ]);
    expect(html.match(/data-document-image="\d+"/g)).toEqual([
      'data-document-image="0"',
      'data-document-image="1"',
      'data-document-image="2"',
    ]);
    expect(html).not.toContain("src=");
    expect(html).not.toContain("file:");
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("data:image/svg+xml");
    expect(html).not.toContain("blocked:unsafe");

    const chat = markdownBody(blocked) as unknown as { innerHTML: string };
    expect(chat.innerHTML).not.toContain("document-image");
    expect(chat.innerHTML).not.toContain("<img");
    expect(chat.innerHTML).not.toContain("src=");
    expect(chat.innerHTML).toContain("![文件](file:///secret.png)");

    const code = markdownDocumentBody("```\n![代码](file:///in-code.png)\n```");
    const codeHtml = (code.article as unknown as { innerHTML: string }).innerHTML;
    expect(code.images).toEqual([]);
    expect(codeHtml).toContain("![代码](file:///in-code.png)");
    expect(codeHtml).not.toContain("data-document-image");
  });

  it("renders blocked-protocol reference images and image heading anchors", () => {
    vi.stubGlobal("document", {
      createElement: (tag: string) => ({
        tagName: tag,
        className: "",
        innerHTML: "",
        textContent: "",
        querySelectorAll: () => [],
      }),
    });
    vi.stubGlobal("window", { ekiden: { copy: async () => undefined } });

    const documentView = markdownDocumentBody(
      [
        "## ![概览](file:///logo.png)",
        "",
        "## 概览",
        "",
        "[跳到重复](#概览-1)",
        "",
        "![引用][ref] 和 ![脚本][js]",
        "",
        "[ref]: file:///secret.png",
        "[js]: javascript:test",
      ].join("\n"),
    );
    const html = (documentView.article as unknown as { innerHTML: string }).innerHTML;
    expect(documentView.images).toEqual([
      { src: "blocked:unsafe", alt: "概览" },
      { src: "blocked:unsafe", alt: "引用" },
      { src: "blocked:unsafe", alt: "脚本" },
    ]);
    expect(html.match(/data-document-heading="[^"]*"/g)).toEqual([
      'data-document-heading="概览"',
      'data-document-heading="概览-1"',
    ]);
    expect(html).toContain('data-document-anchor="概览-1"');
    expect(html.match(/data-document-image="\d+"/g)).toEqual([
      'data-document-image="0"',
      'data-document-image="1"',
      'data-document-image="2"',
    ]);
    expect(html).not.toContain("file:");
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("secret.png");
    expect(html).not.toContain("blocked:unsafe");
  });

  it("renders chat images inertly through the transcript without calling the preview API", () => {
    const { doc } = installFakeDom();
    vi.stubGlobal("HTMLElement", FakeElement);
    vi.stubGlobal("Node", FakeElement);
    const preview = vi.fn(async () => imagePreview());
    const copy = vi.fn(async () => undefined);
    const api = { copy, preview } as unknown as Pick<DesktopApi, "copy">;
    const transcript = mountTranscript(api, () => {});
    transcript.render(
      {
        id: "run-1",
        conversationId: "chat-1",
        conversation: [
          {
            id: "turn-1",
            request: "看图",
            status: "succeeded",
            primary: "codex",
            workers: [],
            activity: [],
            answer:
              "![远程](https://example.invalid/tracker.png) 和 ![本地](docs/pic.png) 和 ![文件](file:///secret.png) 和 ![脚本](javascript:alert(1)) 和 ![矢量](data:image/svg+xml;base64,PHN2Zz4=)",
          },
        ],
        activity: [],
        mode: "agent",
        status: "succeeded",
        phase: "done",
        primary: "codex",
        attempts: [],
        tokenSum: 0,
        verification: "passed",
        locked: false,
        verificationOutput: "",
        review: "",
      } as unknown as RunDetail,
      { agents: [], workspace: undefined } as unknown as DesktopSnapshot,
    );
    const view = doc.elements.get("transcript")!;
    const replies = descendants(view, (element) => element.classList.contains("turn-agent"));
    expect(preview).not.toHaveBeenCalled();
    expect(replies).toHaveLength(1);
    expect(replies[0]?.textContent).toContain("远程");
    expect(replies[0]?.textContent).toContain("本地");
    expect(replies[0]?.textContent).toContain("![文件](file:///secret.png)");
    expect(descendants(view, (element) => element.tagName === "img")).toEqual([]);
    expect(descendants(view, (element) => element.dataset.documentImage !== undefined)).toEqual([]);
    expect(
      descendants(view, (element) => element.classList.contains("document-image-fallback")),
    ).toEqual([]);
  });
});

describe("DesktopController preview error routing", () => {
  it("propagates ordinary and close failures while bounding only image request failures", async () => {
    const temp = await realpath(tmpdir());
    const fixture = await mkdtemp(join(temp, "ekiden-md-controller-"));
    const root = join(fixture, "project");
    const notePath = join(root, "note.txt");
    try {
      await mkdir(root);
      const bytes = Buffer.from("hello\n", "utf8");
      await writeFile(notePath, bytes);
      const controller = new DesktopController(new Store(join(fixture, "state")), {} as Adapters, {
        root,
        cwd: root,
      });
      try {
        const missingMarkdown = controller.preview("docs/missing.md");
        await expect(missingMarkdown).rejects.toBeInstanceOf(PreviewReadError);
        await expect(missingMarkdown).rejects.toThrow(/ENOENT|no such file/i);
        await expect(controller.preview("docs/missing.png", undefined, 0)).resolves.toEqual({
          kind: "unavailable",
          reason: "图片不存在或无法读取。",
          bytesRead: 0,
        });

        const info = await lstat(notePath);
        for (const mode of ["sync", "async"] as const) {
          fsHooks.open = (path) => {
            if (String(path) !== notePath) return undefined;
            return Promise.resolve({
              async stat() {
                return {
                  isFile: () => true,
                  ino: info.ino,
                  dev: info.dev,
                  size: info.size,
                  mtimeMs: info.mtimeMs,
                  mode: info.mode,
                };
              },
              async read(buffer: Buffer, offset: number, length: number, position: number) {
                const count = Math.max(0, Math.min(length, bytes.length - position));
                bytes.copy(buffer, offset, position, position + count);
                return { bytesRead: count, buffer };
              },
              close:
                mode === "sync"
                  ? () => {
                      throw new Error("关闭失败");
                    }
                  : async () => {
                      throw new Error("关闭失败");
                    },
            } as unknown as FileHandle);
          };
          const failed = controller.preview("note.txt");
          await expect(failed).rejects.toBeInstanceOf(PreviewReadError);
          await expect(failed).rejects.toMatchObject({
            message: "关闭失败",
            bytesRead: bytes.length,
          });
        }
      } finally {
        await controller.close();
      }
    } finally {
      fsHooks.open = undefined;
      if (dirname(fixture) === temp && basename(fixture).startsWith("ekiden-md-controller-"))
        await rm(fixture, { recursive: true, force: true });
    }
  });
});

describe("Markdown image workbench previews", () => {
  beforeEach(() => {
    fakeViews().length = 0;
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function createHarness() {
    const dom = installFakeDom();
    const files = new Map<string, FilePreview>();
    const calls = {
      preview: [] as Array<{
        path: string;
        root: string | undefined;
        maxBytes: number | undefined;
      }>,
      save: [] as Array<Parameters<DesktopApi["saveFile"]>[0]>,
    };
    let previewOverride:
      ((path: string, root?: string, maxBytes?: number) => Promise<FilePreview>) | undefined;
    let revisionCounter = 0;
    const key = (root: string | undefined, path: string) => (root ?? "") + "\0" + path;
    const respond = (path: string, root?: string) => {
      const file = files.get(key(root, path));
      if (!file) throw readError("文件不存在：" + path, 0, "ENOENT");
      return file;
    };
    const api = {
      isMac: false,
      files: vi.fn(async (path: string, root?: string) => {
        const prefix = (root ?? "") + "\0";
        const entries = [...files.keys()]
          .filter((entry) => entry.startsWith(prefix))
          .map((entry) => entry.slice(prefix.length))
          .filter((filePath) => !path || filePath.startsWith(path + "/"))
          .map((filePath) => ({
            name: filePath.split("/").at(-1) ?? filePath,
            path: filePath,
            kind: "file" as const,
          }));
        return { entries, truncated: false };
      }),
      fileIndex: vi.fn(async () => [] as string[]),
      preview: vi.fn(async (path: string, root?: string, maxBytes?: number) => {
        calls.preview.push({ path, root, maxBytes });
        if (previewOverride) return previewOverride(path, root, maxBytes);
        return respond(path, root);
      }),
      saveFile: vi.fn(
        async (input: Parameters<DesktopApi["saveFile"]>[0]): Promise<TextPreview> => {
          calls.save.push({ ...input });
          const current = files.get(key(input.root, input.path));
          if (!current || current.kind !== "text") throw new Error("文件不存在：" + input.path);
          if (current.revision && current.revision !== input.revision)
            throw new Error("磁盘文件已变更。");
          const saved: TextPreview = {
            kind: "text",
            text: input.text,
            truncated: false,
            revision: "saved-" + ++revisionCounter,
          };
          files.set(key(input.root, input.path), saved);
          return saved;
        },
      ),
      copy: vi.fn(async () => undefined),
    } as unknown as DesktopApi;
    const workbench = mountWorkbench(api);
    const elements = dom.doc.elements;

    function addText(root: string, path: string, text: string, revision = "rev-1") {
      files.set(key(root, path), { kind: "text", text, truncated: false, revision });
    }

    function addImage(root: string, path: string, src = "data:image/png;base64,AAAA", bytes = 4) {
      files.set(key(root, path), imagePreview(src, bytes));
    }

    async function openFile(path: string) {
      elements.get("nav-files")!.click();
      await flush();
      const button = descendants(
        elements.get("file-tree")!,
        (element) => element.tagName === "button" && element.dataset.file === path,
      )[0];
      if (!button) throw new Error("未找到文件按钮：" + path);
      button.click();
      await flush();
    }

    function setPreviewOverride(
      handler:
        ((path: string, root?: string, maxBytes?: number) => Promise<FilePreview>) | undefined,
    ) {
      previewOverride = handler;
    }

    return {
      ...dom,
      elements,
      calls,
      workbench,
      addText,
      addImage,
      openFile,
      respond,
      setPreviewOverride,
    };
  }

  it("shows readable fallbacks for blocked-protocol images and preserves code in document previews", async () => {
    const harness = createHarness();
    harness.workbench.setWorkspace("D:/proj");
    harness.addText(
      "D:/proj",
      "docs/security.md",
      [
        "# 安全",
        "",
        "![本地文件](file:///secret.png)",
        "",
        "![脚本](javascript:alert(1))",
        "",
        "![矢量](data:image/svg+xml;base64,PHN2Zz4=)",
        "",
        "![正常](good.png)",
        "",
        "```md",
        "![代码](file:///in-code.png)",
        "```",
      ].join("\n"),
    );
    harness.addImage("D:/proj", "docs/good.png", "data:image/png;base64,R09PRA==", 4);

    await harness.openFile("docs/security.md");
    const preview = harness.elements.get("preview-body")!;
    const previewed = harness.calls.preview.map((call) => call.path);
    expect(previewed).toEqual(expect.arrayContaining(["docs/security.md", "docs/good.png"]));
    expect(previewed).toHaveLength(2);
    expect(
      descendants(preview, (element) => element.tagName === "img").map((image) => image.src),
    ).toEqual(["data:image/png;base64,R09PRA=="]);

    const fallbacks = descendants(preview, (element) =>
      element.classList.contains("document-image-fallback"),
    );
    expect(fallbacks.map((fallback) => fallback.textContent)).toEqual([
      "图片「本地文件」无法显示：不支持外部或带协议的图片。",
      "图片「脚本」无法显示：不支持外部或带协议的图片。",
      "图片「矢量」无法显示：不支持外部或带协议的图片。",
    ]);
    expect(preview.textContent).not.toContain("![本地文件]");
    expect(preview.textContent).not.toContain("![脚本]");
    expect(preview.textContent).not.toContain("![矢量]");
    expect(preview.textContent).toContain("![代码](file:///in-code.png)");
    for (const element of descendants(preview, () => true)) {
      for (const value of element.attributes.values()) {
        expect(value).not.toMatch(/file:|javascript:|data:image\/svg\+xml/);
      }
    }
  });

  it("shows readable fallbacks for reference blocked images without reading them", async () => {
    const harness = createHarness();
    harness.workbench.setWorkspace("D:/proj");
    harness.addText(
      "D:/proj",
      "docs/refs.md",
      [
        "![文件][ref] 和 ![脚本][js]",
        "",
        "[ref]: file:///secret.png",
        "[js]: javascript:test",
      ].join("\n"),
    );

    await harness.openFile("docs/refs.md");
    const preview = harness.elements.get("preview-body")!;
    expect(harness.calls.preview.map((call) => call.path)).toEqual(["docs/refs.md"]);

    const fallbacks = descendants(preview, (element) =>
      element.classList.contains("document-image-fallback"),
    );
    expect(fallbacks.map((fallback) => fallback.textContent)).toEqual([
      "图片「文件」无法显示：不支持外部或带协议的图片。",
      "图片「脚本」无法显示：不支持外部或带协议的图片。",
    ]);
    expect(preview.textContent).not.toContain("secret.png");
    expect(preview.textContent).not.toContain("javascript:test");
    for (const element of descendants(preview, () => true)) {
      for (const value of element.attributes.values()) {
        expect(value).not.toMatch(/file:|javascript:|blocked:unsafe/);
      }
    }
  });

  it("shows same-directory, child and parent images and keeps readable fallbacks alongside text", async () => {
    const harness = createHarness();
    harness.workbench.setWorkspace("D:/proj");
    harness.addText(
      "D:/proj",
      "docs/README.md",
      [
        "# 说明",
        "",
        "正文仍然可读。",
        "",
        "![同目录](same.png)",
        "",
        "![缺失](missing.png)",
        "",
        "![子目录](images/sub.png)",
        "",
        "![外网](https://example.invalid/tracker.png)",
        "",
        "![上级](../assets/root.png)",
      ].join("\n"),
    );
    harness.addImage("D:/proj", "docs/same.png", "data:image/png;base64,U0FNRQ==", 4);
    harness.addImage("D:/proj", "docs/images/sub.png", "data:image/png;base64,U1VC", 3);
    harness.addImage("D:/proj", "assets/root.png", "data:image/png;base64,Uk9PVA==", 4);

    await harness.openFile("docs/README.md");
    const preview = harness.elements.get("preview-body")!;
    const previewed = harness.calls.preview.map((call) => call.path);
    expect(previewed).toEqual(
      expect.arrayContaining([
        "docs/README.md",
        "docs/same.png",
        "docs/missing.png",
        "docs/images/sub.png",
        "assets/root.png",
      ]),
    );
    expect(previewed.some((path) => path.includes("example.invalid"))).toBe(false);
    expect(
      harness.calls.preview
        .filter((call) => call.path.endsWith(".png"))
        .every((call) => call.root === "D:/proj"),
    ).toBe(true);
    expect(
      harness.calls.preview
        .filter((call) => call.path.endsWith(".png"))
        .every(
          (call) =>
            typeof call.maxBytes === "number" &&
            call.maxBytes >= 0 &&
            call.maxBytes <= DOCUMENT_IMAGE_BYTES_LIMIT,
        ),
    ).toBe(true);

    const images = descendants(preview, (element) => element.tagName === "img");
    expect(images.map((image) => image.alt)).toEqual(["同目录", "子目录", "上级"]);
    expect(images.map((image) => image.src)).toEqual([
      "data:image/png;base64,U0FNRQ==",
      "data:image/png;base64,U1VC",
      "data:image/png;base64,Uk9PVA==",
    ]);
    const fallbacks = descendants(preview, (element) =>
      element.classList.contains("document-image-fallback"),
    );
    expect(fallbacks).toHaveLength(2);
    expect(fallbacks[0]?.textContent).toContain("缺失");
    expect(fallbacks[0]?.textContent).toContain("不存在");
    expect(fallbacks[1]?.textContent).toContain("外网");
    expect(fallbacks[1]?.textContent).toContain("无法显示");
    expect(preview.textContent).toContain("正文仍然可读");
  });

  it("ignores delayed successes and failures after switching documents", async () => {
    const harness = createHarness();
    const pending: Array<PromiseWithResolvers<FilePreview>> = [];
    harness.setPreviewOverride(async (path, root) => {
      if (path === "docs/slow.png") {
        const item = Promise.withResolvers<FilePreview>();
        pending.push(item);
        return item.promise;
      }
      return harness.respond(path, root);
    });
    harness.workbench.setWorkspace("D:/proj");
    harness.addText("D:/proj", "docs/a.md", "甲文档\n\n![A图](slow.png)\n");
    harness.addText("D:/proj", "docs/b.md", "乙文档\n\n![B图](good.png)\n");
    harness.addImage("D:/proj", "docs/good.png", "data:image/png;base64,TkVX", 3);

    await harness.openFile("docs/a.md");
    expect(pending).toHaveLength(1);
    await harness.openFile("docs/b.md");
    const preview = harness.elements.get("preview-body")!;
    expect(descendants(preview, (element) => element.tagName === "img")).toHaveLength(1);

    pending[0]!.resolve(imagePreview("data:image/png;base64,T0xE", 3));
    await flush();
    let images = descendants(preview, (element) => element.tagName === "img");
    expect(images).toHaveLength(1);
    expect(images[0]?.alt).toBe("B图");
    expect(images[0]?.src).toContain("TkVX");
    expect(preview.textContent).not.toContain("A图");

    await harness.openFile("docs/a.md");
    expect(pending).toHaveLength(2);
    await harness.openFile("docs/b.md");
    pending[1]!.reject(new Error("迟到失败"));
    await flush();
    images = descendants(preview, (element) => element.tagName === "img");
    expect(images).toHaveLength(1);
    expect(images[0]?.alt).toBe("B图");
    expect(preview.textContent).not.toContain("迟到失败");
  });

  it("ignores a delayed success after switching to source, editing the draft and returning", async () => {
    const harness = createHarness();
    const pending: Array<PromiseWithResolvers<FilePreview>> = [];
    harness.setPreviewOverride(async (path, root) => {
      if (path === "docs/slow.png") {
        const item = Promise.withResolvers<FilePreview>();
        pending.push(item);
        return item.promise;
      }
      return harness.respond(path, root);
    });
    harness.workbench.setWorkspace("D:/proj");
    harness.addText("D:/proj", "docs/note.md", "# 旧标题\n\n![旧图](slow.png)\n");

    await harness.openFile("docs/note.md");
    expect(pending).toHaveLength(1);
    const source = harness.elements.get("toggle-source")!;
    source.click();
    const editor = fakeViews().at(-1)!;
    editor.edit("# 新标题\n\n![新图](slow.png)\n");
    source.click();
    await flush();
    expect(pending).toHaveLength(2);

    const preview = harness.elements.get("preview-body")!;
    pending[0]!.resolve(imagePreview("data:image/png;base64,T0xE", 3));
    await flush();
    expect(descendants(preview, (element) => element.tagName === "img")).toHaveLength(0);
    expect(preview.textContent).toContain("新标题");
    expect(preview.textContent).not.toContain("旧标题");

    pending[1]!.resolve(imagePreview("data:image/png;base64,TkVX", 3));
    await flush();
    const images = descendants(preview, (element) => element.tagName === "img");
    expect(images).toHaveLength(1);
    expect(images[0]?.alt).toBe("新图");
    expect(images[0]?.src).toContain("TkVX");
  });

  it("ignores a delayed failure after switching to source and returning to the draft preview", async () => {
    const harness = createHarness();
    const pending: Array<PromiseWithResolvers<FilePreview>> = [];
    harness.setPreviewOverride(async (path, root) => {
      if (path === "docs/slow.png") {
        const item = Promise.withResolvers<FilePreview>();
        pending.push(item);
        return item.promise;
      }
      return harness.respond(path, root);
    });
    harness.workbench.setWorkspace("D:/proj");
    harness.addText("D:/proj", "docs/fail.md", "# 原稿\n\n![旧图](slow.png)\n");

    await harness.openFile("docs/fail.md");
    const source = harness.elements.get("toggle-source")!;
    source.click();
    const editor = fakeViews().at(-1)!;
    editor.edit("# 草稿\n\n![新图](slow.png)\n");
    source.click();
    await flush();
    expect(pending).toHaveLength(2);

    const preview = harness.elements.get("preview-body")!;
    pending[0]!.reject(new Error("旧请求失败"));
    await flush();
    expect(preview.textContent).not.toContain("旧请求失败");
    expect(preview.textContent).toContain("正在加载图片");
    expect(
      descendants(preview, (element) => element.classList.contains("document-image-fallback")),
    ).toHaveLength(0);

    pending[1]!.resolve(imagePreview("data:image/png;base64,TkVX", 3));
    await flush();
    const images = descendants(preview, (element) => element.tagName === "img");
    expect(images).toHaveLength(1);
    expect(images[0]?.alt).toBe("新图");
  });

  it("does not load hidden Markdown images and resumes once when the tab returns", async () => {
    const harness = createHarness();
    const documentPreview = Promise.withResolvers<FilePreview>();
    harness.setPreviewOverride(async (path, root) => {
      if (path === "docs/away.md") return documentPreview.promise;
      return harness.respond(path, root);
    });
    harness.workbench.setWorkspace("D:/proj");
    harness.addText("D:/proj", "docs/away.md", "隐藏前不读图\n\n![图](good.png)\n");
    harness.addImage("D:/proj", "docs/good.png", "data:image/png;base64,R09PVA==", 4);

    await harness.openFile("docs/away.md");
    harness.elements.get("view-chat")!.click();
    documentPreview.resolve({
      kind: "text",
      text: "隐藏前不读图\n\n![图](good.png)\n",
      truncated: false,
      revision: "rev-away",
    });
    await flush();
    expect(harness.calls.preview.map((call) => call.path)).toEqual(["docs/away.md"]);

    const tab = descendants(
      harness.elements.get("file-tabs")!,
      (element) => element.tagName === "button" && element.title === "docs/away.md",
    )[0]!;
    tab.click();
    await flush();
    const imageCalls = () =>
      harness.calls.preview.filter((call) => call.path === "docs/good.png").length;
    expect(imageCalls()).toBe(1);
    const preview = harness.elements.get("preview-body")!;
    const images = descendants(preview, (element) => element.tagName === "img");
    expect(images.map((image) => image.src)).toEqual(["data:image/png;base64,R09PVA=="]);
    await flush();

    tab.click();
    harness.elements.get("file-tabs")!.querySelector("button")?.click();
    await flush();
    expect(imageCalls()).toBe(1);
  });

  it("resumes unfinished preview from draft and ignores old results", async () => {
    const harness = createHarness();
    const pending: Array<PromiseWithResolvers<FilePreview>> = [];
    harness.setPreviewOverride(async (path, root) => {
      if (path === "docs/slow.png") {
        const item = Promise.withResolvers<FilePreview>();
        pending.push(item);
        return item.promise;
      }
      return harness.respond(path, root);
    });
    harness.workbench.setWorkspace("D:/proj");
    harness.addText("D:/proj", "docs/resume.md", "# 原稿\n\n![旧图](slow.png)\n");

    await harness.openFile("docs/resume.md");
    expect(pending).toHaveLength(1);
    harness.elements.get("view-chat")!.click();
    const source = harness.elements.get("toggle-source")!;
    source.click();
    fakeViews().at(-1)!.edit("# 草稿\n\n![新图](slow.png)\n");
    source.click();
    await flush();
    expect(pending).toHaveLength(1);

    const tab = descendants(
      harness.elements.get("file-tabs")!,
      (element) => element.tagName === "button" && element.title.startsWith("docs/resume.md"),
    )[0]!;
    tab.click();
    await flush();
    expect(pending).toHaveLength(2);
    const preview = harness.elements.get("preview-body")!;
    expect(preview.textContent).toContain("草稿");
    expect(preview.textContent).toContain("正在加载图片：新图");
    expect(preview.textContent).not.toContain("旧图");

    pending[0]!.resolve(imagePreview("data:image/png;base64,T0xE", 3));
    await flush();
    expect(descendants(preview, (element) => element.tagName === "img")).toHaveLength(0);
    expect(preview.textContent).toContain("正在加载图片：新图");

    pending[1]!.resolve(imagePreview("data:image/png;base64,TkVX", 3));
    await flush();
    const images = () => descendants(preview, (element) => element.tagName === "img");
    expect(images().map((image) => [image.alt, image.src])).toEqual([
      ["新图", "data:image/png;base64,TkVX"],
    ]);
    const callsAfterLoad = harness.calls.preview.length;
    tab.click();
    await flush();
    expect(harness.calls.preview).toHaveLength(callsAfterLoad);
  });

  it("keeps loading images while split chat keeps the file preview visible", async () => {
    const harness = createHarness();
    const pending: Array<PromiseWithResolvers<FilePreview>> = [];
    harness.setPreviewOverride(async (path, root) => {
      if (path === "docs/slow.png") {
        const item = Promise.withResolvers<FilePreview>();
        pending.push(item);
        return item.promise;
      }
      return harness.respond(path, root);
    });
    harness.workbench.setWorkspace("D:/proj");
    harness.addText("D:/proj", "docs/split.md", "分栏正文\n\n![分栏图](slow.png)\n");

    await harness.openFile("docs/split.md");
    expect(pending).toHaveLength(1);
    harness.elements.get("split-view")!.click();
    harness.elements.get("view-chat")!.click();
    expect(harness.elements.get("file-panel")!.hidden).toBe(false);
    pending[0]!.resolve(imagePreview("data:image/png;base64,WFla", 3));
    await flush();
    const preview = harness.elements.get("preview-body")!;
    const images = descendants(preview, (element) => element.tagName === "img");
    expect(images.map((image) => image.src)).toEqual(["data:image/png;base64,WFla"]);
    const slowCalls = harness.calls.preview.filter((call) => call.path === "docs/slow.png");
    expect(slowCalls).toHaveLength(1);
  });

  it("restores a readable fallback when a reused pending request fails", async () => {
    const harness = createHarness();
    const pending: Array<PromiseWithResolvers<FilePreview>> = [];
    harness.setPreviewOverride(async (path, root) => {
      if (path === "docs/slow.png") {
        const item = Promise.withResolvers<FilePreview>();
        pending.push(item);
        return item.promise;
      }
      return harness.respond(path, root);
    });
    harness.workbench.setWorkspace("D:/proj");
    harness.addText("D:/proj", "docs/retry.md", "重试正文\n\n![重试图](slow.png)\n");

    await harness.openFile("docs/retry.md");
    const tab = descendants(
      harness.elements.get("file-tabs")!,
      (element) => element.tagName === "button" && element.title === "docs/retry.md",
    )[0]!;
    harness.elements.get("view-chat")!.click();
    tab.click();
    await flush();
    expect(pending).toHaveLength(1);
    expect(harness.calls.preview.filter((call) => call.path === "docs/slow.png")).toHaveLength(1);
    pending[0]!.reject(readError("ENOENT: no such file", 0, "ENOENT"));
    await flush();
    const preview = harness.elements.get("preview-body")!;
    const fallback = descendants(preview, (element) =>
      element.classList.contains("document-image-fallback"),
    )[0];
    expect(fallback?.textContent).toContain("重试图");
    expect(fallback?.textContent).toContain("不存在");
    expect(descendants(preview, (element) => element.tagName === "img")).toHaveLength(0);
    expect(preview.textContent).toContain("重试正文");

    harness.elements.get("view-chat")!.click();
    tab.click();
    await flush();
    expect(pending).toHaveLength(1);
    expect(harness.calls.preview.filter((call) => call.path === "docs/slow.png")).toHaveLength(1);
    expect(
      descendants(preview, (element) => element.classList.contains("document-image-fallback")),
    ).toHaveLength(1);
  });

  it("ignores late failures while staying in another view", async () => {
    const harness = createHarness();
    const pending: Array<PromiseWithResolvers<FilePreview>> = [];
    harness.setPreviewOverride(async (path, root) => {
      if (path === "docs/slow.png") {
        const item = Promise.withResolvers<FilePreview>();
        pending.push(item);
        return item.promise;
      }
      return harness.respond(path, root);
    });
    harness.workbench.setWorkspace("D:/proj");
    harness.addText("D:/proj", "docs/stay.md", "停留正文\n\n![留图](slow.png)\n");

    await harness.openFile("docs/stay.md");
    harness.elements.get("view-chat")!.click();
    pending[0]!.reject(new Error("停留期间迟到失败"));
    await flush();
    const preview = harness.elements.get("preview-body")!;
    expect(harness.elements.get("file-panel")!.hidden).toBe(true);
    expect(preview.textContent).not.toContain("停留期间迟到失败");
    expect(preview.textContent).toContain("停留正文");
    expect(
      descendants(preview, (element) => element.classList.contains("document-image-fallback")),
    ).toHaveLength(0);
    expect(descendants(preview, (element) => element.tagName === "img")).toHaveLength(0);
  });

  it("ignores late image results after leaving the file preview", async () => {
    const harness = createHarness();
    const pending: Array<PromiseWithResolvers<FilePreview>> = [];
    harness.setPreviewOverride(async (path, root) => {
      if (path === "docs/slow.png") {
        const item = Promise.withResolvers<FilePreview>();
        pending.push(item);
        return item.promise;
      }
      return harness.respond(path, root);
    });
    harness.workbench.setWorkspace("D:/proj");
    harness.addText("D:/proj", "docs/leave.md", "正文保留\n\n![离开](slow.png)\n");

    await harness.openFile("docs/leave.md");
    expect(pending).toHaveLength(1);
    harness.elements.get("view-chat")!.click();
    pending[0]!.resolve(imagePreview("data:image/png;base64,TkVX", 3));
    await flush();

    const preview = harness.elements.get("preview-body")!;
    expect(descendants(preview, (element) => element.tagName === "img")).toHaveLength(0);
    expect(
      descendants(preview, (element) => element.classList.contains("document-image")),
    ).toHaveLength(1);
    expect(preview.textContent).toContain("正文保留");
  });

  it("caches a late success while in the Markdown source view and reuses it on return", async () => {
    const harness = createHarness();
    const pending: Array<PromiseWithResolvers<FilePreview>> = [];
    harness.setPreviewOverride(async (path, root) => {
      if (path === "docs/slow.png") {
        const item = Promise.withResolvers<FilePreview>();
        pending.push(item);
        return item.promise;
      }
      return harness.respond(path, root);
    });
    harness.workbench.setWorkspace("D:/proj");
    harness.addText("D:/proj", "docs/source.md", "# 源码\n\n![旧图](slow.png)\n");

    await harness.openFile("docs/source.md");
    expect(pending).toHaveLength(1);
    const source = harness.elements.get("toggle-source")!;
    source.click();
    const editor = fakeViews().at(-1)!;
    const preview = harness.elements.get("preview-body")!;
    expect(
      descendants(preview, (element) => element.classList.contains("editor-surface")),
    ).toHaveLength(1);

    pending[0]!.resolve(imagePreview("data:image/png;base64,T0xE", 3));
    await flush();
    expect(descendants(preview, (element) => element.tagName === "img")).toHaveLength(0);
    expect(
      descendants(preview, (element) => element.classList.contains("document-image")),
    ).toHaveLength(0);
    expect(
      descendants(preview, (element) => element.classList.contains("document-image-fallback")),
    ).toHaveLength(0);
    expect(
      descendants(preview, (element) => element.classList.contains("editor-surface")),
    ).toHaveLength(1);
    expect(editor.destroyed).toBe(false);

    source.click();
    await flush();
    expect(pending).toHaveLength(1);
    expect(harness.calls.preview.filter((call) => call.path === "docs/slow.png")).toHaveLength(1);
    const images = descendants(preview, (element) => element.tagName === "img");
    expect(images.map((image) => [image.alt, image.src])).toEqual([
      ["旧图", "data:image/png;base64,T0xE"],
    ]);
  });

  it("caches a late failure from the source view and shows it on return without rereading", async () => {
    const harness = createHarness();
    const pending: Array<PromiseWithResolvers<FilePreview>> = [];
    harness.setPreviewOverride(async (path, root) => {
      if (path === "docs/slow.png") {
        const item = Promise.withResolvers<FilePreview>();
        pending.push(item);
        return item.promise;
      }
      return harness.respond(path, root);
    });
    harness.workbench.setWorkspace("D:/proj");
    harness.addText("D:/proj", "docs/source-fail.md", "# 源码\n\n![旧图](slow.png)\n");

    await harness.openFile("docs/source-fail.md");
    expect(pending).toHaveLength(1);
    const source = harness.elements.get("toggle-source")!;
    source.click();
    const preview = harness.elements.get("preview-body")!;
    pending[0]!.reject(readError("源码期间迟到失败", 0));
    await flush();
    source.click();
    await flush();
    expect(pending).toHaveLength(1);
    expect(harness.calls.preview.filter((call) => call.path === "docs/slow.png")).toHaveLength(1);
    const fallback = descendants(preview, (element) =>
      element.classList.contains("document-image-fallback"),
    )[0];
    expect(fallback?.textContent).toContain("旧图");
    expect(fallback?.textContent).toContain("源码期间迟到失败");
    expect(
      descendants(preview, (element) => element.classList.contains("editor-surface")),
    ).toHaveLength(0);
  });

  it("falls back readably when an image fails to decode without hiding other images", async () => {
    const harness = createHarness();
    harness.workbench.setWorkspace("D:/proj");
    harness.addText("D:/proj", "docs/decode.md", "![坏图](bad.png)\n\n![好图](good.png)\n");
    harness.addImage("D:/proj", "docs/bad.png", "data:image/png;base64,QkFE", 3);
    harness.addImage("D:/proj", "docs/good.png", "data:image/png;base64,R09PRA==", 4);

    await harness.openFile("docs/decode.md");
    const preview = harness.elements.get("preview-body")!;
    const images = descendants(preview, (element) => element.tagName === "img");
    expect(images).toHaveLength(2);
    images[0]!.dispatch("error");
    await flush();
    const remaining = descendants(preview, (element) => element.tagName === "img");
    expect(remaining.map((element) => element.alt)).toEqual(["好图"]);
    const fallback = descendants(preview, (element) =>
      element.classList.contains("document-image-fallback"),
    )[0];
    expect(fallback?.textContent).toContain("坏图");
    expect(fallback?.textContent).toContain("解码失败");
  });

  it("reuses a delayed real image across repeated view switches and keeps budget for the next image", async () => {
    const temp = await realpath(tmpdir());
    const fixture = await mkdtemp(join(temp, "ekiden-md-roundtrip-"));
    const root = join(fixture, "project");
    try {
      await mkdir(join(root, "docs"), { recursive: true });
      const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const first = Buffer.concat([signature, Buffer.alloc(1024, 1)]);
      const second = Buffer.concat([signature, Buffer.alloc(2048, 2)]);
      await writeFile(join(root, "docs", "a.png"), first);
      await writeFile(join(root, "docs", "b.png"), second);
      const harness = createHarness();
      const gate = Promise.withResolvers<void>();
      let imageRequests = 0;
      let actualRead = 0;
      harness.setPreviewOverride(async (path, targetRoot, maxBytes) => {
        if (!path.endsWith(".png")) return harness.respond(path, targetRoot);
        imageRequests++;
        await gate.promise;
        const result = await previewFile(targetRoot!, path, maxBytes);
        if (result.kind === "image") actualRead += result.bytesRead ?? result.bytes ?? 0;
        else if (result.kind === "unavailable") actualRead += result.bytesRead ?? 0;
        return result;
      });
      harness.workbench.setWorkspace(root);
      harness.addText(root, "docs/round.md", "![甲](a.png)\n\n![乙](b.png)\n");
      await harness.openFile("docs/round.md");
      await flush();
      const imageCalls = () => harness.calls.preview.filter((call) => call.path.endsWith(".png"));
      expect(imageCalls()).toHaveLength(1);
      expect(imageCalls()[0]?.maxBytes).toBe(DOCUMENT_IMAGE_BYTES_LIMIT);
      expect(imageRequests).toBe(1);

      const tab = descendants(
        harness.elements.get("file-tabs")!,
        (element) => element.tagName === "button" && element.title === "docs/round.md",
      )[0]!;
      for (let trip = 0; trip < 10; trip++) {
        harness.elements.get("view-chat")!.click();
        await flush();
        tab.click();
        await flush();
      }
      expect(imageRequests).toBe(1);
      expect(imageCalls()).toHaveLength(1);

      gate.resolve();
      const preview = harness.elements.get("preview-body")!;
      await vi.waitFor(() => {
        expect(descendants(preview, (element) => element.tagName === "img")).toHaveLength(2);
      });
      expect(imageRequests).toBe(2);
      expect(imageCalls()).toHaveLength(2);
      expect(imageCalls()[1]?.maxBytes).toBe(DOCUMENT_IMAGE_BYTES_LIMIT - first.length);
      expect(actualRead).toBe(first.length + second.length);
      expect(actualRead).toBeLessThanOrEqual(DOCUMENT_IMAGE_BYTES_LIMIT);
      expect(
        descendants(preview, (element) => element.tagName === "img").map((image) => image.alt),
      ).toEqual(["甲", "乙"]);

      harness.elements.get("view-chat")!.click();
      await flush();
      tab.click();
      await flush();
      expect(imageRequests).toBe(2);
      expect(actualRead).toBe(first.length + second.length);
    } finally {
      if (dirname(fixture) === temp && basename(fixture).startsWith("ekiden-md-roundtrip-"))
        await rm(fixture, { recursive: true, force: true });
    }
  });

  it("keeps invalid-header consumption across page and source switches while delaying the next read", async () => {
    const temp = await realpath(tmpdir());
    const fixture = await mkdtemp(join(temp, "ekiden-md-header-switch-"));
    const root = join(fixture, "project");
    try {
      await mkdir(root);
      const fake = Buffer.from("not an image");
      const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      const full = Buffer.concat([signature, Buffer.alloc(DOCUMENT_IMAGE_BYTES_LIMIT - 8, 3)]);
      await writeFile(join(root, "fake.png"), fake);
      await writeFile(join(root, "full.png"), full);
      const harness = createHarness();
      const gate = Promise.withResolvers<void>();
      const fullBounds: Array<number | undefined> = [];
      let actualRead = 0;
      let fullRequests = 0;
      harness.setPreviewOverride(async (path, targetRoot, maxBytes) => {
        if (!path.endsWith(".png")) return harness.respond(path, targetRoot);
        if (path === "full.png") {
          fullRequests++;
          fullBounds.push(maxBytes);
          await gate.promise;
        }
        const result = await previewFile(targetRoot!, path, maxBytes);
        if (result.kind === "image") actualRead += result.bytesRead ?? result.bytes ?? 0;
        else if (result.kind === "unavailable") actualRead += result.bytesRead ?? 0;
        return result;
      });
      harness.workbench.setWorkspace(root);
      harness.addText(root, "README.md", "![无效](fake.png)\n\n![满额](full.png)\n");
      await harness.openFile("README.md");
      await vi.waitFor(() => {
        expect(fullBounds).toEqual([DOCUMENT_IMAGE_BYTES_LIMIT - fake.length]);
      });
      expect(actualRead).toBe(fake.length);

      const preview = harness.elements.get("preview-body")!;
      const tab = descendants(
        harness.elements.get("file-tabs")!,
        (element) => element.tagName === "button" && element.title === "README.md",
      )[0]!;
      const source = harness.elements.get("toggle-source")!;
      source.click();
      await flush();
      source.click();
      await flush();
      harness.elements.get("view-chat")!.click();
      await flush();
      tab.click();
      await flush();
      expect(fullRequests).toBe(1);
      expect(fullBounds).toEqual([DOCUMENT_IMAGE_BYTES_LIMIT - fake.length]);

      gate.resolve();
      await vi.waitFor(() => {
        expect(
          descendants(preview, (element) => element.classList.contains("document-image-fallback")),
        ).toHaveLength(2);
      });
      const fallbacks = descendants(preview, (element) =>
        element.classList.contains("document-image-fallback"),
      );
      expect(fallbacks[0]?.textContent).toContain("无效");
      expect(fallbacks[1]?.textContent).toContain("上限");
      expect(fullRequests).toBe(1);
      expect(actualRead).toBe(fake.length);
      expect(actualRead).toBeLessThanOrEqual(DOCUMENT_IMAGE_BYTES_LIMIT);
      expect(harness.calls.preview.filter((call) => call.path.endsWith(".png"))).toHaveLength(2);
    } finally {
      if (dirname(fixture) === temp && basename(fixture).startsWith("ekiden-md-header-switch-"))
        await rm(fixture, { recursive: true, force: true });
    }
  });

  it("keeps Markdown source viewing, draft editing and saving working", async () => {
    const harness = createHarness();
    harness.workbench.setWorkspace("D:/proj");
    harness.addText("D:/proj", "docs/edit.md", "# 原稿\n", "rev-edit");

    await harness.openFile("docs/edit.md");
    const source = harness.elements.get("toggle-source")!;
    source.click();
    const editor = fakeViews().at(-1)!;
    expect(editor.state.sliceDoc()).toBe("# 原稿\n");
    editor.edit("# 已修改\n");
    const save = harness.elements.get("save-file")!;
    expect(save.hidden).toBe(false);
    expect(save.disabled).toBe(false);
    save.click();
    await flush();
    expect(harness.calls.save).toEqual([
      {
        root: "D:/proj",
        path: "docs/edit.md",
        revision: "rev-edit",
        text: "# 已修改\n",
      },
    ]);
    expect(harness.elements.get("file-notice")?.textContent).toBe("已保存");

    source.click();
    await flush();
    expect(harness.elements.get("preview-body")?.textContent).toContain("已修改");
  });
});
