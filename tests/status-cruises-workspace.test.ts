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

import {
  add,
  rawState,
  adapters,
  mutateRawData,
  humanCruiseIds,
  deadline,
} from "./helpers/cruise-history.js";

import { program } from "../src/cli.js";
import * as runtime from "../src/runtime.js";
import { Store, type CruiseListing, type Run } from "../src/store.js";

vi.setConfig({ testTimeout: 40_000 });

const base = realpathSync(tmpdir());
const cleanups: (() => void)[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function fixture() {
  const root = mkdtempSync(join(base, "ekiden-status-workspace-"));
  const directory = join(root, "state");
  const store = new Store(directory);
  cleanups.push(() => {
    store.close();
    if (dirname(root) === base && basename(root).startsWith("ekiden-status-workspace-"))
      rmSync(root, { recursive: true, force: true });
  });
  return { root, directory, store };
}

describe("status --cruises --workspace", () => {
  it("wires the real CLI flag to exact newest-round persisted cwd matching", async () => {
    const f = fixture();
    const calls: string[] = [];
    const createAdapters = vi
      .spyOn(runtime, "createAdapters")
      .mockImplementation(() => adapters(calls));
    const target = join(f.root, "团队 A", "project");
    const other = join(f.root, "other");
    const caseVariant = join(f.root, "团队 a", "project");
    const spaced = target + " ";
    expect(existsSync(target)).toBe(false);

    add(f.store, target, "cruise-old", 1);
    const oldLatest = add(f.store, other, "cruise-old", 2);
    add(f.store, other, "cruise-switch", 1);
    const switched = add(f.store, target, "cruise-switch", 2);
    const caseRun = add(f.store, caseVariant, "cruise-case", 1);
    const spacedRun = add(f.store, spaced, "cruise-spaced", 1);
    const plainRun = add(f.store, target, "cruise-plain", 1);

    const invalidCases: [string, (data: Record<string, unknown>) => void][] = [
      [
        "cruise-missing",
        (data) => {
          delete data.cwd;
        },
      ],
      [
        "cruise-blank",
        (data) => {
          data.cwd = "   ";
        },
      ],
      [
        "cruise-number",
        (data) => {
          data.cwd = 42;
        },
      ],
      [
        "cruise-null",
        (data) => {
          data.cwd = null;
        },
      ],
      [
        "cruise-object",
        (data) => {
          data.cwd = { path: target };
        },
      ],
      [
        "cruise-array",
        (data) => {
          data.cwd = [target];
        },
      ],
      [
        "cruise-nul",
        (data) => {
          data.cwd = target + "\0hidden";
        },
      ],
    ];
    for (const [cruiseId, change] of invalidCases) {
      const run = add(f.store, target, cruiseId, 1);
      mutateRawData(f.directory, run.id, change);
    }

    const query = vi.spyOn(Store.prototype, "cruises");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const status = (...args: string[]) =>
      program.parseAsync(["node", "cli.js", "--state-dir", f.directory, "status", ...args]);
    try {
      await status("--cruises", "--workspace", target, "--json");
      const json = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as CruiseListing[];
      expect(json.map((cruise) => cruise.cruiseId)).toEqual(["cruise-plain", "cruise-switch"]);
      expect(json.map((cruise) => cruise.runId)).toEqual([plainRun.id, switched.id]);
      expect(json.map((cruise) => cruise.runId)).not.toContain(oldLatest.id);
      expect(json.map((cruise) => cruise.runId)).not.toContain(caseRun.id);
      expect(json.map((cruise) => cruise.runId)).not.toContain(spacedRun.id);
      for (const cruise of json) expect(cruise).not.toHaveProperty("cwd");
      expect(query).toHaveBeenLastCalledWith(undefined, undefined, undefined, undefined, target);

      await status("--cruises", "--workspace", target);
      const human = String(log.mock.calls.at(-1)?.[0]);
      expect(humanCruiseIds(human)).toEqual(["cruise-plain", "cruise-switch"]);
      expect(human).toContain(plainRun.id);
      expect(human).toContain(switched.id);
      expect(human).not.toContain(oldLatest.id);
      expect(human).not.toContain("cruise-case");
      expect(human).not.toContain("cruise-spaced");
      expect(human).not.toContain("cruise-missing");

      await status("--cruises", "--workspace", caseVariant, "--json");
      const caseJson = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as CruiseListing[];
      expect(caseJson.map((cruise) => cruise.runId)).toEqual([caseRun.id]);

      await status("--cruises", "--workspace", spaced, "--json");
      const spacedJson = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as CruiseListing[];
      expect(spacedJson.map((cruise) => cruise.runId)).toEqual([spacedRun.id]);

      const direct = f.store.cruises(undefined, undefined, undefined, undefined, target);
      expect(direct.map((cruise) => cruise.runId)).toEqual([plainRun.id, switched.id]);
      const withWorkspace = f.store.cruises(undefined, undefined, undefined, true, target);
      for (const [cruiseId] of invalidCases) {
        expect(withWorkspace.map((cruise) => cruise.cruiseId)).not.toContain(cruiseId);
        expect(
          f.store
            .cruises(undefined, undefined, undefined, true)
            .find((cruise) => cruise.cruiseId === cruiseId),
        ).not.toHaveProperty("cwd");
      }
    } finally {
      log.mockRestore();
    }
    expect(createAdapters).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it("intersects workspace and repeated status unions before descending sparse paging", async () => {
    const f = fixture();
    const calls: string[] = [];
    const createAdapters = vi
      .spyOn(runtime, "createAdapters")
      .mockImplementation(() => adapters(calls));
    const target = join(f.root, "mono", "项目 workspace");
    const other = join(f.root, "other");
    for (let index = 0; index < 30; index++) {
      const cruiseId = "cruise-" + String(index).padStart(2, "0");
      if (index % 3 === 0) {
        const status: Run["status"] =
          index % 9 === 0 ? "failed" : index % 9 === 3 ? "blocked" : "succeeded";
        add(f.store, target, cruiseId, 1, {}, status);
      } else {
        add(f.store, other, cruiseId, 1, {}, index % 2 === 0 ? "failed" : "blocked");
      }
    }
    const expected = [27, 21, 18, 12, 9, 3, 0].map(
      (index) => "cruise-" + String(index).padStart(2, "0"),
    );

    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const status = (...args: string[]) =>
      program.parseAsync(["node", "cli.js", "--state-dir", f.directory, "status", ...args]);
    try {
      const seen: string[] = [];
      for (const offset of ["0", "2", "4", "6"]) {
        await status(
          "--cruises",
          "--workspace",
          target,
          "--status",
          "failed",
          "--status",
          "blocked",
          "--status",
          "failed",
          "--limit",
          "2",
          "--offset",
          offset,
        );
        const human = String(log.mock.calls.at(-1)?.[0]);
        await status(
          "--cruises",
          "--status",
          "blocked",
          "--status",
          "failed",
          "--workspace",
          target,
          "--json",
          "--limit",
          "2",
          "--offset",
          offset,
        );
        const page = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as CruiseListing[];
        expect(humanCruiseIds(human)).toEqual(page.map((cruise) => cruise.cruiseId));
        expect(page.every((cruise) => ["failed", "blocked"].includes(cruise.status))).toBe(true);
        expect(page.every((cruise) => human.includes(cruise.runId))).toBe(true);
        seen.push(...page.map((cruise) => cruise.cruiseId));
      }
      expect(seen).toEqual(expected);
      expect(new Set(seen).size).toBe(expected.length);

      await status(
        "--cruises",
        "--workspace",
        target,
        "--status",
        "failed",
        "--status",
        "blocked",
        "--json",
      );
      const all = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as CruiseListing[];
      expect(all.map((cruise) => cruise.cruiseId)).toEqual(expected);

      await status(
        "--cruises",
        "--workspace",
        target,
        "--status",
        "failed",
        "--status",
        "blocked",
        "--limit",
        "2",
        "--offset",
        "8",
      );
      expect(log).toHaveBeenLastCalledWith("No cruises.");
      await status(
        "--cruises",
        "--workspace",
        target,
        "--status",
        "failed",
        "--status",
        "blocked",
        "--json",
        "--limit",
        "2",
        "--offset",
        "8",
      );
      expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual([]);

      await status(
        "--cruises",
        "--workspace",
        target,
        "--status",
        "cancelled",
        "--status",
        "unverified",
      );
      expect(log).toHaveBeenLastCalledWith("No cruises.");
      await status(
        "--cruises",
        "--workspace",
        target,
        "--status",
        "cancelled",
        "--status",
        "unverified",
        "--json",
      );
      expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual([]);
    } finally {
      log.mockRestore();
    }
    expect(createAdapters).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it("keeps empty output and excludes workspace paths from default output", async () => {
    const f = fixture();
    const target = join(f.root, "target workspace");
    const other = join(f.root, "other workspace");
    add(f.store, target, "cruise-target", 1);
    const newest = add(f.store, other, "cruise-other", 1);

    const query = vi.spyOn(Store.prototype, "cruises");
    const createAdapters = vi.spyOn(runtime, "createAdapters").mockImplementation(() => {
      throw new Error("Cruise listing must not initialize agents");
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const status = (...args: string[]) =>
      program.parseAsync(["node", "cli.js", "--state-dir", f.directory, "status", ...args]);
    try {
      await status("--cruises", "--workspace", join(f.root, "missing"));
      expect(log).toHaveBeenLastCalledWith("No cruises.");
      await status("--cruises", "--workspace", join(f.root, "missing"), "--json", "--limit", "1");
      expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual([]);

      await status("--cruises", "--json");
      const json = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as CruiseListing[];
      expect(json.map((cruise) => cruise.cruiseId)).toEqual(["cruise-other", "cruise-target"]);
      expect(json.map((cruise) => cruise.runId)).toEqual([newest.id, expect.any(String)]);
      for (const cruise of json) expect(cruise).not.toHaveProperty("cwd");
      expect(query.mock.calls.at(-1)?.[4]).toBeUndefined();

      await status("--cruises");
      const human = String(log.mock.calls.at(-1)?.[0]);
      expect(humanCruiseIds(human)).toEqual(["cruise-other", "cruise-target"]);
      expect(human).not.toContain(target);
      expect(human).not.toContain(other);
      expect(human).not.toContain("WORKSPACE");

      await status("--cruises", "--status", "succeeded", "--json");
      const filtered = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as CruiseListing[];
      expect(filtered.map((cruise) => cruise.cruiseId)).toEqual(["cruise-other", "cruise-target"]);
    } finally {
      log.mockRestore();
    }
    expect(createAdapters).not.toHaveBeenCalled();
  });

  it("rejects invalid paths and combinations before opening state or creating directories", async () => {
    const f = fixture();
    const run = add(f.store, join(f.root, "workspace"), "cruise-invalid", 1);
    const path = join(f.root, "work space", "项目");
    const root = mkdtempSync(join(base, "ekiden-status-workspace-missing-"));
    const absent = join(root, "absent");
    cleanups.push(() => {
      if (dirname(root) === base && basename(root).startsWith("ekiden-status-workspace-missing-"))
        rmSync(root, { recursive: true, force: true });
    });
    const openReadOnly = vi.spyOn(Store, "openReadOnly");
    const query = vi.spyOn(Store.prototype, "cruises");
    const createAdapters = vi.spyOn(runtime, "createAdapters").mockImplementation(() => {
      throw new Error("Invalid cruise filter must not initialize agents");
    });
    const status = (...args: string[]) =>
      program.parseAsync(["node", "cli.js", "--state-dir", absent, "status", ...args]);
    const invalid: [string[], RegExp][] = [
      [["--cruises", "--workspace", ""], /non-blank path/],
      [["--cruises", "--workspace", "   "], /non-blank path/],
      [["--cruises", "--workspace", "\t\n"], /non-blank path/],
      [["--cruises", "--workspace", "\0"], /without NUL/],
      [["--cruises", "--workspace", path + "\0hidden"], /without NUL/],
      [["--workspace", path], /only with --cruises/],
      [["--status", "failed", "--workspace", path], /only with --cruises/],
      [["--json", "--workspace", path], /only with --cruises/],
      [[run.id, "--workspace", path], /only with --cruises/],
      [["--cruises", run.id, "--workspace", path], /omit the run ID/],
      [["--cruise-history", "cruise-invalid", "--workspace", path], /cruise-history/],
      [["--cruise-history", "cruise-invalid", "--workspace", ""], /non-blank path/],
      [
        ["--cruise-history", "cruise-invalid", "--cruises", "--workspace", path],
        /cannot be combined with --cruises/,
      ],
    ];
    try {
      for (const [args, error] of invalid) {
        await expect(status(...args)).rejects.toThrow(error);
        expect(openReadOnly).not.toHaveBeenCalled();
        expect(query).not.toHaveBeenCalled();
        expect(existsSync(absent)).toBe(false);
      }
    } finally {
      openReadOnly.mockRestore();
      query.mockRestore();
    }
    expect(createAdapters).not.toHaveBeenCalled();
  });

  it("does not create a missing state database for a valid workspace filter", async () => {
    const root = mkdtempSync(join(base, "ekiden-status-workspace-absent-"));
    const directory = join(root, "absent");
    const path = join(root, "work space", "项目");
    cleanups.push(() => {
      if (dirname(root) === base && basename(root).startsWith("ekiden-status-workspace-absent-"))
        rmSync(root, { recursive: true, force: true });
    });
    const createAdapters = vi.spyOn(runtime, "createAdapters").mockImplementation(() => {
      throw new Error("Cruise listing must not initialize agents");
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const status = (...args: string[]) =>
      program.parseAsync(["node", "cli.js", "--state-dir", directory, "status", ...args]);
    try {
      await status("--cruises", "--workspace", path);
      expect(log).toHaveBeenLastCalledWith("No cruises.");
      await status("--cruises", "--workspace", path, "--json", "--status", "failed");
      expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual([]);
    } finally {
      log.mockRestore();
    }
    expect(existsSync(directory)).toBe(false);
    expect(createAdapters).not.toHaveBeenCalled();
  });

  it("reads legacy databases with and without filters, migrating only on a writable open", async () => {
    const root = mkdtempSync(join(base, "ekiden-status-workspace-legacy-"));
    const directory = join(root, "state");
    mkdirSync(directory, { recursive: true });
    const file = join(directory, "runs.sqlite");
    const cwd = join(root, "legacy workspace");
    cleanups.push(() => {
      if (dirname(root) === base && basename(root).startsWith("ekiden-status-workspace-legacy-"))
        rmSync(root, { recursive: true, force: true });
    });
    const rows = [
      {
        id: "legacy-old",
        cwd,
        status: "failed",
        autopilot: { id: "cruise-legacy", round: 1, maxRounds: 5, deadline },
      },
      {
        id: "legacy-new",
        cwd,
        status: "succeeded",
        autopilot: {
          id: "cruise-legacy",
          round: 2,
          maxRounds: 5,
          completedRounds: 1,
          deadline,
        },
      },
    ];
    const old = new DatabaseSync(file);
    try {
      old.exec(`
        CREATE TABLE runs (
          id TEXT PRIMARY KEY,
          root TEXT NOT NULL,
          owner INTEGER,
          data TEXT NOT NULL
        );
      `);
      const insert = old.prepare("INSERT INTO runs (id, root, owner, data) VALUES (?, ?, ?, ?)");
      for (const data of rows) insert.run(data.id, cwd, null, JSON.stringify(data));
    } finally {
      old.close();
    }

    const openReadOnly = vi.spyOn(Store, "openReadOnly");
    const createAdapters = vi.spyOn(runtime, "createAdapters").mockImplementation(() => {
      throw new Error("Cruise listing must not initialize agents");
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const status = (...args: string[]) =>
      program.parseAsync(["node", "cli.js", "--state-dir", directory, "status", ...args]);
    try {
      await status("--cruises", "--json");
      const json = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as CruiseListing[];
      expect(json).toEqual([
        expect.objectContaining({
          cruiseId: "cruise-legacy",
          runId: "legacy-new",
          status: "succeeded",
          round: 2,
          maxRounds: 5,
          completedRounds: 1,
          cancelRequested: false,
        }),
      ]);
      await status("--cruises");
      const human = String(log.mock.calls.at(-1)?.[0]);
      expect(humanCruiseIds(human)).toEqual(["cruise-legacy"]);
      expect(human).toContain("legacy-new");
      expect(human).not.toContain("legacy-old");
      await status("--cruises", "--workspace", cwd, "--json");
      expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toEqual(json);
    } finally {
      log.mockRestore();
    }
    expect(openReadOnly).toHaveBeenCalledTimes(3);
    expect(createAdapters).not.toHaveBeenCalled();

    const original = new DatabaseSync(file, { readOnly: true });
    try {
      expect(
        original
          .prepare("PRAGMA table_info(runs)")
          .all()
          .map(({ name }) => name),
      ).toEqual(["id", "root", "owner", "data"]);
    } finally {
      original.close();
    }
    new Store(directory).close();
    const migrated = new DatabaseSync(file, { readOnly: true });
    try {
      const columns = (migrated.prepare("PRAGMA table_info(runs)").all() as { name: string }[]).map(
        (column) => column.name,
      );
      expect(columns).toContain("cancel_requested");
      expect(columns).toContain("cancel_version");
      expect(migrated.prepare("SELECT id, cancel_requested FROM runs ORDER BY id").all()).toEqual([
        { id: "legacy-new", cancel_requested: 0 },
        { id: "legacy-old", cancel_requested: 0 },
      ]);
    } finally {
      migrated.close();
    }
  });

  it("filters read-only without changing runs, attempts, leases, workspace files or adapters", async () => {
    const root = mkdtempSync(join(base, "ekiden-status-workspace-readonly-"));
    const directory = join(root, "state");
    const target = join(root, "live workspace", "项目");
    const other = join(root, "other");
    const leaseRoot = join(root, "lease workspace");
    for (const path of [target, other, leaseRoot]) mkdirSync(path, { recursive: true });
    writeFileSync(join(target, "note.txt"), "target\n");
    writeFileSync(join(other, "note.txt"), "other\n");
    const store = new Store(directory);
    cleanups.push(() => {
      if (dirname(root) === base && basename(root).startsWith("ekiden-status-workspace-readonly-"))
        rmSync(root, { recursive: true, force: true });
    });

    const calls: string[] = [];
    const createAdapters = vi
      .spyOn(runtime, "createAdapters")
      .mockImplementation(() => adapters(calls));
    const live = add(store, target, "cruise-live", 1, {}, "running", false);
    store.begin(live, "codex", "fixture");
    store.requestCancel("cruise-live");
    add(store, other, "cruise-other", 1);
    const raw = new DatabaseSync(join(directory, "runs.sqlite"));
    try {
      raw
        .prepare("INSERT INTO workspace_edits(root, owner) VALUES (?, ?)")
        .run(leaseRoot, process.pid);
    } finally {
      raw.close();
    }
    const beforeRun = store.describe(live.id);
    const beforeAttempts = store.attempts(live.id);
    store.close();

    const database = join(directory, "runs.sqlite");
    const beforeState = rawState(directory);
    const beforeBytes = readFileSync(database);
    const beforeTargetFile = readFileSync(join(target, "note.txt"), "utf8");
    const beforeOtherFile = readFileSync(join(other, "note.txt"), "utf8");

    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const status = (...args: string[]) =>
      program.parseAsync(["node", "cli.js", "--state-dir", directory, "status", ...args]);
    try {
      await status("--cruises", "--workspace", target, "--json");
      const json = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as CruiseListing[];
      expect(json).toEqual([
        expect.objectContaining({
          cruiseId: "cruise-live",
          runId: live.id,
          status: "running",
          cancelRequested: true,
        }),
      ]);
      await status("--cruises", "--workspace", target);
      expect(humanCruiseIds(String(log.mock.calls.at(-1)?.[0]))).toEqual(["cruise-live"]);

      expect(readFileSync(database)).toEqual(beforeBytes);
      expect(rawState(directory)).toEqual(beforeState);
      expect(readFileSync(join(target, "note.txt"), "utf8")).toBe(beforeTargetFile);
      expect(readFileSync(join(other, "note.txt"), "utf8")).toBe(beforeOtherFile);
      expect(beforeRun.cancelRequested).toBe(true);
      expect(beforeAttempts).toEqual([
        expect.objectContaining({
          agent: "codex",
          phase: "plan",
          reason: "fixture",
          state: "running",
        }),
      ]);
    } finally {
      log.mockRestore();
    }
    expect(createAdapters).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });
});
