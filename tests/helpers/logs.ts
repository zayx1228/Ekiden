import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { onTestFinished, vi } from "vitest";

import { program } from "../../src/cli.js";
import { optionsSchema } from "../../src/config.js";
import { Store } from "../../src/store.js";

export function tempRoot() {
  const root = mkdtempSync(join(tmpdir(), "ekiden-logs-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

export function state() {
  const root = tempRoot();
  const directory = join(root, "state");
  const project = join(root, "project");
  mkdirSync(project);
  const store = new Store(directory);
  onTestFinished(() => store.close());
  return { directory, project, store };
}

export function addRun(f: ReturnType<typeof state>, request = "Task") {
  const initial = { root: f.project, fingerprint: "initial", head: "a".repeat(40), changes: [] };
  const options = optionsSchema.parse({ config: {}, mode: "workflow", review: "always" });
  const run = f.store.create(f.project, initial, request, options);
  f.store.release(run);
  return run;
}

export function logPath(directory: string, id: string) {
  return join(directory, "logs", id + ".jsonl");
}

export function writeLog(directory: string, id: string, content: string) {
  writeFileSync(logPath(directory, id), content);
}

export function entry(second: number, event: unknown, message: unknown) {
  const at = `2026-01-01T00:00:${String(second).padStart(2, "0")}.000Z`;
  return JSON.stringify({ at, event, message });
}

export async function logs(directory: string, ...args: string[]) {
  const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  try {
    await program.parseAsync(["node", "cli.js", "--state-dir", directory, "logs", ...args]);
    return write.mock.calls
      .map(([chunk]) => (typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8")))
      .join("");
  } finally {
    write.mockRestore();
  }
}
