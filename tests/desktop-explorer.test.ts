import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { mountExplorerCompare } from "../src/desktop/explorer-compare.js";
import { installFakeDocument } from "./helpers/fake-dom.js";
import { DesktopController } from "../src/desktop/controller.js";
import { Store } from "../src/store.js";
import { workspaceKey } from "../src/workspace.js";
import {
  explorerGroups,
  explorerShortcut,
  type ExplorerMenuInput,
} from "../src/desktop/explorer-menu.js";
import { containsPath, replacePath } from "../src/desktop/explorer-view.js";

async function setup() {
  const fixture = await mkdtemp(join(await realpath(tmpdir()), "ekiden-explorer-"));
  const root = join(fixture, "project"),
    outside = join(fixture, "outside");
  const store = new Store(join(fixture, "state"));
  const controller = new DesktopController(store, {});
  onTestFinished(async () => {
    await controller.close();
    await rm(fixture, { recursive: true, force: true, maxRetries: 5 });
  });
  await mkdir(root);
  await mkdir(outside);
  execFileSync("git", ["init", "--quiet", "-b", "main"], { cwd: root });
  await writeFile(join(outside, "private"), "private");
  await mkdir(join(root, "src"));
  await writeFile(join(root, "src", "note.md"), "original");
  await controller.select(root);
  const service = {
    confirm: vi.fn(async () => true),
    trash: vi.fn(async (path: string) => {
      await rename(path, join(fixture, "trashed"));
    }),
  };
  const edit = async (action: object) => controller.editExplorer({ root, ...action }, service);
  return { fixture, root, controller, store, edit, service, outside };
}

describe("project file actions", () => {
  it("creates, pastes without clobbering, duplicates directories, moves, renames and moves only a confirmed item to trash", async () => {
    const { edit, root, fixture, service, controller } = await setup();
    await expect(edit({ action: "createFolder", path: "", name: "文件夹" })).resolves.toBe(
      "文件夹",
    );
    await expect(edit({ action: "createFile", path: "文件夹", name: "note.md" })).resolves.toBe(
      "文件夹/note.md",
    );
    await expect(edit({ action: "createFile", path: "src", name: "note.md" })).rejects.toThrow(
      "同名",
    );
    for (const suffix of [" copy", " copy 2"]) {
      const path = await edit({ action: "copy", path: "src/note.md", directory: "文件夹" });
      expect(path).toBe("文件夹/note" + suffix + ".md");
      expect(await readFile(join(root, path!), "utf8")).toBe("original");
    }
    expect(await readFile(join(root, "文件夹", "note.md"), "utf8")).toBe("");
    await expect(
      edit({ action: "move", path: "src/note.md", directory: "文件夹" }),
    ).rejects.toThrow("同名");
    await expect(edit({ action: "copy", path: "src", directory: "" })).resolves.toBe("src copy");
    expect(await readFile(join(root, "src copy/note.md"), "utf8")).toBe("original");
    await expect(edit({ action: "rename", path: "src", name: "src copy" })).rejects.toThrow("同名");
    await edit({ action: "rename", path: "src/note.md", name: "README.md" });
    await edit({ action: "move", path: "src/README.md", directory: "文件夹" });
    expect(await readdir(join(root, "src"))).toEqual([]);
    expect(await controller.explorerLocation({ root, path: "文件夹/README.md" })).toBe(
      join(root, "文件夹", "README.md"),
    );
    await expect(
      controller.explorerLocation({ root, path: "文件夹/README.md" }, true),
    ).rejects.toThrow("文件夹");
    service.confirm.mockResolvedValueOnce(false);
    await expect(edit({ action: "trash", path: "文件夹" })).resolves.toBeNull();
    expect(service.trash).not.toHaveBeenCalled();
    await edit({ action: "trash", path: "文件夹" });
    expect(service.trash).toHaveBeenCalledExactlyOnceWith(join(root, "文件夹"));
    expect(await readFile(join(fixture, "trashed", "README.md"), "utf8")).toBe("original");
  });
  it("compares two saved files, including untracked, non-ASCII and flag-like names, without touching the index", async () => {
    const { root, controller, outside } = await setup();
    const other = "-新版 文件.md";
    const input = { root, path: "src/note.md", other };
    await writeFile(join(root, other), "updated");
    const diff = await controller.compareExplorer(input);
    expect(diff).toContain("-original");
    expect(diff).toContain("+updated");
    expect(diff).toContain(other);
    await writeFile(join(root, other), "original");
    expect(await controller.compareExplorer(input)).toBe("");
    expect(execFileSync("git", ["ls-files"], { cwd: root, encoding: "utf8" })).toBe("");
    await symlink(outside, join(root, "link"), "junction");
    for (const forbidden of ["src", ".git/config", "../outside/private", "link/private"])
      await expect(controller.compareExplorer({ ...input, other: forbidden })).rejects.toThrow();
    await writeFile(join(root, other), "a".repeat(256 * 1024 + 1));
    await expect(controller.compareExplorer(input)).rejects.toThrow("256 KB");
  });
  it("refuses traversal, invalid names, Git internals, unknown roots, child destinations and nested repositories", async () => {
    const { edit, root, service, outside } = await setup();
    for (const name of [
      "",
      ".git",
      "../bad",
      "a/b",
      "C:\\bad",
      "CON",
      "foo.",
      "a:stream",
      "NUL.txt",
      ".. ",
      "aux",
      "end ",
    ])
      await expect(edit({ action: "createFile", path: "", name })).rejects.toThrow();
    for (const path of ["", ".Git", ".git/config", "../outside/private", "a/../src", outside])
      await expect(edit({ action: "trash", path })).rejects.toThrow();
    await expect(edit({ root: outside, action: "trash", path: "private" })).rejects.toThrow();
    await expect(edit({ action: "copy", path: "src", directory: "src" })).rejects.toThrow("自身");
    await mkdir(join(root, "src", "child"));
    await expect(edit({ action: "move", path: "src", directory: "src/child" })).rejects.toThrow(
      "自身",
    );
    await writeFile(join(root, "src", "child", ".git"), "gitdir: /private");
    await expect(edit({ action: "copy", path: "src", directory: "" })).rejects.toThrow("独立 Git");
    await expect(edit({ action: "trash", path: "src" })).rejects.toThrow("独立 Git");
    expect(service.trash).not.toHaveBeenCalled();
    expect(await readFile(join(outside, "private"), "utf8")).toBe("private");
  });
  it("rejects junctions in parents or copied subtrees before creating a partial target", async () => {
    const { root, edit, outside, controller } = await setup();
    await symlink(outside, join(root, "src/link"), "junction");
    await expect(edit({ action: "copy", path: "src", directory: "" })).rejects.toThrow("链接");
    await expect(
      edit({ action: "createFile", path: "src/link", name: "outside.md" }),
    ).rejects.toThrow();
    await expect(edit({ action: "trash", path: "src/link/private" })).rejects.toThrow();
    await expect(controller.explorerLocation({ root, path: "src/link" }, true)).rejects.toThrow();
    expect(await readdir(root)).not.toContain("src copy");
    expect(await readdir(outside)).toEqual(["private"]);
  });
  it("keeps the writer lease, rechecks the selected file after confirmation and never falls back to permanent deletion", async () => {
    const { root, store, edit, service } = await setup();
    await store.editWorkspace(workspaceKey(root), async () => {
      await expect(edit({ action: "createFile", path: "src", name: "conflict" })).rejects.toThrow();
    });
    const path = join(root, "src/note.md");
    service.confirm.mockImplementationOnce(async () => {
      await rename(path, path + ".before");
      await writeFile(path, "changed externally");
      return true;
    });
    await expect(edit({ action: "trash", path: "src/note.md" })).rejects.toThrow("内容已变化");
    expect(service.trash).not.toHaveBeenCalled();
    service.trash.mockRejectedValueOnce(new Error("trash unavailable"));
    await expect(edit({ action: "trash", path: "src/note.md" })).rejects.toThrow(
      "trash unavailable",
    );
    expect(await readFile(path, "utf8")).toBe("changed externally");
  });
});
it("keeps the next file comparison intact when close and diff replies arrive late", async () => {
  const html = await readFile(new URL("../desktop/index.html", import.meta.url), "utf8");
  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]!);
  expect(new Set(ids).size).toBe(ids.length);
  const { elements } = installFakeDocument(ids);
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const dialog = elements.get("file-compare")!;
  for (const id of ["compare-previous", "compare-next"])
    Object.assign(elements.get(id)!, { addEventListener: vi.fn() });
  const pending = Promise.withResolvers<string>();
  const api = {
    compareExplorer: vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValueOnce(""),
  };
  const view = mountExplorerCompare(api);
  const first = view.open("workspace", "a.txt", "b.txt");
  dialog.open = false;
  const next = view.open("workspace", "c.txt", "d.txt");
  dialog.onclose!();
  pending.resolve("obsolete content");
  await Promise.all([first, next]);
  expect(elements.get("file-compare-from")!.textContent).toBe("c.txt");
  expect(elements.get("file-compare-to")!.textContent).toBe("d.txt");
  expect(elements.get("compare-content")!.children[0]?.textContent).toContain("内容相同");
  expect(elements.get("compare-from")!.textContent).toBe("");
  view.close();
  expect(elements.get("compare-content")!.children).toHaveLength(0);
});

it("shows context-specific commands and keeps protected targets read-only", () => {
  const commands = (kind: ExplorerMenuInput["kind"]) =>
    explorerGroups({ kind, x: 0, y: 0, expanded: false, document: true, canPaste: false }, "win32")
      .flat()
      .filter((item) => item.enabled)
      .map((item) => item.command);
  expect(commands("file")).toEqual(
    expect.arrayContaining([
      "absolute",
      "relative",
      "rename",
      "trash",
      "openSide",
      "selectCompare",
      "preview",
      "source",
      "cut",
      "copy",
      "duplicate",
    ]),
  );
  const ready = explorerGroups(
    {
      kind: "file",
      x: 0,
      y: 0,
      canPaste: true,
      comparison: "ready",
      document: false,
      expanded: false,
    },
    "win32",
  ).flat();
  expect(ready.some((item) => item.command === "compare")).toBe(true);
  expect(commands("directory")).toContain("expand");
  expect(commands("file")).not.toContain("paste");
  for (const kind of ["root", "link"] as const)
    for (const action of ["rename", "cut", "trash", "duplicate"])
      expect(commands(kind)).not.toContain(action);
  const event = { key: "v", altKey: false, ctrlKey: false, metaKey: true, shiftKey: false };
  expect(explorerShortcut(event, true)).toBe("paste");
  expect(explorerShortcut(event, false)).toBeUndefined();
  expect(explorerShortcut({ ...event, key: "F2", metaKey: false }, false)).toBe("rename");
  expect(containsPath("src", "src2/name")).toBe(false);
  expect(replacePath("src/sub/note", "src", "doc")).toBe("doc/sub/note");
});
