import { testRepository } from "./helpers/cruise-repository.js";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  add,
  options,
  workspace,
  rawState,
  expectHumanMatchesJson,
  deadline,
} from "./helpers/cruise-history.js";

import type { AgentStatus } from "../src/adapters/types.js";
import { program } from "../src/cli.js";
import { formatCruiseHistory } from "../src/report.js";
import * as runtime from "../src/runtime.js";
import {
  Store,
  type AutopilotRunSeed,
  type CruiseRoundListing,
  type Run,
  type Status,
  type Workspace,
} from "../src/store.js";
import { registered } from "./helpers/agents.js";

vi.setConfig({ testTimeout: 40_000 });

const base = realpathSync(tmpdir());
const cleanups: (() => void)[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const commit = "c".repeat(40);

function state() {
  const root = mkdtempSync(join(base, "ekiden-cruise-history-"));
  const directory = join(root, "state");
  const store = new Store(directory);
  cleanups.push(() => {
    store.close();
    if (dirname(root) === base && basename(root).startsWith("ekiden-cruise-history-"))
      rmSync(root, { recursive: true, force: true });
  });
  return { root, directory, store };
}

/** Raw rows a read-only status query must never change. */

describe("status --cruise-history", () => {
  it("queries one cruise exactly in rowid order across interleaved writes", () => {
    const f = state();
    const ordinary = f.store.create(f.root, workspace(f.root), "Plain task", options());
    f.store.release(ordinary);
    const legacy = f.store.create(
      f.root,
      workspace(f.root),
      "Old autopilot without a cruise id",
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
    const emptyId = add(f.store, f.root, "", 1);

    const a1 = add(f.store, f.root, "cruise-a", 1);
    add(f.store, f.root, "cruise-b", 1);
    const a2 = add(f.store, f.root, "cruise-a", 2, { commits: 1, commit });
    const ab1 = add(f.store, f.root, "cruise-ab", 1);
    add(f.store, f.root, "cruise-c", 1);
    const a3 = add(f.store, f.root, "cruise-a", 3, { commits: 2, commit });

    const history = f.store.cruiseHistory("cruise-a");
    expect(history.map((round) => round.runId)).toEqual([a3.id, a2.id, a1.id]);
    expect(new Set(history.map((round) => round.runId)).size).toBe(3);
    expect(history.map((round) => round.round)).toEqual([3, 2, 1]);
    expect(history.map((round) => round.runId)).not.toContain(ordinary.id);
    expect(history.map((round) => round.runId)).not.toContain(legacy.id);
    expect(history.map((round) => round.runId)).not.toContain(emptyId.id);
    expect(history.map((round) => round.runId)).not.toContain(ab1.id);
    expect(history[0]).toEqual({
      cruiseId: "cruise-a",
      runId: a3.id,
      status: "succeeded",
      round: 3,
      cwd: f.root,
      branch: "refs/heads/main",
      commit,
    });
    expect(history[1]).toEqual(expect.objectContaining({ runId: a2.id, commit }));
    expect(history[2]).toEqual(
      expect.objectContaining({ runId: a1.id, branch: "refs/heads/main" }),
    );
    expect(history[2]).not.toHaveProperty("commit");
    expect(f.store.cruiseHistory("cruise-missing")).toEqual([]);
  });

  it("shows a failed round and a later isolated worktree round with their own paths and commits", () => {
    const f = state();
    const projectRoot = join(f.root, "project");
    const failed = add(
      f.store,
      projectRoot,
      "cruise-isolated",
      1,
      { limitedPools: [] },
      "failed",
      true,
    );
    add(f.store, f.root, "cruise-other", 1);
    const isolatedRoot = join(f.directory, "worktrees", "cruise-" + failed.id);
    const branch = "codex/cruise-" + failed.id;
    const isolatedWorkspace: Workspace = {
      ...workspace(isolatedRoot),
      worktree: {
        project: projectRoot,
        root: isolatedRoot,
        branch,
        base: workspace(projectRoot).head,
      },
    };
    const success = add(
      f.store,
      isolatedRoot,
      "cruise-isolated",
      2,
      {
        commits: 1,
        branch: "refs/heads/" + branch,
        commit,
        failures: 1,
        skipped: [{ runId: failed.id, objective: "Failed task" }],
      },
      "succeeded",
      true,
      isolatedWorkspace,
    );

    const history = f.store.cruiseHistory("cruise-isolated");
    expect(history).toEqual([
      {
        cruiseId: "cruise-isolated",
        runId: success.id,
        status: "succeeded",
        round: 2,
        cwd: isolatedRoot,
        branch: "refs/heads/" + branch,
        commit,
      },
      {
        cruiseId: "cruise-isolated",
        runId: failed.id,
        status: "failed",
        round: 1,
        cwd: projectRoot,
        branch: "refs/heads/main",
      },
    ]);
    expect(history[1]).not.toHaveProperty("commit");
  });

  it("reports a dead-owner running round as blocked and a live owner as running", () => {
    const f = state();
    const dead = add(f.store, f.root, "cruise-dead", 1, {}, "running", false);
    const exited = spawnSync(process.execPath, ["-e", ""]);
    expect(exited.pid).toBeTypeOf("number");
    const raw = new DatabaseSync(join(f.directory, "runs.sqlite"));
    try {
      raw.prepare("UPDATE runs SET owner = ? WHERE id = ?").run(exited.pid!, dead.id);
    } finally {
      raw.close();
    }
    const liveRoot = join(f.root, "live");
    const live = add(f.store, liveRoot, "cruise-live", 1, {}, "running", false);
    const before = rawState(f.directory);

    expect(f.store.cruiseHistory("cruise-dead")).toEqual([
      expect.objectContaining({ runId: dead.id, status: "blocked", round: 1 }),
    ]);
    expect(f.store.cruiseHistory("cruise-live")).toEqual([
      expect.objectContaining({ runId: live.id, status: "running", round: 1 }),
    ]);
    expect(rawState(f.directory)).toEqual(before);
  });

  it("omits missing optional fields on legacy records instead of inventing them", () => {
    const f = state();
    const sparse = f.store.create(
      f.root,
      workspace(f.root),
      "Autopilot: sparse legacy record",
      options(),
      undefined,
      undefined,
      { id: "cruise-sparse", round: 1 } as AutopilotRunSeed,
    );
    sparse.status = "succeeded";
    f.store.save(sparse);
    f.store.release(sparse);
    const noRound = f.store.create(
      f.root,
      workspace(f.root),
      "Autopilot: legacy record without a round",
      options(),
      undefined,
      undefined,
      { id: "cruise-noround", branch: "refs/heads/topic" } as AutopilotRunSeed,
    );
    noRound.status = "blocked";
    f.store.save(noRound);
    f.store.release(noRound);

    const [round] = f.store.cruiseHistory("cruise-sparse");
    expect(round).toEqual({
      cruiseId: "cruise-sparse",
      runId: sparse.id,
      status: "succeeded",
      round: 1,
      cwd: f.root,
    });
    expect(round).not.toHaveProperty("branch");
    expect(round).not.toHaveProperty("commit");
    const sparseHuman = formatCruiseHistory([round!]).split("\n");
    expect(sparseHuman).toHaveLength(3);
    expect(sparseHuman[2]).toContain("cruise-sparse");
    expect(sparseHuman[2]).toMatch(/- +-\s*$/);

    const [legacy] = f.store.cruiseHistory("cruise-noround");
    expect(legacy).toEqual({
      cruiseId: "cruise-noround",
      runId: noRound.id,
      status: "blocked",
      cwd: f.root,
      branch: "refs/heads/topic",
    });
    expect(legacy).not.toHaveProperty("round");
    expect(legacy).not.toHaveProperty("commit");
  });

  it("pages rounds without duplicates or gaps and keeps human and JSON output aligned", async () => {
    const f = state();
    const runs = [] as Run[];
    for (let round = 1; round <= 5; round++) {
      if (round === 3) add(f.store, f.root, "cruise-other", 1);
      runs.push(
        add(
          f.store,
          f.root,
          "cruise-paged",
          round,
          { commits: round - 1, ...(round % 2 === 0 && { commit }) },
          "succeeded",
        ),
      );
    }
    const expected = [...runs].reverse().map((run) => run.id);
    const all = f.store.cruiseHistory("cruise-paged");
    expect(all.map((round) => round.runId)).toEqual(expected);
    expect(f.store.cruiseHistory("cruise-paged", 99, 0)).toEqual(all);

    const seen: string[] = [];
    for (const offset of [0, 2, 4]) {
      const page = f.store.cruiseHistory("cruise-paged", 2, offset);
      seen.push(...page.map((round) => round.runId));
    }
    expect(seen).toEqual(expected);
    expect(new Set(seen).size).toBe(expected.length);
    expect(f.store.cruiseHistory("cruise-paged", 2, 5)).toEqual([]);
    expect(f.store.cruiseHistory("cruise-paged", 2, 99)).toEqual([]);

    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const status = (...args: string[]) =>
      program.parseAsync(["node", "cli.js", "--state-dir", f.directory, "status", ...args]);
    const createAdapters = vi.spyOn(runtime, "createAdapters").mockImplementation(() => {
      throw new Error("Cruise history must not initialize agents");
    });
    try {
      for (const offset of ["0", "2", "4"]) {
        const page = f.store.cruiseHistory("cruise-paged", 2, Number(offset));
        await status("--cruise-history", "cruise-paged", "--limit", "2", "--offset", offset);
        const human = String(log.mock.calls.at(-1)?.[0]);
        await status(
          "--cruise-history",
          "cruise-paged",
          "--json",
          "--limit",
          "2",
          "--offset",
          offset,
        );
        const json = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as CruiseRoundListing[];
        expect(json).toEqual(page);
        expectHumanMatchesJson(human, json);
      }

      await status("--cruise-history", "cruise-paged", "--json");
      expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual(all);
      await status("--cruise-history", "cruise-paged", "--limit", "2");
      const firstPage = f.store.cruiseHistory("cruise-paged", 2);
      await status("--cruise-history", "cruise-paged", "--json", "--limit", "2", "--offset", "0");
      expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual(firstPage);
      expect(createAdapters).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it("prints clear empty output for an unknown cruise in both formats", async () => {
    const f = state();
    add(f.store, f.root, "cruise-known", 1);
    expect(f.store.cruiseHistory("cruise-unknown")).toEqual([]);

    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const status = (...args: string[]) =>
      program.parseAsync(["node", "cli.js", "--state-dir", f.directory, "status", ...args]);
    try {
      await status("--cruise-history", "cruise-unknown");
      expect(log).toHaveBeenLastCalledWith("No cruise history.");
      await status("--cruise-history", "cruise-unknown", "--json");
      expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual([]);
      await status("--cruise-history", "cruise-unknown", "--json", "--limit", "1", "--offset", "2");
      expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual([]);
    } finally {
      log.mockRestore();
    }
  });

  it("rejects blank ids, mixed modes and invalid pagination before querying", async () => {
    const f = state();
    const run = add(f.store, f.root, "cruise-args", 1);
    const createAdapters = vi.spyOn(runtime, "createAdapters").mockImplementation(() => {
      throw new Error("Cruise history must not initialize agents");
    });
    const status = (...args: string[]) =>
      program.parseAsync(["node", "cli.js", "--state-dir", f.directory, "status", ...args]);

    const invalid: [string[], RegExp][] = [
      [["--cruise-history", ""], /non-blank cruise ID/],
      [["--cruise-history", "   "], /non-blank cruise ID/],
      [["--cruise-history", "cruise-args", "--cruises"], /cannot be combined with --cruises/],
      [["--cruises", "--cruise-history", "cruise-args"], /cannot be combined with --cruises/],
      [["--cruise-history", "cruise-args", run.id], /omit the run ID/],
      [["--cruise-history", "cruise-args", "--status", "unknown"], /--status must be one of/],
      [
        ["--cruise-history", "cruise-args", "--status", "blocked", "--status", "Running"],
        /--status must be one of/,
      ],
      [["--cruise-history", "cruise-args", "--limit", "0"], /positive safe integer/],
      [["--cruise-history", "cruise-args", "--limit", "-1"], /positive safe integer/],
      [["--cruise-history", "cruise-args", "--limit", "1.5"], /positive safe integer/],
      [["--cruise-history", "cruise-args", "--limit", "abc"], /positive safe integer/],
      [["--cruise-history", "cruise-args", "--limit", "9007199254740992"], /positive safe integer/],
      [["--cruise-history", "cruise-args", "--offset", "1"], /only with --cruises --limit/],
      [
        ["--cruise-history", "cruise-args", "--limit", "1", "--offset", "-1"],
        /non-negative safe integer/,
      ],
      [
        ["--cruise-history", "cruise-args", "--limit", "1", "--offset", "1.5"],
        /non-negative safe integer/,
      ],
      [
        ["--cruise-history", "cruise-args", "--limit", "1", "--offset", "abc"],
        /non-negative safe integer/,
      ],
    ];
    const query = vi.spyOn(Store.prototype, "cruiseHistory");
    for (const [args, error] of invalid) {
      await expect(status(...args)).rejects.toThrow(error);
      expect(query).not.toHaveBeenCalled();
    }
    query.mockRestore();
    expect(createAdapters).not.toHaveBeenCalled();

    for (const limit of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
      expect(() => f.store.cruiseHistory("cruise-args", limit)).toThrow(/positive safe integer/);
    }
    for (const offset of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
      expect(() => f.store.cruiseHistory("cruise-args", 10, offset)).toThrow(
        /non-negative safe integer/,
      );
    }
    expect(() => f.store.cruiseHistory("cruise-args", undefined, 0)).toThrow(/requires a limit/);
    expect(() => f.store.cruiseHistory("")).toThrow(/must not be blank/);
    expect(() => f.store.cruiseHistory("  ")).toThrow(/must not be blank/);
    for (const status of ["unknown", "Running"]) {
      expect(() =>
        f.store.cruiseHistory("cruise-args", undefined, undefined, status as Status),
      ).toThrow(/Cruise status must be one of/);
    }
    expect(() =>
      f.store.cruiseHistory("cruise-args", undefined, undefined, [
        "blocked",
        "unknown",
      ] as unknown as Status[]),
    ).toThrow(/Cruise status must be one of/);
  });

  it("filters each round by its own live status and supports repeated status unions", async () => {
    const f = state();
    const failed = add(f.store, f.root, "cruise-filter", 1, { commit }, "failed");
    add(f.store, f.root, "cruise-filter", 2, {}, "succeeded");
    add(f.store, f.root, "cruise-other", 1, {}, "failed");
    const cancelled = add(f.store, f.root, "cruise-filter", 3, {}, "cancelled");
    const dead = add(f.store, f.root, "cruise-filter", 4, {}, "running", false);
    const exited = spawnSync(process.execPath, ["-e", ""]);
    expect(exited.pid).toBeTypeOf("number");
    const raw = new DatabaseSync(join(f.directory, "runs.sqlite"));
    try {
      raw.prepare("UPDATE runs SET owner = ? WHERE id = ?").run(exited.pid!, dead.id);
    } finally {
      raw.close();
    }
    const liveRoot = join(f.root, "live");
    const live = add(f.store, liveRoot, "cruise-filter", 5, {}, "running", false);
    const blocked = add(f.store, f.root, "cruise-filter", 6, {}, "blocked");

    expect(f.store.cruiseHistory("cruise-filter", undefined, undefined, "failed")).toEqual([
      expect.objectContaining({ runId: failed.id, status: "failed", commit }),
    ]);
    expect(f.store.cruiseHistory("cruise-filter", undefined, undefined, "cancelled")).toEqual([
      expect.objectContaining({ runId: cancelled.id, status: "cancelled" }),
    ]);
    expect(f.store.cruiseHistory("cruise-filter", undefined, undefined, "blocked")).toEqual([
      expect.objectContaining({ runId: blocked.id, status: "blocked" }),
      expect.objectContaining({ runId: dead.id, status: "blocked" }),
    ]);
    expect(f.store.cruiseHistory("cruise-filter", undefined, undefined, "running")).toEqual([
      expect.objectContaining({ runId: live.id, status: "running" }),
    ]);
    expect(
      f.store
        .cruiseHistory("cruise-filter", undefined, undefined, ["failed", "cancelled"])
        .map((round) => round.runId),
    ).toEqual([cancelled.id, failed.id]);
    expect(
      f.store.cruiseHistory("cruise-filter", undefined, undefined, [
        "cancelled",
        "failed",
        "failed",
      ]),
    ).toEqual(
      f.store.cruiseHistory("cruise-filter", undefined, undefined, ["failed", "cancelled"]),
    );
    expect(
      f.store
        .cruiseHistory("cruise-filter", undefined, undefined, ["running", "blocked"])
        .map((round) => round.runId),
    ).toEqual([blocked.id, live.id, dead.id]);

    const createAdapters = vi.spyOn(runtime, "createAdapters").mockImplementation(() => {
      throw new Error("Cruise history must not initialize agents");
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const status = (...args: string[]) =>
      program.parseAsync(["node", "cli.js", "--state-dir", f.directory, "status", ...args]);
    try {
      await status(
        "--cruise-history",
        "cruise-filter",
        "--status",
        "cancelled",
        "--status",
        "failed",
      );
      const human = String(log.mock.calls.at(-1)?.[0]);
      await status(
        "--cruise-history",
        "cruise-filter",
        "--status",
        "failed",
        "--status",
        "cancelled",
        "--status",
        "failed",
        "--json",
      );
      const json = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as CruiseRoundListing[];
      expect(json).toEqual(
        f.store.cruiseHistory("cruise-filter", undefined, undefined, ["failed", "cancelled"]),
      );
      expect(json.map((round) => round.runId)).toEqual([cancelled.id, failed.id]);
      expectHumanMatchesJson(human, json);
      expect(createAdapters).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it("filters before paging across sparse matches, short final pages, out of range and no match", async () => {
    const f = state();
    const runs = new Map<number, Run>();
    for (let round = 1; round <= 9; round++) {
      const status: Run["status"] = round % 3 === 2 ? "failed" : "succeeded";
      runs.set(
        round,
        add(f.store, f.root, "cruise-sparse", round, round === 8 ? { commit } : {}, status),
      );
    }
    add(f.store, f.root, "cruise-other", 1, {}, "failed");
    const failed = [runs.get(8)!, runs.get(5)!, runs.get(2)!];
    const expected = failed.map((run) => run.id);

    expect(
      f.store
        .cruiseHistory("cruise-sparse", undefined, undefined, "failed")
        .map((round) => round.runId),
    ).toEqual(expected);
    expect(f.store.cruiseHistory("cruise-sparse", 99, 0, "failed")).toEqual(
      f.store.cruiseHistory("cruise-sparse", undefined, undefined, "failed"),
    );
    expect(f.store.cruiseHistory("cruise-sparse", 1, 1, "failed")).toEqual([
      expect.objectContaining({ runId: runs.get(5)!.id, status: "failed" }),
    ]);
    expect(f.store.cruiseHistory("cruise-sparse", 2, 0, "failed")).toHaveLength(2);

    const seen: string[] = [];
    for (const offset of [0, 2, 4]) {
      const page = f.store.cruiseHistory("cruise-sparse", 2, offset, "failed");
      seen.push(...page.map((round) => round.runId));
    }
    expect(seen).toEqual(expected);
    expect(new Set(seen).size).toBe(expected.length);
    const finalPage = f.store.cruiseHistory("cruise-sparse", 2, 2, "failed");
    expect(finalPage).toHaveLength(1);
    expect(finalPage[0]).toEqual(
      expect.objectContaining({ runId: runs.get(2)!.id, status: "failed" }),
    );
    expect(f.store.cruiseHistory("cruise-sparse", 2, 4, "failed")).toEqual([]);
    expect(f.store.cruiseHistory("cruise-sparse", 2, 99, "failed")).toEqual([]);
    expect(f.store.cruiseHistory("cruise-sparse", undefined, undefined, "cancelled")).toEqual([]);

    const createAdapters = vi.spyOn(runtime, "createAdapters").mockImplementation(() => {
      throw new Error("Cruise history must not initialize agents");
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const status = (...args: string[]) =>
      program.parseAsync(["node", "cli.js", "--state-dir", f.directory, "status", ...args]);
    try {
      const pages: string[] = [];
      for (const offset of ["0", "2", "4"]) {
        const page = f.store.cruiseHistory("cruise-sparse", 2, Number(offset), "failed");
        await status(
          "--cruise-history",
          "cruise-sparse",
          "--status",
          "failed",
          "--limit",
          "2",
          "--offset",
          offset,
        );
        const human = String(log.mock.calls.at(-1)?.[0]);
        await status(
          "--cruise-history",
          "cruise-sparse",
          "--status",
          "failed",
          "--json",
          "--limit",
          "2",
          "--offset",
          offset,
        );
        const json = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as CruiseRoundListing[];
        expect(json).toEqual(page);
        if (json.length > 0) expectHumanMatchesJson(human, json);
        else expect(human).toBe("No cruise history.");
        pages.push(...json.map((round) => round.runId));
      }
      expect(pages).toEqual(expected);

      await status("--cruise-history", "cruise-sparse", "--status", "cancelled");
      expect(log).toHaveBeenLastCalledWith("No cruise history.");
      await status("--cruise-history", "cruise-sparse", "--status", "cancelled", "--json");
      expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual([]);
      await status("--cruise-history", "cruise-sparse", "--json");
      expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual(
        f.store.cruiseHistory("cruise-sparse"),
      );
      expect(createAdapters).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it("does not create a missing state database for filtered history", async () => {
    const root = mkdtempSync(join(base, "ekiden-cruise-history-missing-"));
    const directory = join(root, "absent");
    cleanups.push(() => {
      if (dirname(root) === base && basename(root).startsWith("ekiden-cruise-history-missing-"))
        rmSync(root, { recursive: true, force: true });
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const status = (...args: string[]) =>
      program.parseAsync(["node", "cli.js", "--state-dir", directory, "status", ...args]);
    try {
      await status("--cruise-history", "cruise-missing", "--status", "failed");
      expect(log).toHaveBeenLastCalledWith("No cruise history.");
      await status(
        "--cruise-history",
        "cruise-missing",
        "--status",
        "failed",
        "--status",
        "blocked",
        "--json",
      );
      expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual([]);
      await expect(
        status("--cruise-history", "cruise-missing", "--status", "bogus"),
      ).rejects.toThrow(/--status must be one of/);
      await expect(
        status("--cruise-history", "cruise-missing", "--status", "failed", "--status", "bogus"),
      ).rejects.toThrow(/--status must be one of/);
    } finally {
      log.mockRestore();
    }
    expect(existsSync(directory)).toBe(false);
  });

  it("reads old databases without migrating or updating cancel_version", async () => {
    const root = mkdtempSync(join(base, "ekiden-cruise-history-legacy-"));
    const directory = join(root, "state");
    mkdirSync(directory, { recursive: true });
    const file = join(directory, "runs.sqlite");
    cleanups.push(() => {
      if (dirname(root) === base && basename(root).startsWith("ekiden-cruise-history-legacy-"))
        rmSync(root, { recursive: true, force: true });
    });
    const cwd = join(root, "project");
    const data = {
      id: "legacy-run",
      cwd,
      status: "succeeded",
      autopilot: {
        id: "cruise-legacy",
        round: 1,
        branch: "refs/heads/legacy",
        commit,
      },
    };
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
        CREATE TABLE attempts (
          id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL,
          state TEXT NOT NULL,
          data TEXT NOT NULL
        );
      `);
      old
        .prepare(
          "INSERT INTO runs (id, root, owner, data, cancel_requested) VALUES (?, ?, ?, ?, ?)",
        )
        .run(data.id, cwd, null, JSON.stringify(data), 1);
    } finally {
      old.close();
    }
    const snapshot = () => {
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        return {
          schema: db.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all(),
          runsColumns: db.prepare("PRAGMA table_info(runs)").all(),
          attemptsColumns: db.prepare("PRAGMA table_info(attempts)").all(),
          runs: db
            .prepare("SELECT id, root, owner, data, cancel_requested FROM runs ORDER BY id")
            .all(),
          bytes: readFileSync(file),
        };
      } finally {
        db.close();
      }
    };
    const before = snapshot();
    const expected: CruiseRoundListing = {
      cruiseId: "cruise-legacy",
      runId: "legacy-run",
      status: "succeeded",
      round: 1,
      cwd,
      branch: "refs/heads/legacy",
      commit,
    };
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const status = (...args: string[]) =>
      program.parseAsync(["node", "cli.js", "--state-dir", directory, "status", ...args]);
    try {
      await status("--cruise-history", "cruise-legacy");
      expectHumanMatchesJson(String(log.mock.calls.at(-1)?.[0]), [expected]);
      await status("--cruise-history", "cruise-legacy", "--json");
      expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual([expected]);
      await status("--cruise-history", "cruise-legacy", "--status", "succeeded");
      expectHumanMatchesJson(String(log.mock.calls.at(-1)?.[0]), [expected]);
      await status("--cruise-history", "cruise-legacy", "--status", "blocked", "--json");
      expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual([]);
    } finally {
      log.mockRestore();
    }
    expect(snapshot()).toEqual(before);
  });

  it("is read-only for runs, attempts, cancel flags, leases, Git and fake adapters", async () => {
    const f = state();
    const { cwd: repo, git } = testRepository({ "note.txt": "unchanged\n" });

    const first = add(
      f.store,
      repo,
      "cruise-readonly",
      1,
      { commits: 1, commit },
      "succeeded",
      true,
    );
    const active = add(f.store, repo, "cruise-readonly", 2, {}, "running", false);
    f.store.requestCancel("cruise-readonly");
    const raw = new DatabaseSync(join(f.directory, "runs.sqlite"));
    try {
      raw
        .prepare("INSERT INTO workspace_edits (root, owner) VALUES (?, ?)")
        .run(join(f.root, "leased"), process.pid);
    } finally {
      raw.close();
    }

    const status: AgentStatus = {
      version: "fixture",
      authenticated: true,
      models: [],
      quota: { status: "ok", windows: [] },
    };
    const probe = vi.fn(async () => status);
    const run = vi.fn(async () => "should not run");
    const fake = registered({ codex: { probe, run } });
    const createAdapters = vi.spyOn(runtime, "createAdapters").mockReturnValue(fake);

    const before = rawState(f.directory);
    const beforeRun = f.store.describe(active.id);
    const gitState = () => ({
      head: git("rev-parse", "HEAD"),
      porcelain: git("status", "--porcelain"),
      note: readFileSync(join(repo, "note.txt"), "utf8"),
    });
    const beforeGit = gitState();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const history = f.store.cruiseHistory("cruise-readonly");
      expect(history.map((round) => round.runId)).toEqual([active.id, first.id]);
      expect(history[0]?.status).toBe("running");
      expect(f.store.cruiseHistory("cruise-readonly", undefined, undefined, "succeeded")).toEqual([
        history[1],
      ]);
      expect(f.store.cruiseHistory("cruise-readonly", undefined, undefined, "running")).toEqual([
        history[0],
      ]);

      await program.parseAsync([
        "node",
        "cli.js",
        "--state-dir",
        f.directory,
        "status",
        "--cruise-history",
        "cruise-readonly",
      ]);
      expectHumanMatchesJson(String(log.mock.calls.at(-1)?.[0]), history);
      await program.parseAsync([
        "node",
        "cli.js",
        "--state-dir",
        f.directory,
        "status",
        "--cruise-history",
        "cruise-readonly",
        "--json",
      ]);
      expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual(history);
      await program.parseAsync([
        "node",
        "cli.js",
        "--state-dir",
        f.directory,
        "status",
        "--cruise-history",
        "cruise-readonly",
        "--status",
        "succeeded",
      ]);
      expectHumanMatchesJson(String(log.mock.calls.at(-1)?.[0]), [history[1]!]);
      await program.parseAsync([
        "node",
        "cli.js",
        "--state-dir",
        f.directory,
        "status",
        "--cruise-history",
        "cruise-readonly",
        "--status",
        "succeeded",
        "--status",
        "running",
        "--json",
      ]);
      expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual(history);
    } finally {
      log.mockRestore();
    }

    expect(createAdapters).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(f.store.describe(active.id)).toEqual(beforeRun);
    expect(rawState(f.directory)).toEqual(before);
    expect(gitState()).toEqual(beforeGit);
  });
});
