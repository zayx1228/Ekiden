import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { expect, it } from "vitest";

import {
  createProjectCommit,
  gitCommit,
  gitOverview,
  listProject,
  previewFile,
  projectFileIndex,
  saveProjectText,
  setProjectStaged,
  workingDiff,
} from "../src/desktop/project.js";

it("reads nested project files and the actual Git merge graph and patches", async () => {
  const temp = await realpath(tmpdir());
  const fixture = await mkdtemp(join(temp, "ekiden-workbench-"));
  const root = join(fixture, "project");
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.hooksPath=" + join(fixture, "hooks"),
        ...args,
      ],
      { cwd: root, encoding: "utf8", stdio: "pipe" },
    );
  const signal = AbortSignal.timeout(20_000);
  try {
    await mkdir(root);
    await mkdir(join(root, "src"));
    await writeFile(join(root, "src", "entry.ts"), "export const value = 1;\n");
    await writeFile(join(root, "cover.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    await writeFile(join(root, "unknown.bin"), Buffer.from([0, 255, 0]));
    await writeFile(join(root, ".gitignore"), "ignored.txt\n");
    await writeFile(join(root, "ignored.txt"), "ignored");
    await writeFile(join(fixture, "outside.txt"), "private");
    git("init", "-b", "main");
    expect((await gitOverview(root, signal)).graph).toEqual([]);
    git("add", ".");
    git("commit", "-m", "Initial");
    git("switch", "-c", "feature");
    await writeFile(join(root, "src", "entry.ts"), "export const value = 2;\n");
    git("add", "src/entry.ts");
    git("commit", "-m", "Change value");
    git("switch", "main");
    await writeFile(join(root, "README.md"), "# Workbench\n");
    git("add", "README.md");
    git("commit", "-m", "Add README");
    git("merge", "--no-ff", "-m", "Merge feature", "feature");
    await writeFile(join(root, "src", "entry.ts"), "export const value = 3;\n");
    git("add", "src/entry.ts");
    await writeFile(join(root, "src", "entry.ts"), "export const value = 4;\n");
    await writeFile(join(root, "src", "new.txt"), "new file");
    await expect(listProject(root, "")).resolves.toMatchObject({
      entries: expect.arrayContaining([
        expect.objectContaining({ kind: "directory", path: "src" }),
      ]),
    });
    expect((await listProject(root, "")).entries.some((item) => item.name === ".git")).toBe(false);
    await expect(previewFile(root, "src/entry.ts")).resolves.toMatchObject({
      kind: "text",
      text: expect.stringContaining("value = 4"),
    });
    await expect(previewFile(root, "unknown.bin")).resolves.toMatchObject({ kind: "unavailable" });
    await expect(previewFile(root, "cover.png")).resolves.toMatchObject({
      kind: "image",
      src: expect.stringMatching(/^data:image\/png;base64,/),
    });
    await expect(previewFile(root, "../outside.txt")).rejects.toThrow(/路径/);
    await expect(previewFile(root, "src/..\\..\\outside.txt")).rejects.toThrow(/路径/);
    await expect(listProject(root, ".git")).rejects.toThrow(/路径/);
    await symlink(fixture, join(root, "outside"), "junction").catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "EPERM" && error.code !== "EACCES") throw error;
      },
    );
    await expect(previewFile(root, "outside/outside.txt")).rejects.toThrow();
    const index = await projectFileIndex(root, signal);
    expect(index).toContain("src/new.txt");
    expect(index).not.toContain("ignored.txt");
    const result = await gitOverview(root, signal);
    expect(result.changes).toContainEqual({ path: "src/entry.ts", status: "MM" });
    const merge = result.graph.find((row) => row.subject === "Merge feature");
    expect(merge?.parents).toHaveLength(2);
    expect(merge?.parents.every((id) => result.graph.some((row) => row.id === id))).toBe(true);
    expect(merge?.refs).toContain("HEAD -> main");
    await expect(gitCommit(root, merge?.id, signal)).resolves.toContain("+export const value = 2;");
    expect(await workingDiff(root, "src/entry.ts", signal)).toMatch(
      /已暂存[\s\S]*\+export const value = 3;[\s\S]*未暂存[\s\S]*\+export const value = 4;/,
    );
  } finally {
    if (dirname(fixture) === temp && basename(fixture).startsWith("ekiden-workbench-")) {
      await rm(fixture, { recursive: true, force: true });
    }
  }
}, 24_000);

it("saves complete text without overwriting external changes and commits only the staged content", async () => {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, "ekiden-editor-"));
  const file = "file [1].txt";
  const location = join(root, file);
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: "pipe" });
  const signal = AbortSignal.timeout(20_000);
  const bytes = (text: string) =>
    Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);
  try {
    git("init", "-b", "main");
    git("config", "user.name", "Editor Fixture");
    git("config", "user.email", "editor@example.invalid");
    git("config", "commit.gpgsign", "false");
    git("config", "core.hooksPath", join(root, ".git", "disabled-hooks"));
    await writeFile(location, bytes("original\r\n"));
    const preview = await previewFile(root, file);
    expect(preview).toMatchObject({
      kind: "text",
      text: "original\r\n",
      revision: expect.any(String),
    });
    if (preview.kind !== "text" || !preview.revision) throw new Error("Expected an editable file");
    const change = {
      root,
      path: file,
      revision: preview.revision,
      text: "revised\r\nsecond line\r\n",
    };
    const saved = await saveProjectText(root, change);
    expect(await readFile(location)).toEqual(bytes(change.text));
    await writeFile(location, bytes("external\r\n"));
    await expect(
      saveProjectText(root, { ...change, revision: saved.revision ?? "" }),
    ).rejects.toThrow(/磁盘文件已变更/);
    expect(await readFile(location)).toEqual(bytes("external\r\n"));

    await setProjectStaged(root, { root, path: file, staged: true }, signal);
    expect((await gitOverview(root, signal)).stagedCount).toBe(1);
    await setProjectStaged(root, { root, path: file, staged: false }, signal);
    expect((await gitOverview(root, signal)).changes).toContainEqual({ path: file, status: "??" });
    await setProjectStaged(root, { root, path: file, staged: true }, signal);
    const oldIndex = await gitOverview(root, signal);
    await setProjectStaged(root, { root, path: file, staged: false }, signal);
    await expect(
      createProjectCommit(
        root,
        { root, message: "Stale index", revision: oldIndex.stagedRevision },
        signal,
      ),
    ).rejects.toThrow(/暂存区已变更/);
    await setProjectStaged(root, { root, path: file, staged: true }, signal);
    await writeFile(join(root, "leave-untracked.txt"), "untracked");
    await writeFile(location, bytes("after staging\r\n"));
    const index = await gitOverview(root, signal);
    const hash = await createProjectCommit(
      root,
      { root, message: "Save one staged file", revision: index.stagedRevision },
      signal,
    );
    expect(git("show", "--format=%h", "--name-only", "HEAD").trim()).toBe(hash + "\n\n" + file);
    expect(git("show", "HEAD:" + file)).toBe(bytes("external\r\n").toString("utf8"));
    expect((await gitOverview(root, signal)).changes).toEqual([
      { status: " M", path: file },
      { status: "??", path: "leave-untracked.txt" },
    ]);
    await setProjectStaged(root, { root, path: file, staged: true }, signal);
    await setProjectStaged(root, { root, path: file, staged: false }, signal);
    expect((await gitOverview(root, signal)).stagedCount).toBe(0);
  } finally {
    if (dirname(root) === temp && basename(root).startsWith("ekiden-editor-")) {
      await rm(root, { recursive: true, force: true });
    }
  }
}, 25_000);
