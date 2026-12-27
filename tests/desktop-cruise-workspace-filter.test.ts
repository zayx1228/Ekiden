import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  cruise,
  createFakeApi,
  flush,
  historyPage,
  nextCruise,
  nextHistory,
  openLoaded,
  page,
} from "./helpers/cruise-dialog.js";

import { add, rawState, adapters, mutateRawData } from "./helpers/cruise-history.js";

import {
  CRUISE_AUTO_REFRESH_INTERVAL_MS,
  CruiseDialogController,
} from "../src/desktop/cruise-dialog.js";
import {
  clearCruiseFilter,
  clearCruiseWorkspaceFilter,
  cruiseListEmptyText,
  cruiseRequest,
  filterCruises,
  filterCruiseWorkspace,
  openCruiseList,
  showCruisePage,
} from "../src/desktop/cruise-filter.js";
import { openCruiseDialog } from "../src/desktop/cruise-history.js";
import { CRUISE_PAGE_SIZE, DesktopController } from "../src/desktop/controller.js";
import * as runtime from "../src/runtime.js";
import { Store, type CruiseRoundListing, type Run } from "../src/store.js";

vi.setConfig({ testTimeout: 30_000 });

const base = realpathSync(tmpdir());
const fixtures: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const fixture of fixtures.splice(0))
    if (
      dirname(fixture) === base &&
      basename(fixture).startsWith("ekiden-cruise-workspace-filter-")
    )
      rmSync(fixture, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(base, "ekiden-cruise-workspace-filter-"));
  fixtures.push(root);
  return { root, state: join(root, "state") };
}

it("matches only the newest round's persisted valid cwd exactly without Git or filesystem checks", async () => {
  const f = fixture();
  const calls: string[] = [];
  const createAdapters = vi.spyOn(runtime, "createAdapters").mockImplementation(() => {
    throw new Error("Cruise list reads must not initialize agents");
  });
  const store = new Store(f.state);
  const controller = new DesktopController(store, adapters(calls));
  try {
    const targetA = join(f.root, "team-a", "project");
    const targetB = join(f.root, "team-b", "project");
    const sameName = join(f.root, "team-c", "project");
    const spaced = targetA + " ";

    add(store, targetA, "cruise-old", 1);
    const oldLatest = add(store, targetB, "cruise-old", 2, { commits: 0, completedRounds: 1 });
    add(store, targetB, "cruise-new", 1);
    const newLatest = add(store, targetA, "cruise-new", 2, { commits: 0, completedRounds: 1 });
    const sameNameRun = add(store, sameName, "cruise-same-name", 1);
    const spacedRun = add(store, spaced, "cruise-spaced", 1);
    const plainRun = add(store, targetA, "cruise-plain", 1);
    const plainOther = add(store, targetB, "cruise-b", 1);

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
          data.cwd = { path: targetA };
        },
      ],
      [
        "cruise-array",
        (data) => {
          data.cwd = [targetA];
        },
      ],
      [
        "cruise-boolean",
        (data) => {
          data.cwd = true;
        },
      ],
      [
        "cruise-nul",
        (data) => {
          data.cwd = targetA + "\0hidden";
        },
      ],
      [
        "cruise-nul-only",
        (data) => {
          data.cwd = "\0";
        },
      ],
    ];
    for (const [cruiseId, change] of invalidCases) {
      const run = add(store, targetA, cruiseId, 1);
      mutateRawData(f.state, run.id, change);
    }

    const matchedA = controller.cruises({ page: 0, cwd: targetA });
    expect(matchedA).toEqual({
      page: 0,
      size: CRUISE_PAGE_SIZE,
      hasNext: false,
      cruises: [
        expect.objectContaining({ cruiseId: "cruise-plain", runId: plainRun.id, cwd: targetA }),
        expect.objectContaining({
          cruiseId: "cruise-new",
          runId: newLatest.id,
          cwd: targetA,
        }),
      ],
    });
    expect(matchedA.cruises.map((item) => item.runId)).not.toContain(oldLatest.id);
    expect(matchedA.cruises.map((item) => item.runId)).not.toContain(sameNameRun.id);
    expect(matchedA.cruises.map((item) => item.runId)).not.toContain(spacedRun.id);

    expect(controller.cruises({ page: 0, cwd: targetB }).cruises.map((item) => item.runId)).toEqual(
      [plainOther.id, oldLatest.id],
    );
    expect(
      controller.cruises({ page: 0, cwd: sameName }).cruises.map((item) => item.runId),
    ).toEqual([sameNameRun.id]);
    expect(
      controller.cruises({ page: 0, cwd: targetB }).cruises.map((item) => item.runId),
    ).not.toContain(sameNameRun.id);
    expect(controller.cruises({ page: 0, cwd: spaced }).cruises).toEqual([
      expect.objectContaining({ cruiseId: "cruise-spaced", runId: spacedRun.id, cwd: spaced }),
    ]);

    for (const [cruiseId] of invalidCases) {
      expect(matchedA.cruises.map((item) => item.cruiseId)).not.toContain(cruiseId);
      const unfiltered = store
        .cruises(undefined, undefined, undefined, true)
        .find((cruise) => cruise.cruiseId === cruiseId);
      expect(unfiltered).toBeDefined();
      expect(unfiltered).not.toHaveProperty("cwd");
    }
    expect(controller.cruises({ page: 0, cwd: join(f.root, "does-not-exist") })).toEqual({
      page: 0,
      size: CRUISE_PAGE_SIZE,
      hasNext: false,
      cruises: [],
    });
    expect(matchedA.cruises).toMatchObject(
      store.cruises(undefined, undefined, undefined, true, targetA),
    );
    expect(store.cruises(undefined, undefined, undefined, false, targetA)[0]).not.toHaveProperty(
      "cwd",
    );
    expect(
      store
        .cruises(undefined, undefined, undefined, true)
        .find((cruise) => cruise.cruiseId === "cruise-plain"),
    ).toMatchObject({ cwd: targetA });

    for (const invalid of ["", "   ", "\t\n", "\0", targetA + "\0hidden"])
      expect(() => store.cruises(undefined, undefined, undefined, true, invalid)).toThrow(
        /Cruise workspace filter must be a non-blank string/,
      );
    for (const invalid of [42, null, true, {}, [targetA]])
      expect(() =>
        store.cruises(undefined, undefined, undefined, true, invalid as unknown as string),
      ).toThrow(/Cruise workspace filter must be a non-blank string/);

    expect(calls).toEqual([]);
    expect(createAdapters).not.toHaveBeenCalled();
  } finally {
    await controller.close();
  }
});

it("rejects invalid workspace filter input before querying the store", async () => {
  const f = fixture();
  const calls: string[] = [];
  const store = new Store(f.state);
  const controller = new DesktopController(store, adapters(calls));
  const query = vi.spyOn(store, "cruiseRuns");
  try {
    add(store, join(f.root, "project"), "cruise-a", 1);
    query.mockClear();
    for (const input of [
      { page: 0, cwd: "" },
      { page: 0, cwd: "   " },
      { page: 0, cwd: "\t\n" },
      { page: 0, cwd: "\0" },
      { page: 0, cwd: "D:/work/\0project" },
      { page: 0, cwd: null },
      { page: 0, cwd: 42 },
      { page: 0, cwd: true },
      { page: 0, cwd: ["D:/project"] },
      { page: 0, cwd: { path: "D:/project" } },
      { page: 0, cwd: "D:/project", extra: true },
      { page: 0, status: "unknown", cwd: "D:/project" },
    ])
      expect(() => controller.cruises(input)).toThrow();
    expect(query).not.toHaveBeenCalled();

    const filtered = controller.cruises({ page: 0, cwd: "D:/project" });
    expect(filtered.cruises).toEqual([]);
    expect(query).toHaveBeenCalledWith(CRUISE_PAGE_SIZE + 1, 0, undefined, { cwd: "D:/project" });
    expect(calls).toEqual([]);
  } finally {
    await controller.close();
  }
});

it("intersects workspace and multi-status filters before paging with sparse cross-page matches", async () => {
  const f = fixture();
  const calls: string[] = [];
  const store = new Store(f.state);
  const controller = new DesktopController(store, adapters(calls));
  try {
    const target = join(f.root, "workspace", "project");
    const other = join(f.root, "other", "project");
    const statuses: Run["status"][] = ["failed", "blocked", "succeeded"];
    for (let index = 0; index < 75; index++) {
      const cruiseId = "cruise-" + String(index).padStart(2, "0");
      if (index % 3 === 0) {
        const k = index / 3;
        add(store, target, cruiseId, 1, {}, statuses[Math.floor(k / 10)]!);
      } else {
        add(store, other, cruiseId, 1, {}, index % 2 === 0 ? "failed" : "blocked");
      }
    }

    const expectedTarget = Array.from(
      { length: 25 },
      (_, position) => "cruise-" + String((24 - position) * 3).padStart(2, "0"),
    );
    const first = controller.cruises({ page: 0, cwd: target });
    const second = controller.cruises({ page: 1, cwd: target });
    const third = controller.cruises({ page: 2, cwd: target });
    expect(first).toMatchObject({ page: 0, size: CRUISE_PAGE_SIZE, hasNext: true });
    expect(second).toMatchObject({ page: 1, size: CRUISE_PAGE_SIZE, hasNext: true });
    expect(third).toMatchObject({ page: 2, size: CRUISE_PAGE_SIZE, hasNext: false });
    expect(first.cruises).toHaveLength(CRUISE_PAGE_SIZE);
    expect(second.cruises).toHaveLength(CRUISE_PAGE_SIZE);
    expect(third.cruises).toHaveLength(5);
    const seen = [...first.cruises, ...second.cruises, ...third.cruises];
    expect(seen.map((item) => item.cruiseId)).toEqual(expectedTarget);
    expect(new Set(seen.map((item) => item.cruiseId)).size).toBe(25);
    expect(seen.every((item) => item.cwd === target)).toBe(true);
    expect(controller.cruises({ page: 3, cwd: target })).toEqual({
      page: 3,
      size: CRUISE_PAGE_SIZE,
      cruises: [],
      hasNext: false,
    });

    const failed = controller.cruises({ page: 0, status: "failed", cwd: target });
    expect(failed.cruises).toHaveLength(CRUISE_PAGE_SIZE);
    expect(failed.hasNext).toBe(false);
    expect(failed.cruises.every((item) => item.status === "failed")).toBe(true);
    expect(controller.cruises({ page: 1, status: "failed", cwd: target }).cruises).toEqual([]);

    const union = ["failed", "blocked"] as const;
    const unionFirst = controller.cruises({ page: 0, status: union, cwd: target });
    const unionSecond = controller.cruises({ page: 1, status: union, cwd: target });
    expect(unionFirst.hasNext).toBe(true);
    expect(unionSecond.hasNext).toBe(false);
    expect(unionFirst.cruises).toHaveLength(CRUISE_PAGE_SIZE);
    expect(unionSecond.cruises).toHaveLength(CRUISE_PAGE_SIZE);
    const unionSeen = [...unionFirst.cruises, ...unionSecond.cruises];
    expect(unionSeen.map((item) => item.cruiseId)).toEqual(expectedTarget.slice(5));
    expect(new Set(unionSeen.map((item) => item.cruiseId)).size).toBe(20);
    expect(
      unionSeen.every(
        (item) => item.cwd === target && (item.status === "failed" || item.status === "blocked"),
      ),
    ).toBe(true);
    expect(controller.cruises({ page: 2, status: union, cwd: target })).toEqual({
      page: 2,
      size: CRUISE_PAGE_SIZE,
      cruises: [],
      hasNext: false,
    });

    expect(controller.cruises({ page: 0, cwd: join(f.root, "missing") })).toEqual({
      page: 0,
      size: CRUISE_PAGE_SIZE,
      cruises: [],
      hasNext: false,
    });
    expect(controller.cruises({ page: 0 }).cruises).toMatchObject(
      store.cruises(CRUISE_PAGE_SIZE, 0, undefined, true),
    );
    expect(controller.cruises({ page: 0, status: "failed" }).cruises).toMatchObject(
      store.cruises(CRUISE_PAGE_SIZE, 0, "failed", true),
    );
    expect(calls).toEqual([]);
  } finally {
    await controller.close();
  }
});

it("filters read-only without changing runs, attempts, cancel flags, leases or workspace files", async () => {
  const f = fixture();
  const calls: string[] = [];
  const createAdapters = vi.spyOn(runtime, "createAdapters").mockImplementation(() => {
    throw new Error("Cruise list reads must not initialize agents");
  });
  const store = new Store(f.state);
  const controller = new DesktopController(store, adapters(calls));
  try {
    const target = join(f.root, "live-workspace");
    const other = join(f.root, "other-workspace");
    const leaseRoot = join(f.root, "lease-workspace");
    for (const directory of [target, other, leaseRoot]) mkdirSync(directory, { recursive: true });
    writeFileSync(join(target, "note.txt"), "target\n");
    writeFileSync(join(other, "note.txt"), "other\n");

    const live = add(store, target, "cruise-live", 1, {}, "running", false);
    store.begin(live, "codex", "fixture");
    store.requestCancel("cruise-live");
    add(store, other, "cruise-other", 1);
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
    const beforeTargetFile = readFileSync(join(target, "note.txt"), "utf8");
    const beforeOtherFile = readFileSync(join(other, "note.txt"), "utf8");

    const page = controller.cruises({ page: 0, cwd: target });
    expect(page.cruises).toEqual([
      expect.objectContaining({
        cruiseId: "cruise-live",
        runId: live.id,
        cwd: target,
        status: "running",
        cancelRequested: true,
      }),
    ]);
    expect(store.cruises(undefined, undefined, undefined, true, other)).toEqual([
      expect.objectContaining({ cruiseId: "cruise-other", cwd: other }),
    ]);

    expect(store.describe(live.id)).toEqual(beforeRun);
    expect(store.attempts(live.id)).toEqual(beforeAttempts);
    expect(store.cancelRequested(live.id)).toBe(true);
    expect(rawState(f.state)).toEqual(beforeState);
    expect(readFileSync(join(target, "note.txt"), "utf8")).toBe(beforeTargetFile);
    expect(readFileSync(join(other, "note.txt"), "utf8")).toBe(beforeOtherFile);
    expect(calls).toEqual([]);
    expect(createAdapters).not.toHaveBeenCalled();
  } finally {
    await controller.close();
  }
});

describe("workspace filter view state and empty messages", () => {
  it("keeps workspace and status filters intersected across pages, clear and reopen", () => {
    let state = openCruiseList();
    expect(state).toEqual({ page: 0, hasNext: false, statuses: [] });
    expect(cruiseRequest(state)).toEqual({ page: 0 });

    state = filterCruiseWorkspace(state, "D:/work/a");
    expect(state).toEqual({
      page: 0,
      hasNext: false,
      statuses: [],
      cwd: "D:/work/a",
    });
    expect(cruiseRequest(state)).toEqual({ page: 0, cwd: "D:/work/a" });

    state = showCruisePage(state, 2, true);
    expect(state).toEqual({
      page: 2,
      hasNext: true,
      statuses: [],
      cwd: "D:/work/a",
    });

    state = filterCruises(state, ["failed", "blocked", "failed"]);
    expect(state).toEqual({
      page: 0,
      hasNext: false,
      statuses: ["failed", "blocked"],
      cwd: "D:/work/a",
    });
    expect(cruiseRequest(state)).toEqual({
      page: 0,
      status: ["failed", "blocked"],
      cwd: "D:/work/a",
    });

    state = showCruisePage(state, 1, true);
    state = filterCruiseWorkspace(state, "   ");
    expect(state).toEqual({
      page: 0,
      hasNext: false,
      statuses: ["failed", "blocked"],
    });
    expect(cruiseRequest(state)).toEqual({ page: 0, status: ["failed", "blocked"] });

    state = filterCruiseWorkspace(state, " D:/exact ");
    expect(state.cwd).toBe(" D:/exact ");
    state = showCruisePage(state, 3, true);
    state = clearCruiseWorkspaceFilter(state);
    expect(state).toEqual({
      page: 0,
      hasNext: false,
      statuses: ["failed", "blocked"],
    });

    state = showCruisePage(filterCruiseWorkspace(state, "D:/work/a"), 2, true);
    expect(clearCruiseFilter(state)).toEqual(openCruiseList());
    expect(filterCruises(openCruiseList(), [])).toEqual(openCruiseList());
    expect(filterCruiseWorkspace(openCruiseList(), undefined)).toEqual(openCruiseList());
    expect(openCruiseDialog().list).toEqual(openCruiseList());
    expect(openCruiseDialog({ list: state, requestId: 4 }).list).toEqual(openCruiseList());
  });

  it("gives clear empty-state messages for workspace and combined filters", () => {
    expect(cruiseListEmptyText(openCruiseList())).toBe("暂无巡航。");
    const workspace = filterCruiseWorkspace(openCruiseList(), "D:/work/a");
    expect(cruiseListEmptyText(workspace)).toContain("D:/work/a");
    expect(cruiseListEmptyText(workspace)).toContain("没有最新轮工作区路径");
    const combined = filterCruises(workspace, ["failed", "blocked"]);
    expect(cruiseListEmptyText(combined)).toContain("执行失败、已阻塞");
    expect(cruiseListEmptyText(combined)).toContain("D:/work/a");
    const later = showCruisePage(combined, 2, false);
    expect(cruiseListEmptyText(later)).toContain("D:/work/a");
    expect(cruiseListEmptyText(later)).toContain("请返回上一页");
    expect(cruiseListEmptyText(filterCruises(openCruiseList(), ["failed"]))).toContain("执行失败");
  });

  it("provides workspace filter and clear controls in the list toolbar", () => {
    const html = readFileSync(new URL("../desktop/index.html", import.meta.url), "utf8");
    const listStart = html.indexOf('id="cruise-list-view"');
    const historyStart = html.indexOf('id="cruise-history-view"');
    expect(listStart).toBeGreaterThan(-1);
    expect(historyStart).toBeGreaterThan(listStart);
    const listHtml = html.slice(listStart, historyStart);
    expect(listHtml).toContain('id="cruise-workspace-filter"');
    expect(listHtml).toContain('id="cruise-workspace-clear"');
    expect(listHtml).toContain("最新轮工作区路径");
    expect(listHtml).toContain("清除路径筛选");
  });
});

function round(cruiseId: string, runId: string): CruiseRoundListing {
  return {
    cruiseId,
    runId,
    status: "succeeded",
    round: 1,
    cwd: "D:/work/a",
  };
}

describe("workspace filter in the cruise dialog controller", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it("preserves the workspace filter across paging, refresh, retry, auto refresh and history", async () => {
    const fake = createFakeApi();
    const controller = new CruiseDialogController(fake.api);
    await openLoaded(controller, fake);
    expect(fake.cruiseCalls[0]).toEqual({ page: 0 });
    expect(controller.snapshot().state.list).toEqual(openCruiseList());

    controller.applyListFilter(["failed", "blocked"]);
    expect(fake.cruiseCalls.at(-1)).toEqual({ page: 0, status: ["failed", "blocked"] });
    nextCruise(fake).resolve(page(0, [cruise("cruise-a", "run-a", "failed")], true));
    await flush();

    controller.applyListWorkspaceFilter("D:/work/a");
    expect(fake.cruiseCalls.at(-1)).toEqual({
      page: 0,
      status: ["failed", "blocked"],
      cwd: "D:/work/a",
    });
    nextCruise(fake).resolve(page(0, [cruise("cruise-a", "run-a", "failed")], true));
    await flush();

    controller.nextListPage();
    expect(fake.cruiseCalls.at(-1)).toEqual({
      page: 1,
      status: ["failed", "blocked"],
      cwd: "D:/work/a",
    });
    nextCruise(fake).resolve(page(1, [cruise("cruise-b", "run-b", "blocked")], true));
    await flush();

    controller.applyListWorkspaceFilter("D:/work/b");
    expect(fake.cruiseCalls.at(-1)).toEqual({
      page: 0,
      status: ["failed", "blocked"],
      cwd: "D:/work/b",
    });
    expect(controller.snapshot().state.list).toEqual({
      page: 0,
      hasNext: false,
      statuses: ["failed", "blocked"],
      cwd: "D:/work/b",
    });
    nextCruise(fake).resolve(page(0, [cruise("cruise-c", "run-c", "failed")], true));
    await flush();

    controller.applyListFilter(["succeeded"]);
    expect(fake.cruiseCalls.at(-1)).toEqual({
      page: 0,
      status: ["succeeded"],
      cwd: "D:/work/b",
    });
    nextCruise(fake).resolve(page(0, [cruise("cruise-d", "run-d", "succeeded")], true));
    await flush();

    controller.nextListPage();
    expect(fake.cruiseCalls.at(-1)).toEqual({
      page: 1,
      status: ["succeeded"],
      cwd: "D:/work/b",
    });
    nextCruise(fake).resolve(page(1, [cruise("cruise-e", "run-e", "succeeded")], false));
    await flush();

    controller.refresh();
    expect(fake.cruiseCalls.at(-1)).toEqual({
      page: 1,
      status: ["succeeded"],
      cwd: "D:/work/b",
    });
    nextCruise(fake).reject(new Error("boom"));
    await flush();
    expect(controller.snapshot().error).toBe("boom");
    expect(controller.snapshot().state.list).toEqual({
      page: 1,
      hasNext: false,
      statuses: ["succeeded"],
      cwd: "D:/work/b",
    });

    controller.refresh();
    expect(fake.cruiseCalls.at(-1)).toEqual({
      page: 1,
      status: ["succeeded"],
      cwd: "D:/work/b",
    });
    nextCruise(fake).resolve(page(1, [cruise("cruise-f", "run-f", "succeeded")], false));
    await flush();
    expect(controller.snapshot().error).toBeUndefined();
    expect(controller.snapshot().cruises.map((item) => item.cruiseId)).toEqual(["cruise-f"]);

    controller.openHistory("cruise-x");
    expect(fake.historyCalls.at(-1)).toEqual({ cruiseId: "cruise-x", page: 0 });
    nextHistory(fake).resolve(historyPage("cruise-x", 0, [round("cruise-x", "run-x")], true));
    await flush();
    const savedList = controller.snapshot().state.list;
    controller.backToList();
    expect(controller.snapshot().state.list).toEqual(savedList);
    controller.refresh();
    expect(fake.cruiseCalls.at(-1)).toEqual({
      page: 1,
      status: ["succeeded"],
      cwd: "D:/work/b",
    });
    nextCruise(fake).resolve(page(1, [cruise("cruise-g", "run-g", "succeeded")], false));
    await flush();

    controller.setAutoRefresh(true);
    await vi.advanceTimersByTimeAsync(CRUISE_AUTO_REFRESH_INTERVAL_MS);
    expect(fake.cruiseCalls.at(-1)).toEqual({
      page: 1,
      status: ["succeeded"],
      cwd: "D:/work/b",
    });
    nextCruise(fake).resolve(page(1, [cruise("cruise-h", "run-h", "succeeded")], false));
    await flush();
    expect(controller.snapshot().cruises.map((item) => item.cruiseId)).toEqual(["cruise-h"]);

    await vi.advanceTimersByTimeAsync(CRUISE_AUTO_REFRESH_INTERVAL_MS);
    expect(fake.cruiseCalls.at(-1)).toEqual({
      page: 1,
      status: ["succeeded"],
      cwd: "D:/work/b",
    });
    nextCruise(fake).reject(new Error("auto boom"));
    await flush();
    expect(controller.snapshot().error).toBe("auto boom");
    expect(controller.snapshot().state.list).toEqual({
      page: 1,
      hasNext: false,
      statuses: ["succeeded"],
      cwd: "D:/work/b",
    });
    expect(controller.snapshot().cruises.map((item) => item.cruiseId)).toEqual(["cruise-h"]);

    await vi.advanceTimersByTimeAsync(CRUISE_AUTO_REFRESH_INTERVAL_MS);
    expect(fake.cruiseCalls.at(-1)).toEqual({
      page: 1,
      status: ["succeeded"],
      cwd: "D:/work/b",
    });
    nextCruise(fake).resolve(page(1, [cruise("cruise-h2", "run-h2", "succeeded")], false));
    await flush();
    expect(controller.snapshot().error).toBeUndefined();
    expect(controller.snapshot().cruises.map((item) => item.cruiseId)).toEqual(["cruise-h2"]);

    controller.clearListWorkspaceFilter();
    expect(fake.cruiseCalls.at(-1)).toEqual({ page: 0, status: ["succeeded"] });
    nextCruise(fake).resolve(page(0, [cruise("cruise-i", "run-i", "succeeded")], false));
    await flush();
    expect(controller.snapshot().state.list).toEqual({
      page: 0,
      hasNext: false,
      statuses: ["succeeded"],
    });

    controller.clearListFilter();
    expect(fake.cruiseCalls.at(-1)).toEqual({ page: 0 });
    nextCruise(fake).resolve(page(0, [cruise("cruise-j", "run-j")], false));
    await flush();
    expect(controller.snapshot().state.list).toEqual(openCruiseList());

    controller.applyListWorkspaceFilter("D:/work/c");
    nextCruise(fake).resolve(page(0, [cruise("cruise-k", "run-k")], false));
    await flush();
    controller.close();
    controller.open();
    expect(fake.cruiseCalls.at(-1)).toEqual({ page: 0 });
    expect(controller.snapshot().state.list).toEqual(openCruiseList());
    nextCruise(fake).resolve(page(0, [cruise("cruise-open", "run-open")], false));
    await flush();
    expect(controller.snapshot().state.list).toEqual(openCruiseList());
  });

  it("ignores late list responses after the workspace filter changes, clears or the dialog reopens", async () => {
    const fake = createFakeApi();
    const controller = new CruiseDialogController(fake.api);
    await openLoaded(controller, fake, [cruise("cruise-initial", "run-initial")]);

    controller.applyListWorkspaceFilter("D:/work/a");
    expect(fake.cruiseCalls.at(-1)).toEqual({ page: 0, cwd: "D:/work/a" });
    const pendingA = nextCruise(fake);
    controller.applyListWorkspaceFilter("D:/work/b");
    expect(fake.cruiseCalls.at(-1)).toEqual({ page: 0, cwd: "D:/work/b" });
    const pendingB = nextCruise(fake);
    pendingA.resolve(page(0, [cruise("cruise-stale-a", "run-stale-a")], true));
    await flush();
    expect(controller.snapshot().state.list).toEqual({
      page: 0,
      hasNext: false,
      statuses: [],
      cwd: "D:/work/b",
    });
    expect(controller.snapshot().cruises.map((item) => item.cruiseId)).toEqual(["cruise-initial"]);
    pendingB.resolve(page(0, [cruise("cruise-b", "run-b")], false));
    await flush();
    expect(controller.snapshot().state.list).toEqual({
      page: 0,
      hasNext: false,
      statuses: [],
      cwd: "D:/work/b",
    });
    expect(controller.snapshot().cruises.map((item) => item.cruiseId)).toEqual(["cruise-b"]);

    controller.applyListWorkspaceFilter("D:/work/c");
    const pendingC = nextCruise(fake);
    controller.applyListWorkspaceFilter("D:/work/d");
    const pendingD = nextCruise(fake);
    pendingC.reject(new Error("late failure"));
    await flush();
    expect(controller.snapshot().error).toBeUndefined();
    pendingD.resolve(page(0, [cruise("cruise-d", "run-d")], false));
    await flush();
    expect(controller.snapshot().error).toBeUndefined();
    expect(controller.snapshot().cruises.map((item) => item.cruiseId)).toEqual(["cruise-d"]);

    controller.applyListWorkspaceFilter("D:/work/e");
    const pendingE = nextCruise(fake);
    controller.clearListWorkspaceFilter();
    expect(fake.cruiseCalls.at(-1)).toEqual({ page: 0 });
    const pendingClear = nextCruise(fake);
    pendingE.resolve(page(0, [cruise("cruise-stale-e", "run-stale-e")], true));
    await flush();
    expect(controller.snapshot().state.list).toEqual({
      page: 0,
      hasNext: false,
      statuses: [],
    });
    expect(controller.snapshot().cruises.map((item) => item.cruiseId)).not.toContain(
      "cruise-stale-e",
    );
    pendingClear.resolve(page(0, [cruise("cruise-clear", "run-clear")], false));
    await flush();
    expect(controller.snapshot().cruises.map((item) => item.cruiseId)).toEqual(["cruise-clear"]);

    controller.applyListWorkspaceFilter("D:/work/f");
    const pendingF = nextCruise(fake);
    controller.close();
    controller.open();
    expect(fake.cruiseCalls.at(-1)).toEqual({ page: 0 });
    const pendingOpen = nextCruise(fake);
    pendingF.resolve(page(0, [cruise("cruise-stale-f", "run-stale-f")], true));
    await flush();
    expect(controller.snapshot().state.list).toEqual(openCruiseList());
    pendingOpen.resolve(page(0, [cruise("cruise-open", "run-open")], false));
    await flush();
    expect(controller.snapshot().state.list).toEqual(openCruiseList());
    expect(controller.snapshot().cruises.map((item) => item.cruiseId)).toEqual(["cruise-open"]);
  });
});
