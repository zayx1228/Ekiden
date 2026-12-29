import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installFakeDocument } from "./helpers/fake-dom.js";
import * as sheet from "../src/desktop/sheet.js";
import { mountCruiseRecovery } from "../src/desktop/cruise-recovery-view.js";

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

import type { Status } from "../src/run-status.js";
import type { CruiseRoundListing } from "../src/store.js";
import {
  CRUISE_AUTO_REFRESH_INTERVAL_MS,
  CruiseDialogController,
} from "../src/desktop/cruise-dialog.js";
import {
  failCruiseHistory,
  openCruiseDialog,
  openCruiseHistory,
  requestCruiseHistoryPage,
} from "../src/desktop/cruise-history.js";

function round(
  cruiseId: string,
  runId: string,
  status: Status = "succeeded",
  extra: Partial<CruiseRoundListing> = {},
): CruiseRoundListing {
  return {
    cruiseId,
    runId,
    status,
    round: 1,
    cwd: "D:/workspace",
    ...extra,
  };
}

describe("cruise dialog auto refresh", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("can jump to an active cruise during a list filter and return without stale rows", async () => {
    const fake = createFakeApi();
    const controller = new CruiseDialogController(fake.api);
    controller.open(false);
    nextCruise(fake).resolve(page(0, [cruise("old", "old")]));
    await flush();
    controller.applyListFilter(["blocked"]);
    const stale = nextCruise(fake);
    controller.openHistory("active", true);
    nextHistory(fake).resolve(historyPage("active", 0, []));
    await flush();
    controller.backToList();
    expect(controller.snapshot().state.list.statuses).toEqual(["blocked"]);
    expect(controller.snapshot().cruises).toEqual([]);
    nextCruise(fake).resolve(page(0, [cruise("new", "new", "blocked")]));
    stale.resolve(page(0, []));
    await flush();
    expect(controller.snapshot().cruises[0]?.cruiseId).toBe("new");
    controller.close();
  });

  it("keeps live controls during filtering, then separates stop confirmation from resuming", async () => {
    const fake = createFakeApi();
    const controller = new CruiseDialogController(fake.api);
    const current = cruise("relay", "latest", "running", { canCancel: true });
    controller.open(false, "relay");
    const empty = historyPage("relay", 0, []);
    nextHistory(fake).resolve({ ...empty, current });
    await flush();
    controller.setHistoryOnlyWithCommit(true);
    expect(controller.snapshot().state.history?.current?.canCancel).toBe(true);
    const stopped = cruise("relay", "latest", "blocked", { locked: true });
    nextHistory(fake).resolve({ ...empty, current: stopped });
    await flush();
    const { elements } = installFakeDocument([
      "cruise-resume-card",
      "cruise-resume",
      "cruise-resume-stage",
      "cruise-resume-hint",
      "cruise-answer",
      "cruise-stop-error",
    ]);
    const api = { acknowledge: vi.fn(), resumeCruise: vi.fn() };
    const show = mountCruiseRecovery(
      elements.get("cruise-resume-card")! as unknown as HTMLElement,
      api,
      controller,
    );
    const click = elements.get("cruise-resume")!.onclick!;
    const confirm = vi.spyOn(sheet, "confirmAction").mockResolvedValue(true);
    show(stopped);
    click();
    await flush();
    expect(api.acknowledge).toHaveBeenCalledExactlyOnceWith("latest");
    expect(api.resumeCruise).not.toHaveBeenCalled();
    const ready = cruise("relay", "latest", "blocked", { resumeVersion: 2 });
    nextHistory(fake).resolve({ ...empty, current: ready });
    await flush();
    show(ready);
    const decision = Promise.withResolvers<boolean>();
    confirm.mockReturnValueOnce(decision.promise);
    click();
    controller.refreshHistory();
    const updated = { ...ready, resumeVersion: 3 };
    nextHistory(fake).resolve({ ...empty, current: updated });
    await flush();
    decision.resolve(true);
    await flush();
    expect(api.resumeCruise).not.toHaveBeenCalled();
    show(updated);
    click();
    await flush();
    expect(api.resumeCruise).toHaveBeenCalledExactlyOnceWith({ runId: "latest", cancelVersion: 3 });
    controller.close();
  });

  it("keeps an answer on refresh and rejects a confirmation made for an older question on the same run", async () => {
    const fake = createFakeApi();
    const controller = new CruiseDialogController(fake.api);
    const { elements } = installFakeDocument([
      "cruise-resume-card",
      "cruise-resume",
      "cruise-resume-stage",
      "cruise-resume-hint",
      "cruise-answer",
      "cruise-stop-error",
    ]);
    const answer = elements.get("cruise-answer")!;
    const button = elements.get("cruise-resume")!;
    const api = { acknowledge: vi.fn(), resumeCruise: vi.fn() };
    const show = mountCruiseRecovery(
      elements.get("cruise-resume-card")! as unknown as HTMLElement,
      api,
      controller,
    );
    const load = async (index: number) => {
      const current = cruise("relay", "latest", "blocked", {
        resumeVersion: 0,
        decision: { phase: "review", index, question: "Choice " + index },
      });
      nextHistory(fake).resolve({ ...historyPage("relay", 0, []), current });
      await flush();
      show(current);
    };
    controller.open(false, "relay");
    await load(0);
    expect(answer.hidden).toBe(false);
    expect(button.disabled).toBe(true);
    answer.value = "🟦".repeat(400);
    answer.oninput!();
    expect(button.disabled).toBe(false);
    answer.value += "a";
    answer.oninput!();
    expect(button.disabled).toBe(true);
    expect(answer.ariaInvalid).toBe("true");
    answer.value = "Keep the filters";
    answer.oninput!();
    controller.refreshHistory();
    await load(0);
    expect(answer.value).toBe("Keep the filters");
    const confirmation = Promise.withResolvers<boolean>();
    const confirm = vi.spyOn(sheet, "confirmAction").mockReturnValueOnce(confirmation.promise);
    button.onclick!();
    controller.refreshHistory();
    await load(1);
    confirmation.resolve(true);
    await flush();
    expect(api.resumeCruise).not.toHaveBeenCalled();
    expect(answer.value).toBe("");
    answer.value = "  Keep the keyboard shortcut.  ";
    answer.oninput!();
    confirm.mockResolvedValueOnce(false).mockResolvedValue(true);
    button.onclick!();
    await flush();
    expect(api.resumeCruise).not.toHaveBeenCalled();
    expect(answer.value.trim()).toBe("Keep the keyboard shortcut.");
    button.onclick!();
    await flush();
    expect(api.resumeCruise).toHaveBeenCalledExactlyOnceWith({
      runId: "latest",
      cancelVersion: 0,
      answer: { index: 1, text: "Keep the keyboard shortcut." },
    });
    expect(answer.value).toBe("");
    controller.close();
  });

  it("keeps the newest handoff on return to the list and stops following on close", async () => {
    const fake = createFakeApi();
    const controller = new CruiseDialogController(fake.api);
    controller.open(true);
    nextCruise(fake).resolve(page(0, [cruise("relay", "first")]));
    await flush();
    controller.openHistory("relay");
    nextHistory(fake).resolve(historyPage("relay", 0, [round("relay", "first")]));
    await flush();
    await vi.advanceTimersByTimeAsync(CRUISE_AUTO_REFRESH_INTERVAL_MS);
    const current = cruise("relay", "next", "running", { round: 2 });
    nextHistory(fake).resolve({
      ...historyPage("relay", 0, [round("relay", "next", "running", { round: 2 })]),
      current,
    });
    await flush();
    controller.backToList();
    expect(controller.snapshot().cruises).toEqual([current]);
    expect(fake.cruiseCalls).toHaveLength(1);
    controller.close();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("switches a running single history to the active cadence after its first load", async () => {
    const fake = createFakeApi();
    const controller = new CruiseDialogController(fake.api);
    await openLoaded(controller, fake);
    controller.setAutoRefresh(true);

    controller.openHistory("relay");
    nextHistory(fake).resolve({
      ...historyPage("relay", 0, [round("relay", "run-a", "running")]),
      current: cruise("relay", "run-a"),
    });
    await flush();

    // Independent wall-clock boundaries keep this from passing if the cadence regresses to 10s.
    await vi.advanceTimersByTimeAsync(1_999);
    expect(fake.historyCalls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fake.historyCalls).toHaveLength(2);
    expect(fake.historyCalls[1]).toEqual({ cruiseId: "relay", page: 0 });
    nextHistory(fake).resolve({
      ...historyPage("relay", 0, [round("relay", "run-a", "running")]),
      current: cruise("relay", "run-a"),
    });
    await flush();
    controller.close();
  });

  it("reads a reconnect checkpoint within a five-second wait before showing the handoff", async () => {
    const fake = createFakeApi();
    const controller = new CruiseDialogController(fake.api);
    await openLoaded(controller, fake);
    controller.setAutoRefresh(true);

    controller.openHistory("relay");
    nextHistory(fake).resolve({
      ...historyPage("relay", 0, [round("relay", "first", "running")]),
      current: cruise("relay", "first", "running"),
    });
    await flush();
    expect(controller.snapshot().state.history?.current?.status).toBe("running");

    // Use independent wall-clock boundaries: the refresh must happen before five seconds elapse.
    await vi.advanceTimersByTimeAsync(4_999);
    expect(fake.historyCalls).toHaveLength(2);
    const waiting = cruise("relay", "first", "blocked", {
      stage: {
        phase: "implement",
        waiting: true,
        retry: { reason: "transport", readyAt: Date.now() + 5_000, agent: "接力候选" },
      },
    });
    nextHistory(fake).resolve({
      ...historyPage("relay", 0, [round("relay", "first", "blocked")]),
      current: waiting,
    });
    await flush();
    expect(controller.snapshot().state.history?.current?.stage).toMatchObject({
      waiting: true,
      retry: { reason: "transport", agent: "接力候选" },
    });

    await vi.advanceTimersByTimeAsync(2_000);
    expect(fake.historyCalls).toHaveLength(3);
    const handedOff = cruise("relay", "next", "running", { round: 2 });
    nextHistory(fake).resolve({
      ...historyPage("relay", 0, [round("relay", "next", "running", { round: 2 })]),
      current: handedOff,
    });
    await flush();
    expect(controller.snapshot().state.history?.current).toEqual(handedOff);
    controller.close();
  });

  it("skips active history refreshes while a background query is still in flight", async () => {
    const fake = createFakeApi();
    const controller = new CruiseDialogController(fake.api);
    await openLoaded(controller, fake);
    controller.setAutoRefresh(true);

    controller.openHistory("relay");
    nextHistory(fake).resolve({
      ...historyPage("relay", 0, [round("relay", "run-a", "running")]),
      current: cruise("relay", "run-a"),
    });
    await flush();

    await vi.advanceTimersByTimeAsync(2_000);
    expect(fake.historyCalls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(fake.historyCalls).toHaveLength(2);
    nextHistory(fake).resolve({
      ...historyPage("relay", 0, [round("relay", "run-a", "running")]),
      current: cruise("relay", "run-a"),
    });
    await flush();

    await vi.advanceTimersByTimeAsync(2_000);
    expect(fake.historyCalls).toHaveLength(3);
    controller.close();
  });

  it("returns a finished single history to the 10 second cadence", async () => {
    const fake = createFakeApi();
    const controller = new CruiseDialogController(fake.api);
    await openLoaded(controller, fake);
    controller.setAutoRefresh(true);

    controller.openHistory("relay");
    nextHistory(fake).resolve({
      ...historyPage("relay", 0, [round("relay", "run-a", "running")]),
      current: cruise("relay", "run-a"),
    });
    await flush();

    await vi.advanceTimersByTimeAsync(5_000);
    expect(fake.historyCalls).toHaveLength(2);
    nextHistory(fake).resolve({
      ...historyPage("relay", 0, [round("relay", "run-a", "succeeded")]),
      current: cruise("relay", "run-a", "succeeded"),
    });
    await flush();

    await vi.advanceTimersByTimeAsync(9_999);
    expect(fake.historyCalls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(fake.historyCalls).toHaveLength(3);
    nextHistory(fake).resolve({
      ...historyPage("relay", 0, [round("relay", "run-a", "succeeded")]),
      current: cruise("relay", "run-a", "succeeded"),
    });
    await flush();
    controller.close();
  });

  it("does not schedule refreshes when opened in manual mode until the user enables it", async () => {
    const fake = createFakeApi();
    const controller = new CruiseDialogController(fake.api);
    await openLoaded(controller, fake);

    expect(controller.snapshot().autoRefresh).toBe(false);
    expect(fake.cruiseCalls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(CRUISE_AUTO_REFRESH_INTERVAL_MS * 3);
    expect(fake.cruiseCalls).toHaveLength(1);

    controller.setAutoRefresh(true);
    expect(controller.snapshot().autoRefresh).toBe(true);
    controller.setAutoRefresh(false);
    expect(controller.snapshot().autoRefresh).toBe(false);
    await vi.advanceTimersByTimeAsync(CRUISE_AUTO_REFRESH_INTERVAL_MS * 2);
    expect(fake.cruiseCalls).toHaveLength(1);
  });

  it("refreshes the list every 10 seconds while preserving filter, page and rows on success", async () => {
    const fake = createFakeApi();
    const controller = new CruiseDialogController(fake.api);
    await openLoaded(controller, fake, [cruise("cruise-a", "run-a")], true);

    controller.applyListFilter(["failed", "blocked"]);
    expect(fake.cruiseCalls.at(-1)).toEqual({ page: 0, status: ["failed", "blocked"] });
    nextCruise(fake).resolve(page(0, [cruise("cruise-b", "run-b", "failed")], true));
    await flush();

    controller.nextListPage();
    expect(fake.cruiseCalls.at(-1)).toEqual({ page: 1, status: ["failed", "blocked"] });
    nextCruise(fake).resolve(page(1, [cruise("cruise-c", "run-c", "blocked")], false));
    await flush();
    expect(fake.cruiseCalls).toHaveLength(3);

    controller.setAutoRefresh(true);
    await vi.advanceTimersByTimeAsync(CRUISE_AUTO_REFRESH_INTERVAL_MS - 1);
    expect(fake.cruiseCalls).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(fake.cruiseCalls).toHaveLength(4);
    expect(fake.cruiseCalls.at(-1)).toEqual({ page: 1, status: ["failed", "blocked"] });
    expect(controller.snapshot().loading).toBe(false);

    nextCruise(fake).resolve(page(1, [cruise("cruise-d", "run-d", "blocked")], false));
    await flush();
    const snapshot = controller.snapshot();
    expect(snapshot.state.list).toEqual({
      page: 1,
      hasNext: false,
      statuses: ["failed", "blocked"],
    });
    expect(snapshot.cruises.map((item) => item.cruiseId)).toEqual(["cruise-d"]);
    expect(snapshot.error).toBeUndefined();
    expect(snapshot.loading).toBe(false);
  });

  it("skips a timer tick while an automatic or manual list query is still in flight", async () => {
    const fake = createFakeApi();
    const controller = new CruiseDialogController(fake.api);
    await openLoaded(controller, fake);
    controller.setAutoRefresh(true);

    await vi.advanceTimersByTimeAsync(CRUISE_AUTO_REFRESH_INTERVAL_MS);
    expect(fake.cruiseCalls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(CRUISE_AUTO_REFRESH_INTERVAL_MS * 3);
    expect(fake.cruiseCalls).toHaveLength(2);
    nextCruise(fake).resolve(page(0, [cruise("cruise-b", "run-b")]));
    await flush();

    await vi.advanceTimersByTimeAsync(CRUISE_AUTO_REFRESH_INTERVAL_MS);
    expect(fake.cruiseCalls).toHaveLength(3);
    nextCruise(fake).resolve(page(0, [cruise("cruise-c", "run-c")]));
    await flush();

    controller.refresh();
    expect(fake.cruiseCalls).toHaveLength(4);
    expect(controller.snapshot().loading).toBe(true);
    await vi.advanceTimersByTimeAsync(CRUISE_AUTO_REFRESH_INTERVAL_MS * 2);
    expect(fake.cruiseCalls).toHaveLength(4);
    nextCruise(fake).resolve(page(0, [cruise("cruise-d", "run-d")]));
    await flush();

    await vi.advanceTimersByTimeAsync(CRUISE_AUTO_REFRESH_INTERVAL_MS);
    expect(fake.cruiseCalls).toHaveLength(5);
  });

  it("skips timer ticks until every out-of-order list query settles, then recovers", async () => {
    const fake = createFakeApi();
    const controller = new CruiseDialogController(fake.api);
    await openLoaded(controller, fake);
    controller.setAutoRefresh(true);

    controller.applyListFilter(["failed"]);
    controller.applyListFilter(["blocked"]);
    expect(fake.cruiseCalls).toHaveLength(3);
    const older = fake.cruisePending[1];
    const newer = fake.cruisePending[2];
    if (!older || !newer) throw new Error("Expected two pending list queries");
    newer.resolve(page(0, [cruise("cruise-b", "run-b", "blocked")]));
    await flush();
    expect(controller.snapshot().loading).toBe(false);
    expect(controller.snapshot().state.list).toEqual({
      page: 0,
      hasNext: false,
      statuses: ["blocked"],
    });

    await vi.advanceTimersByTimeAsync(CRUISE_AUTO_REFRESH_INTERVAL_MS);
    expect(fake.cruiseCalls).toHaveLength(3);

    older.resolve(page(0, [cruise("stale-failed", "stale-run", "failed")], true));
    await flush();
    expect(controller.snapshot().cruises.map((item) => item.cruiseId)).toEqual(["cruise-b"]);
    expect(fake.cruiseCalls).toHaveLength(3);

    await vi.advanceTimersByTimeAsync(CRUISE_AUTO_REFRESH_INTERVAL_MS);
    expect(fake.cruiseCalls).toHaveLength(4);
    expect(fake.cruiseCalls.at(-1)).toEqual({ page: 0, status: ["blocked"] });
    nextCruise(fake).resolve(page(0, [cruise("cruise-c", "run-c", "blocked")]));
    await flush();
    expect(controller.snapshot().cruises.map((item) => item.cruiseId)).toEqual(["cruise-c"]);
    expect(controller.snapshot().state.list).toEqual({
      page: 0,
      hasNext: false,
      statuses: ["blocked"],
    });
  });

  it("skips history timer ticks until every out-of-order history query settles, then recovers", async () => {
    const fake = createFakeApi();
    const controller = new CruiseDialogController(fake.api);
    await openLoaded(controller, fake);
    controller.openHistory("cruise-a");
    nextHistory(fake).resolve(
      historyPage("cruise-a", 0, [round("cruise-a", "r2", "succeeded", { round: 2 })], true),
    );
    await flush();
    controller.setAutoRefresh(true);

    controller.applyHistoryFilter(["failed"]);
    controller.applyHistoryFilter(["blocked"]);
    expect(fake.historyCalls).toHaveLength(3);
    const older = fake.historyPending[1];
    const newer = fake.historyPending[2];
    if (!older || !newer) throw new Error("Expected two pending history queries");
    newer.resolve(
      historyPage("cruise-a", 0, [round("cruise-a", "r2", "blocked", { round: 2 })], true),
    );
    await flush();
    expect(controller.snapshot().state.history).toMatchObject({
      cruiseId: "cruise-a",
      statuses: ["blocked"],
      page: 0,
      loading: false,
    });

    await vi.advanceTimersByTimeAsync(CRUISE_AUTO_REFRESH_INTERVAL_MS);
    expect(fake.historyCalls).toHaveLength(3);

    older.resolve(historyPage("cruise-a", 0, [round("cruise-a", "r1", "failed")], true));
    await flush();
    expect(controller.snapshot().state.history?.rounds.map((item) => item.runId)).toEqual(["r2"]);
    expect(fake.historyCalls).toHaveLength(3);

    await vi.advanceTimersByTimeAsync(CRUISE_AUTO_REFRESH_INTERVAL_MS);
    expect(fake.historyCalls).toHaveLength(4);
    expect(fake.historyCalls.at(-1)).toEqual({
      cruiseId: "cruise-a",
      page: 0,
      status: ["blocked"],
    });
    nextHistory(fake).resolve(
      historyPage("cruise-a", 0, [round("cruise-a", "r3", "blocked", { round: 3 })], false),
    );
    await flush();
    expect(controller.snapshot().state.history).toMatchObject({
      cruiseId: "cruise-a",
      page: 0,
      statuses: ["blocked"],
      hasNext: false,
      loading: false,
      error: undefined,
    });
    expect(controller.snapshot().state.history?.rounds.map((item) => item.runId)).toEqual(["r3"]);
  });

  it("refreshes history with its selected cruise, page and status filter intact and skips overlaps", async () => {
    const fake = createFakeApi();
    const controller = new CruiseDialogController(fake.api);
    await openLoaded(controller, fake);

    controller.openHistory("cruise-a");
    expect(fake.historyCalls[0]).toEqual({ cruiseId: "cruise-a", page: 0 });
    nextHistory(fake).resolve(
      historyPage("cruise-a", 0, [round("cruise-a", "r2", "succeeded", { round: 2 })], true),
    );
    await flush();

    controller.applyHistoryFilter(["failed", "blocked"]);
    expect(fake.historyCalls[1]).toEqual({
      cruiseId: "cruise-a",
      page: 0,
      status: ["failed", "blocked"],
    });
    nextHistory(fake).resolve(
      historyPage("cruise-a", 0, [round("cruise-a", "r2", "failed", { round: 2 })], true),
    );
    await flush();

    controller.nextHistoryPage();
    expect(fake.historyCalls[2]).toEqual({
      cruiseId: "cruise-a",
      page: 1,
      status: ["failed", "blocked"],
    });
    nextHistory(fake).resolve(
      historyPage("cruise-a", 1, [round("cruise-a", "r1", "blocked", { round: 1 })], false),
    );
    await flush();

    controller.setAutoRefresh(true);
    await vi.advanceTimersByTimeAsync(CRUISE_AUTO_REFRESH_INTERVAL_MS);
    expect(fake.cruiseCalls).toHaveLength(1);
    expect(fake.historyCalls).toHaveLength(4);
    expect(fake.historyCalls[3]).toEqual({
      cruiseId: "cruise-a",
      page: 1,
      status: ["failed", "blocked"],
    });
    await vi.advanceTimersByTimeAsync(CRUISE_AUTO_REFRESH_INTERVAL_MS * 2);
    expect(fake.historyCalls).toHaveLength(4);

    nextHistory(fake).resolve(
      historyPage("cruise-a", 1, [round("cruise-a", "r1-new", "failed", { round: 1 })], false),
    );
    await flush();
    const history = controller.snapshot().state.history;
    expect(history).toMatchObject({
      cruiseId: "cruise-a",
      page: 1,
      statuses: ["failed", "blocked"],
      hasNext: false,
      loading: false,
      error: undefined,
    });
    expect(history?.rounds.map((item) => item.runId)).toEqual(["r1-new"]);
  });

  it("stops the old view timer and ignores late responses after switching views", async () => {
    const fake = createFakeApi();
    const controller = new CruiseDialogController(fake.api);
    await openLoaded(controller, fake, [cruise("cruise-a", "run-a")], true);

    controller.applyListFilter(["failed"]);
    nextCruise(fake).resolve(page(0, [cruise("cruise-b", "run-b", "failed")], true));
    await flush();
    controller.setAutoRefresh(true);
    await vi.advanceTimersByTimeAsync(CRUISE_AUTO_REFRESH_INTERVAL_MS);
    expect(fake.cruiseCalls).toHaveLength(3);
    const lateList = nextCruise(fake);

    controller.openHistory("cruise-a");
    expect(fake.historyCalls).toHaveLength(1);
    expect(fake.historyCalls[0]).toEqual({ cruiseId: "cruise-a", page: 0 });
    nextHistory(fake).resolve(
      historyPage("cruise-a", 0, [round("cruise-a", "r2", "running", { round: 2 })], false),
    );
    await flush();

    lateList.resolve(page(0, [cruise("stale-list", "stale-run", "succeeded")], false));
    await flush();
    let snapshot = controller.snapshot();
    expect(snapshot.state.history?.cruiseId).toBe("cruise-a");
    expect(snapshot.cruises.map((item) => item.cruiseId)).not.toContain("stale-list");

    const listCallsBefore = fake.cruiseCalls.length;
    await vi.advanceTimersByTimeAsync(CRUISE_AUTO_REFRESH_INTERVAL_MS);
    expect(fake.cruiseCalls).toHaveLength(listCallsBefore);
    expect(fake.historyCalls).toHaveLength(2);
    expect(fake.historyCalls[1]).toEqual({ cruiseId: "cruise-a", page: 0 });
    const lateHistory = nextHistory(fake);

    controller.backToList();
    snapshot = controller.snapshot();
    expect(snapshot.state.history).toBeUndefined();
    expect(snapshot.state.list).toEqual({
      page: 0,
      hasNext: true,
      statuses: ["failed"],
    });
    expect(snapshot.cruises.map((item) => item.cruiseId)).toEqual(["cruise-b"]);
    lateHistory.resolve(
      historyPage("cruise-a", 0, [round("cruise-a", "stale-round", "failed")], true),
    );
    await flush();
    expect(controller.snapshot().state.history).toBeUndefined();
    expect(controller.snapshot().cruises.map((item) => item.cruiseId)).toEqual(["cruise-b"]);

    await vi.advanceTimersByTimeAsync(CRUISE_AUTO_REFRESH_INTERVAL_MS);
    expect(fake.cruiseCalls).toHaveLength(listCallsBefore + 1);
    expect(fake.cruiseCalls.at(-1)).toEqual({ page: 0, status: ["failed"] });
  });

  it("ignores a late automatic list response after changing the filter", async () => {
    const fake = createFakeApi();
    const controller = new CruiseDialogController(fake.api);
    await openLoaded(controller, fake, [cruise("cruise-a", "run-a")]);
    controller.setAutoRefresh(true);

    await vi.advanceTimersByTimeAsync(CRUISE_AUTO_REFRESH_INTERVAL_MS);
    expect(fake.cruiseCalls).toHaveLength(2);
    const lateAuto = nextCruise(fake);

    controller.applyListFilter(["failed"]);
    expect(fake.cruiseCalls.at(-1)).toEqual({ page: 0, status: ["failed"] });
    nextCruise(fake).resolve(page(0, [cruise("cruise-b", "run-b", "failed")]));
    await flush();
    lateAuto.resolve(page(0, [cruise("stale-auto", "stale-run", "succeeded")], true));
    await flush();

    const snapshot = controller.snapshot();
    expect(snapshot.state.list).toEqual({ page: 0, hasNext: false, statuses: ["failed"] });
    expect(snapshot.cruises.map((item) => item.cruiseId)).toEqual(["cruise-b"]);
  });

  it("keeps displayed list and history rows on automatic refresh failure and recovers on the next refresh", async () => {
    const fake = createFakeApi();
    const controller = new CruiseDialogController(fake.api);
    await openLoaded(controller, fake, [cruise("cruise-a", "run-a")]);
    controller.setAutoRefresh(true);

    await vi.advanceTimersByTimeAsync(CRUISE_AUTO_REFRESH_INTERVAL_MS);
    nextCruise(fake).reject(new Error("列表刷新失败"));
    await flush();
    let snapshot = controller.snapshot();
    expect(snapshot.cruises.map((item) => item.cruiseId)).toEqual(["cruise-a"]);
    expect(snapshot.error).toBe("列表刷新失败");
    expect(snapshot.loading).toBe(false);
    expect(snapshot.state.list).toEqual({ page: 0, hasNext: false, statuses: [] });

    await vi.advanceTimersByTimeAsync(CRUISE_AUTO_REFRESH_INTERVAL_MS);
    nextCruise(fake).resolve(page(0, [cruise("cruise-b", "run-b")]));
    await flush();
    snapshot = controller.snapshot();
    expect(snapshot.cruises.map((item) => item.cruiseId)).toEqual(["cruise-b"]);
    expect(snapshot.error).toBeUndefined();

    controller.openHistory("cruise-a");
    nextHistory(fake).resolve(
      historyPage("cruise-a", 0, [round("cruise-a", "r2", "failed", { round: 2 })], true),
    );
    await flush();
    await vi.advanceTimersByTimeAsync(CRUISE_AUTO_REFRESH_INTERVAL_MS);
    nextHistory(fake).reject(new Error("历史刷新失败"));
    await flush();
    snapshot = controller.snapshot();
    expect(snapshot.state.history).toMatchObject({
      page: 0,
      hasNext: true,
      loading: false,
      error: "历史刷新失败",
    });
    expect(snapshot.state.history?.rounds.map((item) => item.runId)).toEqual(["r2"]);

    await vi.advanceTimersByTimeAsync(CRUISE_AUTO_REFRESH_INTERVAL_MS);
    nextHistory(fake).resolve(
      historyPage("cruise-a", 0, [round("cruise-a", "r3", "succeeded", { round: 3 })], false),
    );
    await flush();
    snapshot = controller.snapshot();
    expect(snapshot.state.history).toMatchObject({
      page: 0,
      hasNext: false,
      loading: false,
      error: undefined,
    });
    expect(snapshot.state.history?.rounds.map((item) => item.runId)).toEqual(["r3"]);
  });

  it("preserves the original clearing behavior when a manual refresh fails", async () => {
    const fake = createFakeApi();
    const controller = new CruiseDialogController(fake.api);
    await openLoaded(controller, fake, [cruise("cruise-a", "run-a")]);

    controller.refresh();
    nextCruise(fake).reject(new Error("手动刷新失败"));
    await flush();
    expect(controller.snapshot().cruises).toEqual([]);
    expect(controller.snapshot().error).toBe("手动刷新失败");

    controller.openHistory("cruise-a");
    nextHistory(fake).resolve(historyPage("cruise-a", 0, [round("cruise-a", "r1")]));
    await flush();
    controller.refreshHistory();
    nextHistory(fake).reject(new Error("手动历史刷新失败"));
    await flush();
    expect(controller.snapshot().state.history).toMatchObject({
      rounds: [],
      hasNext: false,
      loading: false,
      error: "手动历史刷新失败",
    });
  });

  it("clears timers and ignores in-flight responses when disabled, closed or reopened", async () => {
    const fake = createFakeApi();
    const controller = new CruiseDialogController(fake.api);
    await openLoaded(controller, fake, [cruise("cruise-a", "run-a")]);
    controller.setAutoRefresh(true);

    await vi.advanceTimersByTimeAsync(CRUISE_AUTO_REFRESH_INTERVAL_MS);
    expect(fake.cruiseCalls).toHaveLength(2);
    const disabledLate = nextCruise(fake);
    controller.setAutoRefresh(false);
    disabledLate.resolve(page(0, [cruise("stale-after-disable", "stale-run")]));
    await flush();
    expect(controller.snapshot().cruises.map((item) => item.cruiseId)).toEqual(["cruise-a"]);
    await vi.advanceTimersByTimeAsync(CRUISE_AUTO_REFRESH_INTERVAL_MS * 3);
    expect(fake.cruiseCalls).toHaveLength(2);

    controller.setAutoRefresh(true);
    await vi.advanceTimersByTimeAsync(CRUISE_AUTO_REFRESH_INTERVAL_MS);
    expect(fake.cruiseCalls).toHaveLength(3);
    nextCruise(fake).resolve(page(0, [cruise("cruise-b", "run-b")]));
    await flush();
    await vi.advanceTimersByTimeAsync(CRUISE_AUTO_REFRESH_INTERVAL_MS);
    expect(fake.cruiseCalls).toHaveLength(4);
    const closedLate = nextCruise(fake);

    controller.close();
    expect(controller.snapshot().autoRefresh).toBe(false);
    closedLate.resolve(page(0, [cruise("stale-after-close", "stale-run")]));
    await flush();
    expect(controller.snapshot().cruises.map((item) => item.cruiseId)).toEqual(["cruise-b"]);
    await vi.advanceTimersByTimeAsync(CRUISE_AUTO_REFRESH_INTERVAL_MS * 3);
    expect(fake.cruiseCalls).toHaveLength(4);

    controller.open();
    expect(controller.snapshot().autoRefresh).toBe(false);
    expect(fake.cruiseCalls).toHaveLength(5);
    expect(fake.cruiseCalls.at(-1)).toEqual({ page: 0 });
    nextCruise(fake).resolve(page(0, [cruise("cruise-c", "run-c")]));
    await flush();
    await vi.advanceTimersByTimeAsync(CRUISE_AUTO_REFRESH_INTERVAL_MS * 2);
    expect(fake.cruiseCalls).toHaveLength(5);
    expect(controller.snapshot().state.list).toEqual({
      page: 0,
      hasNext: false,
      statuses: [],
    });
  });

  it("keeps history rounds and reports errors through the pure refresh failure transition", () => {
    const requested = requestCruiseHistoryPage(
      openCruiseHistory(openCruiseDialog(), "cruise-a"),
      1,
    );
    const history = requested.history;
    if (!history) throw new Error("Expected a history view");
    const state = {
      ...requested,
      history: {
        ...history,
        loading: false,
        hasNext: true,
        rounds: [round("cruise-a", "r1")],
      },
    };
    const failed = failCruiseHistory(state, history.requestId, 1, "后台刷新失败", true);
    expect(failed.history).toMatchObject({
      page: 1,
      loading: false,
      hasNext: true,
      error: "后台刷新失败",
    });
    expect(failed.history?.rounds.map((item) => item.runId)).toEqual(["r1"]);
    expect(failCruiseHistory(failed, history.requestId + 1, 1, "迟到失败", true)).toBe(failed);
  });
});
