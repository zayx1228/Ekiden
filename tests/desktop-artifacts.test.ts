import {
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateRawSync } from "node:zlib";
import { expect, it, onTestFinished, vi } from "vitest";
import { artifactLimit } from "../src/office-archive.js";
import { committedArtifact } from "../src/desktop/committed-artifact.js";
import { previewFile, git, saveProjectText } from "../src/desktop/project.js";
import {
  columnName,
  delimitedSheet,
  hiddenColumns,
  gridText,
  cellChanged,
} from "../src/desktop/sheet-data.js";
import {
  relativeRegion,
  selectedRegion,
  regionOnPage,
  removeClipText,
} from "../src/desktop/selection-region.js";
import { layoutRatio } from "../src/desktop/workspace-layout.js";
import { RevisionHistory } from "../src/desktop/revision-history.js";
import { ClipCache, captureBounds, clipInput, clipRequests } from "../src/desktop/clip-cache.js";
import { DesktopController } from "../src/desktop/controller.js";
import { Store } from "../src/store.js";
import { registered } from "./helpers/agents.js";

function fixture() {
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()), "ekiden-artifacts-"));
  onTestFinished(() =>
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  );
  return dir;
}

// Minimal independent ZIP writer for compressed document fixtures, including
// deliberately corrupt fields. No files from a user's Office installation.
function archive(files: [string, string | Buffer, number?][]) {
  const contents: Buffer[] = [],
    entries: Buffer[] = [];
  let offset = 0;
  for (const [key, source, checksum] of files) {
    const name = Buffer.from(key);
    const original = Buffer.from(source);
    const body = deflateRawSync(original);
    const metadata = Buffer.alloc(26);
    metadata.writeUInt16LE(20);
    metadata.writeUInt16LE(8, 4);
    metadata.writeUInt32LE(checksum ?? crc32(original), 10);
    metadata.writeUInt32LE(body.length, 14);
    metadata.writeUInt32LE(original.length, 18);
    metadata.writeUInt16LE(name.length, 22);
    const local = Buffer.concat([Buffer.from("504b0304", "hex"), metadata, name, body]);
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50);
    metadata.copy(header, 6);
    header.writeUInt32LE(offset, 42);
    entries.push(header, name);
    contents.push(local);
    offset += local.length;
  }
  const directory = Buffer.concat(entries);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...contents, directory, end]);
}

it("previews only selected inert document parts without unpacking, rewriting or exposing them as Markdown images", async () => {
  const root = fixture();
  const path = "slides.PPTX";
  const payload = archive([
    ["ppt/presentation.xml", "<presentation/>"],
    ["ppt/slides/slide1.xml", "<slide/>"],
    ["ppt/slides/_rels/slide1.xml.rels", "<Relationships/>"],
    ["ppt/vbaProject.bin", "private"],
    ["ppt/media/mask.svg", "<script/>"],
    ["ppt/media/image.png", "fake image"],
    ["ppt/media/image1.jpeg", Buffer.from("ffd8ff00", "hex")],
    ["word/document.xml", "other"],
  ]);
  writeFileSync(join(root, path), payload);
  const view = await previewFile(root, path);
  expect(view).toMatchObject({
    kind: "office",
    format: "pptx",
    bytesRead: payload.length,
    revision: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  if (view.kind !== "office") throw new Error();
  expect(view.parts).toEqual({
    "ppt/presentation.xml": "<presentation/>",
    "ppt/slides/slide1.xml": "<slide/>",
    "ppt/slides/_rels/slide1.xml.rels": "<Relationships/>",
    "ppt/media/image1.jpeg": "data:image/jpeg;base64,/9j/AA==",
  });
  await expect(
    saveProjectText(root, { path, root, text: "overwrite", revision: view.revision }),
  ).rejects.toThrow();
  expect(await previewFile(root, path, 1024)).toMatchObject({ kind: "unavailable", bytesRead: 0 });
  expect(readdirSync(root)).toEqual([path]);
});

it("enforces byte and expansion limits, integrity, traversal, XML declaration and duplicate part checks", async () => {
  const root = fixture();
  const key = "word/document.xml",
    path = join(root, "story.docx");
  for (const bytes of [
    archive([
      [key, "<body/>"],
      ["../access.xml", "value"],
    ]),
    archive([
      [key, "<body/>"],
      [key, "second"],
    ]),
    archive([[key, "<body/>", 12]]),
    archive([[key, '<!DOCTYPE root [<!ENTITY x "unsafe">]><root/>']]),
    archive([[key, Buffer.alloc(8 * 1024 * 1024 + 1, 32)]]),
    archive([["xl/workbook.xml", "<book/>"]]),
    Buffer.from("plaintext"),
  ]) {
    writeFileSync(path, bytes);
    expect((await previewFile(root, "story.docx")).kind).toBe("unavailable");
  }
  truncateSync(path, artifactLimit + 1);
  expect(await previewFile(root, "story.docx")).toMatchObject({
    kind: "unavailable",
    bytesRead: 0,
  });
  writeFileSync(join(root, "event.pdf"), "%PDF-1.7\nfirst");
  const pdf = await previewFile(root, "event.pdf");
  expect(pdf).toMatchObject({ kind: "pdf", revision: expect.any(String) });
  writeFileSync(join(root, "event.pdf"), "bad");
  expect((await previewFile(root, "event.pdf")).kind).toBe("unavailable");
});

it("keeps CSV addresses, CRLF, quoted delimiters, Unicode, embedded quotes and empty cells literal", () => {
  const sheet = delimitedSheet(
    '\uFEFFa,b,c,d\r\n"Line\n2","One, ""two""",,=3+8\r\n中,,,',
    ",",
    "people",
  );
  expect(sheet.width).toBe(4);
  expect(sheet.rows).toHaveLength(3);
  const row = sheet.rows[1]!.cells;
  expect(row.get(0)?.value).toBe("Line\n2");
  expect(row.get(1)).toEqual({ address: "B2", value: 'One, "two"' });
  expect(row.has(2)).toBe(false);
  expect(row.get(3)).toEqual({ address: "D2", value: "=3+8" });
  expect(sheet.rows[2]!.cells.get(0)?.value).toBe("中");
  expect([0, 25, 26, 701, 702].map(columnName)).toEqual(["A", "Z", "AA", "ZZ", "AAA"]);
  expect(delimitedSheet("x\ty\nz\t12", "\t", "x").rows[1]?.cells.get(1)?.value).toBe("12");
  expect(() => delimitedSheet('unfinished,"x', ",", "x")).toThrow();
  expect(delimitedSheet("x,".repeat(1300), ",", "x")).toMatchObject({ limited: true, width: 1024 });
});

it("clips in both directions, scales with window zoom and keeps the same relative area across revisions", () => {
  const viewport = { x: 30.1, y: 20.3, width: 240, height: 160 };
  const box = selectedRegion(viewport, { x: 120, y: 90 }, { x: 0, y: 0 });
  expect(box).toEqual({ x: 31, y: 21, width: 89, height: 69 });
  expect(selectedRegion(viewport, { x: 33, y: 24 }, { x: 34, y: 26 })).toMatchObject({
    x: 31,
    y: 21,
  });
  expect(selectedRegion(viewport, { x: 31, y: 22 }, { x: 31, y: 150 })).toBeUndefined();
  expect(selectedRegion(viewport, { x: 0, y: 0 }, { x: 12, y: 10 })).toBeUndefined();
  const rect = { x: 10, y: 5, width: 120, height: 60 };
  expect(captureBounds(rect, 1.5, { width: 200, height: 100 })).toEqual({
    x: 15,
    y: 8,
    width: 180,
    height: 89,
  });
  expect(() => captureBounds(rect, 2, { width: 200, height: 100 })).toThrow();
  const area = relativeRegion(rect, { x: 0, y: 0, width: 200, height: 100 });
  expect(regionOnPage(area, { x: 10, y: 20, width: 400, height: 200 })).toEqual({
    x: 30,
    y: 30,
    width: 240,
    height: 120,
  });
});
const png = Buffer.from("89504e470d0a1a0a", "hex");
async function mark(root: string) {
  const path = "outline.md";
  writeFileSync(join(root, path), "first");
  const source = await previewFile(root, path);
  if (source.kind !== "text" || !source.revision) throw new Error();
  return {
    root,
    path,
    revision: source.revision,
    page: "chapter 1",
    region: { x: 10, y: 20, width: 30, height: 40 },
    bounds: { x: 10, y: 20, width: 60, height: 80 },
  };
}

it("rejects out-of-window, forged, cross-window, replayed and stale clips without copying raw image data into prompts", async () => {
  const root = fixture(),
    storage = fixture();
  const item = await mark(root);
  const cache = new ClipCache();
  expect(clipInput.safeParse({ ...item, region: { ...item.region, x: 90 } }).success).toBe(false);
  expect(clipInput.safeParse({ ...item, bounds: { ...item.bounds, x: -5 } }).success).toBe(false);
  expect(clipInput.safeParse({ ...item, image: "raw" }).success).toBe(false);
  const { id } = await cache.capture(item, async () => png);
  const pick = { id, share: false };
  expect(clipRequests.safeParse([pick, pick]).success).toBe(false);
  await expect(new ClipCache().prepare(root, storage, [pick])).rejects.toThrow();
  await expect(cache.prepare(storage, storage, [pick])).rejects.toThrow();
  const noImage = await cache.prepare(root, storage, [pick]);
  expect(noImage.text).toContain(item.revision);
  expect(noImage.text).toContain("10%, 20%, 30%, 40%");
  expect(noImage.text).not.toContain(".png");
  expect(readdirSync(storage)).toEqual([]);
  noImage.consume();
  await expect(cache.prepare(root, storage, [pick])).rejects.toThrow();
  const next = await cache.capture(item, async () => png);
  writeFileSync(join(root, item.path), "changed");
  await expect(cache.prepare(root, storage, [{ id: next.id, share: true }])).rejects.toThrow();
  expect(readdirSync(storage)).toEqual([]);
});

it("only shares the authorized selection on explicit send and removes the local PNG after the turn", async () => {
  const root = fixture(),
    storage = fixture();
  await git(root, ["init", "-q"], AbortSignal.timeout(6000));
  const item = await mark(root);
  const calls: string[] = [];
  const controller = new DesktopController(
    new Store(storage),
    registered({
      codex: {
        probe: async () => ({
          version: "mock",
          models: [],
          authenticated: true,
          quota: { status: "ok", windows: [] },
        }),
        run: async ({ prompt, readOnlyPlanning }) => {
          expect(readOnlyPlanning).toBe(true);
          calls.push(prompt);
          expect(readdirSync(join(storage, "preview-clips"))).toHaveLength(1);
          return JSON.stringify({ kind: "answer", answer: "ack" });
        },
      },
    }),
  );
  try {
    await controller.select(root);
    const shot = await controller.captureClip(item, async () => png);
    expect(calls).toHaveLength(0);
    const args = {
      primary: "codex",
      task: "Check the title",
      clips: [{ id: shot.id, share: true }],
    };
    await expect(controller.start({ ...args, placement: "worktree" })).rejects.toThrow();
    const id = await controller.start(args);
    await vi.waitFor(() => expect(controller.detail(id).status).toBe("succeeded"), {
      timeout: 5000,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain(item.revision);
    expect(calls[0]).toContain(".png");
    expect(calls[0]).not.toContain("data:image/png");
    expect(controller.relayPreview({ from: id })).toMatchObject({ goal: "Check the title" });
    expect(JSON.stringify(controller.detail(id).conversation)).not.toContain("preview-clips");
    await vi.waitFor(() => expect(readdirSync(join(storage, "preview-clips"))).toEqual([]));
    await expect(controller.start(args)).rejects.toThrow();
    expect(readdirSync(root)).toEqual([".git", item.path]);
  } finally {
    await controller.close();
  }
}, 15000);

it("shows immutable historical versions from the selected commit, including additions and deletions", async () => {
  const root = fixture();
  const signal = AbortSignal.timeout(12000);
  const cmd = (...args: string[]) =>
    git(
      root,
      [
        "-c",
        "user.name=Demo",
        "-c",
        "user.email=example@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.autocrlf=false",
        ...args,
      ],
      signal,
    );
  const path = "提案 1.md";
  async function commit() {
    await cmd("add", "--all");
    await cmd("commit", "-q", "--no-verify", "-m", "Review files");
    return (await cmd("rev-parse", "HEAD")).trim();
  }
  await cmd("init", "-q");
  writeFileSync(join(root, path), "before");
  writeFileSync(join(root, "other.md"), "unchanged");
  const add = await commit();
  writeFileSync(join(root, path), "after");
  const edit = await commit();
  rmSync(join(root, path));
  const remove = await commit();
  writeFileSync(join(root, path), "uncommitted");
  expect(await committedArtifact(root, add, path, signal)).toEqual({
    after: expect.objectContaining({ text: "before" }),
  });
  expect(await committedArtifact(root, edit, path, signal)).toMatchObject({
    before: { text: "before" },
    after: { text: "after" },
  });
  expect(await committedArtifact(root, remove, path, signal)).toEqual({
    before: expect.objectContaining({ text: "after" }),
  });
  await expect(committedArtifact(root, edit, "other.md", signal)).rejects.toThrow();
  await expect(committedArtifact(root, "HEAD", path, signal)).rejects.toThrow();
  expect(await previewFile(root, path)).toMatchObject({ text: "uncommitted" });
}, 20000);

it("keeps a bounded annotation baseline when switching tabs, discarding a clip or changing the project", () => {
  const records = new RevisionHistory();
  const file = { kind: "text" as const, revision: "a", text: "draft", truncated: false };
  const make = (id: string) => ({
    id,
    label: "notes",
    comment: id,
    region: { x: 1, y: 1, width: 2, height: 3 },
    position: { index: 2, row: 0, column: 0 },
  });
  for (let i = 0; i < 5; i++) records.add("note", file, make(String(i)));
  records.add("else", file, make("more"));
  expect(records.before("note", "a")).toBeUndefined();
  expect(records.before("note", "b")?.marks.map((m) => m.id)).toEqual(["1", "2", "3", "4"]);
  records.discard("1");
  expect(records.before("note", "b")?.marks.map((m) => m.id)).toEqual(["2", "3", "4"]);
  records.add("note", { ...file, revision: "b" }, make("b"));
  expect(records.before("note", "c")?.marks).toHaveLength(1);
  for (let i = 0; i < 5; i++) records.add("file" + i, file, make(String(i)));
  expect(records.before("else", "b")).toBeUndefined();
  expect(records.before("note", "c")?.file.revision).toBe("b");
  records.clear();
  expect(records.before("note", "c")).toBeUndefined();
});

it("removes an attached request only when its inserted text is still intact", () => {
  const clip = "memo.pptx · 2\nadjust this";
  expect(removeClipText(clip, clip)).toBe("");
  expect(removeClipText("keep\n" + clip + "\nnext", clip)).toBe("keep\nnext");
  expect(removeClipText(clip + "\nnext", clip)).toBe("next");
  for (const text of ["prefix " + clip, clip + " now", clip + "\n" + clip, "other"]) {
    expect(removeClipText(text, clip)).toBe(text);
  }
});
it("reserves room for conversation in stacked layouts and keeps manual ratios consistent", () => {
  expect(layoutRatio("deck", "auto", true)).toBeGreaterThan(50);
  expect(layoutRatio("deck", "auto")).toBeLessThan(layoutRatio("code", "auto"));
  expect(layoutRatio("writing", "balanced", true)).toBe(50);
});

it("keeps hidden worksheet columns out of the preview without shifting subsequent cell addresses", () => {
  const mask = hiddenColumns([
    [2, 3],
    [2, 4],
    [7, 999999999],
    [0, 3],
    [5, 2],
  ]);
  expect([...mask.slice(0, 8)]).toEqual([0, 1, 1, 1, 0, 0, 1, 1]);
  expect(mask.length).toBe(1024);
});

it("bounds repeated shared strings without hiding changes outside the displayed excerpt", () => {
  const shared = "x".repeat(511) + "🏃" + "a".repeat(20000);
  const first = { address: "C1", value: shared };
  const second = { address: "C1", value: shared + "b" };
  expect(gridText(shared)).toBe("x".repeat(511) + "…");
  expect(gridText(second.value)).toBe(gridText(shared));
  expect(cellChanged(first, second)).toBe(true);
  expect(cellChanged(first, { ...first, formula: "=B1" })).toBe(true);
  expect(cellChanged({ address: "A1", value: "" }, undefined)).toBe(false);
});
