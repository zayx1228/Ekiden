import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as delay } from "node:timers/promises";

const windows = process.platform === "win32";

export interface FindExecutableOptions {
  platform?: NodeJS.Platform;
  path?: string;
}

export function findExecutable(
  name: string,
  cwd: string,
  scripts = false,
  options: FindExecutableOptions = {},
): string | undefined {
  const platform = options.platform ?? process.platform;
  const isWindows = platform === "win32";
  const extensions =
    isWindows && !/\.[a-z\d]+$/i.test(name)
      ? scripts
        ? [".exe", ".cmd", ".bat"]
        : [".exe"]
      : [""];
  const pathValue = options.path ?? process.env.PATH ?? "";
  const paths =
    isAbsolute(name) || /[\\/]/.test(name)
      ? [resolve(cwd, name)]
      : pathValue
          .split(delimiter)
          .filter(Boolean)
          .map((dir) => join(dir, name));
  for (const path of paths) {
    for (const extension of extensions) {
      const candidate = path + extension;
      if (!existsSync(candidate)) continue;
      if (platform === "darwin") {
        try {
          if (!statSync(candidate).isFile()) continue;
          accessSync(candidate, constants.X_OK);
        } catch {
          continue;
        }
      }
      return candidate;
    }
  }
  return undefined;
}

export class ExecutableNotFound extends Error {
  constructor(name: string) {
    super("Executable not found: " + name);
  }
}

export function executable(name: string, cwd: string, scripts = false): string {
  const found = findExecutable(name, cwd, scripts);
  if (!found) throw new ExecutableNotFound(name);
  return found;
}

export class Child {
  readonly process: ChildProcessWithoutNullStreams;
  readonly closed: Promise<number | null>;
  settled = false;

  constructor(file: string, args: readonly string[], cwd: string, env = process.env) {
    this.process = spawn(file, args, { cwd, env, windowsHide: true, detached: !windows });
    this.process.stdin.on("error", () => {});
    this.closed = new Promise((resolve, reject) => {
      this.process.once("error", (error) => {
        this.settled = true;
        reject(error);
      });
      this.process.once("close", (code) => {
        this.settled = true;
        resolve(code);
      });
    });
    // Spawn errors may arrive before the first reader is attached.
    void this.closed.catch(() => {});
  }

  async stop(graceMs = 0): Promise<boolean> {
    this.process.stdin.end();
    const pid = this.process.pid;
    if (graceMs && (await this.waitForClose(graceMs))) return true;
    if (this.settled || pid === undefined) return true;

    if (windows) {
      const taskkill = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
      await new Promise<void>((resolve) => {
        const killer = spawn(taskkill, ["/PID", String(pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
          timeout: 2500,
        });
        killer.once("error", () => resolve());
        killer.once("close", () => resolve());
      });
    } else {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        /* Already exited. */
      }
    }
    return this.waitForClose(2500);
  }

  private async waitForClose(ms: number): Promise<boolean> {
    const timeout = new AbortController();
    try {
      return await Promise.race([
        this.closed.then(
          () => true,
          () => true,
        ),
        delay(ms, false, { signal: timeout.signal, ref: false }),
      ]);
    } finally {
      timeout.abort();
    }
  }
}

export class ProcessStopped extends Error {
  constructor(readonly stopped: boolean) {
    super(stopped ? "Command cancelled or timed out" : "Could not confirm command cleanup");
  }
}

export async function runCommand(
  command: readonly string[],
  cwd: string,
  signal: AbortSignal,
  onOutput?: (line: string) => void,
  maxBytes = 64 * 1024,
  env?: NodeJS.ProcessEnv,
  input?: string | Buffer,
): Promise<{ code: number | null; signal?: NodeJS.Signals; stdout: Buffer; stderr: string }> {
  signal.throwIfAborted();
  const [name, ...args] = command;
  if (!name) throw new Error("Missing command");
  const path = executable(name, cwd, true);
  const batch = windows && /\.(cmd|bat)$/i.test(path);
  // cmd expands shell metacharacters even when invoked indirectly. Batch shims are
  // supported only with ordinary package-manager arguments.
  if (
    batch &&
    (!/^[\p{L}\p{N} _./:\\()+[\]-]+$/u.test(path) ||
      !args.every((arg) => /^[a-z\d_./:@=+-]+$/i.test(arg)))
  ) {
    throw new Error("Use a native executable for these Windows command arguments");
  }

  const child = batch
    ? new Child(
        join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe"),
        ["/d", "/c", "call", path, ...args],
        cwd,
        env,
      )
    : new Child(path, args, cwd, env);
  child.process.stdin.end(input);
  const chunks: Buffer[] = [];
  let bytes = 0;
  let stderr = "";
  const decoder = new StringDecoder("utf8");
  child.process.stdout.on("data", (chunk: Buffer) => {
    if (bytes < maxBytes) chunks.push(chunk.subarray(0, maxBytes - bytes));
    bytes += chunk.length;
    if (onOutput) onOutput(decoder.write(chunk));
  });
  child.process.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-8192);
  });
  if (onOutput) {
    child.process.stdout.on("end", () => {
      const remaining = decoder.end();
      if (remaining) onOutput(remaining);
    });
    child.process.stderr.on("data", (chunk: string) => onOutput(chunk));
  }
  let abort = () => {};
  try {
    const cancelled = new Promise<null>((resolve) => {
      abort = () => resolve(null);
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
    });
    const code = await Promise.race([child.closed, cancelled]);
    if (signal.aborted) throw new ProcessStopped(await child.stop());
    if (!onOutput && bytes > maxBytes) throw new Error("Command output exceeds the capture limit");
    return {
      code,
      ...(child.process.signalCode && { signal: child.process.signalCode }),
      stdout: Buffer.concat(chunks),
      stderr,
    };
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
