import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  cruise,
  createFakeApi,
  flush,
  historyPage,
  nextCruise,
  nextHistory,
  page as cruisePage,
} from "./helpers/cruise-dialog.js";

import { add, rawState, adapters } from "./helpers/cruise-history.js";

import { registered } from "./helpers/agents.js";
import type { AgentStatus } from "../src/adapters/types.js";
import { cruisePageTarget } from "../src/desktop/cruise-filter.js";
import {
  clearCruiseHistoryFilter,
  closeCruiseHistory,
  completeCruiseHistory,
  cruiseHistoryEmptyText,
  cruiseHistoryRequest,
  failCruiseHistory,
  filterCruiseHistory,
  openCruiseDialog,
  openCruiseHistory,
  openCruiseHistoryFromList,
  requestCruiseHistoryPage,
  setCruiseHistoryOnlyWithCommit,
  type CruiseDialogState,
  type CruiseHistoryState,
} from "../src/desktop/cruise-history.js";
import {
  CRUISE_AUTO_REFRESH_INTERVAL_MS,
  CruiseDialogController,
} from "../src/desktop/cruise-dialog.js";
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
    if (dirname(fixture) === base && basename(fixture).startsWith("ekiden-cruise-commit-"))
      rmSync(fixture, { recursive: true, force: true });
});

const commit = "c".repeat(40);

function fixture() {
  const root = mkdtempSync(join(base, "ekiden-cruise-commit-"));
  fixtures.push(root);
  return { root, state: join(root, "state") };
}

function currentHistory(state: CruiseDialogState): CruiseHistoryState {
  if (!state.history) throw new Error("Expected a history view");
  return state.history;
}

function round(runId: string, extra: Partial<CruiseRoundListing> = {}): CruiseRoundListing {
  return {
    cruiseId: "cruise-a",
    runId,
    status: "succeeded",
    round: 1,
    cwd: "D:/workspace",
    ...extra,
  };
}

describe("desktop cruise history persisted commit filter", () => {
  it("keeps only rounds with persisted non-blank commit strings and never invents them", async () => {
    const f = fixture();
    const calls: string[] = [];
    const createAdapters = vi.spyOn(runtime, "createAdapters").mockImplementation(() => {
      throw new Error("Cruise history reads must not initialize agents");
    });
    const store = new Store(f.state);
    const controller = new DesktopController(store, adapters(calls));
    try {
      const root = join(f.root, "project");
      const missing = add(store, root, "cruise-a", 1);
      const empty = add(store, root, "cruise-a", 2, { commit: "" });
      const spaces = add(store, root, "cruise-a", 3, { commit: "   " });
      const tabs = add(store, root, "cruise-a", 4, { commit: "\t\n" });
      const delivered = add(store, root, "cruise-a", 5, { commit, commits: 1 });
      add(store, root, "cruise-other", 1, { commit: "d".repeat(40) });

      const all = controller.cruiseHistory({ cruiseId: "cruise-a", page: 0 });
      expect(all.rounds.map((item) => item.runId)).toEqual([
        delivered.id,
        tabs.id,
        spaces.id,
        empty.id,
        missing.id,
      ]);
      expect(all.rounds[1]).not.toHaveProperty("commit");
      expect(all.rounds[2]).not.toHaveProperty("commit");
      expect(all.rounds[3]).not.toHaveProperty("commit");

      const committed = controller.cruiseHistory({
        cruiseId: "cruise-a",
        page: 0,
        onlyWithCommit: true,
      });
      expect(committed).toEqual({
        cruiseId: "cruise-a",
        page: 0,
        size: CRUISE_PAGE_SIZE,
        hasNext: false,
        rounds: [
          {
            cruiseId: "cruise-a",
            runId: delivered.id,
            status: "succeeded",
            round: 5,
            cwd: root,
            branch: "refs/heads/main",
            commit,
            outcome: "committed",
          },
        ],
      });
      expect(
        controller
          .cruiseHistory({
            cruiseId: "cruise-a",
            page: 0,
            onlyWithCommit: true,
          })
          .rounds.map((item) => item.commit),
      ).toEqual([commit]);
      expect(calls).toEqual([]);
      expect(createAdapters).not.toHaveBeenCalled();
    } finally {
      await controller.close();
    }
  });

  it("intersects the commit filter with a status union before paging", async () => {
    const f = fixture();
    const calls: string[] = [];
    const store = new Store(f.state);
    const controller = new DesktopController(store, adapters(calls));
    try {
      const root = join(f.root, "project");
      const failedCommitted = add(
        store,
        root,
        "cruise-mixed",
        1,
        { commit: "1".repeat(40) },
        "failed",
      );
      const failedPlain = add(store, root, "cruise-mixed", 2, {}, "failed");
      const blockedCommitted = add(
        store,
        root,
        "cruise-mixed",
        3,
        { commit: "2".repeat(40) },
        "blocked",
      );
      const blockedBlank = add(store, root, "cruise-mixed", 4, { commit: "  " }, "blocked");
      const cancelledCommitted = add(
        store,
        root,
        "cruise-mixed",
        5,
        { commit: "3".repeat(40) },
        "cancelled",
      );
      const succeededCommitted = add(
        store,
        root,
        "cruise-mixed",
        6,
        { commit: "4".repeat(40) },
        "succeeded",
      );

      const commitOnly = controller.cruiseHistory({
        cruiseId: "cruise-mixed",
        page: 0,
        onlyWithCommit: true,
      });
      expect(commitOnly.rounds.map((item) => item.runId)).toEqual([
        succeededCommitted.id,
        cancelledCommitted.id,
        blockedCommitted.id,
        failedCommitted.id,
      ]);
      expect(commitOnly.rounds.every((item) => typeof item.commit === "string")).toBe(true);

      const union = controller.cruiseHistory({
        cruiseId: "cruise-mixed",
        page: 0,
        status: ["blocked", "failed"],
        onlyWithCommit: true,
      });
      expect(union.rounds.map((item) => item.runId)).toEqual([
        blockedCommitted.id,
        failedCommitted.id,
      ]);
      const storedUnion = store.cruiseHistory(
        "cruise-mixed",
        undefined,
        undefined,
        ["blocked", "failed"],
        true,
      );
      expect(union.rounds).toEqual(storedUnion.map((item) => ({ ...item, outcome: "committed" })));
      expect(
        controller.cruiseHistory({
          cruiseId: "cruise-mixed",
          page: 0,
          status: ["failed", "blocked", "failed"],
          onlyWithCommit: true,
        }).rounds,
      ).toEqual(union.rounds);
      expect(union.rounds.map((item) => item.runId)).not.toContain(failedPlain.id);
      expect(union.rounds.map((item) => item.runId)).not.toContain(blockedBlank.id);
      expect(union.rounds.map((item) => item.runId)).not.toContain(cancelledCommitted.id);
      expect(union.rounds.map((item) => item.runId)).not.toContain(succeededCommitted.id);

      expect(
        controller.cruiseHistory({
          cruiseId: "cruise-mixed",
          page: 0,
          status: "running",
          onlyWithCommit: true,
        }),
      ).toEqual({
        cruiseId: "cruise-mixed",
        page: 0,
        size: CRUISE_PAGE_SIZE,
        rounds: [],
        hasNext: false,
      });
      expect(calls).toEqual([]);
    } finally {
      await controller.close();
    }
  });

  it("pages sparse commit matches without gaps or duplicates and handles exact full and empty pages", async () => {
    const f = fixture();
    const calls: string[] = [];
    const store = new Store(f.state);
    const controller = new DesktopController(store, adapters(calls));
    try {
      const root = join(f.root, "project");
      for (let index = 1; index <= 35; index++) {
        const status: Run["status"] =
          index % 4 === 0 ? "failed" : index % 5 === 0 ? "blocked" : "succeeded";
        add(
          store,
          root,
          "cruise-sparse",
          index,
          index % 3 === 0 ? { commit: String(index).padStart(40, "0") } : {},
          status,
        );
        if (index % 7 === 0) add(store, root, "cruise-other-" + index, 1, { commit });
      }
      const all = store.cruiseHistory("cruise-sparse", undefined, undefined, undefined, true);
      expect(all).toHaveLength(11);
      expect(all.every((item) => item.commit !== undefined)).toBe(true);
      expect(all.map((item) => item.round)).toEqual([33, 30, 27, 24, 21, 18, 15, 12, 9, 6, 3]);

      const first = controller.cruiseHistory({
        cruiseId: "cruise-sparse",
        page: 0,
        onlyWithCommit: true,
      });
      expect(first).toMatchObject({ page: 0, size: CRUISE_PAGE_SIZE, hasNext: true });
      expect(first.rounds).toEqual(
        all.slice(0, CRUISE_PAGE_SIZE).map((item) => ({ ...item, outcome: "committed" })),
      );
      const second = controller.cruiseHistory({
        cruiseId: "cruise-sparse",
        page: 1,
        onlyWithCommit: true,
      });
      expect(second).toMatchObject({ page: 1, size: CRUISE_PAGE_SIZE, hasNext: false });
      expect(second.rounds).toEqual(
        all.slice(CRUISE_PAGE_SIZE).map((item) => ({ ...item, outcome: "committed" })),
      );
      const seen = [...first.rounds, ...second.rounds];
      expect(seen.map((item) => item.runId)).toEqual(all.map((item) => item.runId));
      expect(new Set(seen.map((item) => item.runId)).size).toBe(all.length);
      expect(
        controller.cruiseHistory({
          cruiseId: "cruise-sparse",
          page: 2,
          onlyWithCommit: true,
        }),
      ).toEqual({
        cruiseId: "cruise-sparse",
        page: 2,
        size: CRUISE_PAGE_SIZE,
        rounds: [],
        hasNext: false,
      });

      for (let index = 1; index <= CRUISE_PAGE_SIZE; index++)
        add(store, root, "cruise-exact", index, { commit: String(index).padStart(40, "0") });
      add(store, root, "cruise-exact", CRUISE_PAGE_SIZE + 1, { commit: " \n " });
      const exact = controller.cruiseHistory({
        cruiseId: "cruise-exact",
        page: 0,
        onlyWithCommit: true,
      });
      expect(exact).toMatchObject({ page: 0, size: CRUISE_PAGE_SIZE, hasNext: false });
      expect(exact.rounds).toHaveLength(CRUISE_PAGE_SIZE);
      expect(exact.rounds.every((item) => item.commit !== undefined)).toBe(true);
      expect(
        controller.cruiseHistory({
          cruiseId: "cruise-exact",
          page: 1,
          onlyWithCommit: true,
        }),
      ).toEqual({
        cruiseId: "cruise-exact",
        page: 1,
        size: CRUISE_PAGE_SIZE,
        rounds: [],
        hasNext: false,
      });

      for (let index = 1; index <= 4; index++)
        add(store, root, "cruise-empty", index, index % 2 === 0 ? { commit: "" } : {});
      for (const page of [0, 1]) {
        expect(
          controller.cruiseHistory({
            cruiseId: "cruise-empty",
            page,
            onlyWithCommit: true,
          }),
        ).toEqual({
          cruiseId: "cruise-empty",
          page,
          size: CRUISE_PAGE_SIZE,
          rounds: [],
          hasNext: false,
        });
      }
      expect(
        controller.cruiseHistory({
          cruiseId: "cruise-missing",
          page: 0,
          onlyWithCommit: true,
        }),
      ).toEqual({
        cruiseId: "cruise-missing",
        page: 0,
        size: CRUISE_PAGE_SIZE,
        rounds: [],
        hasNext: false,
      });
      expect(calls).toEqual([]);
    } finally {
      await controller.close();
    }
  });

  it("rejects invalid commit filter values before querying and keeps omitted or false behavior compatible", async () => {
    const f = fixture();
    const calls: string[] = [];
    const store = new Store(f.state);
    const controller = new DesktopController(store, adapters(calls));
    const query = vi.spyOn(store, "cruiseRuns");
    try {
      const root = join(f.root, "project");
      const failed = add(store, root, "cruise-a", 1, {}, "failed");
      const failedCommitted = add(store, root, "cruise-a", 2, { commit: "a".repeat(40) }, "failed");
      const succeededPlain = add(store, root, "cruise-a", 3, {}, "succeeded");
      query.mockClear();
      const invalid: unknown[] = [
        { cruiseId: "cruise-a", page: 0, onlyWithCommit: null },
        { cruiseId: "cruise-a", page: 0, onlyWithCommit: "true" },
        { cruiseId: "cruise-a", page: 0, onlyWithCommit: "false" },
        { cruiseId: "cruise-a", page: 0, onlyWithCommit: "" },
        { cruiseId: "cruise-a", page: 0, onlyWithCommit: 0 },
        { cruiseId: "cruise-a", page: 0, onlyWithCommit: 1 },
        { cruiseId: "cruise-a", page: 0, onlyWithCommit: {} },
        { cruiseId: "cruise-a", page: 0, onlyWithCommit: [] },
        { cruiseId: "cruise-a", page: 0, onlyWithCommit: [true] },
        { cruiseId: "cruise-a", page: 0, onlyWithCommit: true, extra: true },
        { cruiseId: "", page: 0, onlyWithCommit: true },
        { cruiseId: "cruise-a", page: -1, onlyWithCommit: true },
      ];
      for (const input of invalid) expect(() => controller.cruiseHistory(input)).toThrow();
      expect(query).not.toHaveBeenCalled();
      expect(calls).toEqual([]);

      expect(() =>
        store.cruiseHistory(
          "cruise-a",
          undefined,
          undefined,
          undefined,
          "true" as unknown as boolean,
        ),
      ).toThrow(/boolean/);
      expect(() =>
        store.cruiseHistory("cruise-a", undefined, undefined, undefined, 1 as unknown as boolean),
      ).toThrow(/boolean/);

      query.mockClear();
      const unfiltered = controller.cruiseHistory({ cruiseId: "cruise-a", page: 0 });
      expect(unfiltered.rounds.map((item) => item.runId)).toEqual([
        succeededPlain.id,
        failedCommitted.id,
        failed.id,
      ]);

      const disabled = controller.cruiseHistory({
        cruiseId: "cruise-a",
        page: 0,
        onlyWithCommit: false,
      });
      expect(disabled).toEqual(unfiltered);
      expect(store.cruiseHistory("cruise-a", undefined, undefined, undefined, false)).toEqual(
        store.cruiseHistory("cruise-a"),
      );

      const statusOnly = controller.cruiseHistory({
        cruiseId: "cruise-a",
        page: 0,
        status: "failed",
      });
      expect(statusOnly.rounds.map((item) => item.runId)).toEqual([failedCommitted.id, failed.id]);
      const statusDisabled = controller.cruiseHistory({
        cruiseId: "cruise-a",
        page: 0,
        status: "failed",
        onlyWithCommit: false,
      });
      expect(statusDisabled).toEqual(statusOnly);

      const committed = controller.cruiseHistory({
        cruiseId: "cruise-a",
        page: 0,
        onlyWithCommit: true,
      });
      expect(committed.rounds.map((item) => item.runId)).toEqual([failedCommitted.id]);
      const committedFailed = controller.cruiseHistory({
        cruiseId: "cruise-a",
        page: 0,
        status: "failed",
        onlyWithCommit: true,
      });
      expect(committedFailed.rounds.map((item) => item.runId)).toEqual([failedCommitted.id]);
      expect(query.mock.lastCall?.slice(2)).toEqual([
        "failed",
        { cruiseId: "cruise-a", onlyWithCommit: true },
      ]);
      expect(committedFailed.current).toBeUndefined();
      expect(calls).toEqual([]);
    } finally {
      await controller.close();
    }
  });

  it("keeps commit-filtered history reads read-only across runs, attempts, cancel flags, leases and files", async () => {
    const f = fixture();
    const repo = join(f.root, "project");
    mkdirSync(repo);
    writeFileSync(join(repo, "note.txt"), "unchanged\n");

    const calls: string[] = [];
    const store = new Store(f.state);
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
    const controller = new DesktopController(store, adapters(calls));
    try {
      const completed = add(store, repo, "cruise-readonly", 1, { commits: 1, commit }, "succeeded");
      const active = add(store, repo, "cruise-readonly", 2, {}, "running", false);
      store.begin(active, "codex", "fixture");
      store.requestCancel("cruise-readonly");
      const raw = new DatabaseSync(join(f.state, "runs.sqlite"));
      try {
        raw
          .prepare("INSERT INTO workspace_edits (root, owner) VALUES (?, ?)")
          .run(join(f.root, "leased"), process.pid);
      } finally {
        raw.close();
      }

      const before = rawState(f.state);
      const beforeRun = store.describe(active.id);
      const beforeAttempts = store.attempts(active.id);
      const beforeLease = store.workspaceBusy(repo);
      const beforeNote = readFileSync(join(repo, "note.txt"), "utf8");

      const page = controller.cruiseHistory({
        cruiseId: "cruise-readonly",
        page: 0,
        onlyWithCommit: true,
      });
      expect(page.rounds.map((item) => item.runId)).toEqual([completed.id]);
      expect(page.rounds[0]).toMatchObject({ status: "succeeded", commit });
      expect(
        controller.cruiseHistory({
          cruiseId: "cruise-readonly",
          page: 0,
          status: "running",
          onlyWithCommit: true,
        }).rounds,
      ).toEqual([]);
      expect(
        controller
          .cruiseHistory({
            cruiseId: "cruise-readonly",
            page: 0,
            status: ["succeeded", "running"],
            onlyWithCommit: true,
          })
          .rounds.map((item) => item.runId),
      ).toEqual([completed.id]);

      expect(store.describe(active.id)).toEqual(beforeRun);
      expect(store.attempts(active.id)).toEqual(beforeAttempts);
      expect(store.workspaceBusy(repo)).toBe(beforeLease);
      expect(store.workspaceBusy(repo)).toBe(true);
      expect(store.cancelRequested(active.id)).toBe(true);
      expect(rawState(f.state)).toEqual(before);
      expect(readFileSync(join(repo, "note.txt"), "utf8")).toBe(beforeNote);
      expect(calls).toEqual([]);
      expect(createAdapters).not.toHaveBeenCalled();
      expect(probe).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
    } finally {
      await controller.close();
    }
  });
});

describe("desktop cruise history commit filter view state", () => {
  it("defaults off, resets the page on toggle, preserves the selection and resets per cruise or reopen", () => {
    let state = openCruiseDialog();
    state = openCruiseHistory(state, "cruise-a");
    expect(currentHistory(state).onlyWithCommit).toBe(false);
    expect(cruiseHistoryRequest(currentHistory(state))).toEqual({
      cruiseId: "cruise-a",
      page: 0,
    });
    const initialRequest = currentHistory(state).requestId;
    state = completeCruiseHistory(state, initialRequest, 0, [round("a2"), round("a1")], true);

    state = filterCruiseHistory(state, ["blocked", "failed", "blocked"]);
    expect(currentHistory(state)).toMatchObject({
      statuses: ["failed", "blocked"],
      onlyWithCommit: false,
      page: 0,
    });
    expect(cruiseHistoryRequest(currentHistory(state))).toEqual({
      cruiseId: "cruise-a",
      page: 0,
      status: ["failed", "blocked"],
    });
    const statusRequest = currentHistory(state).requestId;
    state = completeCruiseHistory(
      state,
      statusRequest,
      0,
      [round("a2", { status: "failed", commit })],
      true,
    );

    state = setCruiseHistoryOnlyWithCommit(state, true);
    expect(currentHistory(state)).toMatchObject({
      statuses: ["failed", "blocked"],
      onlyWithCommit: true,
      page: 0,
      hasNext: false,
      rounds: [],
      loading: true,
      error: undefined,
    });
    expect(cruiseHistoryRequest(currentHistory(state))).toEqual({
      cruiseId: "cruise-a",
      page: 0,
      status: ["failed", "blocked"],
      onlyWithCommit: true,
    });
    const commitRequest = currentHistory(state).requestId;
    expect(commitRequest).not.toBe(statusRequest);
    expect(completeCruiseHistory(state, statusRequest, 0, [round("late-status")], true)).toBe(
      state,
    );
    expect(failCruiseHistory(state, statusRequest, 0, "late failure")).toBe(state);
    state = completeCruiseHistory(
      state,
      commitRequest,
      0,
      [round("a2", { status: "failed", commit })],
      true,
    );

    state = requestCruiseHistoryPage(state, 1);
    expect(currentHistory(state)).toMatchObject({
      statuses: ["failed", "blocked"],
      onlyWithCommit: true,
      page: 1,
      loading: true,
    });
    expect(cruiseHistoryRequest(currentHistory(state))).toEqual({
      cruiseId: "cruise-a",
      page: 1,
      status: ["failed", "blocked"],
      onlyWithCommit: true,
    });
    const pageRequest = currentHistory(state).requestId;
    state = failCruiseHistory(state, pageRequest, 1, "查询失败");
    expect(currentHistory(state)).toMatchObject({
      onlyWithCommit: true,
      statuses: ["failed", "blocked"],
      page: 1,
      loading: false,
      error: "查询失败",
    });
    state = requestCruiseHistoryPage(state, currentHistory(state).page);
    expect(currentHistory(state)).toMatchObject({
      onlyWithCommit: true,
      statuses: ["failed", "blocked"],
      page: 1,
      loading: true,
      error: undefined,
    });
    expect(cruiseHistoryRequest(currentHistory(state))).toEqual({
      cruiseId: "cruise-a",
      page: 1,
      status: ["failed", "blocked"],
      onlyWithCommit: true,
    });
    const retryRequest = currentHistory(state).requestId;

    state = setCruiseHistoryOnlyWithCommit(state, false);
    expect(currentHistory(state)).toMatchObject({
      statuses: ["failed", "blocked"],
      onlyWithCommit: false,
      page: 0,
      hasNext: false,
      rounds: [],
      loading: true,
      error: undefined,
    });
    expect(cruiseHistoryRequest(currentHistory(state))).toEqual({
      cruiseId: "cruise-a",
      page: 0,
      status: ["failed", "blocked"],
    });
    const disabledRequest = currentHistory(state).requestId;
    expect(disabledRequest).not.toBe(retryRequest);
    expect(completeCruiseHistory(state, retryRequest, 1, [round("late-commit-page")], false)).toBe(
      state,
    );
    expect(failCruiseHistory(state, retryRequest, 1, "late failure")).toBe(state);
    expect(setCruiseHistoryOnlyWithCommit(state, false)).toBe(state);

    state = setCruiseHistoryOnlyWithCommit(state, true);
    const beforeSwitch = currentHistory(state).requestId;
    state = openCruiseHistory(state, "cruise-b");
    expect(currentHistory(state)).toMatchObject({
      cruiseId: "cruise-b",
      statuses: [],
      onlyWithCommit: false,
      page: 0,
      loading: true,
    });
    expect(cruiseHistoryRequest(currentHistory(state))).toEqual({
      cruiseId: "cruise-b",
      page: 0,
    });
    expect(completeCruiseHistory(state, beforeSwitch, 0, [round("late-a")], true)).toBe(state);

    state = setCruiseHistoryOnlyWithCommit(state, true);
    const beforeClose = currentHistory(state).requestId;
    state = closeCruiseHistory(state);
    expect(state.history).toBeUndefined();
    state = openCruiseHistoryFromList(state, "cruise-b", false);
    expect(currentHistory(state)).toMatchObject({
      cruiseId: "cruise-b",
      statuses: [],
      onlyWithCommit: false,
      page: 0,
    });
    expect(cruiseHistoryRequest(currentHistory(state))).toEqual({
      cruiseId: "cruise-b",
      page: 0,
    });
    expect(completeCruiseHistory(state, beforeClose, 0, [round("late-b")], true)).toBe(state);

    const reopened = openCruiseHistory(openCruiseDialog(state), "cruise-a");
    expect(currentHistory(reopened)).toMatchObject({
      statuses: [],
      onlyWithCommit: false,
      page: 0,
    });

    const withoutHistory: CruiseDialogState = {
      list: openCruiseDialog().list,
      requestId: state.requestId,
    };
    expect(setCruiseHistoryOnlyWithCommit(withoutHistory, true)).toBe(withoutHistory);
    expect(clearCruiseHistoryFilter(withoutHistory)).toBe(withoutHistory);
  });

  it("clears the commit filter when clearing the history status filter and keeps clear behavior", () => {
    let state = openCruiseHistory(openCruiseDialog(), "cruise-a");
    state = filterCruiseHistory(state, ["failed"]);
    const failedRequest = currentHistory(state).requestId;
    state = setCruiseHistoryOnlyWithCommit(state, true);
    state = completeCruiseHistory(state, currentHistory(state).requestId, 0, [round("r2")], true);
    state = clearCruiseHistoryFilter(state);
    expect(currentHistory(state)).toMatchObject({
      statuses: [],
      onlyWithCommit: false,
      page: 0,
      loading: true,
      rounds: [],
    });
    expect(currentHistory(state).requestId).not.toBe(failedRequest);
    expect(cruiseHistoryRequest(currentHistory(state))).toEqual({
      cruiseId: "cruise-a",
      page: 0,
    });
  });

  it("provides clear empty messages for the commit filter and its combination with statuses", () => {
    const firstPage: CruiseHistoryState = {
      cruiseId: "cruise-a",
      page: 0,
      hasNext: false,
      statuses: [],
      onlyWithCommit: true,
      rounds: [],
      loading: false,
      error: undefined,
      requestId: 1,
    };
    const commitOnly = cruiseHistoryEmptyText(firstPage);
    expect(commitOnly).not.toContain("cruise-a");
    expect(commitOnly).toContain("已记录提交");
    expect(commitOnly).toContain("调整筛选条件");
    const outOfRange = cruiseHistoryEmptyText({ ...firstPage, page: 2 });
    expect(outOfRange).toContain("已记录提交");
    expect(outOfRange).toContain("此页没有已记录提交的历史记录");
    expect(outOfRange).toContain("返回上一页");

    const combined = cruiseHistoryEmptyText({
      ...firstPage,
      statuses: ["failed", "blocked"],
    });
    expect(combined).not.toContain("cruise-a");
    expect(combined).toContain("执行失败");
    expect(combined).toContain("已阻塞");
    expect(combined).toContain("已记录提交");
    expect(combined).toContain("调整筛选条件");
    const combinedOutOfRange = cruiseHistoryEmptyText({
      ...firstPage,
      statuses: ["failed", "blocked"],
      page: 1,
    });
    expect(combinedOutOfRange).toContain("执行失败");
    expect(combinedOutOfRange).toContain("已阻塞");
    expect(combinedOutOfRange).toContain("已记录提交");
    expect(combinedOutOfRange).toContain("返回上一页");

    const unfiltered = cruiseHistoryEmptyText({ ...firstPage, onlyWithCommit: false });
    expect(unfiltered).not.toContain("已记录提交");
    expect(unfiltered).toContain("没有轮次记录");

    const html = readFileSync(new URL("../desktop/index.html", import.meta.url), "utf8");
    expect(html).toContain('id="cruise-history-with-commit"');
    expect(html).toContain("仅显示有提交的轮次");
  });

  it("keeps the selection through paging, manual refresh, retry and auto refresh while isolating late responses", async () => {
    vi.useFakeTimers();
    const fake = createFakeApi();
    const controller = new CruiseDialogController(fake.api);

    controller.open();
    nextCruise(fake).resolve(cruisePage(0, [cruise("cruise-a", "run-a")]));
    await flush();

    controller.openHistory("cruise-a");
    expect(fake.historyCalls[0]).toEqual({ cruiseId: "cruise-a", page: 0 });
    expect(controller.snapshot().state.history?.onlyWithCommit).toBe(false);
    nextHistory(fake).resolve(historyPage("cruise-a", 0, [round("r2", { round: 2 })], true));
    await flush();

    controller.applyHistoryFilter(["failed", "blocked"]);
    expect(fake.historyCalls[1]).toEqual({
      cruiseId: "cruise-a",
      page: 0,
      status: ["failed", "blocked"],
    });
    nextHistory(fake).resolve(
      historyPage("cruise-a", 0, [round("r2", { status: "failed" })], true),
    );
    await flush();

    controller.nextHistoryPage();
    expect(fake.historyCalls[2]).toEqual({
      cruiseId: "cruise-a",
      page: 1,
      status: ["failed", "blocked"],
    });
    const stalePage = nextHistory(fake);
    controller.setHistoryOnlyWithCommit(true);
    expect(fake.historyCalls[3]).toEqual({
      cruiseId: "cruise-a",
      page: 0,
      status: ["failed", "blocked"],
      onlyWithCommit: true,
    });
    expect(controller.snapshot().state.history).toMatchObject({
      onlyWithCommit: true,
      statuses: ["failed", "blocked"],
      page: 0,
      loading: true,
      rounds: [],
    });
    stalePage.resolve(historyPage("cruise-a", 1, [round("stale-page", { commit })], false));
    await flush();
    expect(controller.snapshot().state.history?.rounds).toEqual([]);
    expect(controller.snapshot().state.history?.page).toBe(0);

    nextHistory(fake).resolve(
      historyPage("cruise-a", 0, [round("r2", { status: "failed", commit })], true),
    );
    await flush();
    controller.nextHistoryPage();
    expect(fake.historyCalls[4]).toEqual({
      cruiseId: "cruise-a",
      page: 1,
      status: ["failed", "blocked"],
      onlyWithCommit: true,
    });
    nextHistory(fake).resolve(
      historyPage("cruise-a", 1, [round("r1", { status: "blocked", commit })], false),
    );
    await flush();
    expect(controller.snapshot().state.history).toMatchObject({
      onlyWithCommit: true,
      statuses: ["failed", "blocked"],
      page: 1,
      hasNext: false,
      loading: false,
    });

    controller.refreshHistory();
    expect(fake.historyCalls[5]).toEqual({
      cruiseId: "cruise-a",
      page: 1,
      status: ["failed", "blocked"],
      onlyWithCommit: true,
    });
    nextHistory(fake).resolve(
      historyPage("cruise-a", 1, [round("r1-refreshed", { status: "blocked", commit })], false),
    );
    await flush();
    expect(controller.snapshot().state.history).toMatchObject({
      onlyWithCommit: true,
      page: 1,
      loading: false,
      error: undefined,
    });
    expect(controller.snapshot().state.history?.rounds.map((item) => item.runId)).toEqual([
      "r1-refreshed",
    ]);

    controller.refreshHistory();
    expect(fake.historyCalls[6]).toEqual({
      cruiseId: "cruise-a",
      page: 1,
      status: ["failed", "blocked"],
      onlyWithCommit: true,
    });
    nextHistory(fake).reject(new Error("查询失败"));
    await flush();
    expect(controller.snapshot().state.history).toMatchObject({
      onlyWithCommit: true,
      statuses: ["failed", "blocked"],
      page: 1,
      loading: false,
      rounds: [],
      error: "查询失败",
    });
    controller.refreshHistory();
    expect(fake.historyCalls[7]).toEqual({
      cruiseId: "cruise-a",
      page: 1,
      status: ["failed", "blocked"],
      onlyWithCommit: true,
    });
    nextHistory(fake).resolve(
      historyPage("cruise-a", 1, [round("r1-retried", { status: "blocked", commit })], false),
    );
    await flush();
    expect(controller.snapshot().state.history).toMatchObject({
      onlyWithCommit: true,
      page: 1,
      loading: false,
      error: undefined,
    });

    controller.setAutoRefresh(true);
    await vi.advanceTimersByTimeAsync(CRUISE_AUTO_REFRESH_INTERVAL_MS);
    expect(fake.historyCalls[8]).toEqual({
      cruiseId: "cruise-a",
      page: 1,
      status: ["failed", "blocked"],
      onlyWithCommit: true,
    });
    nextHistory(fake).resolve(
      historyPage("cruise-a", 1, [round("r1-auto", { status: "blocked", commit })], false),
    );
    await flush();
    expect(controller.snapshot().state.history?.rounds.map((item) => item.runId)).toEqual([
      "r1-auto",
    ]);
    expect(controller.snapshot().state.history).toMatchObject({
      onlyWithCommit: true,
      statuses: ["failed", "blocked"],
      page: 1,
    });

    await vi.advanceTimersByTimeAsync(CRUISE_AUTO_REFRESH_INTERVAL_MS);
    expect(fake.historyCalls[9]).toEqual({
      cruiseId: "cruise-a",
      page: 1,
      status: ["failed", "blocked"],
      onlyWithCommit: true,
    });
    const lateAuto = nextHistory(fake);
    controller.setHistoryOnlyWithCommit(false);
    expect(fake.historyCalls[10]).toEqual({
      cruiseId: "cruise-a",
      page: 0,
      status: ["failed", "blocked"],
    });
    expect(controller.snapshot().state.history).toMatchObject({
      onlyWithCommit: false,
      statuses: ["failed", "blocked"],
      page: 0,
      loading: true,
    });
    lateAuto.resolve(historyPage("cruise-a", 1, [round("stale-auto", { commit })], false));
    await flush();
    expect(controller.snapshot().state.history).toMatchObject({
      onlyWithCommit: false,
      page: 0,
      loading: true,
      rounds: [],
    });
    nextHistory(fake).resolve(
      historyPage("cruise-a", 0, [round("r2", { status: "failed" })], false),
    );
    await flush();
    expect(controller.snapshot().state.history).toMatchObject({
      onlyWithCommit: false,
      page: 0,
      loading: false,
    });
    expect(controller.snapshot().state.history?.rounds.map((item) => item.runId)).toEqual(["r2"]);

    controller.setAutoRefresh(false);
    controller.backToList();
    controller.openHistory("cruise-b");
    expect(fake.historyCalls[11]).toEqual({ cruiseId: "cruise-b", page: 0 });
    expect(controller.snapshot().state.history).toMatchObject({
      cruiseId: "cruise-b",
      statuses: [],
      onlyWithCommit: false,
      page: 0,
    });
    nextHistory(fake).resolve(historyPage("cruise-b", 0, [round("b1")], false));
    await flush();

    controller.close();
    controller.open();
    nextCruise(fake).resolve(cruisePage(0, [cruise("cruise-a", "run-a")]));
    await flush();
    controller.openHistory("cruise-a");
    expect(fake.historyCalls[12]).toEqual({ cruiseId: "cruise-a", page: 0 });
    expect(controller.snapshot().state.history).toMatchObject({
      cruiseId: "cruise-a",
      statuses: [],
      onlyWithCommit: false,
      page: 0,
    });
    nextHistory(fake).resolve(historyPage("cruise-a", 0, [], false));
    await flush();
    expect(cruisePageTarget(currentHistory(controller.snapshot().state), "next")).toBeUndefined();
    controller.close();
  });
});
