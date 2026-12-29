import { testRepository } from "./helpers/cruise-repository.js";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  add,
  options,
  workspace,
  rawState,
  humanCruiseIds,
  deadline,
} from "./helpers/cruise-history.js";

import type { AgentStatus } from "../src/adapters/types.js";
import { parseDuration, runAutopilot } from "../src/autopilot.js";
import { program } from "../src/cli.js";
import { configSchema } from "../src/config.js";
import { formatCruiseList } from "../src/report.js";
import * as runtime from "../src/runtime.js";
import { Store, type AutopilotRunSeed, type Run } from "../src/store.js";
import { registered, type Unregistered } from "./helpers/agents.js";

vi.setConfig({ testTimeout: 40_000 });

const base = realpathSync(tmpdir());
const cleanups: (() => void)[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const deadlineText = new Date(deadline).toISOString();
const commit = "c".repeat(40);

function state() {
  const root = mkdtempSync(join(base, "ekiden-status-"));
  const directory = join(root, "state");
  const store = new Store(directory);
  cleanups.push(() => {
    store.close();
    if (dirname(root) === base && basename(root).startsWith("ekiden-status-"))
      rmSync(root, { recursive: true, force: true });
  });
  return { root, directory, store };
}

/** Raw rows a read-only status query must never change. */

/** The cruise ids from one human-readable table, in display order. */

/** Count actual round decodes without coupling the test to Store's private methods. */
function countCruiseReads() {
  const reads = { rows: 0 };
  const parse = JSON.parse;
  vi.spyOn(JSON, "parse").mockImplementation((text, reviver) => {
    const value = parse(text, reviver);
    if (value?.autopilot?.id) reads.rows++;
    return value;
  });
  return reads;
}

function repo() {
  const { root, cwd, path, write, git } = testRepository({
    "docs/HANDOFF.md": "Status fixture notes.\n",
  });
  const directory = join(root, "state");
  const store = new Store(directory);
  cleanups.push(() => store.close());
  return { cwd, directory, store, path, write, git };
}

describe("status --cruises", () => {
  it("groups by cruise id and keeps only each cruise's newest round", () => {
    const f = state();
    const first = add(f.store, f.root, "cruise-a", 1);
    const second = add(f.store, f.root, "cruise-a", 2, { commits: 1, commit });
    const other = add(f.store, f.root, "cruise-b", 1, { maxRounds: 3 });

    const cruises = f.store.cruises();
    expect(cruises).toHaveLength(2);
    expect(cruises.map((cruise) => cruise.runId)).not.toContain(first.id);
    expect(cruises).toEqual([
      expect.objectContaining({
        cruiseId: "cruise-b",
        runId: other.id,
        round: 1,
        maxRounds: 3,
        completedRounds: 0,
        commits: 0,
        status: "succeeded",
        deadline: deadlineText,
        cancelRequested: false,
      }),
      expect.objectContaining({
        cruiseId: "cruise-a",
        runId: second.id,
        round: 2,
        maxRounds: 5,
        completedRounds: 1,
        commits: 2,
        status: "succeeded",
        deadline: deadlineText,
        cancelRequested: false,
      }),
    ]);
  });

  it("limits cruises after grouping, ordered by their newest round", () => {
    const f = state();
    expect(f.store.cruises(1)).toEqual([]);

    add(f.store, f.root, "cruise-a", 1);
    add(f.store, f.root, "cruise-b", 1);
    add(f.store, f.root, "cruise-c", 1);
    const b2 = add(f.store, f.root, "cruise-b", 2, { commits: 1, commit });
    const a2 = add(f.store, f.root, "cruise-a", 2, { commits: 1, commit });
    const c2 = add(f.store, f.root, "cruise-c", 2, { commits: 1, commit });

    expect(f.store.cruises().map((cruise) => cruise.runId)).toEqual([c2.id, a2.id, b2.id]);
    expect(f.store.cruises(1).map((cruise) => cruise.runId)).toEqual([c2.id]);
    expect(f.store.cruises(2).map((cruise) => cruise.runId)).toEqual([c2.id, a2.id]);
    expect(f.store.cruises(3).map((cruise) => cruise.runId)).toEqual([c2.id, a2.id, b2.id]);
    expect(f.store.cruises(99).map((cruise) => cruise.runId)).toEqual([c2.id, a2.id, b2.id]);
  });

  it("pages cruises after grouping, with no duplicates or gaps", () => {
    const f = state();
    add(f.store, f.root, "cruise-a", 1);
    add(f.store, f.root, "cruise-b", 1);
    add(f.store, f.root, "cruise-c", 1);
    const d1 = add(f.store, f.root, "cruise-d", 1);
    add(f.store, f.root, "cruise-e", 1);
    const c2 = add(f.store, f.root, "cruise-c", 2, { commits: 1, commit });
    const a2 = add(f.store, f.root, "cruise-a", 2, { commits: 1, commit });
    const e2 = add(f.store, f.root, "cruise-e", 2, { commits: 1, commit });
    const b2 = add(f.store, f.root, "cruise-b", 2, { commits: 1, commit });

    const all = f.store.cruises();
    expect(all.map((cruise) => cruise.runId)).toEqual([b2.id, e2.id, a2.id, c2.id, d1.id]);
    expect(f.store.cruises(99, 0)).toEqual(all);

    const before = f.store.describe(b2.id);
    const pages = [f.store.cruises(2, 0), f.store.cruises(2, 2), f.store.cruises(2, 4)];
    expect(pages.map((page) => page.map((cruise) => cruise.runId))).toEqual([
      [b2.id, e2.id],
      [a2.id, c2.id],
      [d1.id],
    ]);
    expect(pages.flat().map((cruise) => cruise.runId)).toEqual(all.map((cruise) => cruise.runId));
    expect(new Set(pages.flat().map((cruise) => cruise.cruiseId)).size).toBe(5);

    expect(f.store.cruises(2, 5)).toEqual([]);
    expect(f.store.cruises(2, 99)).toEqual([]);
    expect(f.store.describe(b2.id)).toEqual(before);
    expect(f.store.attempts(b2.id)).toEqual([]);
  });

  it("rejects a store limit that is not a positive safe integer", () => {
    const f = state();
    for (const limit of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
      expect(() => f.store.cruises(limit)).toThrow(/positive safe integer/);
    }
  });

  it("rejects invalid store offsets and offsets without a limit", () => {
    const f = state();
    for (const offset of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
      expect(() => f.store.cruises(10, offset)).toThrow(/non-negative safe integer/);
    }
    expect(() => f.store.cruises(undefined, 0)).toThrow(/requires a limit/);
    expect(() => f.store.cruises(undefined, 1)).toThrow(/requires a limit/);
  });

  it("carries the cruise cancel request without changing it or the lease", () => {
    const f = state();
    const cancelled = add(f.store, f.root, "cruise-cancel", 1, {}, "running");
    add(f.store, f.root, "cruise-quiet", 1);
    f.store.requestCancel("cruise-cancel");

    const before = f.store.describe(cancelled.id);
    const cruises = f.store.cruises();
    const paged = f.store.cruises(1, 1);

    expect(paged.find((cruise) => cruise.cruiseId === "cruise-cancel")).toMatchObject({
      runId: cancelled.id,
      cancelRequested: true,
    });
    expect(cruises.find((cruise) => cruise.cruiseId === "cruise-quiet")).toMatchObject({
      cancelRequested: false,
    });
    expect(f.store.describe(cancelled.id)).toEqual(before);
    expect(f.store.cancelRequested(cancelled.id)).toBe(true);
  });

  it("skips ordinary runs and records without a cruise id", () => {
    const f = state();
    const ordinary = f.store.create(f.root, workspace(f.root), "Plain task", options());
    f.store.release(ordinary);
    const legacy = f.store.create(
      f.root,
      workspace(f.root),
      "Autopilot with the old one-round shape",
      options(),
      undefined,
      undefined,
      {
        round: 1,
        deadline,
        branch: "refs/heads/main",
        limitedPools: [],
      },
    );
    f.store.release(legacy);
    const live = add(f.store, f.root, "cruise-live", 1);

    expect(f.store.cruises()).toEqual([
      expect.objectContaining({ cruiseId: "cruise-live", runId: live.id }),
    ]);
  });

  it("tolerates missing optional round fields", () => {
    const f = state();
    const sparse = f.store.create(
      f.root,
      workspace(f.root),
      "Autopilot: evaluate the next improvement",
      options(),
      undefined,
      undefined,
      { id: "cruise-sparse", round: 1, branch: "refs/heads/main" } as AutopilotRunSeed,
    );
    sparse.status = "succeeded";
    f.store.save(sparse);
    f.store.release(sparse);

    const [cruise] = f.store.cruises();
    expect(cruise).toEqual({
      cruiseId: "cruise-sparse",
      runId: sparse.id,
      status: "succeeded",
      round: 1,
      commits: 0,
      cancelRequested: false,
    });
    expect(cruise).not.toHaveProperty("deadline");
    expect(formatCruiseList(cruise ? [cruise] : [])).toContain("cruise-sparse");
  });

  it("returns an empty list and empty CLI output", async () => {
    const f = state();
    expect(f.store.cruises()).toEqual([]);

    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await program.parseAsync([
        "node",
        "cli.js",
        "--state-dir",
        f.directory,
        "status",
        "--cruises",
      ]);
      expect(log).toHaveBeenLastCalledWith("No cruises.");

      await program.parseAsync([
        "node",
        "cli.js",
        "--state-dir",
        f.directory,
        "status",
        "--cruises",
        "--json",
      ]);
      expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual([]);

      await program.parseAsync([
        "node",
        "cli.js",
        "--state-dir",
        f.directory,
        "status",
        "--cruises",
        "--json",
        "--limit",
        "1",
      ]);
      expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual([]);
    } finally {
      log.mockRestore();
    }
  });

  it("distinguishes a partial cruise, an empty last round and a blocked round in human status", async () => {
    const f = state();
    const skipped = [1, 2, 3].map((i) => ({
      runId: "skipped-" + i,
      objective: "private skipped task " + i,
    }));
    const done = (r: Run) => {
      r.phase = "done";
    };
    const close = add(
      f.store,
      f.root,
      "trip",
      6,
      { maxRounds: undefined, commits: 2, noWork: true, skipped },
      "succeeded",
      true,
      undefined,
      done,
    );
    const empty = add(
      f.store,
      f.root,
      "empty",
      1,
      { noWork: true },
      "succeeded",
      true,
      undefined,
      done,
    );
    const blocked = add(f.store, f.root, "blocked", 4, { skipped }, "blocked");
    const before = rawState(f.directory);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const print = async (...args: string[]) => {
      await program.parseAsync(["node", "cli.js", "--state-dir", f.directory, "status", ...args]);
      return String(log.mock.calls.at(-1)?.[0]);
    };
    const english = await print("--cruises");
    const row = (run: Run) => english.split("\n").find((line) => line.includes(run.id));
    expect(row(close)).toContain("3 skipped");
    expect(row(close)).not.toContain("succeeded");
    expect(row(empty)).toContain("no work");
    expect(row(blocked)).toContain("blocked");
    const history = await print("--cruise-history", "trip");
    expect(history).toContain("no work");
    expect(history).not.toContain("skipped");
    const text = await print(close.id);
    expect(text).toContain("2 local commits");
    expect(text).toContain("3 skipped");
    expect(text).toContain("status --cruise-history trip");
    expect([english, history, text].join("\n")).not.toMatch(
      /private skipped task|skipped-1|preserved worktree/,
    );
    expect(JSON.parse(await print("--json", "--cruises"))).toEqual(f.store.cruises());
    expect(JSON.parse(await print("--json", "--cruise-history", "trip"))).toEqual(
      f.store.cruiseHistory("trip"),
    );
    expect(rawState(f.directory)).toEqual(before);
  });

  it("prints human-readable and JSON summaries for the CLI", async () => {
    const f = state();
    add(f.store, f.root, "cruise-cli", 1);
    const latest = add(f.store, f.root, "cruise-cli", 2, { commits: 1, commit });
    const other = add(f.store, f.root, "cruise-other", 1, { maxRounds: undefined });
    f.store.requestCancel("cruise-cli");

    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await program.parseAsync([
        "node",
        "cli.js",
        "--state-dir",
        f.directory,
        "status",
        "--cruises",
      ]);
      const human = String(log.mock.calls.at(-1)?.[0]);
      expect(human).toContain("CRUISE");
      expect(human).toContain("cruise-cli");
      expect(human).toContain(latest.id);
      expect(human).toContain("2/5");
      expect(human).toContain("succeeded");
      expect(human).toContain(deadlineText);
      expect(human).toContain("requested");
      expect(human).toContain(other.id);

      await program.parseAsync([
        "node",
        "cli.js",
        "--state-dir",
        f.directory,
        "status",
        "--cruises",
        "--json",
      ]);
      const cruises = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as Record<string, unknown>[];
      expect(cruises).toEqual([
        expect.objectContaining({
          cruiseId: "cruise-other",
          runId: other.id,
          round: 1,
          commits: 0,
          status: "succeeded",
          deadline: deadlineText,
          cancelRequested: false,
        }),
        expect.objectContaining({
          cruiseId: "cruise-cli",
          runId: latest.id,
          round: 2,
          maxRounds: 5,
          completedRounds: 1,
          commits: 2,
          status: "succeeded",
          deadline: deadlineText,
          cancelRequested: true,
        }),
      ]);
      expect(cruises[0]).not.toHaveProperty("maxRounds");
    } finally {
      log.mockRestore();
    }
  });

  it("applies --limit to both human-readable and JSON cruise output", async () => {
    const f = state();
    add(f.store, f.root, "cruise-oldest", 1);
    add(f.store, f.root, "cruise-middle", 1);
    const newest = add(f.store, f.root, "cruise-newest", 2, { commits: 1, commit });

    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await program.parseAsync([
        "node",
        "cli.js",
        "--state-dir",
        f.directory,
        "status",
        "--cruises",
        "--limit",
        "2",
      ]);
      const human = String(log.mock.calls.at(-1)?.[0]);
      expect(human).toContain(newest.id);
      expect(human).toContain("cruise-middle");
      expect(human).not.toContain("cruise-oldest");

      await program.parseAsync([
        "node",
        "cli.js",
        "--state-dir",
        f.directory,
        "status",
        "--cruises",
        "--json",
        "--limit",
        "2",
      ]);
      const cruises = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as { cruiseId: string }[];
      expect(cruises.map((cruise) => cruise.cruiseId)).toEqual(["cruise-newest", "cruise-middle"]);

      await program.parseAsync([
        "node",
        "cli.js",
        "--state-dir",
        f.directory,
        "status",
        "--cruises",
        "--json",
      ]);
      const all = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as { cruiseId: string }[];
      expect(all.map((cruise) => cruise.cruiseId)).toEqual([
        "cruise-newest",
        "cruise-middle",
        "cruise-oldest",
      ]);
    } finally {
      log.mockRestore();
    }
  });

  it("pages cruises with --limit and --offset in both outputs", async () => {
    const f = state();
    add(f.store, f.root, "cruise-a", 1);
    add(f.store, f.root, "cruise-b", 1);
    add(f.store, f.root, "cruise-c", 1);
    const d1 = add(f.store, f.root, "cruise-d", 1);
    add(f.store, f.root, "cruise-e", 1);
    const c2 = add(f.store, f.root, "cruise-c", 2, { commits: 1, commit });
    const a2 = add(f.store, f.root, "cruise-a", 2, { commits: 1, commit });
    const e2 = add(f.store, f.root, "cruise-e", 2, { commits: 1, commit });
    const b2 = add(f.store, f.root, "cruise-b", 2, { commits: 1, commit });
    const expected = [b2.id, e2.id, a2.id, c2.id, d1.id];

    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const status = (...args: string[]) =>
      program.parseAsync(["node", "cli.js", "--state-dir", f.directory, "status", ...args]);
    try {
      const seen: string[] = [];
      for (const offset of ["0", "2", "4"]) {
        await status("--cruises", "--json", "--limit", "2", "--offset", offset);
        const page = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as { runId: string }[];
        seen.push(...page.map((cruise) => cruise.runId));
      }
      expect(seen).toEqual(expected);
      expect(new Set(seen).size).toBe(expected.length);

      await status("--cruises", "--json", "--limit", "2");
      const firstPage = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as { runId: string }[];
      await status("--cruises", "--json", "--limit", "2", "--offset", "0");
      const zeroOffset = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as { runId: string }[];
      expect(zeroOffset).toEqual(firstPage);

      await status("--cruises", "--limit", "2", "--offset", "2");
      const human = String(log.mock.calls.at(-1)?.[0]);
      expect(human).toContain(a2.id);
      expect(human).toContain(c2.id);
      expect(human).not.toContain(b2.id);
      expect(human).not.toContain(e2.id);
      expect(human).not.toContain(d1.id);

      await status("--cruises", "--json", "--limit", "2", "--offset", "2");
      const json = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as { runId: string }[];
      expect(json.map((cruise) => cruise.runId)).toEqual([a2.id, c2.id]);

      await status("--cruises", "--limit", "2", "--offset", "99");
      expect(log).toHaveBeenLastCalledWith("No cruises.");
      await status("--cruises", "--json", "--limit", "2", "--offset", "99");
      expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual([]);
    } finally {
      log.mockRestore();
    }
  });

  it("filters cruises by the newest round status and leaves records untouched", () => {
    const f = state();
    add(f.store, f.root, "cruise-a", 1, {}, "failed");
    const a2 = add(f.store, f.root, "cruise-a", 2, { commits: 1, commit }, "succeeded");
    const b1 = add(f.store, f.root, "cruise-b", 1, {}, "succeeded");
    const b2 = add(f.store, f.root, "cruise-b", 2, { commits: 1, commit }, "failed");
    const c1 = add(f.store, f.root, "cruise-c", 1, {}, "blocked");
    // A leased run is reported as running; leave it unreleased so the filter
    // covers the running state as well.
    const live = add(f.store, f.root, "cruise-live", 1, {}, "running", false);

    const before = rawState(f.directory);
    const beforeA = f.store.describe(a2.id);
    const beforeLive = f.store.describe(live.id);
    const listed = (value: Run["status"]) =>
      f.store.cruises(undefined, undefined, value).map((cruise) => cruise.runId);

    expect(listed("succeeded")).toEqual([a2.id]);
    expect(listed("failed")).toEqual([b2.id]);
    expect(listed("blocked")).toEqual([c1.id]);
    expect(listed("running")).toEqual([live.id]);
    expect(listed("cancelled")).toEqual([]);
    expect(listed("succeeded")).not.toContain(b1.id);

    expect(f.store.describe(a2.id)).toEqual(beforeA);
    expect(f.store.describe(live.id)).toEqual(beforeLive);
    expect(rawState(f.directory)).toEqual(before);
    expect(() => f.store.cruises(undefined, undefined, "unknown" as Run["status"])).toThrow(
      /Cruise status must be one of/,
    );
  });

  it("reads newest rounds lazily and stops once a filtered page is complete", () => {
    const f = state();
    const createAdapters = vi.spyOn(runtime, "createAdapters").mockImplementation(() => {
      throw new Error("Cruise listing must not initialize agents");
    });
    const newestFirst: [string, Run["status"]][] = [
      ["cruise-01", "succeeded"],
      ["cruise-02", "failed"],
      ["cruise-03", "succeeded"],
      ["cruise-04", "failed"],
      ["cruise-05", "succeeded"],
      ["cruise-06", "failed"],
      ...Array.from({ length: 20 }, (_, index): [string, Run["status"]] => [
        "cruise-tail-" + String(index + 1).padStart(2, "0"),
        "succeeded",
      ]),
    ];
    for (const [cruiseId, status] of [...newestFirst].reverse())
      add(f.store, f.root, cruiseId, 1, {}, status);
    const reads = countCruiseReads();

    // Sparse matches: offset 1 plus limit 2 needs three matches, reached at row 6.
    expect(f.store.cruises(2, 1, "failed").map((cruise) => cruise.cruiseId)).toEqual([
      "cruise-04",
      "cruise-06",
    ]);
    expect(reads.rows).toBe(6);
    expect(reads.rows).toBeLessThan(newestFirst.length);

    // An exact full page still stops after its last match.
    reads.rows = 0;
    expect(f.store.cruises(3, 0, "failed").map((cruise) => cruise.cruiseId)).toEqual([
      "cruise-02",
      "cruise-04",
      "cruise-06",
    ]);
    expect(reads.rows).toBe(6);

    // A short last page, an out-of-range page and no matches scan every round.
    reads.rows = 0;
    expect(f.store.cruises(5, 2, "failed").map((cruise) => cruise.cruiseId)).toEqual(["cruise-06"]);
    expect(reads.rows).toBe(newestFirst.length);

    reads.rows = 0;
    expect(f.store.cruises(2, 3, "failed")).toEqual([]);
    expect(reads.rows).toBe(newestFirst.length);

    reads.rows = 0;
    expect(f.store.cruises(2, 0, "cancelled")).toEqual([]);
    expect(reads.rows).toBe(newestFirst.length);

    // Without a limit the same streaming filter still returns every match.
    reads.rows = 0;
    expect(
      f.store.cruises(undefined, undefined, "failed").map((cruise) => cruise.cruiseId),
    ).toEqual(["cruise-02", "cruise-04", "cruise-06"]);
    expect(reads.rows).toBe(newestFirst.length);
    expect(createAdapters).not.toHaveBeenCalled();
  });

  it("keeps SQL paging without a status filter", () => {
    const f = state();
    const newestFirst: [string, Run["status"]][] = [
      ["cruise-a", "failed"],
      ["cruise-b", "succeeded"],
      ["cruise-c", "failed"],
      ["cruise-d", "succeeded"],
      ["cruise-e", "succeeded"],
    ];
    for (const [cruiseId, status] of [...newestFirst].reverse())
      add(f.store, f.root, cruiseId, 1, {}, status);
    const queries = vi.spyOn(DatabaseSync.prototype, "prepare");
    const reads = countCruiseReads();

    expect(f.store.cruises(2, 1).map((cruise) => cruise.cruiseId)).toEqual([
      "cruise-b",
      "cruise-c",
    ]);
    expect(reads.rows).toBe(2);
    expect(queries).toHaveBeenCalledTimes(1);
    expect(queries.mock.calls[0]?.[0]).toContain("ORDER BY rowid DESC LIMIT ? OFFSET ?");

    queries.mockClear();
    reads.rows = 0;
    expect(f.store.cruises().map((cruise) => cruise.cruiseId)).toEqual(
      newestFirst.map(([cruiseId]) => cruiseId),
    );
    expect(reads.rows).toBe(newestFirst.length);
    expect(queries).toHaveBeenCalledTimes(1);
    expect(queries.mock.calls[0]?.[0]).not.toContain("LIMIT");
  });

  it("uses the newest round and treats an exited owner as blocked for single and combined filters", () => {
    const f = state();
    const a1 = add(f.store, f.root, "cruise-a", 1, {}, "blocked");
    const a2 = add(f.store, f.root, "cruise-a", 2, { commits: 1, commit }, "failed");
    const dead = add(f.store, f.root, "cruise-dead", 1, {}, "running", false);
    const exited = spawnSync(process.execPath, ["-e", ""]);
    expect(exited.pid).toBeTypeOf("number");
    const raw = new DatabaseSync(join(f.directory, "runs.sqlite"));
    try {
      raw.prepare("UPDATE runs SET owner = ? WHERE id = ?").run(exited.pid!, dead.id);
    } finally {
      raw.close();
    }
    const live = add(f.store, f.root, "cruise-live", 1, {}, "running", false);
    const before = rawState(f.directory);

    expect(f.store.cruises(5, 0, "blocked").map((cruise) => cruise.cruiseId)).toEqual([
      "cruise-dead",
    ]);
    expect(f.store.cruises(5, 0, "running").map((cruise) => cruise.cruiseId)).toEqual([
      "cruise-live",
    ]);
    const failed = f.store.cruises(5, 0, "failed");
    expect(failed.map((cruise) => cruise.cruiseId)).toEqual(["cruise-a"]);
    expect(failed[0]?.runId).toBe(a2.id);
    expect(failed.map((cruise) => cruise.runId)).not.toContain(a1.id);
    expect(f.store.cruises(5, 0, "running")[0]?.runId).toBe(live.id);
    expect(
      f.store.cruises(5, 0, ["blocked", "failed"]).map((cruise) => [cruise.runId, cruise.status]),
    ).toEqual([
      [dead.id, "blocked"],
      [a2.id, "failed"],
    ]);
    expect(
      f.store.cruises(5, 0, ["running", "blocked"]).map((cruise) => [cruise.runId, cruise.status]),
    ).toEqual([
      [live.id, "running"],
      [dead.id, "blocked"],
    ]);
    expect(rawState(f.directory)).toEqual(before);
  });

  it("matches repeated statuses as a union and deduplicates them", () => {
    const f = state();
    const createAdapters = vi.spyOn(runtime, "createAdapters").mockImplementation(() => {
      throw new Error("Cruise listing must not initialize agents");
    });
    // Newest round of a-1 is succeeded even though its historical round failed.
    add(f.store, f.root, "cruise-history", 1, {}, "failed");
    const historyNewest = add(
      f.store,
      f.root,
      "cruise-history",
      2,
      { commits: 1, commit },
      "succeeded",
    );
    // Newest round of b-2 is failed even though its historical round succeeded.
    add(f.store, f.root, "cruise-turned-failed", 1, {}, "succeeded");
    const turnedFailed = add(
      f.store,
      f.root,
      "cruise-turned-failed",
      2,
      { commits: 1, commit },
      "failed",
    );
    const blocked = add(f.store, f.root, "cruise-blocked", 1, {}, "blocked");
    const failed = add(f.store, f.root, "cruise-failed", 1, {}, "failed");
    const cancelled = add(f.store, f.root, "cruise-cancelled", 1, {}, "cancelled");
    const before = rawState(f.directory);

    const listed = (status: Parameters<Store["cruises"]>[2]) =>
      f.store.cruises(undefined, undefined, status).map((cruise) => cruise.runId);
    const expected = [failed.id, blocked.id, turnedFailed.id];

    expect(listed(["blocked", "failed"])).toEqual(expected);
    expect(listed(["failed", "blocked"])).toEqual(expected);
    expect(listed(["blocked", "failed", "blocked"])).toEqual(expected);
    expect(listed(["blocked", "blocked"])).toEqual(listed("blocked"));
    expect(listed(["blocked", "failed"])).not.toContain(historyNewest.id);
    expect(listed(["blocked", "failed"])).not.toContain(cancelled.id);
    expect(listed(["blocked"])).toEqual([blocked.id]);
    expect(listed(undefined)).toHaveLength(5);
    expect(() =>
      f.store.cruises(undefined, undefined, ["blocked", "unknown" as Run["status"]]),
    ).toThrow(/Cruise status must be one of/);
    expect(createAdapters).not.toHaveBeenCalled();
    expect(rawState(f.directory)).toEqual(before);
  });

  it("pages a status union lazily after filtering and stops once the page is complete", () => {
    const f = state();
    const createAdapters = vi.spyOn(runtime, "createAdapters").mockImplementation(() => {
      throw new Error("Cruise listing must not initialize agents");
    });
    const newestFirst: [string, Run["status"]][] = [
      ["cruise-01", "blocked"],
      ["cruise-02", "succeeded"],
      ["cruise-03", "failed"],
      ["cruise-04", "succeeded"],
      ["cruise-05", "blocked"],
      ["cruise-06", "succeeded"],
      ["cruise-07", "failed"],
      ["cruise-08", "succeeded"],
      ["cruise-09", "blocked"],
      ["cruise-10", "failed"],
      ["cruise-11", "succeeded"],
      ["cruise-12", "succeeded"],
    ];
    for (const [cruiseId, status] of [...newestFirst].reverse())
      add(f.store, f.root, cruiseId, 1, {}, status);
    const reads = countCruiseReads();
    const union: Run["status"][] = ["failed", "blocked"];

    expect(f.store.cruises(2, 1, union).map((cruise) => cruise.cruiseId)).toEqual([
      "cruise-03",
      "cruise-05",
    ]);
    expect(reads.rows).toBe(5);

    reads.rows = 0;
    expect(f.store.cruises(2, 0, ["blocked", "failed"]).map((cruise) => cruise.cruiseId)).toEqual([
      "cruise-01",
      "cruise-03",
    ]);
    expect(reads.rows).toBe(3);

    reads.rows = 0;
    const seen: string[] = [];
    for (const offset of [0, 2, 4]) {
      seen.push(...f.store.cruises(2, offset, union).map((cruise) => cruise.cruiseId));
    }
    expect(seen).toEqual([
      "cruise-01",
      "cruise-03",
      "cruise-05",
      "cruise-07",
      "cruise-09",
      "cruise-10",
    ]);
    expect(new Set(seen).size).toBe(seen.length);
    expect(reads.rows).toBe(3 + 7 + 10);

    reads.rows = 0;
    expect(f.store.cruises(2, 0, ["cancelled", "unverified"])).toEqual([]);
    expect(reads.rows).toBe(newestFirst.length);
    expect(createAdapters).not.toHaveBeenCalled();
  });

  it("applies repeated --status before paging with matching human and JSON output", async () => {
    const f = state();
    add(f.store, f.root, "cruise-a", 1, {}, "failed");
    const a2 = add(f.store, f.root, "cruise-a", 2, { commits: 1, commit }, "blocked");
    add(f.store, f.root, "cruise-b", 1, {}, "blocked");
    add(f.store, f.root, "cruise-b", 2, { commits: 1, commit }, "succeeded");
    const c1 = add(f.store, f.root, "cruise-c", 1, {}, "blocked");
    const d1 = add(f.store, f.root, "cruise-d", 1, {}, "failed");
    const e1 = add(f.store, f.root, "cruise-e", 1, {}, "blocked");
    add(f.store, f.root, "cruise-f", 1, {}, "succeeded");
    const expected = [e1.id, d1.id, c1.id, a2.id];

    const createAdapters = vi.spyOn(runtime, "createAdapters").mockImplementation(() => {
      throw new Error("Read-only status must not initialize agents");
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const status = (...args: string[]) =>
      program.parseAsync(["node", "cli.js", "--state-dir", f.directory, "status", ...args]);
    const before = rawState(f.directory);
    const beforeA = f.store.describe(a2.id);
    try {
      const seen: string[] = [];
      for (const offset of ["0", "2", "4"]) {
        await status(
          "--cruises",
          "--status",
          "blocked",
          "--status",
          "failed",
          "--status",
          "blocked",
          "--limit",
          "2",
          "--offset",
          offset,
        );
        const human = String(log.mock.calls.at(-1)?.[0]);
        await status(
          "--cruises",
          "--status",
          "failed",
          "--status",
          "blocked",
          "--json",
          "--limit",
          "2",
          "--offset",
          offset,
        );
        const page = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as {
          cruiseId: string;
          runId: string;
          status: string;
        }[];
        expect(humanCruiseIds(human)).toEqual(page.map((cruise) => cruise.cruiseId));
        expect(page.every((cruise) => human.includes(cruise.runId))).toBe(true);
        expect(page.every((cruise) => ["blocked", "failed"].includes(cruise.status))).toBe(true);
        seen.push(...page.map((cruise) => cruise.runId));
      }
      expect(seen).toEqual(expected);
      expect(new Set(seen).size).toBe(expected.length);

      await status("--cruises", "--status", "blocked", "--status", "failed", "--json");
      const all = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as { runId: string }[];
      expect(all.map((cruise) => cruise.runId)).toEqual(expected);

      await status("--cruises", "--status", "cancelled", "--status", "unverified");
      expect(log).toHaveBeenLastCalledWith("No cruises.");
      await status("--cruises", "--status", "cancelled", "--status", "unverified", "--json");
      expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual([]);

      expect(createAdapters).not.toHaveBeenCalled();
      expect(f.store.describe(a2.id)).toEqual(beforeA);
      expect(rawState(f.directory)).toEqual(before);
    } finally {
      log.mockRestore();
    }
  });

  it("rejects any invalid repeated --status before querying cruises", async () => {
    const f = state();
    add(f.store, f.root, "cruise-arg", 1);
    const status = (...args: string[]) =>
      program.parseAsync(["node", "cli.js", "--state-dir", f.directory, "status", ...args]);

    for (const args of [
      ["--cruises", "--status", "blocked", "--status", "unknown"],
      ["--cruises", "--status", "Running", "--status", "failed"],
      ["--cruises", "--status", "blocked", "--status", "failed", "--offset", "1"],
    ]) {
      const query = vi.spyOn(Store.prototype, "cruises");
      const expected =
        args.includes("unknown") || args.includes("Running")
          ? /--status must be one of/
          : /only with --cruises --limit/;
      await expect(status(...args)).rejects.toThrow(expected);
      expect(query).not.toHaveBeenCalled();
      query.mockRestore();
    }

    await expect(status("--status", "blocked", "--status", "failed")).rejects.toThrow(
      /only with --cruises/,
    );
    await expect(
      status("--cruises", "cruise-arg", "--status", "blocked", "--status", "failed"),
    ).rejects.toThrow(/omit the run ID/);
  });

  it("applies --status before --limit/--offset and keeps human and JSON output in sync", async () => {
    const f = state();
    add(f.store, f.root, "cruise-a", 1, {}, "failed");
    const a2 = add(f.store, f.root, "cruise-a", 2, { commits: 1, commit }, "blocked");
    add(f.store, f.root, "cruise-b", 1, {}, "blocked");
    add(f.store, f.root, "cruise-b", 2, { commits: 1, commit }, "succeeded");
    const c1 = add(f.store, f.root, "cruise-c", 1, {}, "blocked");
    add(f.store, f.root, "cruise-d", 1, {}, "failed");
    const e1 = add(f.store, f.root, "cruise-e", 1, {}, "blocked");
    add(f.store, f.root, "cruise-f", 1, {}, "succeeded");
    const f2 = add(f.store, f.root, "cruise-f", 2, { commits: 1, commit }, "blocked");
    const expected = [f2.id, e1.id, c1.id, a2.id];

    expect(f.store.cruises(undefined, undefined, "blocked").map((cruise) => cruise.runId)).toEqual(
      expected,
    );

    const createAdapters = vi.spyOn(runtime, "createAdapters").mockImplementation(() => {
      throw new Error("Read-only status must not initialize agents");
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const status = (...args: string[]) =>
      program.parseAsync(["node", "cli.js", "--state-dir", f.directory, "status", ...args]);
    const before = rawState(f.directory);
    const beforeA = f.store.describe(a2.id);
    try {
      const seen: string[] = [];
      for (const offset of ["0", "2", "4"]) {
        await status("--cruises", "--status", "blocked", "--limit", "2", "--offset", offset);
        const human = String(log.mock.calls.at(-1)?.[0]);
        await status(
          "--cruises",
          "--status",
          "blocked",
          "--json",
          "--limit",
          "2",
          "--offset",
          offset,
        );
        const page = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as {
          cruiseId: string;
          runId: string;
          status: string;
        }[];
        expect(humanCruiseIds(human)).toEqual(page.map((cruise) => cruise.cruiseId));
        expect(page.every((cruise) => cruise.status === "blocked")).toBe(true);
        expect(page.every((cruise) => human.includes(cruise.runId))).toBe(true);
        seen.push(...page.map((cruise) => cruise.runId));
      }
      expect(seen).toEqual(expected);
      expect(new Set(seen).size).toBe(expected.length);

      await status("--cruises", "--status", "blocked", "--json");
      const all = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as { runId: string }[];
      expect(all.map((cruise) => cruise.runId)).toEqual(expected);

      await status("--cruises", "--status", "cancelled");
      expect(log).toHaveBeenLastCalledWith("No cruises.");
      await status("--cruises", "--status", "cancelled", "--json");
      expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual([]);

      expect(createAdapters).not.toHaveBeenCalled();
      expect(f.store.describe(a2.id)).toEqual(beforeA);
      expect(rawState(f.directory)).toEqual(before);
    } finally {
      log.mockRestore();
    }
  });

  it("rejects invalid or incompatible --status arguments", async () => {
    const f = state();
    const run = add(f.store, f.root, "cruise-arg", 1);
    const status = (...args: string[]) =>
      program.parseAsync(["node", "cli.js", "--state-dir", f.directory, "status", ...args]);

    for (const value of ["unknown", "Running", "success"]) {
      await expect(status("--cruises", "--status", value)).rejects.toThrow(
        /--status must be one of/,
      );
    }

    await expect(status("--status", "running")).rejects.toThrow(/only with --cruises/);
    await expect(
      program.parseAsync([
        "node",
        "cli.js",
        "--state-dir",
        f.directory,
        "status",
        run.id,
        "--status",
        "succeeded",
      ]),
    ).rejects.toThrow(/only with --cruises/);
    await expect(status("--cruises", run.id, "--status", "succeeded")).rejects.toThrow(
      /omit the run ID/,
    );
    await expect(status("--status", "succeeded", "--limit", "1")).rejects.toThrow(
      /only with --cruises/,
    );
    await expect(status("--cruises", "--status", "blocked", "--offset", "1")).rejects.toThrow(
      /only with --cruises --limit/,
    );
    await expect(
      status("--cruises", "--status", "unknown", "--limit", "1", "--offset", "1"),
    ).rejects.toThrow(/--status must be one of/);
  });

  it("rejects invalid or incompatible --limit arguments", async () => {
    const f = state();
    add(f.store, f.root, "cruise-arg", 1);

    for (const limit of ["0", "-1", "1.5", "abc", "9007199254740992"]) {
      await expect(
        program.parseAsync([
          "node",
          "cli.js",
          "--state-dir",
          f.directory,
          "status",
          "--cruises",
          "--limit",
          limit,
        ]),
      ).rejects.toThrow(/positive safe integer/);
    }

    await expect(
      program.parseAsync(["node", "cli.js", "--state-dir", f.directory, "status", "--limit", "1"]),
    ).rejects.toThrow(/only with --cruises/);
    await expect(
      program.parseAsync([
        "node",
        "cli.js",
        "--state-dir",
        f.directory,
        "status",
        "cruise-arg",
        "--limit",
        "1",
      ]),
    ).rejects.toThrow(/only with --cruises/);
    await expect(
      program.parseAsync([
        "node",
        "cli.js",
        "--state-dir",
        f.directory,
        "status",
        "--cruises",
        "cruise-arg",
        "--limit",
        "1",
      ]),
    ).rejects.toThrow(/omit the run ID/);
  });

  it("rejects invalid or incompatible --offset arguments", async () => {
    const f = state();
    add(f.store, f.root, "cruise-arg", 1);
    const status = (...args: string[]) =>
      program.parseAsync(["node", "cli.js", "--state-dir", f.directory, "status", ...args]);

    for (const offset of ["-1", "1.5", "abc", "9007199254740992"]) {
      await expect(status("--cruises", "--limit", "1", "--offset", offset)).rejects.toThrow(
        /non-negative safe integer/,
      );
    }

    await expect(status("--cruises", "--offset", "1")).rejects.toThrow(
      /only with --cruises --limit/,
    );
    await expect(status("--offset", "1")).rejects.toThrow(/only with --cruises --limit/);
    await expect(status("--offset", "1", "--limit", "1")).rejects.toThrow(/only with --cruises/);
    await expect(
      status("--cruises", "cruise-arg", "--limit", "1", "--offset", "1"),
    ).rejects.toThrow(/omit the run ID/);

    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await status("--cruises", "--json", "--limit", "1", "--offset", "0");
      const cruises = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as { cruiseId: string }[];
      expect(cruises.map((cruise) => cruise.cruiseId)).toEqual(["cruise-arg"]);
    } finally {
      log.mockRestore();
    }
  });

  it("keeps the existing status and status <id> JSON output", async () => {
    const f = state();
    const run = add(f.store, f.root, "cruise-compat", 1);

    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await program.parseAsync(["node", "cli.js", "--state-dir", f.directory, "status", "--json"]);
      const listed = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as Record<string, unknown>[];
      expect(listed).toEqual([
        expect.objectContaining({ id: run.id, status: "succeeded", phase: "plan" }),
      ]);
      expect(listed[0]).not.toHaveProperty("cruiseId");

      await program.parseAsync([
        "node",
        "cli.js",
        "--state-dir",
        f.directory,
        "status",
        run.id,
        "--json",
      ]);
      const detail = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as {
        run: Record<string, unknown>;
        attempts: unknown[];
      };
      expect(detail.run).toMatchObject({ id: run.id, autopilot: { id: "cruise-compat" } });
      expect(detail.attempts).toEqual([]);
    } finally {
      log.mockRestore();
    }
  });

  it("lists a fake-adapter cruise without starting another model turn", async () => {
    const f = repo();
    const status: AgentStatus = {
      version: "fixture",
      authenticated: true,
      models: ["opencode-go/deepseek-v4.1-flash"],
      quota: { status: "ok", windows: [] },
    };
    let turns = 0;
    const planner: Unregistered = {
      probe: async () => status,
      run: async () => {
        turns++;
        return JSON.stringify({
          subtasks: [
            {
              id: "one",
              objective: "Record the cruise",
              dependencies: [],
              acceptanceCriteria: [],
            },
          ],
        });
      },
    };
    const worker: Unregistered = {
      probe: async () => status,
      run: async () => {
        turns++;
        f.write("note.txt", "cruise\n");
        return "Wrote note.txt";
      },
    };
    const reviewer: Unregistered = {
      probe: async () => status,
      run: async () => {
        turns++;
        return "PASS\nRead-only review found no blocking issue.";
      },
    };
    const config = configSchema.parse({
      roles: { plan: "zcode", implement: "opencode", review: "codex" },
      models: { zcode: "glm-5.3", opencode: status.models[0] },
      testCommands: [[process.execPath, "-e", "process.exit(0)"]],
    });

    const result = await runAutopilot({
      cwd: f.cwd,
      store: f.store,
      config,
      adapters: registered({ zcode: planner, opencode: worker, codex: reviewer }),
      duration: parseDuration("1h"),
      maxRounds: 1,
      publish: () => {},
      signal: AbortSignal.timeout(35_000),
    });
    expect(result).toMatchObject({ rounds: 1, commits: 1, stopReason: "maxRounds" });
    const turnsAfterRound = turns;
    const runsAfterRound = f.store.recent().length;

    const [cruise] = f.store.cruises();
    expect(cruise).toMatchObject({
      round: 1,
      maxRounds: 1,
      completedRounds: 0,
      commits: 1,
      status: "succeeded",
      cancelRequested: false,
    });
    expect(cruise?.runId).toBe(f.store.recent()[0]?.id);
    expect(f.store.cruises(1)).toEqual([cruise]);
    expect(f.store.cruises(1, 0)).toEqual([cruise]);
    expect(f.store.cruises(1, 1)).toEqual([]);
    expect(turns).toBe(turnsAfterRound);
    expect(f.store.recent()).toHaveLength(runsAfterRound);
  });
});
