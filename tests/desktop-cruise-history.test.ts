import { testRepository } from "./helpers/cruise-repository.js";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it, vi } from "vitest";

import { add, options, workspace, rawState, adapters, deadline } from "./helpers/cruise-history.js";

import { registered } from "./helpers/agents.js";
import type { AgentStatus } from "../src/adapters/types.js";
import { cruisePageTarget } from "../src/desktop/cruise-filter.js";
import {
  clearCruiseFilter,
  filterCruises,
  openCruiseList,
  showCruisePage,
} from "../src/desktop/cruise-filter.js";
import {
  canOpenCruiseHistory,
  clearCruiseHistoryFilter,
  closeCruiseHistory,
  completeCruiseHistory,
  cruiseHistoryEmptyText,
  cruiseHistoryRequest,
  failCruiseHistory,
  filterCruiseHistory,
  historyValue,
  openCruiseDialog,
  openCruiseHistory,
  openCruiseHistoryFromList,
  requestCruiseHistoryPage,
  type CruiseDialogState,
  type CruiseHistoryState,
} from "../src/desktop/cruise-history.js";
import { CRUISE_PAGE_SIZE, DesktopController } from "../src/desktop/controller.js";
import type { DesktopCruiseRound } from "../src/desktop/contracts.js";
import {
  historyEntries,
  historyRow,
  historyWorkspaceClues,
} from "../src/desktop/cruise-records.js";
import * as runtime from "../src/runtime.js";
import {
  Store,
  type AutopilotRunSeed,
  type CruiseRoundListing,
  type Run,
  type Workspace,
} from "../src/store.js";

vi.setConfig({ testTimeout: 30_000 });

const base = realpathSync(tmpdir());
const fixtures: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const fixture of fixtures.splice(0))
    if (
      dirname(fixture) === base &&
      (basename(fixture).startsWith("ekiden-cruise-history-desktop-") ||
        basename(fixture).startsWith("ekiden-cruise-history-git-"))
    )
      rmSync(fixture, { recursive: true, force: true });
});

const commit = "c".repeat(40);

function fixture() {
  const root = mkdtempSync(join(base, "ekiden-cruise-history-desktop-"));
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

class FakeNode {
  readonly tagName: string;
  className = "";
  title = "";
  type = "";
  textContent = "";
  hidden = false;
  open = false;
  readonly dataset: Record<string, string | undefined> = {};
  readonly children: FakeNode[] = [];

  constructor(tagName: string) {
    this.tagName = tagName.toLowerCase();
  }

  append(...nodes: FakeNode[]) {
    this.children.push(...nodes);
  }
}

function stubHistoryDocument() {
  vi.stubGlobal("document", {
    createElement: (tag: string) => new FakeNode(tag),
  });
}

function renderRows(rounds: DesktopCruiseRound[]) {
  stubHistoryDocument();
  const clues = historyWorkspaceClues(rounds);
  return rounds.map((round, index) => historyRow(round, clues[index]) as unknown as FakeNode);
}

function renderRow(round: DesktopCruiseRound) {
  return renderRows([round])[0]!;
}

function textOf(element: FakeNode): string {
  return [element.textContent, ...element.children.map(textOf)].filter(Boolean).join(" ");
}

function byClass(element: FakeNode, className: string): FakeNode | undefined {
  if (element.className.split(/\s+/).includes(className)) return element;
  for (const child of element.children) {
    const found = byClass(child, className);
    if (found) return found;
  }
  return undefined;
}

function summaryOf(element: FakeNode) {
  const summary = element.children.find((child) => child.tagName === "summary");
  if (!summary) throw new Error("Expected a summary");
  return summary;
}

function detailFieldsOf(element: FakeNode) {
  const fields = element.children.find((child) => child.tagName === "dl");
  if (!fields) throw new Error("Expected detail fields");
  return fields;
}

function briefOf(element: FakeNode) {
  return byClass(element, "cruise-handoff")?.textContent ?? "";
}

function expectSafeStep(text: string) {
  expect(text).not.toMatch(/重跑|重启|重新运行|再次运行|resume/i);
}

describe("DesktopController.cruiseHistory", () => {
  it("returns one cruise's interleaved rounds newest first, including failed and isolated worktree rounds", async () => {
    const f = fixture();
    const calls: string[] = [];
    const store = new Store(f.state);
    const controller = new DesktopController(store, adapters(calls));
    try {
      const projectRoot = join(f.root, "project");
      const isolatedRoot = join(f.root, "state", "worktrees", "cruise-failed-round");
      const ordinary = store.create(projectRoot, workspace(projectRoot), "Plain task", options());
      store.release(ordinary);
      const legacy = store.create(
        projectRoot,
        workspace(projectRoot),
        "Old autopilot without a cruise id",
        options(),
        undefined,
        undefined,
        { round: 1, deadline, branch: "refs/heads/main", limitedPools: [] },
      );
      store.release(legacy);
      const emptyId = add(store, projectRoot, "", 1);
      const failed = add(
        store,
        projectRoot,
        "cruise-a",
        1,
        {},
        "failed",
        true,
        workspace(projectRoot),
      );
      const other = add(store, projectRoot, "cruise-b", 1);
      const prefix = add(store, projectRoot, "cruise-ab", 1);
      const isolatedWorkspace: Workspace = {
        ...workspace(isolatedRoot),
        worktree: {
          project: projectRoot,
          root: isolatedRoot,
          branch: "codex/cruise-" + failed.id,
          base: workspace(projectRoot).head,
        },
      };
      const success = add(
        store,
        isolatedRoot,
        "cruise-a",
        2,
        {
          commits: 1,
          branch: "refs/heads/codex/cruise-" + failed.id,
          commit,
          failures: 1,
          skipped: [{ runId: failed.id, objective: "Failed task" }],
        },
        "succeeded",
        true,
        isolatedWorkspace,
      );

      const page = controller.cruiseHistory({ cruiseId: "cruise-a", page: 0 });
      expect(page).toEqual({
        current: expect.objectContaining({ runId: success.id, status: "succeeded", commits: 2 }),
        cruiseId: "cruise-a",
        page: 0,
        size: CRUISE_PAGE_SIZE,
        hasNext: false,
        rounds: [
          {
            cruiseId: "cruise-a",
            runId: success.id,
            status: "succeeded",
            round: 2,
            cwd: isolatedRoot,
            branch: "refs/heads/codex/cruise-" + failed.id,
            commit,
            outcome: "committed",
          },
          {
            cruiseId: "cruise-a",
            runId: failed.id,
            status: "failed",
            round: 1,
            cwd: projectRoot,
            branch: "refs/heads/main",
            outcome: "ended",
          },
        ],
      });
      expect(page.rounds[1]).not.toHaveProperty("commit");
      const ids = page.rounds.map((item) => item.runId);
      for (const excluded of [ordinary.id, legacy.id, emptyId.id, other.id, prefix.id])
        expect(ids).not.toContain(excluded);
      expect(calls).toEqual([]);
    } finally {
      await controller.close();
    }
  });

  it("reports a dead-owner running round as blocked and leaves raw state unchanged", async () => {
    const f = fixture();
    const calls: string[] = [];
    const store = new Store(f.state);
    const controller = new DesktopController(store, adapters(calls));
    try {
      const dead = add(store, join(f.root, "dead"), "cruise-dead", 1, {}, "running", false);
      const exited = spawnSync(process.execPath, ["-e", ""]);
      expect(exited.pid).toBeTypeOf("number");
      const raw = new DatabaseSync(join(f.state, "runs.sqlite"));
      try {
        raw.prepare("UPDATE runs SET owner = ? WHERE id = ?").run(exited.pid!, dead.id);
      } finally {
        raw.close();
      }
      const live = add(store, join(f.root, "live"), "cruise-live", 1, {}, "running", false);
      const before = rawState(f.state);

      const deadRounds = controller.cruiseHistory({ cruiseId: "cruise-dead", page: 0 }).rounds;
      const liveRounds = controller.cruiseHistory({ cruiseId: "cruise-live", page: 0 }).rounds;
      expect(deadRounds).toEqual([
        expect.objectContaining({ runId: dead.id, status: "blocked", round: 1 }),
      ]);
      expect(deadRounds[0]?.outcome).toBe("ended");
      expect(liveRounds).toEqual([
        expect.objectContaining({ runId: live.id, status: "running", round: 1 }),
      ]);
      expect(liveRounds[0]?.outcome).toBe("running");
      expect(rawState(f.state)).toEqual(before);
      expect(calls).toEqual([]);
    } finally {
      await controller.close();
    }
  });

  it("omits missing optional fields without inventing them and formats missing values as '-'", async () => {
    const f = fixture();
    const store = new Store(f.state);
    const controller = new DesktopController(store, adapters([]));
    try {
      const sparse = store.create(
        f.root,
        workspace(f.root),
        "Autopilot: sparse legacy record",
        options(),
        undefined,
        undefined,
        { id: "cruise-sparse", round: 1 } as AutopilotRunSeed,
      );
      sparse.status = "succeeded";
      store.save(sparse);
      store.release(sparse);
      const noRound = store.create(
        f.root,
        workspace(f.root),
        "Autopilot: legacy record without a round",
        options(),
        undefined,
        undefined,
        { id: "cruise-noround", branch: "refs/heads/topic" } as AutopilotRunSeed,
      );
      noRound.status = "blocked";
      store.save(noRound);
      store.release(noRound);

      const [roundItem] = controller.cruiseHistory({ cruiseId: "cruise-sparse", page: 0 }).rounds;
      expect(roundItem).toEqual({
        cruiseId: "cruise-sparse",
        runId: sparse.id,
        status: "succeeded",
        round: 1,
        cwd: f.root,
        outcome: "ended",
      });
      expect(roundItem).not.toHaveProperty("branch");
      expect(roundItem).not.toHaveProperty("commit");
      expect(historyValue(roundItem?.branch)).toBe("-");
      expect(historyValue(roundItem?.commit)).toBe("-");

      const [legacy] = controller.cruiseHistory({ cruiseId: "cruise-noround", page: 0 }).rounds;
      expect(legacy).toEqual({
        cruiseId: "cruise-noround",
        runId: noRound.id,
        status: "blocked",
        cwd: f.root,
        branch: "refs/heads/topic",
        outcome: "ended",
      });
      expect(legacy).not.toHaveProperty("round");
      expect(legacy).not.toHaveProperty("commit");
      expect(historyValue(legacy?.round)).toBe("-");
    } finally {
      await controller.close();
    }
  });

  it("uses the fixed page size and look-ahead row for exact full, cross-page and out-of-range pages", async () => {
    const f = fixture();
    const store = new Store(f.state);
    const controller = new DesktopController(store, adapters([]));
    try {
      const root = join(f.root, "project");
      for (let index = 1; index <= CRUISE_PAGE_SIZE; index++) {
        add(store, root, "cruise-exact", index);
        add(store, root, "cruise-other-exact-" + index, 1);
      }
      const exact = controller.cruiseHistory({ cruiseId: "cruise-exact", page: 0 });
      expect(exact).toMatchObject({
        cruiseId: "cruise-exact",
        page: 0,
        size: CRUISE_PAGE_SIZE,
        hasNext: false,
      });
      expect(exact.rounds).toHaveLength(CRUISE_PAGE_SIZE);
      expect(controller.cruiseHistory({ cruiseId: "cruise-exact", page: 1 })).toEqual({
        cruiseId: "cruise-exact",
        page: 1,
        size: CRUISE_PAGE_SIZE,
        rounds: [],
        hasNext: false,
      });

      for (let index = 1; index <= 15; index++) {
        if (index % 3 === 0) add(store, root, "cruise-other-paged-" + index, 1);
        add(store, root, "cruise-paged", index);
      }
      const all = store.cruiseHistory("cruise-paged");
      expect(all).toHaveLength(15);
      const first = controller.cruiseHistory({ cruiseId: "cruise-paged", page: 0 });
      expect(first).toMatchObject({ page: 0, size: CRUISE_PAGE_SIZE, hasNext: true });
      expect(first.rounds).toEqual(
        all.slice(0, CRUISE_PAGE_SIZE).map((item) => ({ ...item, outcome: "ended" })),
      );
      const second = controller.cruiseHistory({ cruiseId: "cruise-paged", page: 1 });
      expect(second).toMatchObject({ page: 1, size: CRUISE_PAGE_SIZE, hasNext: false });
      expect(second.rounds).toEqual(
        all.slice(CRUISE_PAGE_SIZE).map((item) => ({ ...item, outcome: "ended" })),
      );
      const seen = [...first.rounds, ...second.rounds];
      expect(seen.map((item) => item.runId)).toEqual(all.map((item) => item.runId));
      expect(new Set(seen.map((item) => item.runId)).size).toBe(all.length);

      expect(controller.cruiseHistory({ cruiseId: "cruise-paged", page: 2 })).toEqual({
        cruiseId: "cruise-paged",
        page: 2,
        size: CRUISE_PAGE_SIZE,
        rounds: [],
        hasNext: false,
      });
      expect(controller.cruiseHistory({ cruiseId: "cruise-paged", page: 9 })).toEqual({
        cruiseId: "cruise-paged",
        page: 9,
        size: CRUISE_PAGE_SIZE,
        rounds: [],
        hasNext: false,
      });
      expect(controller.cruiseHistory({ cruiseId: "cruise-unknown", page: 0 })).toEqual({
        cruiseId: "cruise-unknown",
        page: 0,
        size: CRUISE_PAGE_SIZE,
        rounds: [],
        hasNext: false,
      });
    } finally {
      await controller.close();
    }
  });

  it("rejects blank or non-string cruise ids, invalid pages and overflowing offsets before querying", async () => {
    const f = fixture();
    const calls: string[] = [];
    const createAdapters = vi.spyOn(runtime, "createAdapters").mockImplementation(() => {
      throw new Error("Cruise history reads must not initialize agents");
    });
    const store = new Store(f.state);
    const controller = new DesktopController(store, adapters(calls));
    const query = vi.spyOn(store, "cruiseRuns");
    try {
      add(store, join(f.root, "project"), "cruise-a", 1);
      query.mockClear();
      const maxPage = Math.floor(Number.MAX_SAFE_INTEGER / CRUISE_PAGE_SIZE);
      const invalid: unknown[] = [
        undefined,
        null,
        "cruise-a",
        [],
        {},
        { cruiseId: "cruise-a" },
        { page: 0 },
        { cruiseId: "", page: 0 },
        { cruiseId: "   ", page: 0 },
        { cruiseId: "\t\n", page: 0 },
        { cruiseId: 1, page: 0 },
        { cruiseId: null, page: 0 },
        { cruiseId: {}, page: 0 },
        { cruiseId: ["cruise-a"], page: 0 },
        { cruiseId: true, page: 0 },
        { cruiseId: "cruise-a", page: -1 },
        { cruiseId: "cruise-a", page: 1.5 },
        { cruiseId: "cruise-a", page: Number.NaN },
        { cruiseId: "cruise-a", page: Number.POSITIVE_INFINITY },
        { cruiseId: "cruise-a", page: "0" },
        { cruiseId: "cruise-a", page: null },
        { cruiseId: "cruise-a", page: maxPage + 1 },
        { cruiseId: "cruise-a", page: Number.MAX_SAFE_INTEGER },
        { cruiseId: "cruise-a", page: 0, extra: true },
      ];
      for (const input of invalid) expect(() => controller.cruiseHistory(input)).toThrow();
      expect(query).not.toHaveBeenCalled();
      expect(calls).toEqual([]);
      expect(createAdapters).not.toHaveBeenCalled();

      query.mockClear();
      expect(controller.cruiseHistory({ cruiseId: "cruise-missing", page: maxPage })).toEqual({
        cruiseId: "cruise-missing",
        page: maxPage,
        size: CRUISE_PAGE_SIZE,
        rounds: [],
        hasNext: false,
      });
      expect(query.mock.lastCall).toEqual([
        CRUISE_PAGE_SIZE + 1,
        maxPage * CRUISE_PAGE_SIZE,
        undefined,
        { cruiseId: "cruise-missing" },
      ]);
    } finally {
      await controller.close();
    }
  });

  it("reads history without touching runs, attempts, cancel flags, leases, Git or adapters", async () => {
    const f = fixture();
    const { cwd: repo, git } = testRepository({ "note.txt": "unchanged\n" });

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
      const completed = add(
        store,
        repo,
        "cruise-readonly",
        1,
        { commits: 1, commit },
        "succeeded",
        true,
        workspace(repo),
      );
      const active = add(store, repo, "cruise-readonly", 2, {}, "running", false, workspace(repo));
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
      const gitState = () => ({
        head: git("rev-parse", "HEAD"),
        porcelain: git("status", "--porcelain"),
        note: readFileSync(join(repo, "note.txt"), "utf8"),
      });
      const beforeGit = gitState();

      const page = controller.cruiseHistory({ cruiseId: "cruise-readonly", page: 0 });
      expect(page.rounds.map((item) => item.runId)).toEqual([active.id, completed.id]);
      expect(page.rounds[0]).toMatchObject({ status: "running" });
      expect(page.rounds[0]).not.toHaveProperty("commit");
      expect(page.rounds[1]).toMatchObject({ status: "succeeded", commit });
      const running = controller.cruiseHistory({
        cruiseId: "cruise-readonly",
        page: 0,
        status: "running",
      });
      expect(running.rounds.map((item) => item.runId)).toEqual([active.id]);
      const both = controller.cruiseHistory({
        cruiseId: "cruise-readonly",
        page: 0,
        status: ["succeeded", "running"],
      });
      expect(both.rounds.map((item) => item.runId)).toEqual([active.id, completed.id]);
      expect(
        controller.cruiseHistory({
          cruiseId: "cruise-readonly",
          page: 0,
          status: ["failed", "blocked"],
        }).rounds,
      ).toEqual([]);
      expect(controller.cruiseHistory({ cruiseId: "cruise-other", page: 0 }).rounds).toEqual([]);

      expect(store.describe(active.id)).toEqual(beforeRun);
      expect(store.attempts(active.id)).toEqual(beforeAttempts);
      expect(store.workspaceBusy(repo)).toBe(beforeLease);
      expect(store.workspaceBusy(repo)).toBe(true);
      expect(store.cancelRequested(active.id)).toBe(true);
      expect(rawState(f.state)).toEqual(before);
      expect(gitState()).toEqual(beforeGit);
      expect(calls).toEqual([]);
      expect(createAdapters).not.toHaveBeenCalled();
      expect(probe).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
    } finally {
      await controller.close();
    }
  });
});

describe("DesktopController.cruiseHistory status filtering", () => {
  it("matches a single status and a status union including dead-owner running as blocked", async () => {
    const f = fixture();
    const calls: string[] = [];
    const store = new Store(f.state);
    const controller = new DesktopController(store, adapters(calls));
    try {
      const root = join(f.root, "project");
      const failed = add(store, root, "cruise-a", 1, {}, "failed");
      const succeeded = add(store, root, "cruise-a", 2, {}, "succeeded");
      const blocked = add(store, root, "cruise-a", 3, {}, "blocked");
      const cancelled = add(store, root, "cruise-a", 4, {}, "cancelled");
      const unverified = add(store, root, "cruise-a", 5, {}, "unverified");
      const dead = add(store, join(f.root, "dead"), "cruise-a", 6, {}, "running", false);
      const exited = spawnSync(process.execPath, ["-e", ""]);
      expect(exited.pid).toBeTypeOf("number");
      const raw = new DatabaseSync(join(f.state, "runs.sqlite"));
      try {
        raw.prepare("UPDATE runs SET owner = ? WHERE id = ?").run(exited.pid!, dead.id);
      } finally {
        raw.close();
      }
      const live = add(store, join(f.root, "live"), "cruise-a", 7, {}, "running", false);
      add(store, join(f.root, "other"), "cruise-b", 1, {}, "failed");
      const before = rawState(f.state);

      const singleFailed = controller.cruiseHistory({
        cruiseId: "cruise-a",
        page: 0,
        status: "failed",
      });
      expect(singleFailed.rounds.map((item) => item.runId)).toEqual([failed.id]);

      const singleBlocked = controller.cruiseHistory({
        cruiseId: "cruise-a",
        page: 0,
        status: "blocked",
      });
      expect(singleBlocked.rounds.map((item) => item.runId)).toEqual([dead.id, blocked.id]);
      expect(singleBlocked.rounds.every((item) => item.status === "blocked")).toBe(true);

      const running = controller.cruiseHistory({
        cruiseId: "cruise-a",
        page: 0,
        status: "running",
      });
      expect(running.rounds.map((item) => item.runId)).toEqual([live.id]);
      expect(running.rounds.map((item) => item.runId)).not.toContain(dead.id);

      const union = controller.cruiseHistory({
        cruiseId: "cruise-a",
        page: 0,
        status: ["blocked", "failed"],
      });
      expect(union.rounds.map((item) => item.runId)).toEqual([dead.id, blocked.id, failed.id]);
      const storedUnion = store.cruiseHistory("cruise-a", undefined, undefined, [
        "blocked",
        "failed",
      ]);
      expect(union.rounds).toEqual(storedUnion.map((item) => ({ ...item, outcome: "ended" })));
      expect(
        controller.cruiseHistory({
          cruiseId: "cruise-a",
          page: 0,
          status: ["failed", "blocked", "failed"],
        }).rounds,
      ).toEqual(union.rounds);
      expect(
        controller.cruiseHistory({
          cruiseId: "cruise-a",
          page: 0,
          status: ["blocked"],
        }).rounds,
      ).toEqual(singleBlocked.rounds);
      expect(union.rounds.map((item) => item.runId)).not.toContain(succeeded.id);
      expect(union.rounds.map((item) => item.runId)).not.toContain(cancelled.id);
      expect(union.rounds.map((item) => item.runId)).not.toContain(unverified.id);
      expect(union.rounds.map((item) => item.runId)).not.toContain(live.id);

      const all = controller.cruiseHistory({ cruiseId: "cruise-a", page: 0 });
      expect(all.rounds.map((item) => item.runId)).toEqual([
        live.id,
        dead.id,
        unverified.id,
        cancelled.id,
        blocked.id,
        succeeded.id,
        failed.id,
      ]);
      const storedAll = store.cruiseHistory("cruise-a", CRUISE_PAGE_SIZE + 1, 0);
      expect(all.rounds).toEqual(
        storedAll.map((item) => ({
          ...item,
          outcome:
            item.status === "running"
              ? "running"
              : item.status === "cancelled"
                ? "cancelled"
                : "ended",
        })),
      );
      expect(rawState(f.state)).toEqual(before);
      expect(calls).toEqual([]);
    } finally {
      await controller.close();
    }
  });

  it("filters sparse round matches before paging and handles exact full and empty pages", async () => {
    const f = fixture();
    const calls: string[] = [];
    const store = new Store(f.state);
    const controller = new DesktopController(store, adapters(calls));
    try {
      const root = join(f.root, "project");
      for (let index = 1; index <= 35; index++) {
        const status: Run["status"] =
          index % 4 === 0
            ? "failed"
            : index % 5 === 0
              ? "blocked"
              : index % 7 === 0
                ? "cancelled"
                : "succeeded";
        add(store, root, "cruise-sparse", index, {}, status);
        if (index % 6 === 0) add(store, root, "cruise-other-" + index, 1, {}, "failed");
      }
      const union: Run["status"][] = ["failed", "blocked"];
      const all = store.cruiseHistory("cruise-sparse", undefined, undefined, union);
      expect(all.length).toBeGreaterThan(CRUISE_PAGE_SIZE);
      expect(all.every((item) => item.status === "failed" || item.status === "blocked")).toBe(true);

      const first = controller.cruiseHistory({ cruiseId: "cruise-sparse", page: 0, status: union });
      expect(first).toMatchObject({ page: 0, size: CRUISE_PAGE_SIZE, hasNext: true });
      expect(first.rounds).toEqual(
        all.slice(0, CRUISE_PAGE_SIZE).map((item) => ({ ...item, outcome: "ended" })),
      );
      const second = controller.cruiseHistory({
        cruiseId: "cruise-sparse",
        page: 1,
        status: union,
      });
      expect(second).toMatchObject({ page: 1, size: CRUISE_PAGE_SIZE, hasNext: false });
      expect(second.rounds).toEqual(
        all.slice(CRUISE_PAGE_SIZE).map((item) => ({ ...item, outcome: "ended" })),
      );
      const seen = [...first.rounds, ...second.rounds];
      expect(seen.map((item) => item.runId)).toEqual(all.map((item) => item.runId));
      expect(new Set(seen.map((item) => item.runId)).size).toBe(all.length);
      expect(
        controller.cruiseHistory({ cruiseId: "cruise-sparse", page: 2, status: union }),
      ).toEqual({
        cruiseId: "cruise-sparse",
        page: 2,
        size: CRUISE_PAGE_SIZE,
        rounds: [],
        hasNext: false,
      });

      for (let index = 1; index <= CRUISE_PAGE_SIZE; index++)
        add(store, root, "cruise-exact", index, {}, index % 2 === 0 ? "failed" : "blocked");
      add(store, root, "cruise-exact", CRUISE_PAGE_SIZE + 1, {}, "succeeded");
      const exact = controller.cruiseHistory({ cruiseId: "cruise-exact", page: 0, status: union });
      expect(exact).toMatchObject({ page: 0, size: CRUISE_PAGE_SIZE, hasNext: false });
      expect(exact.rounds).toHaveLength(CRUISE_PAGE_SIZE);
      expect(exact.rounds.every((item) => item.status !== "succeeded")).toBe(true);
      expect(
        controller.cruiseHistory({ cruiseId: "cruise-exact", page: 1, status: union }),
      ).toEqual({
        cruiseId: "cruise-exact",
        page: 1,
        size: CRUISE_PAGE_SIZE,
        rounds: [],
        hasNext: false,
      });

      expect(
        controller.cruiseHistory({ cruiseId: "cruise-sparse", page: 0, status: "running" }),
      ).toEqual({
        cruiseId: "cruise-sparse",
        page: 0,
        size: CRUISE_PAGE_SIZE,
        rounds: [],
        hasNext: false,
      });
      expect(
        controller.cruiseHistory({ cruiseId: "cruise-exact", page: 0, status: ["cancelled"] }),
      ).toEqual({
        cruiseId: "cruise-exact",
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

  it("rejects invalid status filters before querying and deduplicates valid selections", async () => {
    const f = fixture();
    const calls: string[] = [];
    const store = new Store(f.state);
    const controller = new DesktopController(store, adapters(calls));
    const query = vi.spyOn(store, "cruiseRuns");
    try {
      const root = join(f.root, "project");
      const failed = add(store, root, "cruise-a", 1, {}, "failed");
      const blocked = add(store, root, "cruise-a", 2, {}, "blocked");
      add(store, root, "cruise-a", 3, {}, "succeeded");
      query.mockClear();
      const maxPage = Math.floor(Number.MAX_SAFE_INTEGER / CRUISE_PAGE_SIZE);
      const invalid: unknown[] = [
        { cruiseId: "cruise-a", page: 0, status: [] },
        { cruiseId: "cruise-a", page: 0, status: "unknown" },
        { cruiseId: "cruise-a", page: 0, status: "Running" },
        { cruiseId: "cruise-a", page: 0, status: "success" },
        { cruiseId: "cruise-a", page: 0, status: "" },
        { cruiseId: "cruise-a", page: 0, status: null },
        { cruiseId: "cruise-a", page: 0, status: 1 },
        { cruiseId: "cruise-a", page: 0, status: true },
        { cruiseId: "cruise-a", page: 0, status: {} },
        { cruiseId: "cruise-a", page: 0, status: { blocked: true } },
        { cruiseId: "cruise-a", page: 0, status: ["blocked", "unknown"] },
        { cruiseId: "cruise-a", page: 0, status: ["blocked", null] },
        { cruiseId: "cruise-a", page: 0, status: ["blocked", 1] },
        { cruiseId: "cruise-a", page: 0, status: [""] },
        { cruiseId: "cruise-a", page: 0, status: [["blocked"]] },
        { cruiseId: "cruise-a", page: 0, status: ["blocked", "blocked", "unknown"] },
        { cruiseId: "", page: 0, status: "failed" },
        { cruiseId: "   ", page: 0, status: ["failed", "blocked"] },
        { cruiseId: "cruise-a", page: -1, status: "failed" },
        { cruiseId: "cruise-a", page: 1.5, status: ["failed"] },
        { cruiseId: "cruise-a", page: maxPage + 1, status: ["failed", "blocked"] },
        { cruiseId: "cruise-a", page: 0, status: "failed", extra: true },
      ];
      for (const input of invalid) expect(() => controller.cruiseHistory(input)).toThrow();
      expect(query).not.toHaveBeenCalled();
      expect(calls).toEqual([]);

      query.mockClear();
      const all = controller.cruiseHistory({ cruiseId: "cruise-a", page: 0 });
      expect(all.rounds).toHaveLength(3);

      const single = controller.cruiseHistory({
        cruiseId: "cruise-a",
        page: 0,
        status: "failed",
      });
      expect(single.rounds.map((item) => item.runId)).toEqual([failed.id]);

      const union = controller.cruiseHistory({
        cruiseId: "cruise-a",
        page: 0,
        status: ["blocked", "failed", "blocked"],
      });
      expect(union.rounds.map((item) => item.runId)).toEqual([blocked.id, failed.id]);
      expect(query.mock.lastCall?.[2]).toEqual(["blocked", "failed"]);

      const reversed = controller.cruiseHistory({
        cruiseId: "cruise-a",
        page: 0,
        status: ["failed", "blocked", "failed"],
      });
      expect(reversed.rounds).toEqual(union.rounds);

      const singleArray = controller.cruiseHistory({
        cruiseId: "cruise-a",
        page: 1,
        status: ["failed", "failed"],
      });
      expect(singleArray.rounds).toEqual([]);
      expect(query.mock.lastCall).toEqual([
        CRUISE_PAGE_SIZE + 1,
        CRUISE_PAGE_SIZE,
        ["failed"],
        { cruiseId: "cruise-a" },
      ]);
    } finally {
      await controller.close();
    }
  });
});

describe("desktop cruise history view state", () => {
  it("switches cruises from page zero, preserves list paging and filters on return, and ignores late responses", () => {
    let state = openCruiseDialog();
    expect(state.list).toEqual(openCruiseList());
    state = {
      ...state,
      list: showCruisePage(filterCruises(state.list, ["failed", "blocked", "failed"]), 2, true),
    };
    const savedList = state.list;
    expect(savedList).toEqual({
      page: 2,
      hasNext: true,
      statuses: ["failed", "blocked"],
    });
    expect(clearCruiseFilter(savedList).statuses).toEqual([]);

    state = openCruiseHistory(state, "cruise-a");
    expect(state.list).toEqual(savedList);
    expect(currentHistory(state)).toMatchObject({
      cruiseId: "cruise-a",
      page: 0,
      hasNext: false,
      rounds: [],
      loading: true,
      error: undefined,
    });
    const aFirst = currentHistory(state).requestId;
    state = requestCruiseHistoryPage(state, 1);
    const aSecond = currentHistory(state).requestId;
    expect(currentHistory(state).page).toBe(1);
    expect(aSecond).not.toBe(aFirst);

    state = openCruiseHistory(state, "cruise-b");
    expect(state.list).toEqual(savedList);
    expect(currentHistory(state)).toMatchObject({
      cruiseId: "cruise-b",
      page: 0,
      hasNext: false,
      rounds: [],
      loading: true,
    });
    const switched = state;
    expect(completeCruiseHistory(switched, aFirst, 0, [round("late-a")], true)).toBe(switched);
    expect(completeCruiseHistory(switched, aSecond, 1, [round("late-a2")], true)).toBe(switched);
    expect(failCruiseHistory(switched, aSecond, 1, "late failure")).toBe(switched);

    const bRequest = currentHistory(state).requestId;
    state = completeCruiseHistory(
      state,
      bRequest,
      0,
      [round("b-1", { cruiseId: "cruise-b" })],
      true,
    );
    expect(currentHistory(state)).toMatchObject({
      cruiseId: "cruise-b",
      page: 0,
      hasNext: true,
      loading: false,
      error: undefined,
    });
    expect(cruisePageTarget(currentHistory(state), "previous")).toBeUndefined();
    expect(cruisePageTarget(currentHistory(state), "next")).toBe(1);

    state = closeCruiseHistory(state);
    expect(state.history).toBeUndefined();
    expect(state.list).toEqual(savedList);
    const returned = state;
    expect(completeCruiseHistory(returned, bRequest, 0, [round("late-b")], false)).toBe(returned);
    expect(failCruiseHistory(returned, bRequest, 0, "late failure")).toBe(returned);

    state = openCruiseHistory(state, "cruise-c");
    expect(currentHistory(state)).toMatchObject({
      cruiseId: "cruise-c",
      page: 0,
      hasNext: false,
      loading: true,
      error: undefined,
    });
    expect(currentHistory(state).requestId).not.toBe(bRequest);
    expect(completeCruiseHistory(state, bRequest, 0, [round("stale-b")], true)).toBe(state);

    const reset = openCruiseDialog(state);
    expect(reset.list).toEqual(openCruiseList());
    expect(reset.history).toBeUndefined();
    expect(
      completeCruiseHistory(reset, currentHistory(state).requestId, 0, [round("stale-c")], true),
    ).toBe(reset);
  });

  it("pages without stale overwrites and allows returning or retrying after a history failure", () => {
    let state = openCruiseHistory(openCruiseDialog(), "cruise-a");
    const firstRequest = currentHistory(state).requestId;
    state = completeCruiseHistory(
      state,
      firstRequest,
      0,
      [round("r3", { round: 3 }), round("r2", { round: 2 })],
      true,
    );
    expect(currentHistory(state)).toMatchObject({ page: 0, hasNext: true, loading: false });
    expect(cruisePageTarget(currentHistory(state), "next")).toBe(1);

    state = requestCruiseHistoryPage(state, 1);
    const secondRequest = currentHistory(state).requestId;
    expect(currentHistory(state)).toMatchObject({
      page: 1,
      hasNext: false,
      loading: true,
      rounds: [],
      error: undefined,
    });
    const secondPage = state;
    expect(completeCruiseHistory(secondPage, firstRequest, 0, [round("late-page0")], true)).toBe(
      secondPage,
    );
    expect(failCruiseHistory(secondPage, firstRequest, 0, "old failure")).toBe(secondPage);
    state = completeCruiseHistory(state, secondRequest, 1, [round("r1", { round: 1 })], false);
    expect(currentHistory(state)).toMatchObject({
      page: 1,
      hasNext: false,
      loading: false,
      error: undefined,
    });
    expect(cruisePageTarget(currentHistory(state), "previous")).toBe(0);
    expect(cruisePageTarget(currentHistory(state), "next")).toBeUndefined();

    state = requestCruiseHistoryPage(state, 0);
    const thirdRequest = currentHistory(state).requestId;
    state = failCruiseHistory(state, thirdRequest, 0, "查询历史失败");
    expect(currentHistory(state)).toMatchObject({
      page: 0,
      hasNext: false,
      loading: false,
      rounds: [],
      error: "查询历史失败",
    });
    expect(closeCruiseHistory(state).history).toBeUndefined();

    state = requestCruiseHistoryPage(state, currentHistory(state).page);
    const retryRequest = currentHistory(state).requestId;
    expect(retryRequest).not.toBe(thirdRequest);
    expect(currentHistory(state)).toMatchObject({
      page: 0,
      loading: true,
      rounds: [],
      error: undefined,
    });
    expect(failCruiseHistory(state, thirdRequest, 0, "stale failure")).toBe(state);
    state = completeCruiseHistory(
      state,
      retryRequest,
      0,
      [round("r3", { round: 3 }), round("r2", { round: 2 })],
      true,
    );
    expect(currentHistory(state)).toMatchObject({
      page: 0,
      hasNext: true,
      loading: false,
      rounds: [expect.objectContaining({ runId: "r3" }), expect.objectContaining({ runId: "r2" })],
      error: undefined,
    });
  });

  it("rejects history entry from stale rows while the filtered list is still loading", () => {
    let state = openCruiseDialog();
    state = {
      ...state,
      list: showCruisePage(filterCruises(state.list, ["failed"]), 1, true),
    };
    // Changing the filter immediately replaces the list state and starts a
    // request, while the previous filter's rows remain in the DOM until it ends.
    state = { ...state, list: filterCruises(state.list, ["blocked", "failed"]) };
    const loading = state;
    expect(canOpenCruiseHistory(loading, true)).toBe(false);
    expect(openCruiseHistoryFromList(loading, "cruise-old-row", true)).toBe(loading);
    expect(loading.history).toBeUndefined();
    expect(loading.list).toEqual({ page: 0, hasNext: false, statuses: ["failed", "blocked"] });

    // The pending list request still completes for the new filter and page.
    state = { ...loading, list: showCruisePage(loading.list, 0, true) };
    expect(canOpenCruiseHistory(state, false)).toBe(true);
    const opened = openCruiseHistoryFromList(state, "cruise-old-row", false);
    expect(opened.history).toMatchObject({
      cruiseId: "cruise-old-row",
      page: 0,
      hasNext: false,
      loading: true,
    });
    expect(opened.list).toEqual(state.list);
    expect(state.list).toEqual({
      page: 0,
      hasNext: true,
      statuses: ["failed", "blocked"],
    });
    const returned = closeCruiseHistory(opened);
    expect(returned.history).toBeUndefined();
    expect(returned.list).toEqual(state.list);
  });

  it("keeps history filters independent from list paging and resets them per cruise or reopen", () => {
    let state = openCruiseDialog();
    state = {
      ...state,
      list: showCruisePage(filterCruises(state.list, ["failed", "blocked"]), 2, true),
    };
    const savedList = state.list;
    state = openCruiseHistory(state, "cruise-a");
    expect(state.list).toEqual(savedList);
    expect(currentHistory(state).statuses).toEqual([]);
    expect(cruiseHistoryRequest(currentHistory(state))).toEqual({ cruiseId: "cruise-a", page: 0 });
    const initialRequest = currentHistory(state).requestId;
    state = completeCruiseHistory(state, initialRequest, 0, [round("a2"), round("a1")], true);

    state = filterCruiseHistory(state, ["blocked", "failed", "blocked"]);
    expect(currentHistory(state)).toMatchObject({
      statuses: ["failed", "blocked"],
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
    expect(state.list).toEqual(savedList);
    const filteredRequest = currentHistory(state).requestId;
    expect(filteredRequest).not.toBe(initialRequest);
    state = completeCruiseHistory(
      state,
      filteredRequest,
      0,
      [round("a2", { status: "failed" })],
      true,
    );
    expect(currentHistory(state)).toMatchObject({ statuses: ["failed", "blocked"], page: 0 });

    state = requestCruiseHistoryPage(state, 1);
    expect(currentHistory(state)).toMatchObject({ statuses: ["failed", "blocked"], page: 1 });
    expect(cruiseHistoryRequest(currentHistory(state))).toEqual({
      cruiseId: "cruise-a",
      page: 1,
      status: ["failed", "blocked"],
    });
    const pageRequest = currentHistory(state).requestId;
    state = failCruiseHistory(state, pageRequest, 1, "查询失败");
    expect(currentHistory(state)).toMatchObject({
      statuses: ["failed", "blocked"],
      page: 1,
      loading: false,
      error: "查询失败",
    });
    state = requestCruiseHistoryPage(state, currentHistory(state).page);
    expect(currentHistory(state)).toMatchObject({
      statuses: ["failed", "blocked"],
      page: 1,
      loading: true,
      error: undefined,
    });
    expect(cruiseHistoryRequest(currentHistory(state))).toEqual({
      cruiseId: "cruise-a",
      page: 1,
      status: ["failed", "blocked"],
    });
    expect(currentHistory(state).requestId).not.toBe(pageRequest);

    state = openCruiseHistory(state, "cruise-b");
    expect(state.list).toEqual(savedList);
    expect(currentHistory(state)).toMatchObject({
      cruiseId: "cruise-b",
      statuses: [],
      page: 0,
      loading: true,
    });
    expect(cruiseHistoryRequest(currentHistory(state))).toEqual({ cruiseId: "cruise-b", page: 0 });
    state = filterCruiseHistory(state, ["cancelled"]);
    expect(cruiseHistoryRequest(currentHistory(state))).toEqual({
      cruiseId: "cruise-b",
      page: 0,
      status: ["cancelled"],
    });
    const filteredB = currentHistory(state).requestId;
    state = clearCruiseHistoryFilter(state);
    expect(currentHistory(state)).toMatchObject({
      statuses: [],
      page: 0,
      loading: true,
      rounds: [],
      error: undefined,
    });
    expect(currentHistory(state).requestId).not.toBe(filteredB);
    expect(cruiseHistoryRequest(currentHistory(state))).toEqual({ cruiseId: "cruise-b", page: 0 });

    const withoutHistory: CruiseDialogState = { list: savedList, requestId: state.requestId };
    expect(filterCruiseHistory(withoutHistory, ["failed"])).toBe(withoutHistory);
    expect(clearCruiseHistoryFilter(withoutHistory)).toBe(withoutHistory);

    state = closeCruiseHistory(state);
    expect(state.history).toBeUndefined();
    expect(state.list).toEqual(savedList);
    state = openCruiseHistoryFromList(state, "cruise-b", false);
    expect(currentHistory(state).statuses).toEqual([]);
    expect(cruiseHistoryRequest(currentHistory(state))).toEqual({ cruiseId: "cruise-b", page: 0 });
    const reopened = openCruiseHistory(openCruiseDialog(state), "cruise-a");
    expect(currentHistory(reopened).statuses).toEqual([]);
  });

  it("isolates late success and failure responses across history filter switches", () => {
    let state = openCruiseHistory(openCruiseDialog(), "cruise-a");
    const initialRequest = currentHistory(state).requestId;
    state = completeCruiseHistory(state, initialRequest, 0, [round("r3")], true);
    state = filterCruiseHistory(state, ["failed"]);
    const failedRequest = currentHistory(state).requestId;
    state = filterCruiseHistory(state, ["blocked", "failed"]);
    expect(currentHistory(state).statuses).toEqual(["failed", "blocked"]);
    const unionRequest = currentHistory(state).requestId;
    expect(unionRequest).not.toBe(failedRequest);
    expect(unionRequest).not.toBe(initialRequest);
    const switching = state;
    expect(completeCruiseHistory(switching, failedRequest, 0, [round("late-failed")], true)).toBe(
      switching,
    );
    expect(failCruiseHistory(switching, failedRequest, 0, "late failure")).toBe(switching);
    expect(completeCruiseHistory(switching, initialRequest, 0, [round("late-all")], true)).toBe(
      switching,
    );
    expect(failCruiseHistory(switching, initialRequest, 0, "old failure")).toBe(switching);

    state = completeCruiseHistory(
      state,
      unionRequest,
      0,
      [round("r2", { status: "blocked" })],
      true,
    );
    expect(currentHistory(state)).toMatchObject({
      statuses: ["failed", "blocked"],
      page: 0,
      rounds: [expect.objectContaining({ runId: "r2" })],
      loading: false,
    });
    state = requestCruiseHistoryPage(state, 1);
    const nextPageRequest = currentHistory(state).requestId;
    state = filterCruiseHistory(state, ["cancelled"]);
    expect(currentHistory(state)).toMatchObject({
      statuses: ["cancelled"],
      page: 0,
      loading: true,
      rounds: [],
    });
    expect(cruiseHistoryRequest(currentHistory(state))).toEqual({
      cruiseId: "cruise-a",
      page: 0,
      status: ["cancelled"],
    });
    const cancelled = state;
    expect(completeCruiseHistory(cancelled, nextPageRequest, 1, [round("late-page")], false)).toBe(
      cancelled,
    );
    expect(failCruiseHistory(cancelled, nextPageRequest, 1, "late page failure")).toBe(cancelled);
    expect(completeCruiseHistory(cancelled, unionRequest, 0, [round("late-union")], false)).toBe(
      cancelled,
    );

    const cancelledRequest = currentHistory(state).requestId;
    state = failCruiseHistory(state, cancelledRequest, 0, "失败");
    expect(currentHistory(state)).toMatchObject({
      statuses: ["cancelled"],
      page: 0,
      loading: false,
      error: "失败",
    });
    expect(failCruiseHistory(state, failedRequest, 0, "late failure")).toBe(state);
    expect(completeCruiseHistory(state, unionRequest, 0, [round("late-union")], true)).toBe(state);
  });

  it("gives clear empty messages and renders missing fields as '-'", () => {
    const firstPage: CruiseHistoryState = {
      cruiseId: "cruise-unknown",
      page: 0,
      hasNext: false,
      statuses: [],
      onlyWithCommit: false,
      rounds: [],
      loading: false,
      error: undefined,
      requestId: 1,
    };
    expect(cruiseHistoryEmptyText(firstPage)).not.toContain("cruise-unknown");
    expect(cruiseHistoryEmptyText(firstPage)).toContain("没有轮次记录");
    const outOfRange = { ...firstPage, page: 3 };
    expect(cruiseHistoryEmptyText(outOfRange)).toContain("此页没有历史记录");
    expect(cruiseHistoryEmptyText(outOfRange)).toContain("返回上一页");
    const filtered: CruiseHistoryState = {
      ...firstPage,
      cruiseId: "cruise-a",
      statuses: ["failed", "blocked"],
    };
    const filteredText = cruiseHistoryEmptyText(filtered);
    expect(filteredText).not.toContain("cruise-a");
    expect(filteredText).toContain("执行失败");
    expect(filteredText).toContain("已阻塞");
    expect(filteredText).toContain("调整筛选条件");
    const filteredOutOfRange = cruiseHistoryEmptyText({ ...filtered, page: 2 });
    expect(filteredOutOfRange).toContain("执行失败");
    expect(filteredOutOfRange).toContain("已阻塞");
    expect(filteredOutOfRange).toContain("返回上一页");

    expect(historyValue(undefined)).toBe("-");
    expect(historyValue("")).toBe("-");
    expect(historyValue("   ")).toBe("-");
    expect(historyValue(0)).toBe("0");
    expect(historyValue(2)).toBe("2");
    expect(historyValue("refs/heads/topic")).toBe("refs/heads/topic");
    expect(historyValue(commit)).toBe(commit);
  });
});

describe("desktop cruise history handoff rows", () => {
  it("omits an identical checkout only in collapsed rows, keeping stop and uncommitted warnings", () => {
    stubHistoryDocument();
    const first: DesktopCruiseRound = {
      runId: "one",
      cruiseId: "repeat",
      cwd: "/project",
      branch: "main",
      round: 1,
      objective: "Check the filter. Watch for regressions.",
      status: "blocked",
      outcome: "stop-unconfirmed",
      uncommitted: true,
    };
    const second = { ...first, runId: "two", round: 2 };
    const same = historyEntries([first, second])[0] as unknown as FakeNode;
    expect(byClass(same, "cruise-byline")?.textContent).toBe("第 1 轮");
    expect(byClass(same, "cruise-record-project")?.textContent).toBe("Check the filter");
    expect(byClass(same, "cruise-uncommitted")?.textContent).toBe("曾有未提交改动");
    expect(byClass(same, "cruise-result")?.textContent).toBe("停止未确认");
    expect(same.children[0]?.title).toContain("/project");
    expect(textOf(same)).toContain("/project");
    const different = historyEntries([
      first,
      { ...second, branch: "other" },
    ])[0] as unknown as FakeNode;
    expect(byClass(different, "cruise-byline")?.textContent).toContain("project · main");
  });
  it("distinguishes committed, empty-plan and no-change endings from persisted records", async () => {
    const f = fixture();
    const store = new Store(f.state);
    const controller = new DesktopController(store, adapters([]));
    try {
      const root = join(f.root, "project");
      const delivered = add(store, root, "cruise-ending", 1, { commit });
      const emptyPlan = add(store, root, "cruise-ending", 2, { noWork: true });
      const noChange = add(
        store,
        root,
        "cruise-ending",
        3,
        { noWork: true },
        "succeeded",
        true,
        workspace(root),
        (run) => {
          run.subtasks = [
            {
              id: "1",
              objective: "Already met",
              dependencies: [],
              acceptanceCriteria: [],
              status: "succeeded",
              implemented: run.initial.fingerprint,
            },
          ];
        },
      );
      const page = controller.cruiseHistory({ cruiseId: "cruise-ending", page: 0 });
      expect(page.rounds.map((item) => [item.runId, item.outcome])).toEqual([
        [noChange.id, "no-change"],
        [emptyPlan.id, "no-task"],
        [delivered.id, "committed"],
      ]);
      for (const item of page.rounds) expect(item).not.toHaveProperty("uncommitted");

      const deliveredRow = renderRow(page.rounds[2]!);
      expect(byClass(deliveredRow, "cruise-result")?.textContent).toBe("已提交");
      const deliveredSummary = textOf(summaryOf(deliveredRow));
      const deliveredBrief = briefOf(deliveredRow);
      expect(deliveredBrief).toContain("完成本地提交");
      expect(deliveredSummary).not.toContain(deliveredBrief);
      expect(deliveredSummary).not.toContain("已完成");
      expect(deliveredBrief).not.toContain(commit.slice(0, 12));
      expect(deliveredBrief).not.toContain("展开");
      expect(deliveredSummary).not.toContain(commit.slice(0, 12));
      expect(deliveredSummary).not.toContain(root);
      expect(textOf(detailFieldsOf(deliveredRow))).toContain(commit);
      expect(textOf(deliveredRow)).toContain(commit);
      expectSafeStep(textOf(deliveredRow));

      const emptyRow = renderRow(page.rounds[1]!);
      expect(byClass(emptyRow, "cruise-result")?.textContent).toBe("没有下一项");
      const emptyBrief = briefOf(emptyRow);
      expect(emptyBrief).toContain("本轮没有选出可继续的任务");
      expect(emptyBrief).toContain("正常收尾");
      expect(emptyBrief).not.toContain("规划");
      expect(emptyBrief).not.toContain("展开");
      expect(textOf(emptyRow)).not.toContain("暂无提交");
      expectSafeStep(textOf(emptyRow));

      const noChangeRow = renderRow(page.rounds[0]!);
      expect(byClass(noChangeRow, "cruise-result")?.textContent).toBe("无需改动");
      expect(briefOf(noChangeRow)).toContain("无需改动");
      expect(briefOf(noChangeRow)).toContain("正常收尾");
      expect(briefOf(noChangeRow)).not.toContain("没有下一项");
      expect(briefOf(noChangeRow)).not.toContain("展开");
      expectSafeStep(textOf(noChangeRow));
    } finally {
      await controller.close();
    }
  });

  it("shows concise workspace folder clues across platforms while keeping full details on hover and expand", () => {
    const paths = [
      "/Users/dev/work/ekiden",
      "/home/dev/work/ekiden",
      "C:\\Users\\dev\\work\\ekiden",
      "D:/workspace/ekiden",
      "\\\\server\\share\\ekiden",
      "/home/dev/work/ekiden/",
    ];
    for (const [index, cwd] of paths.entries()) {
      const runId = "run-platform-" + index;
      const row = renderRow({
        cruiseId: "cruise-paths",
        runId,
        status: "succeeded",
        round: 1,
        cwd,
        branch: "refs/heads/feature/ekiden",
        objective: "补齐巡航记录",
        commit,
        outcome: "committed",
      });
      expect(row.tagName).toBe("details");
      const summary = summaryOf(row);
      expect(summary.tagName).toBe("summary");
      expect(summary.dataset.state).toBe("succeeded");
      expect(summary.dataset.outcome).toBe("committed");
      expect(byClass(row, "cruise-result")?.textContent).toBe("已提交");
      expect(byClass(row, "cruise-byline")?.textContent).toBe("第 1 轮 · ekiden · feature/ekiden");
      expect(textOf(summary)).not.toContain(cwd);
      expect(summary.title).toContain(cwd);
      expect(byClass(row, "cruise-record-name")?.title).toContain(cwd);
      const detail = textOf(detailFieldsOf(row));
      expect(detail).toContain(cwd);
      expect(detail).toContain("refs/heads/feature/ekiden");
      expect(detail).toContain(commit);
      expect(detail).toContain(runId);
    }
  });

  it("distinguishes same-named directories in collapsed rows and falls back for unknown workspaces", () => {
    const left = "/Users/dev/one/app";
    const right = "C:\\work\\two\\app";
    const row = (extra: Partial<DesktopCruiseRound>): DesktopCruiseRound => ({
      cruiseId: "cruise-same-name",
      runId: "run",
      status: "succeeded",
      round: 2,
      cwd: left,
      objective: "先核对记录",
      outcome: "no-task",
      ...extra,
    });
    const rows = renderRows([
      row({ runId: "run-left", branch: "refs/heads/main" }),
      row({
        runId: "run-right",
        status: "blocked",
        round: 3,
        cwd: right,
        branch: "refs/heads/main",
        objective: "补齐回归",
        outcome: "review-blocked",
        uncommitted: true,
      }),
    ]);
    const firstRow = rows[0]!;
    const secondRow = rows[1]!;
    const firstPlace = byClass(firstRow, "cruise-record-name");
    const secondPlace = byClass(secondRow, "cruise-record-name");
    expect(byClass(firstRow, "cruise-byline")?.textContent).toBe("第 2 轮 · one/app · main");
    expect(byClass(secondRow, "cruise-byline")?.textContent).toBe("第 3 轮 · two/app · main");
    expect(textOf(summaryOf(firstRow))).not.toContain(left);
    expect(textOf(summaryOf(secondRow))).not.toContain(right);
    expect(firstPlace?.title).toContain(left);
    expect(firstPlace?.title).not.toContain(right);
    expect(secondPlace?.title).toContain(right);
    expect(secondPlace?.title).not.toContain(left);
    expect(firstPlace?.title).not.toBe(secondPlace?.title);
    expect(textOf(detailFieldsOf(firstRow))).toContain(left);
    expect(textOf(detailFieldsOf(secondRow))).toContain(right);
    expect(briefOf(secondRow)).toContain("审查");
    expect(briefOf(secondRow)).toContain("曾有未提交改动");

    const withoutBranch = renderRows([
      row({ runId: "run-left-no-branch" }),
      row({
        runId: "run-right-no-branch",
        status: "blocked",
        round: 3,
        cwd: right,
        objective: "补齐回归",
        outcome: "review-blocked",
        uncommitted: true,
      }),
    ]);
    expect(byClass(withoutBranch[0]!, "cruise-byline")?.textContent).toBe("第 2 轮 · one/app");
    expect(byClass(withoutBranch[1]!, "cruise-byline")?.textContent).toBe("第 3 轮 · two/app");

    const distinct = renderRows([
      row({ runId: "run-left-only", branch: "refs/heads/main" }),
      row({
        runId: "run-other",
        cwd: "/Users/dev/two/other",
        branch: "refs/heads/main",
      }),
    ]);
    expect(byClass(distinct[0]!, "cruise-byline")?.textContent).toBe("第 2 轮 · app · main");
    expect(byClass(distinct[1]!, "cruise-byline")?.textContent).toBe("第 2 轮 · other · main");

    const deeper = renderRows([
      row({
        runId: "run-deep-left",
        cwd: "/Users/dev/alpha/one/app",
        branch: "refs/heads/main",
      }),
      row({
        runId: "run-deep-right",
        cwd: "/Users/dev/beta/one/app",
        branch: "refs/heads/main",
      }),
    ]);
    expect(byClass(deeper[0]!, "cruise-byline")?.textContent).toBe(
      "第 2 轮 · alpha/one/app · main",
    );
    expect(byClass(deeper[1]!, "cruise-byline")?.textContent).toBe("第 2 轮 · beta/one/app · main");

    for (const cwd of ["", "   "]) {
      const unknown = renderRow({
        cruiseId: "cruise-unknown-path",
        runId: "run-unknown-path",
        status: "succeeded",
        cwd,
      });
      expect(byClass(unknown, "cruise-record-project")?.textContent).toBe("巡航记录");
      expect(byClass(unknown, "cruise-byline")?.textContent).toBe("工作区未记录");
      expect(byClass(unknown, "cruise-record-name")?.title).toContain("工作区未记录");
      expect(textOf(detailFieldsOf(unknown))).toContain("-");
    }
  });

  it("keeps repeated rounds in one workspace concise and distinguishes drive-only Windows paths", () => {
    const row = (extra: Partial<DesktopCruiseRound>): DesktopCruiseRound => ({
      cruiseId: "cruise-repeated",
      runId: "run",
      status: "succeeded",
      round: 1,
      cwd: "/tmp/night-7f3a/random-parent/ekiden",
      objective: "核对记录",
      outcome: "committed",
      ...extra,
    });
    const repeatedPath = "/tmp/night-7f3a/random-parent/ekiden";
    const repeated = renderRows([
      row({ runId: "repeat-1", round: 1 }),
      row({ runId: "repeat-2", round: 2, cwd: repeatedPath + "/" }),
    ]);
    for (const [index, item] of repeated.entries()) {
      expect(byClass(item, "cruise-byline")?.textContent).toBe(`第 ${index + 1} 轮 · ekiden`);
      expect(textOf(summaryOf(item))).not.toContain("random-parent");
      expect(byClass(item, "cruise-record-name")?.title).toContain(repeatedPath);
      expect(textOf(detailFieldsOf(item))).toContain(repeatedPath);
    }

    const driveLeft = "C:\\very\\long\\shared\\project";
    const driveRight = "D:\\very\\long\\shared\\project";
    const drives = renderRows([
      row({ runId: "drive-c", round: 3, cwd: driveLeft, branch: "refs/heads/main" }),
      row({ runId: "drive-d", round: 4, cwd: driveRight, branch: "refs/heads/main" }),
    ]);
    expect(byClass(drives[0]!, "cruise-byline")?.textContent).toBe("第 3 轮 · C:/…/project · main");
    expect(byClass(drives[1]!, "cruise-byline")?.textContent).toBe("第 4 轮 · D:/…/project · main");
    for (const [index, cwd] of [driveLeft, driveRight].entries()) {
      expect(textOf(summaryOf(drives[index]!))).not.toContain(cwd);
      expect(byClass(drives[index]!, "cruise-record-name")?.title).toContain(cwd);
      expect(textOf(detailFieldsOf(drives[index]!))).toContain(cwd);
    }

    const fallback = renderRows([
      row({ runId: "deep-a", cwd: "/Users/dev/alpha/shared/one/app" }),
      row({ runId: "deep-b", cwd: "/Users/dev/beta/shared/one/app" }),
      row({ runId: "deep-a-again", cwd: "/Users/dev/alpha/shared/one/app" }),
    ]);
    expect(byClass(fallback[0]!, "cruise-byline")?.textContent).toBe("第 1 轮 · Users/…/app #1");
    expect(byClass(fallback[1]!, "cruise-byline")?.textContent).toBe("第 1 轮 · Users/…/app #2");
    expect(byClass(fallback[2]!, "cruise-byline")?.textContent).toBe("第 1 轮 · Users/…/app #1");
  });

  it("separates review blocks from verification failures and never forwards raw details", async () => {
    const f = fixture();
    const store = new Store(f.state);
    const controller = new DesktopController(store, adapters([]));
    try {
      const root = join(f.root, "project");
      const review = add(
        store,
        root,
        "cruise-outcomes",
        1,
        {},
        "blocked",
        true,
        workspace(root),
        (run) => {
          run.review = "BLOCK\nraw-review-secret";
          run.message = "raw-error-secret";
          run.checkpoint = {
            ...run.checkpoint,
            fingerprint: "review-change",
            changes: [" M note.txt"],
          };
        },
      );
      const verify = add(
        store,
        root,
        "cruise-outcomes",
        2,
        {},
        "failed",
        true,
        workspace(root),
        (run) => {
          run.verification = "failed";
          run.tests = "raw-test-secret";
          run.message = "raw-error-secret";
          run.checkpoint = {
            ...run.checkpoint,
            fingerprint: "verify-change",
            changes: ["?? note.txt"],
          };
        },
      );
      const ambiguous = add(store, root, "cruise-outcomes", 3, {}, "failed");
      const page = controller.cruiseHistory({ cruiseId: "cruise-outcomes", page: 0 });
      expect(page.rounds.map((item) => [item.runId, item.outcome])).toEqual([
        [ambiguous.id, "ended"],
        [verify.id, "verification-failed"],
        [review.id, "review-blocked"],
      ]);
      expect(page.rounds[0]).not.toHaveProperty("uncommitted");
      expect(page.rounds[1]).toMatchObject({ uncommitted: true });
      expect(page.rounds[2]).toMatchObject({ uncommitted: true });

      const serialized = JSON.stringify(page.rounds);
      for (const secret of ["raw-review-secret", "raw-test-secret", "raw-error-secret"])
        expect(serialized).not.toContain(secret);
      expect(serialized).not.toContain("BLOCK");
      expect(store.cruiseHistory("cruise-outcomes")[0]).not.toHaveProperty("outcome");

      const failedOnly = controller.cruiseHistory({
        cruiseId: "cruise-outcomes",
        page: 0,
        status: "failed",
      });
      expect(failedOnly.rounds.map((item) => [item.runId, item.outcome])).toEqual([
        [ambiguous.id, "ended"],
        [verify.id, "verification-failed"],
      ]);

      const verifyRow = renderRow(page.rounds[1]!);
      expect(byClass(verifyRow, "cruise-result")?.textContent).toBe("验证失败");
      const verifyBrief = briefOf(verifyRow);
      expect(verifyBrief).toContain("验证未通过");
      expect(verifyBrief).toContain("曾有未提交改动");
      expect(verifyBrief).toContain("仍需核对");
      expect(verifyBrief).not.toContain("审查");
      expect(textOf(verifyRow)).not.toContain("raw-test-secret");
      expectSafeStep(textOf(verifyRow));

      const reviewRow = renderRow(page.rounds[2]!);
      expect(byClass(reviewRow, "cruise-result")?.textContent).toBe("审查未通过");
      const reviewBrief = briefOf(reviewRow);
      expect(reviewBrief).toContain("审查");
      expect(reviewBrief).toContain("修复");
      expect(reviewBrief).toContain("曾有未提交改动");
      expect(reviewBrief).toContain("仍需核对");
      expect(reviewBrief).not.toContain("验证未通过");
      expect(textOf(reviewRow)).not.toContain("raw-review-secret");
      expectSafeStep(textOf(reviewRow));

      const ambiguousRow = renderRow(page.rounds[0]!);
      expect(byClass(ambiguousRow, "cruise-result")?.textContent).toBe("暂无提交");
      expect(briefOf(ambiguousRow)).toContain("记录不足以确认");
      expect(briefOf(ambiguousRow)).not.toContain("验证未通过");
      expect(briefOf(ambiguousRow)).not.toContain("审查未通过");
    } finally {
      await controller.close();
    }
  });

  it("labels adjacent rounds with concise workspace clues and keeps full paths in details without claiming disk state or isolation", async () => {
    const f = fixture();
    const store = new Store(f.state);
    const controller = new DesktopController(store, adapters([]));
    try {
      const projectRoot = join(f.root, "project");
      const isolatedRoot = join(f.root, "state", "worktrees", "round-2");
      const isolatedWorkspace: Workspace = {
        ...workspace(isolatedRoot),
        worktree: {
          project: projectRoot,
          root: isolatedRoot,
          branch: "codex/cruise-places",
          base: workspace(projectRoot).head,
        },
      };
      const first = add(
        store,
        projectRoot,
        "cruise-places",
        1,
        {},
        "blocked",
        true,
        workspace(projectRoot),
        (run) => {
          run.review = "BLOCK\nFix it";
          run.checkpoint = { ...run.checkpoint, fingerprint: "first-change" };
        },
      );
      const second = add(
        store,
        isolatedRoot,
        "cruise-places",
        2,
        { commit, branch: "refs/heads/codex/cruise-places" },
        "succeeded",
        true,
        isolatedWorkspace,
      );
      const page = controller.cruiseHistory({ cruiseId: "cruise-places", page: 0 });
      expect(page.rounds.map((item) => [item.runId, item.outcome, item.cwd])).toEqual([
        [second.id, "committed", isolatedRoot],
        [first.id, "review-blocked", projectRoot],
      ]);
      const firstRow = renderRow(page.rounds[1]!);
      const secondRow = renderRow(page.rounds[0]!);
      const firstText = textOf(firstRow);
      const secondText = textOf(secondRow);
      const firstSummary = textOf(summaryOf(firstRow));
      const secondSummary = textOf(summaryOf(secondRow));
      expect(byClass(firstRow, "cruise-byline")?.textContent).toContain("project");
      expect(byClass(secondRow, "cruise-byline")?.textContent).toContain("round-2");
      expect(firstSummary).not.toContain(projectRoot);
      expect(secondSummary).not.toContain(isolatedRoot);
      expect(byClass(firstRow, "cruise-record-name")?.title).toContain(projectRoot);
      expect(byClass(secondRow, "cruise-record-name")?.title).toContain(isolatedRoot);
      expect(textOf(detailFieldsOf(firstRow))).toContain(projectRoot);
      expect(textOf(detailFieldsOf(secondRow))).toContain(isolatedRoot);
      expect(firstText).not.toContain(isolatedRoot);
      expect(secondText).not.toContain(projectRoot);
      for (const text of [firstText, secondText]) {
        expect(text).not.toMatch(/隔离|独立工作树|当前磁盘|磁盘现状/);
        expectSafeStep(text);
      }
    } finally {
      await controller.close();
    }
  });

  it("marks an unconfirmed stop with a safe check step instead of suggesting a rerun", async () => {
    const f = fixture();
    const store = new Store(f.state);
    const controller = new DesktopController(store, adapters([]));
    try {
      const root = join(f.root, "project");
      const stop = add(
        store,
        root,
        "cruise-stop",
        1,
        {},
        "blocked",
        false,
        workspace(root),
        (run) => {
          run.checkpoint = {
            ...run.checkpoint,
            fingerprint: "stop-change",
            changes: [" M note.txt"],
          };
        },
      );
      store.begin(stop, "codex", "fixture");
      store.release(stop);
      const page = controller.cruiseHistory({ cruiseId: "cruise-stop", page: 0 });
      expect(page.rounds[0]).toMatchObject({
        runId: stop.id,
        status: "blocked",
        outcome: "stop-unconfirmed",
        uncommitted: true,
      });
      const row = renderRow(page.rounds[0]!);
      const text = textOf(row);
      expect(byClass(row, "cruise-result")?.textContent).toBe("停止未确认");
      const brief = briefOf(row);
      expect(brief).toContain("停止尚未确认");
      expect(brief).toContain("确认旧任务已停止");
      expect(brief).toContain("工作区");
      expect(brief).toContain("曾有未提交改动");
      expect(brief).toContain("仍需核对");
      expectSafeStep(text);
    } finally {
      await controller.close();
    }
  });

  it("falls back conservatively for legacy records and cancelled rounds", async () => {
    const f = fixture();
    const store = new Store(f.state);
    const controller = new DesktopController(store, adapters([]));
    try {
      const root = join(f.root, "project");
      const legacy = store.create(
        root,
        workspace(root),
        "Autopilot: legacy record",
        options(),
        undefined,
        undefined,
        { id: "cruise-legacy", round: 1 } as AutopilotRunSeed,
      );
      legacy.status = "succeeded";
      store.save(legacy);
      store.release(legacy);
      const legacyPage = controller.cruiseHistory({ cruiseId: "cruise-legacy", page: 0 });
      expect(legacyPage.rounds[0]).toMatchObject({ runId: legacy.id, outcome: "ended" });
      expect(legacyPage.rounds[0]).not.toHaveProperty("uncommitted");
      const legacyRow = renderRow(legacyPage.rounds[0]!);
      expect(byClass(legacyRow, "cruise-result")?.textContent).toBe("暂无提交");
      const legacyBrief = briefOf(legacyRow);
      expect(legacyBrief).toContain("记录不足以确认");
      expect(legacyBrief).not.toContain("没有下一项");
      expect(legacyBrief).not.toContain("验证未通过");
      expect(legacyBrief).not.toContain("审查未通过");
      expectSafeStep(textOf(legacyRow));

      const missingRow = renderRow({
        cruiseId: "cruise-old",
        runId: "old-run",
        status: "succeeded",
        round: 1,
        cwd: "",
      });
      expect(byClass(missingRow, "cruise-result")?.textContent).toBe("暂无提交");
      expect(byClass(missingRow, "cruise-byline")?.textContent).toContain("工作区未记录");
      expect(textOf(missingRow)).toContain("-");
      expectSafeStep(textOf(missingRow));

      const oldCommitted = renderRow({
        cruiseId: "cruise-old",
        runId: "old-run-2",
        status: "succeeded",
        round: 2,
        cwd: "/old/project",
        commit,
      });
      expect(byClass(oldCommitted, "cruise-result")?.textContent).toBe("已提交");
      expect(byClass(oldCommitted, "cruise-record-project")?.textContent).toBe("第 2 轮");
      expect(byClass(oldCommitted, "cruise-byline")?.textContent).toBe("project");
      expect(briefOf(oldCommitted)).not.toContain(commit.slice(0, 12));
      expect(briefOf(oldCommitted)).not.toContain("展开");
      expect(textOf(summaryOf(oldCommitted))).not.toContain(commit.slice(0, 12));
      expect(textOf(detailFieldsOf(oldCommitted))).toContain(commit);
      expect(textOf(oldCommitted)).toContain(commit);

      const cancelled = add(
        store,
        root,
        "cruise-cancelled",
        1,
        {},
        "cancelled",
        true,
        workspace(root),
        (run) => {
          run.checkpoint = {
            ...run.checkpoint,
            fingerprint: "cancel-change",
            changes: [" M note.txt"],
          };
        },
      );
      const cancelledRound = controller.cruiseHistory({
        cruiseId: "cruise-cancelled",
        page: 0,
      }).rounds[0]!;
      expect(cancelledRound).toMatchObject({
        runId: cancelled.id,
        outcome: "cancelled",
        uncommitted: true,
      });
      const cancelledRow = renderRow(cancelledRound);
      expect(byClass(cancelledRow, "cruise-result")?.textContent).toBe("已取消");
      const cancelledBrief = briefOf(cancelledRow);
      expect(cancelledBrief).toContain("确认旧任务已停止");
      expect(cancelledBrief).toContain("曾有未提交改动");
      expect(cancelledBrief).toContain("仍需核对");
      expectSafeStep(textOf(cancelledRow));
    } finally {
      await controller.close();
    }
  });

  it("uses conservative no-task wording for filtered candidates and legacy records without subtasks", async () => {
    const f = fixture();
    const store = new Store(f.state);
    const controller = new DesktopController(store, adapters([]));
    try {
      const root = join(f.root, "project");
      const prior = add(store, root, "cruise-filtered", 1, { commit });
      const filtered = add(store, root, "cruise-filtered", 2, {
        noWork: true,
        skipped: [{ runId: prior.id, objective: "Already done" }],
      });
      const legacy = store.create(
        root,
        workspace(root),
        "Autopilot: legacy no-task record",
        options(),
        undefined,
        undefined,
        { id: "cruise-legacy-no-task", round: 1, noWork: true } as AutopilotRunSeed,
      );
      legacy.status = "succeeded";
      store.save(legacy);
      store.release(legacy);

      const filteredPage = controller.cruiseHistory({ cruiseId: "cruise-filtered", page: 0 });
      expect(filteredPage.rounds[0]).toMatchObject({ runId: filtered.id, outcome: "no-task" });
      expect(filteredPage.rounds[0]).not.toHaveProperty("uncommitted");
      const filteredBrief = briefOf(renderRow(filteredPage.rounds[0]!));
      expect(filteredBrief).toContain("本轮没有选出可继续的任务");
      expect(filteredBrief).toContain("正常收尾");
      expect(filteredBrief).not.toContain("规划");

      const legacyPage = controller.cruiseHistory({ cruiseId: "cruise-legacy-no-task", page: 0 });
      expect(legacyPage.rounds[0]).toMatchObject({ runId: legacy.id, outcome: "no-task" });
      const legacyRow = renderRow(legacyPage.rounds[0]!);
      expect(byClass(legacyRow, "cruise-result")?.textContent).toBe("没有下一项");
      expect(briefOf(legacyRow)).toContain("本轮没有选出可继续的任务");
      expect(briefOf(legacyRow)).not.toContain("规划");
      expectSafeStep(textOf(legacyRow));
    } finally {
      await controller.close();
    }
  });

  it("shows a generated worktree once and keeps the full branch and path in the details", () => {
    const worktreeName = "cruise-456789ab-1234-4567-9012-0123456789ab";
    for (const base of ["D:\\tools\\worktrees\\", "/tmp/worktrees/"]) {
      const entry = {
        cruiseId: "c",
        runId: "r",
        status: "running" as const,
        round: 1,
        cwd: base + worktreeName,
        branch: "refs/heads/ekiden/" + worktreeName,
        outcome: "running" as const,
      };
      const row = renderRow(entry);
      expect(byClass(row, "cruise-byline")?.textContent).toBe(
        "独立工作树 · ekiden/cruise-456789ab…",
      );
      expect(textOf(detailFieldsOf(row))).toContain(entry.cwd);
      expect(textOf(detailFieldsOf(row))).toContain(entry.branch);
      expect(
        textOf(summaryOf(renderRow({ ...entry, branch: "refs/heads/feature/" + worktreeName }))),
      ).toContain("feature/" + worktreeName);
    }
  });

  it("requires recorded checkpoint path changes before flagging uncommitted work", async () => {
    const f = fixture();
    const store = new Store(f.state);
    const controller = new DesktopController(store, adapters([]));
    try {
      const root = join(f.root, "project");
      const committed = add(store, root, "cruise-evidence", 1, { commit });
      const proven = add(
        store,
        root,
        "cruise-evidence",
        2,
        {},
        "blocked",
        true,
        workspace(root),
        (run) => {
          run.review = "BLOCK\nNeeds fix";
          run.checkpoint = {
            ...run.checkpoint,
            fingerprint: "changed-with-paths",
            changes: [" M src/a.ts", "?? src/b.ts"],
          };
        },
      );
      const fingerprintOnly = add(
        store,
        root,
        "cruise-evidence",
        3,
        {},
        "blocked",
        true,
        workspace(root),
        (run) => {
          run.review = "BLOCK\nHead moved only";
          run.checkpoint = {
            ...run.checkpoint,
            fingerprint: "changed-with-head",
            changes: [],
          };
        },
      );
      const missingChanges = store.create(
        root,
        workspace(root),
        "Autopilot: legacy changes missing",
        options(),
        undefined,
        undefined,
        { id: "cruise-missing-changes", round: 1 } as AutopilotRunSeed,
      );
      missingChanges.status = "blocked";
      (missingChanges as unknown as { review: unknown }).review = "BLOCK\nOld format";
      delete (missingChanges.checkpoint as unknown as { changes?: string[] }).changes;
      store.save(missingChanges);
      store.release(missingChanges);

      const page = controller.cruiseHistory({ cruiseId: "cruise-evidence", page: 0 });
      expect(
        page.rounds.map((item) => [item.runId, item.outcome, Boolean(item.uncommitted)]),
      ).toEqual([
        [fingerprintOnly.id, "review-blocked", false],
        [proven.id, "review-blocked", true],
        [committed.id, "committed", false],
      ]);
      const fingerprintRow = renderRow(page.rounds[0]!);
      expect(briefOf(fingerprintRow)).not.toContain("曾有未提交改动");

      const provenRow = renderRow(page.rounds[1]!);
      expect(briefOf(provenRow)).toContain("曾有未提交改动");
      expect(briefOf(provenRow)).toContain("仍需核对");

      const legacyRound = controller.cruiseHistory({
        cruiseId: "cruise-missing-changes",
        page: 0,
      }).rounds[0]!;
      expect(legacyRound).toMatchObject({ outcome: "review-blocked" });
      expect(legacyRound).not.toHaveProperty("uncommitted");
      expect(briefOf(renderRow(legacyRound))).not.toContain("曾有未提交改动");
    } finally {
      await controller.close();
    }
  });

  it("keeps mixed normal and malformed review records readable in full and filtered history", async () => {
    const f = fixture();
    const store = new Store(f.state);
    const controller = new DesktopController(store, adapters([]));
    try {
      const root = join(f.root, "project");
      const normal = add(
        store,
        root,
        "cruise-malformed",
        1,
        {},
        "blocked",
        true,
        workspace(root),
        (run) => {
          run.review = "BLOCK\nNormal block";
          run.checkpoint = { ...run.checkpoint, changes: [" M note.txt"] };
        },
      );
      const malformed = add(
        store,
        root,
        "cruise-malformed",
        2,
        {},
        "blocked",
        true,
        workspace(root),
        (run) => {
          (run as unknown as { review: unknown }).review = {
            verdict: "BLOCK",
            body: "raw-object-secret",
          };
          run.checkpoint = { ...run.checkpoint, changes: [" M note.txt"] };
        },
      );
      const page = controller.cruiseHistory({ cruiseId: "cruise-malformed", page: 0 });
      expect(page.rounds.map((item) => [item.runId, item.outcome])).toEqual([
        [malformed.id, "ended"],
        [normal.id, "review-blocked"],
      ]);
      expect(page.rounds.every((item) => item.uncommitted === true)).toBe(true);
      const filtered = controller.cruiseHistory({
        cruiseId: "cruise-malformed",
        page: 0,
        status: "blocked",
      });
      expect(filtered.rounds.map((item) => [item.runId, item.outcome])).toEqual([
        [malformed.id, "ended"],
        [normal.id, "review-blocked"],
      ]);
      expect(JSON.stringify(page.rounds)).not.toContain("raw-object-secret");
      const malformedRow = renderRow(page.rounds[0]!);
      expect(byClass(malformedRow, "cruise-result")?.textContent).toBe("暂无提交");
      expect(briefOf(malformedRow)).toContain("记录不足以确认");
      expect(textOf(malformedRow)).not.toContain("raw-object-secret");
      const normalRow = renderRow(page.rounds[1]!);
      expect(byClass(normalRow, "cruise-result")?.textContent).toBe("审查未通过");
    } finally {
      await controller.close();
    }
  });
});
