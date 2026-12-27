import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, expect, it, vi } from "vitest";

import {
  adapters,
  add as addRound,
  rawState,
  mutateRawData,
  workspace,
} from "./helpers/cruise-history.js";
import { historyValue } from "../src/desktop/cruise-history.js";
import { CRUISE_PAGE_SIZE, DesktopController } from "../src/desktop/controller.js";
import * as runtime from "../src/runtime.js";
import { Store, type AutopilotRunSeed, type Run, type Workspace } from "../src/store.js";

vi.setConfig({ testTimeout: 30_000 });

const base = realpathSync(tmpdir());
const fixtures: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const fixture of fixtures.splice(0))
    if (dirname(fixture) === base && basename(fixture).startsWith("ekiden-cruise-workspace-"))
      rmSync(fixture, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(base, "ekiden-cruise-workspace-"));
  fixtures.push(root);
  return { root, state: join(root, "state") };
}

function add(
  store: Store,
  cwd: string,
  cruiseId: string,
  round: number,
  extra: Partial<AutopilotRunSeed> = {},
  status: Run["status"] = "succeeded",
  release = true,
  initial: Workspace = workspace(cwd),
) {
  return addRound(store, cwd, cruiseId, round, { commits: 0, ...extra }, status, release, initial);
}

it("tracks the newest round workspace across main workspaces and isolated worktrees", async () => {
  const f = fixture();
  const calls: string[] = [];
  const store = new Store(f.state);
  const controller = new DesktopController(store, adapters(calls));
  try {
    const projectRoot = join(f.root, "project");
    const otherRoot = join(f.root, "other-project");
    const isolatedRoot = join(f.state, "worktrees", "cruise-failed");
    const isolatedCwd = join(isolatedRoot, "checkout");
    const returnedRoot = join(f.root, "returned-project");
    for (const directory of [projectRoot, otherRoot, isolatedRoot, isolatedCwd, returnedRoot])
      mkdirSync(directory, { recursive: true });
    writeFileSync(join(projectRoot, "note.txt"), "main\n");
    writeFileSync(join(isolatedCwd, "note.txt"), "isolated\n");

    const first = add(store, projectRoot, "cruise-a", 1, {}, "failed");
    const other = add(store, otherRoot, "cruise-b", 1);
    const isolated = add(
      store,
      isolatedCwd,
      "cruise-a",
      2,
      {
        completedRounds: 1,
        commits: 1,
        branch: "refs/heads/codex/cruise-" + first.id,
        failures: 1,
      },
      "succeeded",
      true,
      workspace(isolatedRoot, {
        project: projectRoot,
        root: isolatedRoot,
        branch: "codex/cruise-" + first.id,
        base: "a".repeat(40),
      }),
    );

    const worktreePage = controller.cruises({ page: 0 });
    expect(worktreePage.cruises.map((cruise) => cruise.cruiseId)).toEqual(["cruise-a", "cruise-b"]);
    expect(worktreePage.cruises[0]).toMatchObject({
      cruiseId: "cruise-a",
      runId: isolated.id,
      status: "succeeded",
      cwd: isolatedCwd,
    });
    expect(worktreePage.cruises[0]?.cwd).not.toBe(projectRoot);
    expect(worktreePage.cruises[1]).toMatchObject({
      cruiseId: "cruise-b",
      runId: other.id,
      cwd: otherRoot,
    });

    const returned = add(store, returnedRoot, "cruise-a", 3, { completedRounds: 2 }, "blocked");
    const returnedPage = controller.cruises({ page: 0 });
    expect(returnedPage.cruises[0]).toMatchObject({
      cruiseId: "cruise-a",
      runId: returned.id,
      status: "blocked",
      cwd: returnedRoot,
    });
    expect(returnedPage.cruises[0]?.cwd).not.toBe(isolatedCwd);
    expect(returnedPage.cruises[0]?.cwd).not.toBe(projectRoot);
    expect(returnedPage.cruises[1]?.cwd).toBe(otherRoot);
    expect(calls).toEqual([]);
  } finally {
    await controller.close();
  }
});

it("omits missing, blank or wrongly typed legacy workspace paths without failing the page", async () => {
  const f = fixture();
  const calls: string[] = [];
  const store = new Store(f.state);
  const controller = new DesktopController(store, adapters(calls));
  try {
    const fallbackRoot = join(f.root, "project");
    const validRoot = join(f.root, "valid-project");
    const valid = add(store, validRoot, "cruise-valid", 1);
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
        "cruise-tabs",
        (data) => {
          data.cwd = "\t\n";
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
          data.cwd = { path: fallbackRoot };
        },
      ],
      [
        "cruise-array",
        (data) => {
          data.cwd = [fallbackRoot];
        },
      ],
      [
        "cruise-boolean",
        (data) => {
          data.cwd = true;
        },
      ],
    ];
    for (const [cruiseId, change] of invalidCases) {
      const run = add(store, fallbackRoot, cruiseId, 1);
      mutateRawData(f.state, run.id, change);
    }

    const page = controller.cruises({ page: 0 });
    expect(page).toMatchObject({
      page: 0,
      size: CRUISE_PAGE_SIZE,
      hasNext: false,
    });
    expect(page.cruises).toHaveLength(1 + invalidCases.length);
    const validRow = page.cruises.find((cruise) => cruise.cruiseId === "cruise-valid");
    expect(validRow).toMatchObject({ runId: valid.id, cwd: validRoot });
    for (const [cruiseId] of invalidCases) {
      const row = page.cruises.find((cruise) => cruise.cruiseId === cruiseId);
      expect(row).toBeDefined();
      expect(row).not.toHaveProperty("cwd");
      expect(row?.cwd).not.toBe(fallbackRoot);
      expect(historyValue(row?.cwd)).toBe("-");
    }
    expect(calls).toEqual([]);
  } finally {
    await controller.close();
  }
});

it("keeps status filters, ordering and paging aligned with the newest round workspace", async () => {
  const f = fixture();
  const calls: string[] = [];
  const store = new Store(f.state);
  const controller = new DesktopController(store, adapters(calls));
  try {
    const statuses: Run["status"][] = ["succeeded", "failed", "blocked", "cancelled"];
    const ids = Array.from(
      { length: 24 },
      (_, index) => "cruise-" + String(index + 1).padStart(2, "0"),
    );
    const latest = new Map<string, { runId: string; cwd: string; status: Run["status"] }>();
    for (const [index, cruiseId] of ids.entries()) {
      const cwd = join(f.root, "main", cruiseId);
      const status = statuses[index % statuses.length]!;
      const run = add(store, cwd, cruiseId, 1, {}, status);
      latest.set(cruiseId, { runId: run.id, cwd, status });
    }
    for (const [index, cruiseId] of ids.entries()) {
      if (index % 3 !== 1) continue;
      const cwd = join(f.root, "worktrees", cruiseId);
      const status: Run["status"] = index % 2 === 0 ? "failed" : "blocked";
      const run = add(store, cwd, cruiseId, 2, { completedRounds: 1 }, status);
      latest.set(cruiseId, { runId: run.id, cwd, status });
    }

    const first = controller.cruises({ page: 0 });
    expect(first).toMatchObject({ page: 0, size: CRUISE_PAGE_SIZE, hasNext: true });
    expect(first.cruises).toHaveLength(CRUISE_PAGE_SIZE);
    const second = controller.cruises({ page: 1 });
    expect(second).toMatchObject({ page: 1, size: CRUISE_PAGE_SIZE, hasNext: true });
    expect(second.cruises).toHaveLength(CRUISE_PAGE_SIZE);
    const third = controller.cruises({ page: 2 });
    expect(third).toMatchObject({ page: 2, size: CRUISE_PAGE_SIZE, hasNext: false });
    expect(third.cruises).toHaveLength(24 - CRUISE_PAGE_SIZE * 2);
    const all = [...first.cruises, ...second.cruises, ...third.cruises];
    expect(all.map((cruise) => cruise.cruiseId)).toEqual(
      store.cruises(undefined, undefined, undefined, true).map((cruise) => cruise.cruiseId),
    );
    expect(new Set(all.map((cruise) => cruise.cruiseId)).size).toBe(24);
    for (const row of all) {
      const expected = latest.get(row.cruiseId);
      expect(expected).toBeDefined();
      expect(row).toMatchObject({
        runId: expected?.runId,
        status: expected?.status,
        cwd: expected?.cwd,
      });
    }

    const blocked = controller.cruises({ page: 0, status: "blocked" });
    expect(blocked.cruises.length).toBeGreaterThan(0);
    expect(blocked.cruises.every((cruise) => cruise.status === "blocked")).toBe(true);
    expect(blocked.cruises).toMatchObject(
      store.cruises(CRUISE_PAGE_SIZE + 1, 0, "blocked", true).slice(0, CRUISE_PAGE_SIZE),
    );
    for (const row of blocked.cruises) expect(row.cwd).toBe(latest.get(row.cruiseId)?.cwd);

    const union: Run["status"][] = ["failed", "blocked"];
    const allUnion = store.cruises(undefined, undefined, union, true);
    expect(allUnion.length).toBeGreaterThan(CRUISE_PAGE_SIZE);
    const unionFirst = controller.cruises({ page: 0, status: union });
    const unionSecond = controller.cruises({ page: 1, status: union });
    expect(unionFirst.hasNext).toBe(true);
    expect(unionSecond.hasNext).toBe(false);
    const seenUnion = [...unionFirst.cruises, ...unionSecond.cruises];
    expect(seenUnion).toMatchObject(allUnion);
    expect(new Set(seenUnion.map((cruise) => cruise.cruiseId)).size).toBe(seenUnion.length);
    for (const row of seenUnion) {
      expect(row.status === "failed" || row.status === "blocked").toBe(true);
      expect(row.cwd).toBe(latest.get(row.cruiseId)?.cwd);
    }
    expect(controller.cruises({ page: 2, status: union })).toEqual({
      page: 2,
      size: CRUISE_PAGE_SIZE,
      cruises: [],
      hasNext: false,
    });
    expect(calls).toEqual([]);
  } finally {
    await controller.close();
  }
});

it("reads workspace paths without adapters, turns, Git state or persisted writes", async () => {
  const f = fixture();
  const calls: string[] = [];
  const createAdapters = vi.spyOn(runtime, "createAdapters").mockImplementation(() => {
    throw new Error("Cruise list reads must not initialize agents");
  });
  const store = new Store(f.state);
  const controller = new DesktopController(store, adapters(calls));
  try {
    const liveRoot = join(f.root, "live");
    const worktreeRoot = join(f.root, "worktree");
    const leaseRoot = join(f.root, "lease");
    for (const directory of [liveRoot, worktreeRoot, leaseRoot])
      mkdirSync(directory, { recursive: true });
    writeFileSync(join(liveRoot, "note.txt"), "live\n");
    writeFileSync(join(worktreeRoot, "note.txt"), "worktree\n");

    const live = add(store, liveRoot, "cruise-live", 1, {}, "running", false);
    store.begin(live, "codex", "fixture");
    store.requestCancel("cruise-live");
    const completed = add(
      store,
      worktreeRoot,
      "cruise-worktree",
      1,
      { commits: 1 },
      "succeeded",
      true,
      workspace(worktreeRoot, {
        project: liveRoot,
        root: worktreeRoot,
        branch: "codex/cruise-worktree",
        base: "a".repeat(40),
      }),
    );
    const raw = new DatabaseSync(join(f.state, "runs.sqlite"));
    try {
      raw
        .prepare("INSERT INTO workspace_edits(root, owner) VALUES (?, ?)")
        .run(leaseRoot, process.pid);
    } finally {
      raw.close();
    }

    const beforeRun = store.describe(live.id);
    const beforeAttempts = store.attempts(live.id);
    const beforeState = rawState(f.state);
    const beforeFiles = {
      live: readFileSync(join(liveRoot, "note.txt"), "utf8"),
      worktree: readFileSync(join(worktreeRoot, "note.txt"), "utf8"),
    };
    expect(beforeState.workspace_edits).toContainEqual({ root: leaseRoot, owner: process.pid });

    const page = controller.cruises({ page: 0 });
    const filtered = controller.cruises({ page: 0, status: "running" });
    const union = controller.cruises({ page: 0, status: ["running", "succeeded"] });
    expect(page.cruises.find((cruise) => cruise.runId === live.id)).toMatchObject({
      status: "running",
      cancelRequested: true,
      cwd: liveRoot,
    });
    expect(page.cruises.find((cruise) => cruise.runId === completed.id)).toMatchObject({
      cwd: worktreeRoot,
    });
    expect(filtered.cruises.map((cruise) => cruise.runId)).toEqual([live.id]);
    expect(union.cruises.map((cruise) => cruise.runId)).toEqual([completed.id, live.id]);

    expect(store.describe(live.id)).toEqual(beforeRun);
    expect(store.attempts(live.id)).toEqual(beforeAttempts);
    expect(store.cancelRequested(live.id)).toBe(true);
    expect(rawState(f.state)).toEqual(beforeState);
    expect(readFileSync(join(liveRoot, "note.txt"), "utf8")).toBe(beforeFiles.live);
    expect(readFileSync(join(worktreeRoot, "note.txt"), "utf8")).toBe(beforeFiles.worktree);
    expect(calls).toEqual([]);
    expect(createAdapters).not.toHaveBeenCalled();
  } finally {
    await controller.close();
  }
});

it("returns workspace paths only when the desktop requests them", async () => {
  const f = fixture();
  const calls: string[] = [];
  const store = new Store(f.state);
  const controller = new DesktopController(store, adapters(calls));
  try {
    const root = join(f.root, "cli-project");
    const run = add(store, root, "cruise-cli", 1, { commits: 1 });

    expect(store.cruises()[0]).not.toHaveProperty("cwd");
    expect(store.cruises(undefined, undefined, undefined, true)[0]).toMatchObject({
      cruiseId: "cruise-cli",
      runId: run.id,
      cwd: root,
    });
    expect(() =>
      store.cruises(undefined, undefined, undefined, "true" as unknown as boolean),
    ).toThrow(/Cruise workspace option must be a boolean/);

    expect(controller.cruises({ page: 0 }).cruises[0]).toMatchObject({
      cruiseId: "cruise-cli",
      runId: run.id,
      cwd: root,
    });
    expect(calls).toEqual([]);
  } finally {
    await controller.close();
  }
});

it("rejects invalid desktop cruise input before reading a page", async () => {
  const f = fixture();
  const calls: string[] = [];
  const store = new Store(f.state);
  const controller = new DesktopController(store, adapters(calls));
  const query = vi.spyOn(store, "cruiseRuns");
  try {
    add(store, join(f.root, "project"), "cruise-a", 1);
    query.mockClear();
    for (const input of [
      undefined,
      null,
      "list",
      {},
      { page: -1 },
      { page: 1.5 },
      { page: "0" },
      { page: 0, status: [] },
      { page: 0, status: "unknown" },
      { page: 0, status: ["failed", "failed", "unknown"] },
      { page: 0, extra: true },
    ])
      expect(() => controller.cruises(input)).toThrow();
    expect(query).not.toHaveBeenCalled();
  } finally {
    await controller.close();
  }
});
