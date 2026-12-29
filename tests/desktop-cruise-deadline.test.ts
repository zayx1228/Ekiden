import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FakeElement, flush, installFakeDocument } from "./helpers/fake-dom.js";
import type {
  CruiseHistoryPage,
  CruisePage,
  DesktopApi,
  DesktopCruise,
} from "../src/desktop/contracts.js";
import { mountQuota } from "../src/desktop/quota-view.js";
import {
  applyCruiseDeadlineHint,
  CRUISE_DEADLINE_BLOCKED_TEXT,
  CRUISE_DEADLINE_CANCELLED_TEXT,
  CRUISE_DEADLINE_CLOSING_DETAIL,
  CRUISE_DEADLINE_CLOSING_TEXT,
  CRUISE_DEADLINE_ENDED_TEXT,
  CRUISE_DEADLINE_TICK_MS,
  CRUISE_DEADLINE_UNKNOWN_TEXT,
  CruiseDeadlineClock,
  cruiseDeadlineHint,
  formatCruiseRemaining,
  parseCruiseDeadline,
  type CruiseDeadlineHint,
  type CruiseDeadlineSource,
  type CruiseDeadlineTarget,
} from "../src/desktop/cruise-deadline.js";
import type { CruiseListing, CruiseRoundListing, Status } from "../src/store.js";

const baseTime = Date.UTC(2026, 11, 17, 8, 0, 0);

function source(
  overrides: {
    status?: Status;
    deadline?: string | undefined;
    cancelRequested?: boolean;
  } = {},
): CruiseDeadlineSource {
  const status = overrides.status ?? "running";
  const cancelRequested = overrides.cancelRequested ?? false;
  const deadline =
    "deadline" in overrides ? overrides.deadline : new Date(baseTime + 60_000).toISOString();
  return deadline === undefined
    ? { status, cancelRequested }
    : { status, deadline, cancelRequested };
}

function listing(
  cruiseId: string,
  status: Status,
  deadline: string | undefined,
  cancelRequested = false,
): CruiseListing {
  return {
    cruiseId,
    runId: "run-" + cruiseId,
    status,
    round: 2,
    maxRounds: 5,
    completedRounds: 1,
    commits: 0,
    ...(deadline !== undefined && { deadline }),
    cancelRequested,
  };
}

function round(cruiseId: string, status: Status): CruiseRoundListing {
  return {
    cruiseId,
    runId: "run-" + cruiseId,
    status,
    round: 2,
    cwd: "D:/work/a",
  };
}

const elementIds = [
  "cruise-dialog",
  "cruise-intro",
  "cruise-list-view",
  "cruise-rows",
  "cruise-empty",
  "cruise-status",
  "cruise-page",
  "cruise-prev",
  "cruise-next",
  "cruise-refresh",
  "cruise-auto-refresh",
  "cruise-close",
  "cruise-filter",
  "cruise-filter-clear",
  "cruise-workspace-filter",
  "cruise-workspace-clear",
  "cruise-history-view",
  "cruise-history-id",
  "cruise-history-filter",
  "cruise-history-with-commit",
  "cruise-history-filter-clear",
  "cruise-history-rows",
  "cruise-history-empty",
  "cruise-history-status",
  "cruise-history-page",
  "cruise-history-prev",
  "cruise-history-next",
  "cruise-history-refresh",
  "cruise-history-back",
  "cruise-history-retry",
];

function findByClass(root: FakeElement, className: string): FakeElement | undefined {
  for (const child of root.children) {
    if (child.className.split(/\s+/).includes(className)) return child;
    const nested = findByClass(child, className);
    if (nested) return nested;
  }
  return undefined;
}

describe("cruise deadline hints", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps a short round timer separate from the longer cruise and from a confirmed stop", () => {
    const live = { ...source(), stage: { roundExpiresAt: baseTime + 2_100 } };
    expect(cruiseDeadlineHint(live, baseTime)).toMatchObject({
      kind: "remaining",
      text: "巡航剩余 1 分钟",
      detail: "本轮约剩 3 秒",
    });
    expect(cruiseDeadlineHint(live, baseTime + 2_100)).toMatchObject({
      kind: "remaining",
      detail: "本轮计时已到，等待状态更新",
    });
    expect(cruiseDeadlineHint({ ...live, cancelRequested: true }, baseTime).kind).toBe("cancelled");
    expect(cruiseDeadlineHint({ ...live, status: "succeeded" }, baseTime).detail).toBeUndefined();
    expect(cruiseDeadlineHint({ ...source(), stage: { roundExpiresAt: NaN } }, baseTime)).toEqual(
      cruiseDeadlineHint(source(), baseTime),
    );
  });

  it("shows remaining time before the deadline and closing at or after it", () => {
    const offset = 3 * 3_600_000 + 20 * 60_000;
    const deadline = new Date(baseTime + offset).toISOString();
    expect(parseCruiseDeadline(deadline)).toBe(baseTime + offset);
    expect(parseCruiseDeadline(undefined)).toBeUndefined();
    expect(parseCruiseDeadline("")).toBeUndefined();
    expect(parseCruiseDeadline("   ")).toBeUndefined();
    expect(parseCruiseDeadline("not-a-deadline")).toBeUndefined();
    expect(parseCruiseDeadline(42 as unknown as string)).toBeUndefined();

    expect(cruiseDeadlineHint(source({ deadline }), baseTime)).toEqual({
      kind: "remaining",
      text: "剩余 3 小时 20 分钟",
    });
    expect(
      cruiseDeadlineHint(source({ deadline: new Date(baseTime + 1_000).toISOString() }), baseTime),
    ).toMatchObject({
      kind: "remaining",
      text: "剩余 1 秒",
    });
    expect(formatCruiseRemaining(1_500)).toBe("剩余 2 秒");
    expect(formatCruiseRemaining(5 * 60_000 + 30_000)).toBe("剩余 5 分 30 秒");
    expect(formatCruiseRemaining(3 * 86_400_000 + 20 * 3_600_000)).toBe("剩余 3 天 20 小时");

    const atDeadline = cruiseDeadlineHint(source({ deadline }), baseTime + offset);
    expect(atDeadline).toEqual({
      kind: "closing",
      text: CRUISE_DEADLINE_CLOSING_TEXT,
      detail: CRUISE_DEADLINE_CLOSING_DETAIL,
    });
    expect(atDeadline.text).toBe("已到截止时间，当前轮收尾中");
    expect(atDeadline.detail).toBe("不会再开启新轮");
    expect(cruiseDeadlineHint(source({ deadline }), baseTime + offset + 1)).toEqual(atDeadline);
  });

  it("prioritizes cancellation for a running round before and after the deadline", () => {
    const deadline = new Date(baseTime + 60_000).toISOString();
    for (const now of [baseTime, baseTime + 60_000, baseTime + 120_000]) {
      const hint = cruiseDeadlineHint(source({ deadline, cancelRequested: true }), now);
      expect(hint).toEqual({ kind: "cancelled", text: CRUISE_DEADLINE_CANCELLED_TEXT });
      expect(hint.text).not.toContain("收尾中");
      expect(hint.text).not.toContain("剩余");
    }
    expect(
      cruiseDeadlineHint(source({ deadline: undefined, cancelRequested: true }), baseTime),
    ).toEqual({ kind: "cancelled", text: CRUISE_DEADLINE_CANCELLED_TEXT });
    expect(
      cruiseDeadlineHint(source({ deadline: "invalid", cancelRequested: true }), baseTime),
    ).toEqual({ kind: "cancelled", text: CRUISE_DEADLINE_CANCELLED_TEXT });
  });

  it("does not report finished or blocked rounds as closing and ignores abnormal deadlines", () => {
    const past = new Date(baseTime - 60_000).toISOString();
    for (const status of ["succeeded", "unverified", "failed", "cancelled"] as const) {
      for (const deadline of [past, new Date(baseTime + 60_000).toISOString(), undefined]) {
        const hint = cruiseDeadlineHint(
          source({ status, deadline, cancelRequested: status === "cancelled" }),
          baseTime,
        );
        expect(hint).toEqual({ kind: "ended", text: CRUISE_DEADLINE_ENDED_TEXT });
        expect(hint.text).not.toContain("收尾中");
        expect(hint.text).not.toContain("剩余");
      }
    }
    for (const deadline of [past, new Date(baseTime + 60_000).toISOString(), undefined]) {
      expect(cruiseDeadlineHint(source({ status: "blocked", deadline }), baseTime)).toEqual({
        kind: "blocked",
        text: CRUISE_DEADLINE_BLOCKED_TEXT,
      });
    }
    for (const deadline of [undefined, "", "   ", "not-a-deadline", 42 as unknown as string]) {
      const hint = cruiseDeadlineHint(source({ deadline }), baseTime);
      expect(hint).toEqual({ kind: "unknown", text: CRUISE_DEADLINE_UNKNOWN_TEXT });
      expect(hint.text).not.toContain("剩余");
      expect(hint.text).not.toContain("收尾中");
    }
    expect(cruiseDeadlineHint(source({ deadline: past }), Number.NaN)).toEqual({
      kind: "unknown",
      text: CRUISE_DEADLINE_UNKNOWN_TEXT,
    });

    const mixed = [
      source({ deadline: undefined }),
      source({ status: "succeeded", deadline: past }),
      source({ deadline: past }),
      source({ deadline: new Date(baseTime + 10_000).toISOString() }),
    ].map((cruise) => cruiseDeadlineHint(cruise, baseTime));
    expect(mixed.map((hint) => hint.kind)).toEqual(["unknown", "ended", "closing", "remaining"]);
    expect(mixed[2]?.text).toBe(CRUISE_DEADLINE_CLOSING_TEXT);
    expect(mixed[3]?.text).toBe("剩余 10 秒");
  });

  it("updates multiple rows independently from one local clock and stops cleanly", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(baseTime);
    const hints = new Map<string, CruiseDeadlineHint>();
    const updates: string[] = [];
    const record = (key: string) => (hint: CruiseDeadlineHint) => {
      hints.set(key, hint);
      updates.push(key);
    };
    const rows: CruiseDeadlineTarget[] = [
      {
        cruise: source({ deadline: new Date(baseTime + 3_000).toISOString() }),
        update: record("a"),
      },
      {
        cruise: source({ deadline: new Date(baseTime + 7_000).toISOString() }),
        update: record("b"),
      },
      {
        cruise: source({ status: "failed", deadline: new Date(baseTime - 1_000).toISOString() }),
        update: record("c"),
      },
    ];
    const clock = new CruiseDeadlineClock();
    clock.replace(rows);
    expect(vi.getTimerCount()).toBe(1);
    expect(hints.get("a")).toMatchObject({ kind: "remaining", text: "剩余 3 秒" });
    expect(hints.get("b")).toMatchObject({ kind: "remaining", text: "剩余 7 秒" });
    expect(hints.get("c")).toMatchObject({ kind: "ended", text: CRUISE_DEADLINE_ENDED_TEXT });

    await vi.advanceTimersByTimeAsync(CRUISE_DEADLINE_TICK_MS * 3);
    expect(hints.get("a")).toEqual({
      kind: "closing",
      text: CRUISE_DEADLINE_CLOSING_TEXT,
      detail: CRUISE_DEADLINE_CLOSING_DETAIL,
    });
    expect(hints.get("b")).toMatchObject({ kind: "remaining", text: "剩余 4 秒" });
    expect(hints.get("c")).toMatchObject({ kind: "ended", text: CRUISE_DEADLINE_ENDED_TEXT });
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(CRUISE_DEADLINE_TICK_MS * 4);
    expect(hints.get("b")).toMatchObject({ kind: "closing", text: CRUISE_DEADLINE_CLOSING_TEXT });
    expect(vi.getTimerCount()).toBe(1);

    clock.replace(rows);
    expect(vi.getTimerCount()).toBe(1);
    const updatesBeforeStop = updates.length;
    clock.stop();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(CRUISE_DEADLINE_TICK_MS * 5);
    expect(updates.length).toBe(updatesBeforeStop);
    clock.replace([rows[2]!]);
    expect(updates.at(-1)).toBe("c");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("writes hint text, kind and closing detail into the row elements", () => {
    const hint = { textContent: "", title: "", dataset: {} as Record<string, string | undefined> };
    const detail = { textContent: "", hidden: true };
    applyCruiseDeadlineHint(
      { hint: hint as unknown as HTMLElement, detail: detail as unknown as HTMLElement },
      {
        kind: "closing",
        text: CRUISE_DEADLINE_CLOSING_TEXT,
        detail: CRUISE_DEADLINE_CLOSING_DETAIL,
      },
    );
    expect(hint.textContent).toBe("已到截止时间，当前轮收尾中");
    expect(hint.dataset.kind).toBe("closing");
    expect(hint.title).toBe("已到截止时间，当前轮收尾中，不会再开启新轮");
    expect(detail.textContent).toBe("不会再开启新轮");
    expect(detail.hidden).toBe(false);

    applyCruiseDeadlineHint(
      { hint: hint as unknown as HTMLElement, detail: detail as unknown as HTMLElement },
      { kind: "remaining", text: "剩余 1 分钟" },
    );
    expect(hint.textContent).toBe("剩余 1 分钟");
    expect(hint.title).toBe("剩余 1 分钟");
    expect(detail.textContent).toBe("");
    expect(detail.hidden).toBe(true);
  });
});

describe("cruise deadline list wiring", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(baseTime);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("updates the running pony from the panel without reloading cruises or probing twice", async () => {
    const { elements } = installFakeDocument(elementIds);
    for (const id of [
      "quota",
      "quota-time",
      "quota-list",
      "refresh-quota",
      "cruise-scene",
      "cruise-motion",
      "cruise-mark",
      "cruise-initial",
      "cruise-project",
      "cruise-round",
      "cruise-progress",
      "cruise-handoff",
      "cruise-title",
      "cruise-story",
      "cruise-time",
      "cruise-time-label",
      "cruise-energy",
      "cruise-energy-label",
    ])
      elements.set(id, new FakeElement("div"));
    vi.stubGlobal("window", { setInterval });
    const { mountCruises } = await import("../src/desktop/cruises.js");
    const workspace = { cwd: "/a" };
    const cruise: DesktopCruise = {
      ...listing("relay", "running", new Date(baseTime + 300_000).toISOString()),
      cwd: workspace.cwd,
      stage: {
        phase: "implement",
        agent: { label: "Relay", quotaId: "relay", mark: "relay", startedAt: baseTime - 1 },
      },
    };
    const cruises = vi.fn(async () => ({ cruises: [cruise], page: 0, size: 10, hasNext: false }));
    const quotas = vi.fn<DesktopApi["quotas"]>();
    const api = { cruises, quotas } as unknown as DesktopApi;
    const open = mountCruises(api);
    const panel = mountQuota(
      api,
      () => ({
        workspace,
        agents: [{ id: "relay", label: "Relay", quotaTitle: "Relay", models: "catalog" }],
      }),
      vi.fn(),
      open.updateQuota,
    );
    const pace = () => elements.get("cruise-scene")!.dataset.pace;
    const energy = () => elements.get("cruise-energy-label")!.textContent;
    const reading = (usedPercent: number) => ({
      checkedAt: Date.now(),
      probes: {
        relay: {
          authenticated: true,
          models: [],
          version: "1",
          quota: { status: "ok" as const, windows: [{ name: "weekly", usedPercent }] },
        },
      },
    });
    open();
    await flush();
    expect(pace()).toBe("run");
    expect(quotas).not.toHaveBeenCalled();
    quotas.mockResolvedValueOnce(reading(92)).mockResolvedValueOnce(reading(75));
    await panel.refresh();
    expect(energy()).toBe("额度剩 8%");
    expect(pace()).toBe("tired");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(pace()).toBe("run");
    expect(energy()).toBe("");
    expect(cruises).toHaveBeenCalledOnce();
    expect(quotas).toHaveBeenCalledTimes(2);

    elements.get("cruise-close")!.onclick!();
    quotas.mockResolvedValueOnce(reading(97));
    await panel.refresh();
    open();
    await flush();
    expect(energy()).toBe("额度剩 3%");
    elements.get("quota")!.hidden = true;
    panel.workspaceChanged();
    expect(pace()).toBe("run");
    expect(cruises).toHaveBeenCalledTimes(2);
    expect(quotas).toHaveBeenCalledTimes(3);
  });

  it("renders deadline hints in the real list rows and updates them across views", async () => {
    const { elements } = installFakeDocument(elementIds);
    const { mountCruises } = await import("../src/desktop/cruises.js");
    let pageData: CruisePage = {
      page: 0,
      size: 10,
      hasNext: false,
      cruises: [
        listing("cruise-soon", "running", new Date(baseTime + 3_000).toISOString()),
        listing("cruise-later", "running", new Date(baseTime + 7_000).toISOString()),
        listing("cruise-cancel", "running", new Date(baseTime + 5_000).toISOString(), true),
        listing("cruise-done", "succeeded", new Date(baseTime - 60_000).toISOString()),
        listing("cruise-bad", "running", "not-a-date"),
      ],
    };
    const historyData: CruiseHistoryPage = {
      cruiseId: "cruise-soon",
      page: 0,
      size: 10,
      hasNext: false,
      rounds: [round("cruise-soon", "running")],
    };
    const cruiseCalls: unknown[] = [];
    const historyCalls: unknown[] = [];
    const api = {
      cruises: async (input: unknown) => {
        cruiseCalls.push(input);
        return pageData;
      },
      cruiseHistory: async (input: unknown) => {
        historyCalls.push(input);
        return historyData;
      },
    } as unknown as DesktopApi;
    const open = mountCruises(api);
    const dialog = elements.get("cruise-dialog")!;
    const rows = elements.get("cruise-rows")!;

    open();
    await flush();
    expect(cruiseCalls).toHaveLength(1);
    expect(rows.children).toHaveLength(5);
    expect(vi.getTimerCount()).toBe(1);

    const rowHints = rows.children.map((row) => findByClass(row, "cruise-deadline-hint")!);
    const rowNotes = rows.children.map((row) => findByClass(row, "cruise-deadline-note")!);
    expect(rowHints.map((hint) => hint.textContent)).toEqual([
      "剩余 3 秒",
      "剩余 7 秒",
      CRUISE_DEADLINE_CANCELLED_TEXT,
      CRUISE_DEADLINE_ENDED_TEXT,
      CRUISE_DEADLINE_UNKNOWN_TEXT,
    ]);
    expect(rowHints.map((hint) => hint.dataset.kind)).toEqual([
      "remaining",
      "remaining",
      "cancelled",
      "ended",
      "unknown",
    ]);
    expect(rowNotes.every((note) => note.hidden)).toBe(true);

    // Existing absolute deadline, status and cancel marker stay in the row.
    const firstDeadline = findByClass(rows.children[0]!, "cruise-deadline-time")!;
    expect(firstDeadline.textContent).not.toBe("—");
    expect(firstDeadline.title).toBe(new Date(baseTime + 3_000).toISOString());
    expect(findByClass(rows.children[0]!, "cruise-state")?.textContent).toBe("运行中");
    expect(findByClass(rows.children[2]!, "cruise-state")?.textContent).toBe("已请求取消");
    expect(findByClass(rows.children[3]!, "cruise-state")?.textContent).toBe("已完成");
    expect(rows.children[0]!.tagName).toBe("button");
    expect(rows.children[0]!.title).toContain("查看巡航历程");
    expect(cruiseCalls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(CRUISE_DEADLINE_TICK_MS * 3);
    expect(rowHints[0]?.textContent).toBe("已到截止时间，当前轮收尾中");
    expect(rowHints[0]?.dataset.kind).toBe("closing");
    expect(rowNotes[0]?.hidden).toBe(false);
    expect(rowNotes[0]?.textContent).toBe("不会再开启新轮");
    expect(rowHints[0]?.title).toContain("不会再开启新轮");
    expect(rowHints[1]?.textContent).toBe("剩余 4 秒");
    expect(rowHints[2]?.textContent).toBe(CRUISE_DEADLINE_CANCELLED_TEXT);
    expect(rowHints[3]?.textContent).toBe(CRUISE_DEADLINE_ENDED_TEXT);
    expect(rowHints[4]?.textContent).toBe(CRUISE_DEADLINE_UNKNOWN_TEXT);
    expect(cruiseCalls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(CRUISE_DEADLINE_TICK_MS * 4);
    expect(rowHints[1]?.textContent).toBe("已到截止时间，当前轮收尾中");
    expect(rowHints[1]?.dataset.kind).toBe("closing");
    expect(vi.getTimerCount()).toBe(1);

    // Switching to history stops the list clock and clears old row hints.
    const oldRows = [...rows.children];
    const historyButton = rows.children[0]!;
    historyButton.onclick?.();
    await flush();
    expect(historyCalls).toEqual([{ cruiseId: "cruise-soon", page: 0 }]);
    expect(rows.children).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(elements.get("cruise-list-view")!.hidden).toBe(true);
    expect(elements.get("cruise-history-view")!.hidden).toBe(false);
    expect(elements.get("cruise-history-rows")!.children).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(CRUISE_DEADLINE_TICK_MS * 5);
    expect(historyCalls).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);

    // Returning to the list rebuilds current hints with one fresh timer.
    elements.get("cruise-history-back")!.onclick?.();
    await flush();
    expect(rows.children).toHaveLength(5);
    expect(rows.children.some((row) => oldRows.includes(row))).toBe(false);
    expect(vi.getTimerCount()).toBe(1);
    expect(findByClass(rows.children[1]!, "cruise-deadline-hint")?.textContent).toBe(
      "已到截止时间，当前轮收尾中",
    );

    // Closing clears both the timer and the rendered old rows.
    elements.get("cruise-close")!.onclick?.();
    expect(dialog.open).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    expect(rows.children).toHaveLength(0);

    // Reopening with new data starts exactly one timer and no stale hint remains.
    pageData = {
      page: 0,
      size: 10,
      hasNext: false,
      cruises: [listing("cruise-reopened", "running", new Date(Date.now() + 4_000).toISOString())],
    };
    open();
    await flush();
    expect(cruiseCalls).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(1);
    expect(rows.children).toHaveLength(1);
    const reopenedHint = findByClass(rows.children[0]!, "cruise-deadline-hint")!;
    expect(reopenedHint.textContent).toBe("剩余 4 秒");
    await vi.advanceTimersByTimeAsync(CRUISE_DEADLINE_TICK_MS * 4);
    expect(reopenedHint.textContent).toBe("已到截止时间，当前轮收尾中");
    expect(cruiseCalls).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(1);
    elements.get("cruise-close")!.onclick?.();
    expect(vi.getTimerCount()).toBe(0);
  });
});
