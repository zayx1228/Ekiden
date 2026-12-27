import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type * as FsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, win32 } from "node:path";

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import type { WorkflowExecution } from "../src/execution.js";
import { runCommand } from "../src/process.js";
import { setupEnvironment } from "../src/worktree-setup.js";

const storeFs = vi.hoisted(() => ({
  allowed: new Set<string>(),
  stats: [] as string[],
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>();
  return {
    ...actual,
    realpath: async (path: string) => path,
    stat: (async (path: unknown) => {
      const target = String(path);
      storeFs.stats.push(target);
      if (!storeFs.allowed.has(target)) throw new Error("Unexpected filesystem access");
      return { isDirectory: () => true };
    }) as unknown as typeof FsPromises.stat,
  };
});

vi.mock("../src/process.js", () => ({ runCommand: vi.fn() }));

const storeEnvKeys = ["pnpm_config_store_dir", "npm_config_store_dir"] as const;
const originalEnv = storeEnvKeys.map((key) => [key, process.env[key]] as const);

beforeEach(() => {
  vi.clearAllMocks();
  storeFs.allowed.clear();
  storeFs.stats.length = 0;
  for (const key of storeEnvKeys) delete process.env[key];
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const [key, value] of originalEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function temporaryDirectory(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function writeStoreMetadata(project: string, storeDir: string) {
  mkdirSync(join(project, "node_modules"), { recursive: true });
  writeFileSync(join(project, "node_modules", ".modules.yaml"), `storeDir: ${storeDir}\n`);
  writeFileSync(
    join(project, ".pnpm-workspace-state-v1.json"),
    JSON.stringify({ settings: { storeDir } }),
  );
}

function setupContext(project: string, root: string, cwd: string) {
  const log = vi.fn();
  const signal = new AbortController().signal;
  const execution = {
    store: { directory: "C:\\state" },
    run: { cwd, root, initial: { worktree: { project } } },
    control: { signal, log },
  } as unknown as Pick<WorkflowExecution, "run" | "control" | "store">;
  return { execution, signal };
}

function otherDrive(path: string) {
  const root = win32.parse(path).root;
  return /^c:/i.test(root) ? "D:" : "C:";
}

describe("worktree setup store trust boundary", () => {
  it.each([
    ["a matching local path", (project: string) => join(project, "unrelated-store", "v10")],
    ["a UNC path", () => "\\\\server\\share\\ekiden-store\\v10"],
    ["a mixed-separator UNC path", () => "\\/server/share/ekiden-store\\v10"],
    ["a reversed mixed-separator UNC path", () => "/\\server/share\\ekiden-store/v10"],
  ])("ignores writable store metadata pointing to %s", async (_, metadataStore) => {
    const project = temporaryDirectory("ekiden-store-trust-");
    const storeDir = metadataStore(project);
    if (!/^[\\/]{2}/.test(storeDir)) mkdirSync(storeDir, { recursive: true });
    writeStoreMetadata(project, storeDir);

    const versioned = join(temporaryDirectory("ekiden-store-"), "v10");
    storeFs.allowed.add(versioned);
    const root = otherDrive(project) + "\\checkout";
    const cwd = root + "\\sub\\round";
    vi.mocked(runCommand).mockResolvedValueOnce({
      code: 0,
      stdout: Buffer.from(versioned + "\n"),
      stderr: "",
    });
    const local = process.platform === "win32" ? project : "D:" + win32.normalize(project);
    const { execution, signal } = setupContext(local, root, cwd);

    const env = await setupEnvironment(["pnpm", "install"], execution, "win32");

    expect(env).toMatchObject({
      pnpm_config_store_dir: dirname(versioned),
      npm_config_store_dir: dirname(versioned),
    });
    expect(runCommand).toHaveBeenCalledTimes(1);
    expect(runCommand).toHaveBeenCalledWith(
      ["pnpm", "store", "path", "--offline"],
      win32.join(local, win32.relative(root, cwd)),
      signal,
    );
    expect(storeFs.stats).toEqual([versioned]);
  });

  it("prefers explicit store configuration over metadata with a network path", async () => {
    const project = temporaryDirectory("ekiden-store-trust-");
    writeStoreMetadata(project, "\\\\server\\share\\ekiden-store\\v10");
    const root = otherDrive(project) + "\\checkout";
    const { execution } = setupContext(project, root, root + "\\round");

    expect(
      await setupEnvironment(
        ["pnpm", "install", "--store-dir", "/explicit/store"],
        execution,
        "win32",
      ),
    ).toBeUndefined();
    expect(runCommand).not.toHaveBeenCalled();
    expect(storeFs.stats).toEqual([]);
  });

  it.each([
    "\\\\server\\share\\v10",
    "//server/share/v10",
    "\\/server/share/v10",
    "/\\server/share/v10",
  ])("rejects a network store path returned by lookup (%s)", async (networkStore) => {
    vi.mocked(runCommand).mockResolvedValueOnce({
      code: 0,
      stdout: Buffer.from(networkStore + "\n"),
      stderr: "",
    });
    const { execution } = setupContext("D:\\project", "C:\\checkout", "C:\\checkout\\round");

    expect(await setupEnvironment(["pnpm", "install"], execution, "win32")).toBeUndefined();
    expect(runCommand).toHaveBeenCalledTimes(1);
    expect(storeFs.stats).toEqual([]);
  });

  it("does not look outside the source project", async () => {
    vi.mocked(runCommand).mockResolvedValue({ code: 1, stdout: Buffer.alloc(0), stderr: "" });
    const { execution } = setupContext("D:\\project", "C:\\checkout", "C:\\checkout\\..\\outside");

    expect(await setupEnvironment(["pnpm", "install"], execution, "win32")).toBeUndefined();
    expect(runCommand).not.toHaveBeenCalled();
    expect(storeFs.stats).toEqual([]);
  });

  it("keeps ordinary same-drive installs unchanged with writable metadata present", async () => {
    const project = temporaryDirectory("ekiden-store-trust-");
    writeStoreMetadata(project, "\\\\server\\share\\ekiden-store\\v10");
    const platform = process.platform === "win32" ? "win32" : "linux";
    const root = platform === "win32" ? win32.join(win32.parse(project).root, "checkout") : project;
    const { execution } = setupContext(project, root, join(root, "round"));

    expect(await setupEnvironment(["pnpm", "install"], execution, platform)).toBeUndefined();
    expect(runCommand).not.toHaveBeenCalled();
    expect(storeFs.stats).toEqual([]);
  });
});
