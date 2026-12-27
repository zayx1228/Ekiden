import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import * as runtime from "../src/runtime.js";
import { addRun, entry, logPath, logs, state, tempRoot, writeLog } from "./helpers/logs.js";

beforeEach(() => {
  vi.spyOn(runtime, "createAdapters").mockImplementation(() => {
    throw new Error("logs must not initialize agents");
  });
});
afterEach(() => {
  try {
    expect(runtime.createAdapters).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
  }
});

function rawState(directory: string) {
  const db = new DatabaseSync(join(directory, "runs.sqlite"), { readOnly: true });
  try {
    return {
      runs: db
        .prepare(
          "SELECT id, root, owner, cancel_requested, cancel_version, cruise_worker, data FROM runs ORDER BY id",
        )
        .all(),
      attempts: db.prepare("SELECT id, run_id, state, data FROM attempts ORDER BY id").all(),
      edits: db.prepare("SELECT root, owner FROM workspace_edits ORDER BY root, owner").all(),
    };
  } finally {
    db.close();
  }
}

const records = [
  entry(1, "route", "命中"),
  entry(2, "output", "other"),
  entry(3, "result", "命中"),
];
const content = records.join("\n") + "\n";
const filters = [
  "--event",
  "route",
  "--event",
  "result",
  "--message",
  "命中",
  "--contains",
  "命中",
  "--since",
  "2026-01-01T00:00:01Z",
  "--until",
  "2026-01-01T00:00:03Z",
];

async function checkQueries(directory: string, id: string) {
  const query = (...args: string[]) => logs(directory, id, ...args);
  expect(await query()).toBe(content);
  expect(await query("--head", "1", ...filters)).toBe(records[0] + "\n");
  expect(await query("--tail", "1", ...filters)).toBe(records[2] + "\n");
  expect(await query("--count", ...filters)).toBe("2\n");
  expect(await query("--event-summary", "--message", "命中")).toBe('{"result":1,"route":1}\n');
}

it("distinguishes an absent database, an unknown run and a missing log", async () => {
  const f = state();
  const dir = join(tempRoot(), "missing");
  const run = addRun(f);
  for (const args of [
    [],
    filters,
    ["--head", "1"],
    ["--tail", "2"],
    ["--count"],
    ["--event-summary"],
  ]) {
    for (const directory of [dir, f.directory]) {
      await expect(logs(directory, "missing-run", ...args)).rejects.toThrow(
        "Run not found: missing-run",
      );
    }
    const expected = args[0] === "--count" ? "0\n" : args[0] === "--event-summary" ? "{}\n" : "";
    expect(await logs(f.directory, run.id, ...args)).toBe(expected);
  }
  expect(existsSync(dir)).toBe(false);
});

it("reads pre-migration logs without changing the schema or database bytes", async () => {
  const root = tempRoot();
  const directory = join(root, "state");
  mkdirSync(join(directory, "logs"), { recursive: true });
  const file = join(directory, "runs.sqlite");
  const runId = "legacy-log-run";
  const old = new DatabaseSync(file);
  try {
    old.exec(`
        CREATE TABLE runs (
          id TEXT PRIMARY KEY,
          root TEXT NOT NULL,
          owner INTEGER,
          data TEXT NOT NULL,
          cancel_requested INTEGER NOT NULL DEFAULT 0
        );
      `);
    old
      .prepare("INSERT INTO runs (id, root, owner, data, cancel_requested) VALUES (?, ?, ?, ?, ?)")
      .run(runId, join(root, "project"), null, JSON.stringify({ id: runId }), 1);
  } finally {
    old.close();
  }

  writeLog(directory, runId, content);
  const before = readFileSync(file);
  await checkQueries(directory, runId);
  expect(readFileSync(file)).toEqual(before);
  expect(readFileSync(logPath(directory, runId), "utf8")).toBe(content);
  expect(readdirSync(directory).sort()).toEqual(["logs", "runs.sqlite"]);
});

it("leaves current run data, leases, both logs and the workspace intact", async () => {
  const f = state();
  const target = addRun(f);
  const other = addRun(f, "other");
  const note = join(f.project, "note.txt");
  writeFileSync(note, "preserve");
  writeLog(f.directory, target.id, content);
  writeLog(f.directory, other.id, "unrelated");
  const before = rawState(f.directory);
  await checkQueries(f.directory, target.id);
  expect(rawState(f.directory)).toEqual(before);
  expect(readFileSync(logPath(f.directory, target.id), "utf8")).toBe(content);
  expect(readFileSync(logPath(f.directory, other.id), "utf8")).toBe("unrelated");
  expect(readdirSync(f.project)).toEqual(["note.txt"]);
  expect(readFileSync(note, "utf8")).toBe("preserve");
});
