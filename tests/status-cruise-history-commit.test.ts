import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it, vi } from "vitest";

import { add, rawState, expectHumanMatchesJson } from "./helpers/cruise-history.js";

import type { AgentStatus } from "../src/adapters/types.js";
import { program } from "../src/cli.js";
import * as runtime from "../src/runtime.js";
import {
  Store,
  type AutopilotRunSeed,
  type CruiseRoundListing,
  type Run,
  type Status,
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
  const root = mkdtempSync(join(base, "ekiden-cruise-history-commit-"));
  const directory = join(root, "state");
  const store = new Store(directory);
  cleanups.push(() => {
    store.close();
    if (dirname(root) === base && basename(root).startsWith("ekiden-cruise-history-commit-"))
      rmSync(root, { recursive: true, force: true });
  });
  return { root, directory, store };
}

describe("status --cruise-history --with-commit", () => {
  it("wires the real CLI flag and keeps only persisted non-blank commit rounds", async () => {
    const f = state();
    const missing = add(f.store, f.root, "cruise-commit", 1);
    const empty = add(f.store, f.root, "cruise-commit", 2, { commit: "" });
    const blank = add(f.store, f.root, "cruise-commit", 3, { commit: "   " });
    const other = add(f.store, f.root, "cruise-commit", 4, { commits: 1, commit });
    const committed = add(f.store, f.root, "cruise-commit", 5, { commits: 1, commit });
    const padded = add(f.store, f.root, "cruise-padded", 1, {
      commits: 1,
      commit: `  ${commit}  `,
    });
    add(f.store, f.root, "cruise-other", 1, { commits: 1, commit });
    const valid = f.store.cruiseHistory("cruise-commit", undefined, undefined, undefined, true);
    expect(valid.map((round) => round.runId)).toEqual([committed.id, other.id]);
    expect(valid.map((round) => round.round)).toEqual([5, 4]);
    expect(valid[1]?.commit).toBe(commit);
    expect(f.store.cruiseHistory("cruise-padded", undefined, undefined, undefined, true)).toEqual([
      expect.objectContaining({ runId: padded.id, commit: `  ${commit}  ` }),
    ]);
    expect(valid.map((round) => round.runId)).not.toContain(missing.id);
    expect(valid.map((round) => round.runId)).not.toContain(empty.id);
    expect(valid.map((round) => round.runId)).not.toContain(blank.id);

    const query = vi.spyOn(Store.prototype, "cruiseHistory");
    const createAdapters = vi.spyOn(runtime, "createAdapters").mockImplementation(() => {
      throw new Error("Cruise history must not initialize agents");
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const status = (...args: string[]) =>
      program.parseAsync(["node", "cli.js", "--state-dir", f.directory, "status", ...args]);
    try {
      await status("--cruise-history", "cruise-commit", "--with-commit", "--json");
      const json = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as CruiseRoundListing[];
      expect(json).toEqual(valid);
      expect(query).toHaveBeenLastCalledWith(
        "cruise-commit",
        undefined,
        undefined,
        undefined,
        true,
      );

      await status("--cruise-history", "cruise-commit", "--with-commit");
      expectHumanMatchesJson(String(log.mock.calls.at(-1)?.[0]), valid);
    } finally {
      log.mockRestore();
    }
    expect(createAdapters).not.toHaveBeenCalled();
  });

  it("combines repeated status unions with the commit filter before descending paging", async () => {
    const f = state();
    const rounds = new Map<number, Run>();
    for (let round = 1; round <= 9; round++) {
      const status: Run["status"] =
        round === 2 || round === 8
          ? "failed"
          : round === 7
            ? "cancelled"
            : round === 9
              ? "blocked"
              : "succeeded";
      const extra: Partial<AutopilotRunSeed> =
        round === 1 || round === 3 || round === 4 || round === 6 || round === 7
          ? { commits: 1, commit }
          : round === 5
            ? { commits: 1, commit: " \t " }
            : {};
      rounds.set(round, add(f.store, f.root, "cruise-union", round, extra, status));
    }
    add(f.store, f.root, "cruise-other", 1, { commits: 1, commit }, "failed");

    const expected = [6, 4, 3, 1].map((round) => rounds.get(round)!.id);
    const all = f.store.cruiseHistory(
      "cruise-union",
      undefined,
      undefined,
      ["succeeded", "failed"],
      true,
    );
    expect(all.map((round) => round.runId)).toEqual(expected);
    expect(
      f.store.cruiseHistory(
        "cruise-union",
        undefined,
        undefined,
        ["failed", "succeeded", "failed"],
        true,
      ),
    ).toEqual(all);

    const createAdapters = vi.spyOn(runtime, "createAdapters").mockImplementation(() => {
      throw new Error("Cruise history must not initialize agents");
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const status = (...args: string[]) =>
      program.parseAsync(["node", "cli.js", "--state-dir", f.directory, "status", ...args]);
    try {
      const seen: string[] = [];
      for (const offset of ["0", "2", "4"]) {
        const page = f.store.cruiseHistory(
          "cruise-union",
          2,
          Number(offset),
          ["failed", "succeeded"],
          true,
        );
        await status(
          "--cruise-history",
          "cruise-union",
          "--with-commit",
          "--status",
          "failed",
          "--status",
          "succeeded",
          "--limit",
          "2",
          "--offset",
          offset,
        );
        const human = String(log.mock.calls.at(-1)?.[0]);
        await status(
          "--with-commit",
          "--status",
          "succeeded",
          "--status",
          "failed",
          "--status",
          "failed",
          "--json",
          "--limit",
          "2",
          "--offset",
          offset,
          "--cruise-history",
          "cruise-union",
        );
        const json = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as CruiseRoundListing[];
        expect(json).toEqual(page);
        if (json.length > 0) expectHumanMatchesJson(human, json);
        else expect(human).toBe("No cruise history.");
        seen.push(...json.map((round) => round.runId));
      }
      expect(seen).toEqual(expected);
      expect(new Set(seen).size).toBe(expected.length);
      expect(f.store.cruiseHistory("cruise-union", 2, 4, ["failed", "succeeded"], true)).toEqual(
        [],
      );

      await status("--cruise-history", "cruise-union", "--with-commit", "--status", "failed");
      expect(log).toHaveBeenLastCalledWith("No cruise history.");
      await status(
        "--cruise-history",
        "cruise-union",
        "--with-commit",
        "--status",
        "failed",
        "--status",
        "succeeded",
        "--status",
        "cancelled",
        "--json",
      );
      expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual(
        f.store.cruiseHistory(
          "cruise-union",
          undefined,
          undefined,
          ["failed", "succeeded", "cancelled"],
          true,
        ),
      );
      expect(
        f.store
          .cruiseHistory(
            "cruise-union",
            undefined,
            undefined,
            ["failed", "succeeded", "cancelled"],
            true,
          )
          .map((round) => round.round),
      ).toEqual([7, 6, 4, 3, 1]);
    } finally {
      log.mockRestore();
    }
    expect(createAdapters).not.toHaveBeenCalled();
  });

  it("prints the existing empty outputs and preserves default behavior without the flag", async () => {
    const f = state();
    add(f.store, f.root, "cruise-empty", 1);
    add(f.store, f.root, "cruise-empty", 2, { commit: "  " });
    const withCommit = add(f.store, f.root, "cruise-default", 1, { commits: 1, commit });
    add(f.store, f.root, "cruise-default", 2);
    add(f.store, f.root, "cruise-default", 3, { commit: "" });

    const query = vi.spyOn(Store.prototype, "cruiseHistory");
    const createAdapters = vi.spyOn(runtime, "createAdapters").mockImplementation(() => {
      throw new Error("Cruise history must not initialize agents");
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const status = (...args: string[]) =>
      program.parseAsync(["node", "cli.js", "--state-dir", f.directory, "status", ...args]);
    try {
      await status("--cruise-history", "cruise-empty", "--with-commit");
      expect(log).toHaveBeenLastCalledWith("No cruise history.");
      await status("--cruise-history", "cruise-empty", "--with-commit", "--json");
      expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual([]);
      await status(
        "--cruise-history",
        "cruise-unknown",
        "--with-commit",
        "--limit",
        "1",
        "--offset",
        "2",
      );
      expect(log).toHaveBeenLastCalledWith("No cruise history.");
      await status("--cruise-history", "cruise-unknown", "--with-commit", "--json");
      expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual([]);

      await status("--cruise-history", "cruise-default", "--json");
      const all = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as CruiseRoundListing[];
      expect(all).toHaveLength(3);
      expect(all.map((round) => round.commit).filter(Boolean)).toEqual([commit]);
      expect(query).toHaveBeenLastCalledWith(
        "cruise-default",
        undefined,
        undefined,
        undefined,
        undefined,
      );

      await status("--cruise-history", "cruise-default", "--with-commit", "--json");
      expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual([
        expect.objectContaining({ runId: withCommit.id, commit }),
      ]);
      expect(query).toHaveBeenLastCalledWith(
        "cruise-default",
        undefined,
        undefined,
        undefined,
        true,
      );
    } finally {
      log.mockRestore();
    }
    expect(createAdapters).not.toHaveBeenCalled();
  });

  it("rejects invalid combinations before opening the state database", async () => {
    const f = state();
    const run = add(f.store, f.root, "cruise-invalid", 1, { commits: 1, commit });
    const openReadOnly = vi.spyOn(Store, "openReadOnly");
    const query = vi.spyOn(Store.prototype, "cruiseHistory");
    const createAdapters = vi.spyOn(runtime, "createAdapters").mockImplementation(() => {
      throw new Error("Cruise history must not initialize agents");
    });
    const status = (...args: string[]) =>
      program.parseAsync(["node", "cli.js", "--state-dir", f.directory, "status", ...args]);
    const invalid: [string[], RegExp][] = [
      [["--with-commit"], /only with --cruise-history/],
      [["--cruises", "--with-commit"], /only with --cruise-history/],
      [["--with-commit", run.id], /only with --cruise-history/],
      [["--with-commit", "--json"], /only with --cruise-history/],
      [["--cruise-history", "", "--with-commit"], /non-blank cruise ID/],
      [["--cruise-history", "   ", "--with-commit"], /non-blank cruise ID/],
      [
        ["--cruise-history", "cruise-invalid", "--cruises", "--with-commit"],
        /cannot be combined with --cruises/,
      ],
      [["--cruise-history", "cruise-invalid", "--with-commit", run.id], /omit the run ID/],
      [
        ["--cruise-history", "cruise-invalid", "--with-commit", "--status", "bogus"],
        /--status must be one of/,
      ],
      [
        ["--cruise-history", "cruise-invalid", "--with-commit", "--limit", "0"],
        /positive safe integer/,
      ],
      [
        ["--cruise-history", "cruise-invalid", "--with-commit", "--offset", "1"],
        /only with --cruises --limit/,
      ],
    ];
    try {
      for (const [args, error] of invalid) {
        await expect(status(...args)).rejects.toThrow(error);
        expect(openReadOnly).not.toHaveBeenCalled();
        expect(query).not.toHaveBeenCalled();
      }
    } finally {
      openReadOnly.mockRestore();
      query.mockRestore();
    }
    expect(createAdapters).not.toHaveBeenCalled();

    const root = mkdtempSync(join(base, "ekiden-cruise-history-commit-missing-"));
    const directory = join(root, "absent");
    cleanups.push(() => {
      if (
        dirname(root) === base &&
        basename(root).startsWith("ekiden-cruise-history-commit-missing-")
      )
        rmSync(root, { recursive: true, force: true });
    });
    const missingStatus = (...args: string[]) =>
      program.parseAsync(["node", "cli.js", "--state-dir", directory, "status", ...args]);
    await expect(missingStatus("--with-commit")).rejects.toThrow(/only with --cruise-history/);
    expect(existsSync(directory)).toBe(false);
  });

  it("does not create a missing state database for a valid commit filter", async () => {
    const root = mkdtempSync(join(base, "ekiden-cruise-history-commit-absent-"));
    const directory = join(root, "absent");
    cleanups.push(() => {
      if (
        dirname(root) === base &&
        basename(root).startsWith("ekiden-cruise-history-commit-absent-")
      )
        rmSync(root, { recursive: true, force: true });
    });
    const createAdapters = vi.spyOn(runtime, "createAdapters").mockImplementation(() => {
      throw new Error("Cruise history must not initialize agents");
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const status = (...args: string[]) =>
      program.parseAsync(["node", "cli.js", "--state-dir", directory, "status", ...args]);
    try {
      await status("--cruise-history", "cruise-missing", "--with-commit");
      expect(log).toHaveBeenLastCalledWith("No cruise history.");
      await status(
        "--cruise-history",
        "cruise-missing",
        "--with-commit",
        "--status",
        "failed",
        "--status",
        "succeeded",
        "--json",
      );
      expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual([]);
    } finally {
      log.mockRestore();
    }
    expect(existsSync(directory)).toBe(false);
    expect(createAdapters).not.toHaveBeenCalled();
  });

  it("reads legacy databases with the commit filter without migrating or changing bytes", async () => {
    const root = mkdtempSync(join(base, "ekiden-cruise-history-commit-legacy-"));
    const directory = join(root, "state");
    mkdirSync(directory, { recursive: true });
    const file = join(directory, "runs.sqlite");
    cleanups.push(() => {
      if (
        dirname(root) === base &&
        basename(root).startsWith("ekiden-cruise-history-commit-legacy-")
      )
        rmSync(root, { recursive: true, force: true });
    });
    const cwd = join(root, "project");
    const rows = [
      {
        id: "legacy-commit",
        cwd,
        status: "succeeded",
        autopilot: { id: "cruise-legacy", round: 2, branch: "refs/heads/legacy", commit },
      },
      {
        id: "legacy-blank",
        cwd,
        status: "failed",
        autopilot: { id: "cruise-legacy", round: 1, branch: "refs/heads/legacy", commit: "  " },
      },
    ];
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
      const insert = old.prepare(
        "INSERT INTO runs (id, root, owner, data, cancel_requested) VALUES (?, ?, ?, ?, ?)",
      );
      for (const data of rows) insert.run(data.id, cwd, null, JSON.stringify(data), 1);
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
      runId: "legacy-commit",
      status: "succeeded",
      round: 2,
      cwd,
      branch: "refs/heads/legacy",
      commit,
    };
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const status = (...args: string[]) =>
      program.parseAsync(["node", "cli.js", "--state-dir", directory, "status", ...args]);
    try {
      await status("--cruise-history", "cruise-legacy", "--with-commit");
      expectHumanMatchesJson(String(log.mock.calls.at(-1)?.[0]), [expected]);
      await status("--cruise-history", "cruise-legacy", "--with-commit", "--json");
      expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual([expected]);
      await status(
        "--cruise-history",
        "cruise-legacy",
        "--with-commit",
        "--status",
        "failed",
        "--json",
      );
      expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual([]);
    } finally {
      log.mockRestore();
    }
    expect(snapshot()).toEqual(before);
  });

  it("is read-only for runs, attempts, workspace files and fake adapters", async () => {
    const f = state();
    const first = add(f.store, f.root, "cruise-readonly", 1, { commits: 1, commit });
    add(f.store, f.root, "cruise-readonly", 2);
    const active = add(
      f.store,
      f.root,
      "cruise-readonly",
      3,
      { commits: 1, commit },
      "running",
      false,
    );
    f.store.requestCancel("cruise-readonly");
    const raw = new DatabaseSync(join(f.directory, "runs.sqlite"));
    try {
      raw
        .prepare("INSERT INTO workspace_edits (root, owner) VALUES (?, ?)")
        .run(join(f.root, "leased"), process.pid);
    } finally {
      raw.close();
    }
    const note = join(f.root, "note.txt");
    writeFileSync(note, "unchanged\n");

    const agentStatus: AgentStatus = {
      version: "fixture",
      authenticated: true,
      models: [],
      quota: { status: "ok", windows: [] },
    };
    const probe = vi.fn(async () => agentStatus);
    const run = vi.fn(async () => "should not run");
    const fake = registered({ codex: { probe, run } });
    const createAdapters = vi.spyOn(runtime, "createAdapters").mockReturnValue(fake);
    const before = rawState(f.directory);
    const beforeRun = f.store.describe(active.id);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const status = (...args: string[]) =>
      program.parseAsync(["node", "cli.js", "--state-dir", f.directory, "status", ...args]);
    try {
      const expected = f.store.cruiseHistory(
        "cruise-readonly",
        undefined,
        undefined,
        undefined,
        true,
      );
      expect(expected.map((round) => round.runId)).toEqual([active.id, first.id]);

      await status("--cruise-history", "cruise-readonly", "--with-commit");
      expectHumanMatchesJson(String(log.mock.calls.at(-1)?.[0]), expected);
      await status("--cruise-history", "cruise-readonly", "--with-commit", "--json");
      expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual(expected);
      await status(
        "--cruise-history",
        "cruise-readonly",
        "--with-commit",
        "--status",
        "succeeded",
        "--status",
        "running",
      );
      expectHumanMatchesJson(String(log.mock.calls.at(-1)?.[0]), expected);
      await status(
        "--cruise-history",
        "cruise-readonly",
        "--with-commit",
        "--status",
        "succeeded",
        "--json",
      );
      expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual([expected[1]]);
    } finally {
      log.mockRestore();
    }

    expect(createAdapters).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(f.store.describe(active.id)).toEqual(beforeRun);
    expect(rawState(f.directory)).toEqual(before);
    expect(readFileSync(note, "utf8")).toBe("unchanged\n");
  });

  it("returns only the filtered intersection for the typed status parameter", () => {
    const f = state();
    const failed = add(f.store, f.root, "cruise-types", 1, { commits: 1, commit }, "failed");
    add(f.store, f.root, "cruise-types", 2, { commit: " " }, "failed");
    const succeeded = add(f.store, f.root, "cruise-types", 3, {
      commits: 1,
      commit: "d".repeat(40),
    });
    const statuses: Status[] = ["failed", "succeeded"];
    expect(
      f.store
        .cruiseHistory("cruise-types", undefined, undefined, statuses, true)
        .map((round) => round.runId),
    ).toEqual([succeeded.id, failed.id]);
    expect(
      f.store
        .cruiseHistory("cruise-types", undefined, undefined, "failed", true)
        .map((round) => round.runId),
    ).toEqual([failed.id]);
  });
});
