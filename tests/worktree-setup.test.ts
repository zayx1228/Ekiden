import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { realpath } from "node:fs/promises";
import type * as FsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import type { WorkflowExecution } from "../src/execution.js";
import type * as Processes from "../src/process.js";
import { ProcessStopped, runCommand } from "../src/process.js";
import { prepareWorktree, setupEnvironment } from "../src/worktree-setup.js";

vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof FsPromises>()),
  realpath: vi.fn(async (path: string) => path),
}));
vi.mock("../src/process.js", async (original) => ({
  ...(await original<typeof Processes>()),
  runCommand: vi.fn(),
}));
vi.mock("../src/workflow-checkout.js", () => ({
  checkHandoff: vi.fn(async () => {}),
}));

const storeEnvKeys = ["pnpm_config_store_dir", "npm_config_store_dir"] as const;
const originalEnv = storeEnvKeys.map((key) => [key, process.env[key]] as const);
const explicitStoreCases: { label: string; command: string[]; env?: string }[] = [
  { label: "command store-dir", command: ["pnpm", "install", "--store-dir", "/explicit/store"] },
  {
    label: "command config.store-dir",
    command: ["pnpm.cmd", "i", "--config.store-dir=/explicit/store"],
  },
  { label: "pnpm environment", command: ["pnpm", "install"], env: "pnpm_config_store_dir" },
  { label: "npm environment", command: ["pnpm", "install"], env: "npm_config_store_dir" },
];

beforeEach(() => {
  vi.resetAllMocks();
  for (const key of storeEnvKeys) delete process.env[key];
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const [key, value] of originalEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function versionedStore() {
  const root = mkdtempSync(join(tmpdir(), "ekiden-pnpm-store-"));
  const versioned = join(root, "v10");
  mkdirSync(versioned);
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return { root, versioned };
}

function setupContext(project: string, root: string, cwd: string) {
  const log = vi.fn();
  const signal = new AbortController().signal;
  const execution = {
    store: { directory: "C:\\state" },
    run: { cwd, root, initial: { worktree: { project } } },
    control: { signal, log },
  } as unknown as Pick<WorkflowExecution, "run" | "control" | "store">;
  return { execution, log, signal };
}

function prepareContext(project: string, root: string, cwd: string, commands: string[][]) {
  const log = vi.fn();
  const signal = new AbortController().signal;
  const begin = vi.fn();
  const settle = vi.fn();
  const beforeStart = vi.fn();
  const execution = {
    run: {
      cwd,
      root,
      phase: "plan",
      initial: { fingerprint: "same", worktree: { project } },
      checkpoint: { fingerprint: "same" },
      options: { config: { autopilotWorktreeSetup: commands } },
      autopilot: {
        round: 1,
        deadline: Date.now() + 60_000,
        branch: "refs/heads/main",
        prepareWorktree: true,
      },
    },
    store: { directory: "C:\\state" },
    control: {
      signal,
      log,
      beforeStart,
      expiresAt: () => Date.now() + 60_000,
    },
    begin,
    settle,
  } as unknown as WorkflowExecution;
  return { execution, begin, settle };
}

describe("worktree setup pnpm store reuse", () => {
  it.each(explicitStoreCases)(
    "prefers explicit store configuration over cross-drive lookup ($label)",
    async ({ command, env }) => {
      if (env) vi.stubEnv(env, "/explicit/store");
      const { execution } = setupContext("C:\\project", "D:\\worktree", "D:\\worktree\\round");
      expect(await setupEnvironment(command, execution, "win32")).toBeUndefined();
      expect(runCommand).not.toHaveBeenCalled();
    },
  );

  it.each([
    { tool: "pnpm", action: "install" },
    { tool: "pnpm.cmd", action: "i" },
  ])(
    "locates the source project's store for a cross-drive $tool $action",
    async ({ tool, action }) => {
      const { root, versioned } = versionedStore();
      vi.mocked(runCommand).mockResolvedValueOnce({
        code: 0,
        stdout: Buffer.from(versioned + "\n"),
        stderr: "",
      });
      const { execution, log, signal } = setupContext(
        "C:\\project",
        "D:\\checkout",
        "D:\\checkout\\sub\\round",
      );
      const env = await setupEnvironment([tool, action], execution, "win32");
      expect(runCommand).toHaveBeenCalledWith(
        [tool, "store", "path", "--offline"],
        "C:\\project\\sub\\round",
        signal,
      );
      expect(env).toMatchObject({
        pnpm_config_store_dir: root,
        npm_config_store_dir: root,
      });
      expect(env).not.toBe(process.env);
      expect(process.env.pnpm_config_store_dir).toBeUndefined();
      expect(process.env.npm_config_store_dir).toBeUndefined();
      expect(log).toHaveBeenCalledWith(
        "worktree-setup",
        "Reusing the project's pnpm store across drives.",
      );
    },
  );

  it("does not invent a store override for same-drive installs", async () => {
    const { execution } = setupContext("C:\\project", "C:\\worktree", "C:\\worktree\\round");
    expect(await setupEnvironment(["pnpm", "install"], execution, "win32")).toBeUndefined();
    expect(runCommand).not.toHaveBeenCalled();
  });

  function nested() {
    const first = "c:\\state\\worktrees\\one";
    const second = "c:\\state\\worktrees\\two";
    const project = "d:\\original";
    const root = "c:\\state\\worktrees\\three";
    const { execution } = setupContext(second, root, root + "\\pkg");
    execution.store.recordedWorktree = vi.fn((path: string) => {
      if (path === second) return { root: second, project: first, branch: "ekiden/two" };
      if (path === first) return { root: first, project, branch: "ekiden/one" };
    });
    const { root: cache, versioned } = versionedStore();
    const common = project + "\\.git";
    const listing = [first, second]
      .map(
        (dir, i) =>
          "worktree " + dir + "\0branch refs/heads/ekiden/" + (i ? "two" : "one") + "\0\0",
      )
      .join("");
    vi.mocked(runCommand).mockImplementation(async (argv, cwd) => {
      const output =
        argv[0] === "pnpm" ? versioned : argv.includes("worktree") ? listing : common + "\n" + cwd;
      return { code: 0, stdout: Buffer.from(output), stderr: "" };
    });
    return { execution, first, second, project, cache };
  }

  it("follows two verified checkout records to the original install directory", async () => {
    const { execution, cache, project } = nested();
    expect(await setupEnvironment(["pnpm", "install"], execution, "win32")).toMatchObject({
      pnpm_config_store_dir: cache,
      npm_config_store_dir: cache,
    });
    expect(runCommand).toHaveBeenLastCalledWith(
      ["pnpm", "store", "path", "--offline"],
      project + "\\pkg",
      execution.control.signal,
    );
  });

  it.each(["unregistered", "cycle", "stale", "junction", "network"] as const)(
    "does not run pnpm in an untrusted checkout (%s)",
    async (problem) => {
      const { execution, project, second } = nested();
      const origin = vi.mocked(execution.store.recordedWorktree);
      if (problem === "unregistered") origin.mockReturnValueOnce(undefined);
      if (problem === "cycle")
        origin.mockReturnValueOnce({ root: second, project: second, branch: "ekiden/two" });
      if (problem === "stale")
        origin.mockReturnValueOnce({ root: second, project, branch: "different" });
      if (problem === "network")
        origin.mockReturnValueOnce({
          root: second,
          project: "\\\\host\\share",
          branch: "ekiden/two",
        });
      if (problem === "junction")
        vi.mocked(realpath).mockImplementation(async (path) =>
          path === project + "\\pkg" ? "d:\\outside" : String(path),
        );
      expect(await setupEnvironment(["pnpm", "i"], execution, "win32")).toBeUndefined();
      expect(vi.mocked(runCommand).mock.calls.some(([argv]) => argv[0] === "pnpm")).toBe(false);
    },
  );

  it("propagates unconfirmed Git exits without starting another command", async () => {
    const { execution } = nested();
    vi.mocked(runCommand).mockResolvedValueOnce({
      code: null,
      stdout: Buffer.alloc(0),
      stderr: "",
    });
    await expect(setupEnvironment(["pnpm", "i"], execution, "win32")).rejects.toEqual(
      new ProcessStopped(false),
    );
    expect(runCommand).toHaveBeenCalledTimes(1);
  });

  it("retries only a confirmed cache miss with the unchanged offline command and default store", async () => {
    const { versioned } = versionedStore();
    const command = ["pnpm", "install", "--offline", "--frozen-lockfile"];
    const { execution } = prepareContext("D:\\project", "C:\\checkout", "C:\\checkout", [command]);
    execution.run.options.madRun = true;
    const runner = vi.mocked(runCommand);
    runner
      .mockResolvedValueOnce({ code: 0, stdout: Buffer.from(versioned), stderr: "" })
      .mockImplementation(async (_, __, ___, output) => {
        output?.("ERR_PNPM_NO_OFFLINE_TARBALL");
        return { code: 1, stdout: Buffer.alloc(0), stderr: "" };
      });
    await expect(prepareWorktree(execution, "win32")).rejects.toMatchObject({
      kind: "configuration",
      stopped: true,
    });
    const cursor = execution.run.autopilot!.setup!;
    expect(cursor).toMatchObject({ next: 0, retries: 1, useDefaultStore: true });
    expect(cursor.retryAt).toBeGreaterThan(0);
    cursor.retryAt = Date.now();
    await expect(prepareWorktree(execution, "win32")).rejects.toMatchObject({
      kind: "configuration",
    });
    expect(cursor.retryAt).toBeUndefined();
    expect(cursor.useDefaultStore).toBeUndefined();
    expect(runner.mock.calls.map(([cmd]) => cmd)).toEqual([
      ["pnpm", "store", "path", "--offline"],
      command,
      command,
    ]);
    expect(runner.mock.calls[1]![5]).toHaveProperty("pnpm_config_store_dir");
    expect(runner.mock.calls[2]![5]).toBeUndefined();
    runner
      .mockResolvedValueOnce({ code: 0, stdout: Buffer.from(versioned), stderr: "" })
      .mockResolvedValueOnce({ code: 0, stdout: Buffer.alloc(0), stderr: "" });
    await prepareWorktree(execution, "win32");
    expect(runner.mock.calls[4]![5]).toHaveProperty("pnpm_config_store_dir");
    expect(execution.run.autopilot?.prepareWorktree).toBeUndefined();
  });

  it("applies the reused store environment only to the install subprocess", async () => {
    const { root: storeParent, versioned } = versionedStore();
    const commands = [
      ["pnpm", "install"],
      ["pnpm", "test"],
    ];
    const { execution, begin, settle } = prepareContext(
      "C:\\project",
      "D:\\checkout",
      "D:\\checkout\\round",
      commands,
    );
    const gh = vi.mocked(runCommand);
    gh.mockImplementation(async (command) => {
      if (command[0] === "pnpm" && command[1] === "store")
        return { code: 0, stdout: Buffer.from(versioned + "\n"), stderr: "" };
      return { code: 0, stdout: Buffer.alloc(0), stderr: "" };
    });

    await prepareWorktree(execution, "win32");

    expect(gh).toHaveBeenCalledTimes(3);
    const lookup = gh.mock.calls[0]!;
    expect(lookup[0]).toEqual(["pnpm", "store", "path", "--offline"]);
    expect(lookup[1]).toBe("C:\\project\\round");
    expect(lookup[5]).toBeUndefined();
    const install = gh.mock.calls[1]!;
    expect(install[0]).toEqual(["pnpm", "install"]);
    expect(install[1]).toBe("D:\\checkout\\round");
    expect(install[5]).toMatchObject({
      pnpm_config_store_dir: storeParent,
      npm_config_store_dir: storeParent,
    });
    const subsequent = gh.mock.calls[2]!;
    expect(subsequent[0]).toEqual(["pnpm", "test"]);
    expect(subsequent[5]).toBeUndefined();
    expect(process.env.pnpm_config_store_dir).toBeUndefined();
    expect(process.env.npm_config_store_dir).toBeUndefined();
    expect(begin).toHaveBeenCalledTimes(2);
    expect(settle).toHaveBeenCalledTimes(2);
    expect(execution.run.autopilot?.prepareWorktree).toBeUndefined();
    expect(execution.run.autopilot?.setup).toBeUndefined();
  });
});
