import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { afterEach, expect, it, vi } from "vitest";

import { add, options, rawState, workspace } from "./helpers/cruise-history.js";

import { cruiseBrief } from "../src/desktop/cruise-report.js";
import { cruiseUsageLabels } from "../src/cruise-usage.js";
import { setLanguage } from "../src/i18n.js";
import { formatRunDetail, needsCruiseHistory } from "../src/report.js";
import { program } from "../src/cli.js";
import { configureCliLanguage } from "../src/cli-language.js";
import { formatCruiseTerminalSummary } from "../src/cruise-terminal.js";
import type { Attempt } from "../src/run.js";
import { Store, type Run } from "../src/store.js";

const base = realpathSync(tmpdir());
const cleanups: (() => void)[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  setLanguage("zh-CN", "zh-CN");
  configureCliLanguage(["--lang=en"]);
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function fixture() {
  const root = mkdtempSync(join(base, "ekiden-status-usage-"));
  cleanups.push(() => {
    if (dirname(root) === base && basename(root).startsWith("ekiden-status-usage-"))
      rmSync(root, { recursive: true, force: true });
  });
  return { root, state: join(root, "state") };
}

async function cliStatus(
  directory: string,
  language: "en" | "zh-CN",
  id: string,
  ...extra: string[]
) {
  configureCliLanguage(["--lang=" + language]);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    await program.parseAsync([
      "node",
      "cli.js",
      "--state-dir",
      directory,
      "--lang=" + language,
      "status",
      id,
      ...extra,
    ]);
    return String(log.mock.calls.at(-1)?.[0] ?? "");
  } finally {
    log.mockRestore();
  }
}

function usageLines(output: string, prefix: string) {
  return output.split("\n").filter((line) => line.startsWith(prefix));
}

/** Local checks and commits are persisted alongside calls but have no agent. */
function usageRound(
  store: Store,
  root: string,
  id: string,
  tokenSum: number,
  calls: (Attempt["usage"] | undefined)[],
  round = 1,
  status: Run["status"] = "succeeded",
  commit?: string,
  commits = 0,
  localChecks = 1,
) {
  const run = add(
    store,
    root,
    id,
    round,
    { maxRounds: 6, commits },
    status,
    status !== "running",
    workspace(root),
    (run) => {
      run.options.cruiseTask = "Keep the ledger honest";
      run.options.acceptance = "Show usage for this round and for the entire cruise";
      run.tokenSum = tokenSum;
      if (commit) run.autopilot!.commit = commit;
      else if (status === "blocked") run.review = "BLOCK\nNeeds a fix";
      else if (status === "succeeded") {
        run.autopilot!.noWork = true;
        run.subtasks = [];
        run.phase = "done";
      }
    },
  );
  const save = (key: string, record: Omit<Attempt, "id">) =>
    store.saveAttempt(run.id, { id: run.id + "-" + key, ...record });
  save("check", { phase: "test", state: "succeeded" });
  save("probe", { phase: "plan", state: "failed", agent: "codex", beforeTurn: true });
  calls.forEach((usage, i) =>
    save(String(i), {
      phase: i === 0 ? "plan" : i === 1 ? "implement" : "repair",
      agent: i % 2 === 0 ? "codex" : "opencode",
      state: status === "running" ? "running" : i === 1 ? "failed" : "succeeded",
      ...(usage && { usage }),
    }),
  );
  for (let i = 1; i < localChecks; i++)
    save("retest-" + i, { phase: "retest", state: "succeeded" });
  if (commit) save("commit", { phase: "commit", state: "succeeded" });
  return run;
}

it("counts every actual call once, including repairs and stopped rounds, across an empty final plan", async () => {
  const { root, state } = fixture();
  const seeding = new Store(state);
  const cruiseId = "totals";
  // One observed cruise, stripped of prompts and ids. Cached reads are a subset.
  // [total, cached, agent calls, local checks, earlier commits, outcome, commit]
  const totals = [
    [8_734_300, 8_257_253, 10, 4, 0, "succeeded", "a".repeat(40)],
    [51_317_631, 49_837_247, 13, 4, 1, "blocked"],
    [30_837_440, 29_805_880, 11, 6, 1, "succeeded", "b".repeat(40)],
    [22_346_215, 21_509_924, 11, 4, 2, "blocked"],
    [56_281_078, 54_899_092, 13, 7, 2, "blocked"],
    [21_452, 14_592, 1, 1, 2, "succeeded"],
  ] as const;
  const runIds: string[] = [];
  try {
    for (const [
      index,
      [total, cachedInput, count, localChecks, commits, status, commit],
    ] of totals.entries()) {
      const calls = Array.from({ length: count }, (_, i) =>
        i === 0 ? { total: total - count + 1, cachedInput } : { total: 1, cachedInput: 0 },
      );
      runIds.push(
        usageRound(
          seeding,
          root,
          cruiseId,
          total,
          calls,
          index + 1,
          status,
          commit,
          commits,
          localChecks,
        ).id,
      );
    }
  } finally {
    seeding.close();
  }
  const before = rawState(state);
  const store = Store.openReadOnly(state)!;
  try {
    setLanguage("zh-CN", "zh-CN");
    const persisted = Array.from(
      store.cruiseRuns(undefined, undefined, undefined, { cruiseId, chronological: true }),
    );
    expect(persisted.map((r) => r.tokenSum)).toEqual(totals.map(([value]) => value));
    expect(persisted.filter((r) => r.status === "blocked")).toHaveLength(3);
    expect(persisted.at(-1)?.autopilot.noWork).toBe(true);
    expect(persisted.at(-1)?.subtasks).toEqual([]);
    const records = runIds.flatMap((id) => store.attempts(id));
    const calls = records.filter((a) => a.agent && !a.beforeTurn);
    expect(calls).toHaveLength(59);
    expect(calls.reduce((sum, a) => sum + (a.usage?.total ?? 0), 0)).toBe(169_538_116);
    expect(calls.reduce((sum, a) => sum + (a.usage?.cachedInput ?? 0), 0)).toBe(164_323_988);
    const local = records.filter((a) => !a.agent);
    expect(local).toHaveLength(28);
    expect(local.every((a) => !a.usage && !a.beforeTurn)).toBe(true);
    const batch = vi.spyOn(store, "attemptsFor");
    const perRun = vi.spyOn(store, "attempts");
    const report = cruiseBrief(store, cruiseId, root)!;
    expect(report.rounds).toBe(6);
    expect(report.commits).toBe(2);
    expect(report.usage).toEqual({
      reported: 169_538_116,
      cachedInput: 164_323_988,
      totalComplete: true,
      cacheComplete: true,
    });
    expect(report.usage?.reported).not.toBe(21_452);
    expect(report.usage?.reported).not.toBe(169_538_116 + 164_323_988);
    expect(batch).toHaveBeenCalledTimes(1);
    expect(batch.mock.calls[0]?.[0]).toEqual(runIds);
    expect(perRun).not.toHaveBeenCalled();
    expect(cruiseUsageLabels(report.usage!)).toEqual([
      "本趟上报 169,538,116 Token",
      "其中缓存读取 164,323,988",
    ]);

    batch.mockClear();
    configureCliLanguage(["--lang=zh-CN"]);
    const terminal = formatCruiseTerminalSummary(store, cruiseId)!;
    const zhClosing = usageLines(terminal, "全程用量 · ");
    expect(zhClosing).toHaveLength(1);
    expect(zhClosing).toContain("全程用量 · 本趟上报 169538116 Token · 其中缓存读取 164323988");
    expect(batch).toHaveBeenCalledTimes(1);
    expect(batch.mock.calls[0]?.[0]).toEqual(runIds);
    expect(perRun).not.toHaveBeenCalled();
    const last = store.describe(runIds.at(-1)!);
    const lastAttempts = store.attemptsFor([last.id]).get(last.id)!;
    const lastDetail = formatRunDetail(last, lastAttempts);
    expect(lastDetail).toContain("状态 · 无新任务 · 阶段 结束 · 本轮上报 21452 Token");
    expect(lastDetail).not.toContain("169538116");

    configureCliLanguage(["--lang=en"]);
    expect(cruiseUsageLabels(report.usage!)).toEqual([
      "This cruise reported 169,538,116 tokens",
      "Including 164,323,988 cached reads",
    ]);
    const enClosing = usageLines(formatCruiseTerminalSummary(store, cruiseId)!, "Cruise usage: ");
    expect(enClosing).toHaveLength(1);
    expect(enClosing).toContain(
      "Cruise usage: This cruise reported 169538116 tokens · Including 164323988 cached reads",
    );
    expect(formatRunDetail(last, lastAttempts)).toContain(
      "no work · phase done · this round reported 21452 tokens",
    );
    const lastId = last.id;
    expect(needsCruiseHistory(last)).toBe(true);
    const pages = vi.spyOn(Store.prototype, "cruiseRuns");
    const batches = vi.spyOn(Store.prototype, "attemptsFor");
    const single = vi.spyOn(Store.prototype, "attempts");
    const zhStatus = await cliStatus(state, "zh-CN", lastId);
    expect(pages).toHaveBeenCalledExactlyOnceWith(undefined, undefined, undefined, {
      cruiseId,
      chronological: true,
    });
    expect(batches).toHaveBeenCalledExactlyOnceWith(runIds);
    expect(single).toHaveBeenCalledExactlyOnceWith(lastId);
    expect(usageLines(zhStatus, "全程用量 · ")).toEqual(zhClosing);
    expect(zhStatus).toContain("本轮上报 21452 Token");
    expect(zhStatus).not.toContain("本轮上报 169538116");

    const enStatus = await cliStatus(state, "en", lastId);
    expect(usageLines(enStatus, "Cruise usage: ")).toEqual(enClosing);
    expect(enStatus).toContain("this round reported 21452 tokens");
    expect(enStatus).not.toContain("this round reported 169538116");

    batches.mockClear();
    const oldRound = await cliStatus(state, "en", persisted[2]!.id);
    expect(usageLines(oldRound, "Cruise usage: ")).toEqual([]);
    expect(oldRound).toContain("this round reported " + String(totals[2][0]) + " tokens");
    expect(oldRound).not.toContain("169538116");

    const rawOutput = await cliStatus(state, "en", lastId, "--json");
    const raw = JSON.parse(rawOutput) as Record<string, unknown>;
    expect(batches).not.toHaveBeenCalled();
    expect(Object.keys(raw).sort()).toEqual(["attempts", "run"]);
    expect(raw).toEqual({
      run: store.describe(lastId),
      attempts: store.attempts(lastId),
    });
    expect(JSON.stringify(raw)).not.toContain("Cruise usage");
    expect(rawState(state)).toEqual(before);
  } finally {
    store.close();
  }
});

it("distinguishes a missing call total from missing cached reads only", async () => {
  setLanguage("zh-CN", "zh-CN");
  const { root, state } = fixture();
  const store = new Store(state);
  try {
    const first = { total: 200, cachedInput: 50 };
    const missing = usageRound(store, root, "partial-call", 400, [
      { total: 400, cachedInput: 100 },
      undefined,
    ]);
    usageRound(store, root, "missing-cache", 300, [first, { total: 100 }]);
    usageRound(store, root, "no-cache", 200, [{ total: 200 }]);
    usageRound(store, root, "missing-total", 300, [first, undefined]);
    usageRound(store, root, "unknown", 900, [undefined]);

    const partialReport = cruiseBrief(store, "partial-call", root)!;
    expect(partialReport.usage).toEqual({
      reported: 400,
      cachedInput: 100,
      totalComplete: false,
      cacheComplete: false,
    });
    expect(cruiseUsageLabels(partialReport.usage!)).toEqual([
      "用量记录不完整 · 已确认上报 400 Token",
      "缓存记录不完整 · 已确认读取 100",
    ]);

    const cacheReport = cruiseBrief(store, "missing-cache", root)!;
    expect(cacheReport.usage).toEqual({
      reported: 300,
      cachedInput: 50,
      totalComplete: true,
      cacheComplete: false,
    });
    expect(cruiseUsageLabels(cacheReport.usage!)).toEqual([
      "本趟上报 300 Token",
      "缓存记录不完整 · 已确认读取 50",
    ]);
    setLanguage("en", "en-US");
    expect(cruiseUsageLabels(cacheReport.usage!)).toEqual([
      "This cruise reported 300 tokens",
      "Cached reads incomplete · 50 confirmed",
    ]);

    setLanguage("zh-CN", "zh-CN");
    const noCacheReport = cruiseBrief(store, "no-cache", root)!;
    expect(noCacheReport.usage).toEqual({
      reported: 200,
      totalComplete: true,
      cacheComplete: false,
    });
    expect(cruiseUsageLabels(noCacheReport.usage!)).toEqual([
      "本趟上报 200 Token",
      "缓存读取未完整上报",
    ]);

    const missingTotalReport = cruiseBrief(store, "missing-total", root)!;
    expect(missingTotalReport.usage).toEqual({
      reported: 200,
      cachedInput: 50,
      totalComplete: false,
      cacheComplete: false,
    });
    expect(missingTotalReport.usage?.totalComplete).toBe(false);
    expect(cruiseUsageLabels(missingTotalReport.usage!)).toEqual([
      "用量记录不完整 · 已确认上报 200 Token",
      "缓存记录不完整 · 已确认读取 50",
    ]);

    const unknownReport = cruiseBrief(store, "unknown", root)!;
    expect(unknownReport.usage).toEqual({ totalComplete: false, cacheComplete: false });
    expect(cruiseUsageLabels(unknownReport.usage!)).toEqual([
      "用量记录不完整",
      "缓存读取未完整上报",
    ]);
    expect(cruiseUsageLabels(unknownReport.usage!).join("")).not.toMatch(/\b0\b|900/);
    setLanguage("en", "en-US");
    expect(cruiseUsageLabels(unknownReport.usage!)).toEqual([
      "Usage incomplete",
      "Cached reads were not fully reported",
    ]);
    configureCliLanguage(["--lang=en"]);
    const usageLine = (id: string) =>
      formatCruiseTerminalSummary(store, id)!
        .split("\n")
        .find((line) => line.startsWith("Cruise usage: "));
    expect(usageLine("partial-call")).toBe(
      "Cruise usage: Usage incomplete · 400 tokens confirmed · Cached reads incomplete · 100 confirmed",
    );
    const partial = await cliStatus(state, "en", missing.id);
    expect(usageLines(partial, "Cruise usage: ")).toEqual([usageLine("partial-call")]);
    expect(partial).not.toContain("This cruise reported 400 tokens");
    expect(partial).toContain("this round reported 400 tokens");
    expect(usageLine("missing-cache")).toBe(
      "Cruise usage: This cruise reported 300 tokens · Cached reads incomplete · 50 confirmed",
    );
    expect(usageLine("no-cache")).toBe(
      "Cruise usage: This cruise reported 200 tokens · Cached reads were not fully reported",
    );
    expect(usageLine("missing-total")).toBe(
      "Cruise usage: Usage incomplete · 200 tokens confirmed · Cached reads incomplete · 50 confirmed",
    );
    expect(usageLine("unknown")).toBe(
      "Cruise usage: Usage incomplete · Cached reads were not fully reported",
    );
  } finally {
    configureCliLanguage(["--lang=en"]);
    setLanguage("zh-CN", "zh-CN");
    store.close();
  }
});

it("separates a missing attempt from a bad cache reading and ignores invalid token counts", () => {
  const { root, state } = fixture();
  const store = new Store(state);
  try {
    const call = { total: 8, cachedInput: 2 };
    usageRound(store, root, "dropped", 10, [call]);
    usageRound(store, root, "broken", 8, [call, { total: 0.5, cachedInput: 0.5 }]);
    usageRound(store, root, "cache", 16, [call, { total: 8, cachedInput: 9 }]);
    for (const id of ["dropped", "broken"])
      expect(cruiseBrief(store, id, root)?.usage).toEqual({
        reported: 8,
        cachedInput: 2,
        totalComplete: false,
        cacheComplete: false,
      });
    expect(cruiseBrief(store, "cache", root)?.usage).toEqual({
      reported: 16,
      cachedInput: 2,
      totalComplete: true,
      cacheComplete: false,
    });
  } finally {
    store.close();
  }
});

it("marks usage incomplete when round history is missing", async () => {
  setLanguage("zh-CN", "zh-CN");
  const { root, state } = fixture();
  const store = new Store(state);
  try {
    const gap = usageRound(store, root, "gap-usage", 100, [{ total: 100, cachedInput: 40 }], 2);
    const zhGap = await cliStatus(state, "zh-CN", gap.id);
    expect(usageLines(zhGap, "全程用量 · ")).toEqual([
      "全程用量 · 用量记录不完整 · 已确认上报 100 Token · 缓存记录不完整 · 已确认读取 40",
    ]);
    expect(zhGap).not.toContain("本趟上报 100 Token");
    const report = cruiseBrief(store, "gap-usage", root)!;
    expect(report.usage).toEqual({
      reported: 100,
      cachedInput: 40,
      totalComplete: false,
      cacheComplete: false,
    });
    expect(cruiseUsageLabels(report.usage!)).toEqual([
      "用量记录不完整 · 已确认上报 100 Token",
      "缓存记录不完整 · 已确认读取 40",
    ]);

    usageRound(store, root, "no-calls", 500, []);
    const noCalls = cruiseBrief(store, "no-calls", root)!;
    expect(noCalls.usage).toEqual({ totalComplete: false, cacheComplete: false });
    expect(cruiseUsageLabels(noCalls.usage!)).toEqual(["用量记录不完整", "缓存读取未完整上报"]);
    configureCliLanguage(["--lang=en"]);
    const gapTerminal = formatCruiseTerminalSummary(store, "gap-usage")!;
    expect(gapTerminal).toContain("Incomplete history");
    expect(gapTerminal).toContain(
      "Cruise usage: Usage incomplete · 100 tokens confirmed · Cached reads incomplete · 40 confirmed",
    );
    const noCallsTerminal = formatCruiseTerminalSummary(store, "no-calls")!;
    expect(noCallsTerminal).toContain(
      "Cruise usage: Usage incomplete · Cached reads were not fully reported",
    );
    expect(noCallsTerminal).not.toMatch(/\b0\b|500/);
  } finally {
    configureCliLanguage(["--lang=en"]);
    setLanguage("zh-CN", "zh-CN");
    store.close();
  }
});

it("keeps stopped usage hidden while running and from other projects", async () => {
  setLanguage("zh-CN", "zh-CN");
  const { root, state } = fixture();
  const store = new Store(state);
  try {
    usageRound(store, root, "owned-usage", 888, [{ total: 888, cachedInput: 120 }]);
    const own = cruiseBrief(store, "owned-usage", root)!;
    expect(own.usage).toEqual({
      reported: 888,
      cachedInput: 120,
      totalComplete: true,
      cacheComplete: true,
    });
    const foreign = cruiseBrief(store, "owned-usage", "another-project")!;
    expect(foreign.currentProject).toBe(false);
    expect(foreign.usage).toBeUndefined();
    expect(JSON.stringify(foreign)).not.toContain("cachedInput");
    expect(JSON.stringify(foreign)).not.toContain("totalComplete");
    configureCliLanguage(["--lang=en"]);
    expect(formatCruiseTerminalSummary(store, "owned-usage")).toContain(
      "Cruise usage: This cruise reported 888 tokens · Including 120 cached reads",
    );

    const otherRoot = join(root, "other");
    const batch = vi.spyOn(store, "attemptsFor");
    const first = usageRound(store, root, "mixed-usage", 987654, [
      { total: 987654, cachedInput: 123456 },
    ]);
    const latest = usageRound(
      store,
      otherRoot,
      "mixed-usage",
      4444444,
      [{ total: 4444444, cachedInput: 555555 }],
      2,
    );
    const mixed = cruiseBrief(store, "mixed-usage", root)!;
    expect(mixed.usage).toEqual({
      reported: 987654,
      cachedInput: 123456,
      totalComplete: false,
      cacheComplete: false,
    });
    expect(JSON.stringify(mixed.usage)).not.toContain("4444444");
    expect(JSON.stringify(mixed.usage)).not.toContain("555555");
    const mixedTerminal = formatCruiseTerminalSummary(store, "mixed-usage");
    expect(mixedTerminal ?? "").not.toMatch(/Cruise usage|4444444|555555/);

    const latestText = await cliStatus(state, "en", latest.id);
    expect(latestText).not.toMatch(/Cruise usage|987654|123456/);
    expect(latestText).toContain("this round reported 4444444 tokens");
    const firstText = await cliStatus(state, "zh-CN", first.id);
    expect(firstText).not.toMatch(/全程用量|4444444|555555/);
    expect(firstText).toContain("本轮上报 987654 Token");
    expect(batch).toHaveBeenCalledExactlyOnceWith([first.id]);
    const running = usageRound(
      store,
      root,
      "running-usage",
      777,
      [{ total: 777, cachedInput: 77 }],
      1,
      "running",
    );
    const live = cruiseBrief(store, "running-usage", root)!;
    expect(live.active).toBe(true);
    expect(live.usage).toBeUndefined();
    expect(JSON.stringify(live)).not.toContain("cachedInput");
    expect(JSON.stringify(live)).not.toContain("totalComplete");
    expect(formatCruiseTerminalSummary(store, "running-usage")).toBeUndefined();
    expect(batch).toHaveBeenCalledTimes(1);
    store.release(running);
  } finally {
    configureCliLanguage(["--lang=en"]);
    setLanguage("zh-CN", "zh-CN");
    store.close();
  }
});

it("omits whole-cruise usage for ordinary tasks, running cruises and pending recovery", async () => {
  const f = fixture();
  const now = Date.UTC(2027, 0, 2, 3, 4, 5);
  vi.spyOn(Date, "now").mockReturnValue(now);
  const ids = (() => {
    const seeding = new Store(f.state);
    try {
      const ordinary = seeding.create(f.root, workspace(f.root), "Plain task", options());
      ordinary.status = "succeeded";
      ordinary.phase = "done";
      ordinary.tokenSum = 321;
      seeding.save(ordinary);
      seeding.release(ordinary);
      seeding.saveAttempt(ordinary.id, {
        id: ordinary.id + "-call",
        phase: "implement",
        agent: "codex",
        state: "succeeded",
        startedAt: 1,
        usage: { total: 321, cachedInput: 21 },
      });

      const running = usageRound(
        seeding,
        join(f.root, "active"),
        "running-usage",
        777,
        [{ total: 777, cachedInput: 77 }],
        1,
        "running",
      );
      const waiting = add(
        seeding,
        f.root,
        "waiting-usage",
        1,
        {
          deadline: now + 3_600_000,
          reconnect: {
            phase: "implement",
            failures: ["opencode"],
            rebuilt: [],
            sweeps: 0,
            expires: now + 120_000,
            readyAt: now + 2_000,
          },
        },
        "blocked",
        true,
        workspace(f.root),
        (run) => {
          run.options.madRun = true;
          run.phase = "implement";
          run.failureKind = "transport";
          run.message = "Transport interrupted";
          run.tokenSum = 555;
        },
      );
      seeding.saveAttempt(waiting.id, {
        id: waiting.id + "-call",
        phase: "implement",
        agent: "opencode",
        state: "failed",
        startedAt: 1,
        usage: { total: 555, cachedInput: 55 },
      });

      const locked = usageRound(
        seeding,
        f.root,
        "locked-usage",
        666,
        [{ total: 666, cachedInput: 66 }],
        1,
        "blocked",
      );
      seeding.saveAttempt(locked.id, {
        id: locked.id + "-uncertain",
        phase: "review",
        agent: "opencode",
        state: "uncertain",
        startedAt: 1,
        usage: { total: 666, cachedInput: 66 },
      });
      configureCliLanguage(["--lang=en"]);
      expect(formatCruiseTerminalSummary(seeding, "locked-usage")).toContain("Stop unconfirmed");
      expect(formatCruiseTerminalSummary(seeding, "locked-usage")).not.toContain("Cruise usage");
      expect(cruiseBrief(seeding, "locked-usage", f.root)?.usage).toBeUndefined();
      expect(cruiseBrief(seeding, "waiting-usage", f.root)?.usage).toBeUndefined();
      expect(formatCruiseTerminalSummary(seeding, "waiting-usage")).toBeUndefined();
      return { ordinary: ordinary.id, running: running.id, waiting: waiting.id, locked: locked.id };
    } finally {
      seeding.close();
    }
  })();
  for (const id of [ids.ordinary, ids.running, ids.waiting, ids.locked]) {
    const zh = await cliStatus(f.state, "zh-CN", id);
    expect(usageLines(zh, "全程用量 · ")).toEqual([]);
    expect(zh).not.toContain("全程用量");
    const en = await cliStatus(f.state, "en", id);
    expect(usageLines(en, "Cruise usage: ")).toEqual([]);
    expect(en).not.toContain("Cruise usage");
  }
  const waiting = await cliStatus(f.state, "en", ids.waiting);
  expect(waiting).toContain("Reconnect:");
  expect(waiting).toContain("this round reported 555 tokens");
  const lockedStatus = await cliStatus(f.state, "en", ids.locked);
  expect(lockedStatus).toContain("Stop unconfirmed");
  configureCliLanguage(["--lang=en"]);
});
