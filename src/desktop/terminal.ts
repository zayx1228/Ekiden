import { t } from "../i18n.js";
import { randomUUID } from "node:crypto";
import { basename, isAbsolute, join, relative, sep } from "node:path";

import { spawn, type IPty } from "node-pty";
import { z } from "zod";

import { findExecutable } from "../process.js";
import type { TerminalEvent } from "./contracts.js";

const dimensions = { cols: z.int().min(2).max(500), rows: z.int().min(1).max(200) };
const sizeSchema = z.strictObject(dimensions);
const resize = sizeSchema.extend({ id: z.uuid() });
const input = z.strictObject({ id: z.uuid(), data: z.string().max(256 * 1024) });
const ack = z.strictObject({
  id: z.uuid(),
  size: z
    .int()
    .nonnegative()
    .max(4 * 1024 * 1024),
});

function shellFor(cwd: string) {
  if (process.platform === "win32") {
    return {
      file:
        findExecutable("pwsh", cwd) ??
        join(
          process.env.SystemRoot ?? "C:\\Windows",
          "System32",
          "WindowsPowerShell",
          "v1.0",
          "powershell.exe",
        ),
      args: ["-NoLogo"],
    };
  }
  const shell = process.env.SHELL;
  const fallback = process.platform === "darwin" ? "/bin/zsh" : "/bin/sh";
  return { file: shell && isAbsolute(shell) ? shell : fallback, args: ["-i"] };
}

interface Session {
  id: string;
  cwd: string;
  process: IPty;
  pending: number;
  paused: boolean;
}

// Like OpenCode's PTY adapter, this keeps the native shell behind a narrow
// write/resize/dispose interface. A single desktop window owns the session.
export class DesktopTerminal {
  private current: Session | undefined;

  constructor(private readonly publish: (event: TerminalEvent) => void) {}

  get active() {
    return !!this.current;
  }

  uses(root: string) {
    if (!this.current) return false;
    const path = relative(root, this.current.cwd);
    return !isAbsolute(path) && path !== ".." && !path.startsWith(".." + sep);
  }

  start(cwd: string, value: unknown) {
    if (this.current) throw new Error(t("已有终端正在运行。"));
    const size = sizeSchema.parse(value);
    const { file, args } = shellFor(cwd);
    const id = randomUUID();
    const processHandle = spawn(file, args, {
      ...size,
      cwd,
      name: "xterm-256color",
      env: { ...process.env, TERM: "xterm-256color", COLORTERM: "truecolor" },
      useConptyDll: process.platform === "win32",
    });
    const session = { id, cwd, process: processHandle, pending: 0, paused: false };
    this.current = session;
    processHandle.onData((data) => {
      if (this.current !== session) return;
      session.pending += data.length;
      if (!session.paused && session.pending > 128 * 1024) {
        session.paused = true;
        processHandle.pause();
      }
      this.publish({ id, type: "data", data });
    });
    processHandle.onExit(({ exitCode }) => {
      if (this.current !== session) return;
      this.current = undefined;
      this.publish({ id, type: "exit", code: exitCode });
    });
    return { id, cwd, shell: basename(file) };
  }

  write(value: unknown) {
    const { id, data } = input.parse(value);
    if (this.current?.id === id) this.current.process.write(data);
  }

  resize(value: unknown) {
    const { id, cols, rows } = resize.parse(value);
    if (this.current?.id === id) this.current.process.resize(cols, rows);
  }

  acknowledge(value: unknown) {
    const { id, size } = ack.parse(value);
    const session = this.current;
    if (!session || session.id !== id) return;
    session.pending = Math.max(0, session.pending - size);
    if (session.paused && session.pending < 32 * 1024) {
      session.paused = false;
      session.process.resume();
    }
  }

  stop(value?: unknown) {
    const session = this.current;
    if (!session || (value !== undefined && z.uuid().parse(value) !== session.id)) return;
    if (session.paused) session.process.resume();
    session.process.kill();
    this.current = undefined;
  }
}
