import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, expect, it, vi } from "vitest";

import { add, options, workspace, adapters, rawState, deadline } from "./helpers/cruise-history.js";
import { FakeDocument } from "./helpers/desktop-dom.js";

import {
  clearCruiseFilter,
  cruisePageTarget,
  cruiseRequest,
  filterCruises,
  openCruiseList,
  showCruisePage,
} from "../src/desktop/cruise-filter.js";
import { CRUISE_PAGE_SIZE, DesktopController } from "../src/desktop/controller.js";
import { handoffLabel } from "../src/desktop/cruise-replay.js";
import type { CruiseJourney } from "../src/run.js";
import type { CruiseResult, DesktopCruise } from "../src/desktop/contracts.js";
import { cruiseDeadlineHint } from "../src/desktop/cruise-deadline.js";
import { cruiseProgressLabel, cruiseScene } from "../src/desktop/cruise-scene.js";
import { cruiseContext } from "../src/cli-cruise-ending.js";
import { formatRunDetail } from "../src/report.js";
import { formatCruiseTerminalSummary } from "../src/cruise-terminal.js";
import { setLanguage } from "../src/i18n.js";
import {
  cruiseRow,
  reportSummary,
  nextCruiseDraft,
  cruiseTitle,
  resultStatus,
  resultWarning,
  splitResults,
  priorityConcerns,
} from "../src/desktop/cruise-records.js";
import { cruiseBrief, cruiseEvidence } from "../src/desktop/cruise-report.js";
import { cruiseResultMeta } from "../src/desktop/cruise-evidence-view.js";
import { cruiseCountLabels } from "../src/desktop/cruise-brief-view.js";
import { selectImprovement } from "../src/autopilot-round.js";
import * as runtime from "../src/runtime.js";
import { Store, type Attempt, type Run } from "../src/store.js";
import { workspaceKey } from "../src/workspace.js";

vi.setConfig({ testTimeout: 30_000 });

const base = realpathSync(tmpdir());
const fixtures: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const fixture of fixtures.splice(0))
    if (dirname(fixture) === base && basename(fixture).startsWith("ekiden-cruises-"))
      rmSync(fixture, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(base, "ekiden-cruises-"));
  fixtures.push(root);
  return { root, state: join(root, "state") };
}

it("serializes queue edits across connections and snapshots them with the new round reservation", () => {
  const { state, root } = fixture();
  const store = new Store(state);
  const other = new Store(state);
  const cruiseId = "queued";
  const deadline = Date.now() + 1_200_000;
  try {
    const first = add(store, root, cruiseId, 1, { deadline }, "running", false);
    const next = (change: object) =>
      other.changeCruiseNote(root, { cruiseId, version: other.inbox(cruiseId).version, ...change });
    const a = next({ action: "add", kind: "task", text: "Report expenses" }).items[0]!;
    const b = next({ action: "add", kind: "constraint", text: "Never edit originals" }).items[1]!;
    const c = next({ action: "add", kind: "task", text: "Cancelled" }).items[2]!;
    expect(() =>
      other.changeCruiseNote(root, { cruiseId, version: 1, action: "remove", id: b.id }),
    ).toThrow(/更新/);
    expect(() =>
      other.changeCruiseNote("other", { cruiseId, version: 3, action: "remove", id: b.id }),
    ).toThrow();
    next({ action: "up", id: b.id });
    next({ action: "hold", id: a.id });
    next({ action: "remove", id: c.id });
    expect(store.inbox(cruiseId).items.map((i) => i.id)).toEqual([b.id, a.id]);
    expect(store.get(first.id).autopilot?.instructions).toBeUndefined();
    expect(() => add(other, root, cruiseId, 2, { commits: 0, deadline })).toThrow();
    expect(store.inbox(cruiseId).items[0]?.round).toBeUndefined();
    first.status = "succeeded";
    store.save(first);
    store.release(first);
    const second = add(store, root, cruiseId, 2, { commits: 0, deadline }, "running", false);
    expect(second.autopilot?.instructions).toEqual([{ kind: b.kind, text: b.text }]);
    next({ action: "restore", id: a.id });
    next({ action: "remove", id: b.id });
    expect(store.get(second.id).autopilot?.instructions).toEqual(second.autopilot?.instructions);
    other.requestCancel(second.id);
    expect(() => next({ action: "add", kind: "task", text: "too late" })).toThrow();
    expect(() => add(store, root, cruiseId, 3, { commits: 0, deadline })).toThrow();
    expect(store.pendingNotes(cruiseId)).toBe(true);
    store.release(second);
  } finally {
    other.close();
    store.close();
  }
});

it("shows actual replies by role, including failed checks but excluding unconfirmed handoffs", () => {
  const { root, state } = fixture();
  const store = new Store(state);
  try {
    const run = add(store, root, "loop", 1, {
      journey: {
        startedAt: 1,
        events: [
          { at: 2, phase: "plan", kind: "reply", agent: "codex" },
          { at: 3, phase: "implement", kind: "reply", agent: "opencode" },
          { at: 4, phase: "repair", kind: "session_missing", agent: "opencode" },
          { at: 5, phase: "repair", kind: "reply", agent: "opencode" },
          { at: 6, phase: "repair", kind: "reply", agent: "opencode" },
          { at: 7, phase: "repair", kind: "escalate", agent: "codex" },
          { at: 8, phase: "repair", kind: "reply", agent: "codex" },
          { at: 9, phase: "review", kind: "quota", agent: "private-agent" },
          { at: 10, phase: "review", kind: "reply", agent: "codex" },
        ],
      },
    });
    for (const phase of ["plan", "implement", "repair", "review"] as const) {
      const worker = phase === "implement";
      store.saveAttempt(run.id, {
        id: phase,
        phase,
        agent: worker ? "opencode" : "codex",
        state: worker ? "failed" : "succeeded",
      });
    }
    const [saved] = store.cruiseRuns(1, 0, undefined, { cruiseId: "loop" });
    expect(cruiseEvidence(store, saved!).stages).toEqual([
      { phase: "plan", agent: "Codex", replies: 1 },
      { phase: "implement", agent: "OpenCode", replies: 1 },
      { phase: "repair", agent: "OpenCode", replies: 2 },
      { phase: "repair", agent: "Codex", replies: 1 },
      { phase: "review", agent: "Codex", replies: 1 },
    ]);
  } finally {
    store.close();
  }
});

it("bounds the display and falls back to confirmed legacy attempts without exposing custom IDs", () => {
  const { root, state } = fixture();
  const store = new Store(state);
  try {
    const run = add(store, root, "past", 1);
    for (let i = 0; i < 23; i++)
      store.saveAttempt(run.id, {
        id: "legacy-" + i,
        phase: i % 2 ? "repair" : "review",
        agent: "codex",
        state: "succeeded",
      });
    store.saveAttempt(run.id, {
      id: "limited",
      phase: "implement",
      agent: "opencode",
      state: "failed",
      failureKind: "quota",
    });
    store.saveAttempt(run.id, {
      id: "probe",
      phase: "review",
      agent: "opencode",
      beforeTurn: true,
      state: "succeeded",
    });
    store.saveAttempt(run.id, {
      id: "private",
      phase: "plan",
      agent: "private-agent",
      state: "succeeded",
    });
    const [saved] = store.cruiseRuns(1, 0, undefined, { cruiseId: "past" });
    const evidence = cruiseEvidence(store, saved!);
    expect(evidence.stages).toHaveLength(20);
    expect(evidence.stages.at(-1)).toEqual({ phase: "review", agent: "Codex", replies: 1 });
    expect(evidence).toHaveProperty("earlierStages", true);
    expect(JSON.stringify(evidence)).not.toMatch(/private-agent|OpenCode/);
  } finally {
    store.close();
  }
});

it("uses the first task sentence for navigation without rewriting a draft or breaking paths", () => {
  const text = "核对接力记录。查看上轮的证据，保留人工决定。";
  expect(cruiseTitle(text)).toBe("核对接力记录");
  const goal = "请修复 Ekiden 真实巡航结束后，最新一轮的成功状态掩盖跳过的失败任务";
  expect(cruiseTitle(goal + "。保留完整历史。")).toBe(goal);
  expect(cruiseTitle("Fix src/search.ts on v2.7. Keep full coverage.")).toBe(
    "Fix src/search.ts on v2.7",
  );
  expect(cruiseTitle("保留 Node.js 的设置\n核对检查结果")).toBe("保留 Node.js 的设置");
  expect(cruiseTitle("Check https://example.org/a.b?q=1")).toBe(
    "Check https://example.org/a.b?q=1",
  );
  expect(cruiseTitle("  ")).toBe("");
  expect(nextCruiseDraft({ task: text })).toBe(text);
});

it("keeps unresolved checks, earlier evidence gaps and uncertain stops in the first view", () => {
  const clean: CruiseResult = {
    runId: "ok",
    cruiseId: "long",
    cwd: "/sample",
    status: "succeeded",
    outcome: "committed",
    editable: true,
    verification: "passed",
    reviewItems: { total: 1, observed: 1 },
  };
  const needsCheck = { ...clean, runId: "open", reviewItems: { total: 3, observed: 1 } };
  const earlier = { ...clean, runId: "earlier", earlier: [needsCheck] };
  const missing = { ...clean, runId: "gap", unverifiedCommit: true as const };
  const covered = { ...needsCheck, runId: "covered", latestReviewItems: clean.reviewItems! };
  const ordinary = Array.from({ length: 1000 }, (_, i) => ({ ...clean, runId: String(i) }));
  const all = [...ordinary, needsCheck, earlier, missing, covered];
  const { visible, more } = splitResults(all);
  expect(visible.slice(0, 3)).toEqual([needsCheck, earlier, missing]);
  expect(visible.length).toBeLessThanOrEqual(8);
  expect([...visible.slice(3), ...more]).toEqual([...ordinary, covered]);
  expect(all[0]).toBe(ordinary[0]);
  expect(resultWarning(earlier)).toBe("之前的轮次待核对");
  expect(
    resultWarning({ ...earlier, earlier: [{ ...needsCheck, reviewContinued: true }] }),
  ).toBeUndefined();
  expect(resultWarning(missing)).toBe("验收信息不完整");
  expect(resultWarning(covered)).toBeUndefined();
  expect(splitResults([clean, covered])).toEqual({ visible: [clean, covered], more: [] });
  const first = { ...clean, runId: "failed", outcome: "ended" as const };
  const active = { ...first, runId: "unknown", stop: { reason: "stop-unconfirmed" as const } };
  expect(priorityConcerns([first, active])).toEqual([active, first]);
  setLanguage("en", "en");
  try {
    expect(resultWarning({ ...needsCheck, reviewItems: { total: 2, observed: 1 } })).toBe(
      "1 open check",
    );
    expect(resultWarning(needsCheck)).toBe("2 open checks");
  } finally {
    setLanguage("zh-CN", "zh-CN");
  }
});

it("keeps the last blocker separate from past repairs, successful checks and the original task", () => {
  const { root, state } = fixture();
  const store = new Store(state);
  try {
    const objective = "核对接力记录。\n审查时请检查两个账号。\npassword=secret_objective";
    const first = add(store, root, "clutter", 1, {}, "blocked", true, workspace(root), (run) => {
      run.phase = "review";
      run.verification = "passed";
      run.review = "BLOCK\nVERIFY_ONLY\nMissing test output";
      run.subtasks = [
        { id: "one", dependencies: [], objective, acceptanceCriteria: [], status: "succeeded" },
      ];
    });
    add(store, root, "clutter", 2, { noWork: true }, "succeeded");
    const report = cruiseBrief(store, "clutter", root)!;
    const row = report.concerns[0]!;
    expect(row.runId).toBe(first.id);
    expect(report.events.map(({ kind }) => kind)).toEqual(["start", "concern", "stop"]);
    expect(report.events[1]).toMatchObject({ round: 1, runId: first.id, at: undefined });
    expect(report.relays).toBe(0);
    expect(report.commits).toBe(0);
    expect(resultStatus(row)).toBe("审查未通过，需补充验证");
    expect(resultStatus({ ...row, stop: { phase: "review", reason: "timeout" } })).toBe("审查超时");
    const finished = {
      ...row,
      outcome: "committed" as const,
      verdict: "PASS" as const,
      relay: { stages: [], correction: "verify" as const },
    };
    delete finished.stop;
    delete finished.needsVerification;
    expect(resultStatus(finished)).toBe("已提交");
    expect(JSON.stringify(report)).not.toMatch(/secret_objective|审查时请检查|Missing test output/);
    expect(cruiseBrief(store, "clutter", "other")?.concerns[0]).not.toHaveProperty(
      "needsVerification",
    );
    const [run] = store.cruiseRuns(1, 0, undefined, { cruiseId: "clutter", chronological: true });
    const proof = cruiseEvidence(store, run!);
    expect(proof.objective).toContain("审查时请检查两个账号");
    expect(proof.objective).not.toContain("secret_objective");
    expect(proof.review).toContain("Missing test output");
  } finally {
    store.close();
  }
});

it("reports the entire cruise across pages without turning missing observations into verified checks", () => {
  const { root: directory, state } = fixture();
  const root = workspaceKey(directory);
  const store = new Store(state);
  try {
    const first = add(store, directory, "trip", 1, {}, "blocked", true, workspace(root), (run) => {
      run.phase = "review";
      run.verification = "passed";
      run.review = "BLOCK\nMissing a regression test";
      run.checkpoint = { ...run.initial, fingerprint: "dirty" };
    });
    const checkout = join(directory, "Next");
    const tree = { project: root, root: checkout, branch: "next", base: first.initial.head };
    for (let i = 2; i <= 14; i++) {
      const round = add(
        store,
        checkout,
        "trip",
        i,
        {
          commits: 0,
          commit: String(i),
          skipped: [{ runId: first.id, objective: "preserved" }],
          journey: { startedAt: 1000 * i, events: [] },
        },
        "succeeded",
        false,
        workspace(workspaceKey(checkout), tree),
      );
      round.subtasks = [
        {
          id: "one",
          dependencies: [],
          objective: "Refine a note",
          acceptanceCriteria: ["keep links"],
          status: "succeeded",
        },
      ];
      round.verification = "agent";
      round.review = "PASS\nBearer secret_review";
      round.implementation = "password=secret_input";
      round.sessions.plan = { codex: "private-session" };
      store.save(round);
      store.release(round);
    }
    const report = cruiseBrief(store, "trip", root)!;
    expect(report).toMatchObject({
      rounds: 14,
      commits: 13,
      partial: true,
      relays: 0,
      active: false,
    });
    expect(report.concerns).toMatchObject([{ runId: first.id, isolated: true }]);
    // Preserving a checkout doesn't explain why a tested change wasn't delivered.
    const blocked = report.concerns[0]!;
    expect(cruiseResultMeta(blocked)).toContain("审查未通过 · 保留现场 · 检查通过");
    try {
      setLanguage("en", "en-US");
      expect(cruiseResultMeta(blocked)).toContain("Review blocked · Preserved · Checks passed");
    } finally {
      setLanguage("zh-CN", "zh-CN");
    }
    expect(reportSummary(report).next).toContain("保留的工作区");
    const other = { ...report.concerns[0]!, outcome: "stop-unconfirmed" as const };
    delete other.stop; // Older records have only the outcome.
    expect(reportSummary({ ...report, concerns: [...report.concerns, other] }).next).toContain(
      "停止",
    );
    expect(reportSummary({ ...report, concerns: [] }).heading).toContain("1 项成果");
    const noChange = { ...report.results[0]!, outcome: "no-change" as const };
    expect(reportSummary({ ...report, concerns: [], results: [noChange] }).heading).toContain(
      "没有新提交",
    );
    expect(report.results).toMatchObject([
      { repeats: 13, verification: "agent", verdict: "PASS", round: 14 },
    ]);
    expect(report.events.filter((e) => e.kind === "preserved")).toHaveLength(1);
    expect(report.results[0]?.earlier?.map((row) => row.commit)).toEqual(
      Array.from({ length: 12 }, (_, i) => String(i + 2)),
    );
    expect(report.results[0]?.earlier?.[1]).not.toHaveProperty("earlier");
    expect(JSON.stringify(report)).not.toMatch(/secret_|private-session|models/);
    const latest = [...store.cruiseRuns(1, 0, undefined, { cruiseId: "trip" })][0]!;
    const evidence = cruiseEvidence(store, latest);
    expect(evidence.criteria).toEqual(["keep links"]);
    expect(JSON.stringify(evidence)).not.toMatch(/secret_|private-session|models/);
    expect(cruiseBrief(store, "trip", "other")?.results[0]?.editable).toBe(false);
    expect(cruiseBrief(store, "absent")).toBeUndefined();
  } finally {
    store.close();
  }
});

it("surfaces a specific user decision only in the original project and keeps the goal editable", () => {
  const { root, state } = fixture();
  const store = new Store(state);
  try {
    const question = "要保留哪个旧版格式？";
    const task = "迁移本地搜索";
    add(
      store,
      root,
      "decision",
      1,
      { needsInput: true },
      "blocked",
      true,
      workspace(root),
      (run) => {
        run.options.cruiseTask = task;
        run.autopilot!.decisions = ["保留历史记录。", "不更改索引格式。"];
        run.message = question;
        run.phase = "done";
      },
    );
    const report = cruiseBrief(store, "decision", root)!;
    expect(report).toMatchObject({
      needsInput: question,
      task,
      ending: "unfinished",
      active: false,
    });
    expect(reportSummary(report)).toMatchObject({ heading: "等待你决定", next: question });
    const draft = nextCruiseDraft(report, "跟进修复");
    expect(draft).toBe(
      task + "\n\n上次巡航中你的决定\n保留历史记录。\n不更改索引格式。\n\n跟进修复",
    );
    expect(draft).not.toContain(question);
    expect(nextCruiseDraft(report, task).split(task)).toHaveLength(2);
    expect(JSON.stringify(cruiseBrief(store, "decision", "other"))).not.toMatch(
      /保留历史记录|要保留哪个旧版格式/,
    );
  } finally {
    store.close();
  }
});

it("separates reviewer observations, manual checks and missing evidence despite a green suite", () => {
  const { root, state } = fixture();
  const store = new Store(state);
  try {
    const run = add(
      store,
      root,
      "checklist",
      1,
      { commit: "a".repeat(40) },
      "succeeded",
      true,
      workspace(root),
      (r) => {
        r.options.cruiseTask = "修复搜索";
        r.autopilot!.delivery = { at: 1, retained: false };
        r.options.acceptance = "清空后仍为空\r\n\n保留方向键\n不修改历史";
        r.phase = "done";
        r.verification = "passed";
        r.verifiedFingerprint = r.autopilot!.reviewedFingerprint = r.checkpoint.fingerprint;
        r.subtasks = [
          {
            id: "1",
            objective: "修复搜索",
            dependencies: [],
            acceptanceCriteria: ["只有规划者的这一条"],
            status: "succeeded",
            implemented: r.checkpoint.fingerprint,
          },
        ];
        r.review = "PASS\n[A2?] 请在真机上按方向键\n[A1] search.test.mjs 覆盖延迟响应";
      },
    );
    const before = rawState(state);
    const receipt = formatCruiseTerminalSummary(store, "checklist")!;
    expect(receipt).toContain("[2] manual check · commit aaaaaaaaaaaa · 保留方向键");
    expect(receipt).toContain("[3] missing evidence · commit aaaaaaaaaaaa · 不修改历史");
    expect(receipt).not.toMatch(/请在真机|覆盖延迟响应|只有规划者|no open criteria/i);
    expect(rawState(state)).toEqual(before);
    const [saved] = store.cruiseRuns(1, 0, undefined, { cruiseId: "checklist" });
    const brief = cruiseBrief(store, "checklist", root)!;
    expect(reportSummary(brief).heading).toContain("验收条件待核对");
    expect(reportSummary({ ...brief, missingHistory: true }).heading).toContain(
      "轮次记录不完整，仍有验收条件待核对",
    );
    expect(reportSummary({ ...brief, ending: "deadline" }).next).toContain("还需核对");
    expect(brief.results[0]).toMatchObject({
      reviewItems: { total: 3, observed: 1 },
    });
    expect(cruiseBrief(store, "checklist", "elsewhere")!.results[0]).not.toHaveProperty(
      "reviewItems",
    );
    expect(cruiseEvidence(store, saved!)).toMatchObject({
      criteria: ["只有规划者的这一条"],
      review: "PASS",
      checklist: [
        { criterion: "清空后仍为空", kind: "observed", note: "search.test.mjs 覆盖延迟响应" },
        { criterion: "保留方向键", kind: "manual", note: "请在真机上按方向键" },
        { criterion: "不修改历史", kind: "missing" },
      ],
    });
    const status = formatRunDetail(store.describe(run.id), []);
    expect(status).toContain("search.test.mjs 覆盖延迟响应");
    expect(status).toContain("请在真机上按方向键");
    expect(status).toContain("不修改历史");
    for (const review of [
      "PASS",
      "PASS\n[A1] 先前意见\n[A1?] 重复",
      "PASS\n[A4] 越界\n[A1] api_key=do-not-print",
      "PASS\n[A1] " + "x".repeat(401),
    ]) {
      const again = cruiseEvidence(store, { ...saved!, review });
      expect(again.checklist?.map((item) => item.kind)).toEqual(["missing", "missing", "missing"]);
      expect(JSON.stringify(again)).not.toContain("do-not-print");
    }
    expect(
      cruiseEvidence(store, { ...saved!, verifiedFingerprint: "old" }).checklist,
    ).toBeUndefined();
    const automatic = cruiseEvidence(store, {
      ...saved!,
      options: { ...saved!.options, acceptance: "" },
      review: "PASS\n[A1] 逐项查看结果",
    });
    expect(automatic.checklist).toEqual([
      { criterion: "只有规划者的这一条", kind: "observed", note: "逐项查看结果" },
    ]);

    // A later review on top of this commit answers the two open conditions.
    add(
      store,
      root,
      "checklist",
      2,
      { commit: "b".repeat(40) },
      "succeeded",
      true,
      workspace(root),
      (r) => {
        r.options.cruiseTask = run.options.cruiseTask!;
        r.autopilot!.delivery = { at: 2, retained: false };
        r.options.acceptance = run.options.acceptance!;
        r.autopilot!.priorDelivery = {
          commit: run.autopilot!.commit!,
          round: 1,
          checks: "passed",
          manualChecks: [2],
          missingEvidence: [3],
        };
        r.phase = "done";
        r.verification = "passed";
        r.verifiedFingerprint = r.autopilot!.reviewedFingerprint = r.checkpoint.fingerprint;
        r.subtasks = [{ ...run.subtasks![0]!, objective: "再验证方向键" }];
        r.review = "PASS\n[A1] 验证迟到响应\n[A2] 验证方向键选中\n[A3] 验证历史记录";
      },
    );
    const revised = cruiseBrief(store, "checklist", root)!;
    expect(revised.results).toHaveLength(2);
    expect(revised.results.find((item) => item.runId === saved!.id)?.reviewItems).toEqual({
      total: 3,
      observed: 1,
    });
    expect(reportSummary(revised).heading).not.toContain("待核对");
    expect(cruiseEvidence(store, saved!).checklist?.[1]?.kind).toBe("manual");
  } finally {
    store.close();
  }
});

function scopedReviewOptions(goal: string, acceptance: string) {
  const value = options();
  value.cruiseTask = goal;
  value.acceptance = acceptance;
  return value;
}

function saveReviewRound(
  store: Store,
  root: string,
  cruiseId: string,
  round: number,
  fields: {
    initial: Run["initial"];
    options: ReturnType<typeof options>;
    fingerprint: string;
    review: string;
    objective: string;
    commit?: string;
    branch?: string;
    prepare?: (run: Run) => void;
  },
) {
  const run = store.create(
    root,
    fields.initial,
    "Autopilot: evaluate the next improvement",
    fields.options,
    undefined,
    undefined,
    {
      id: cruiseId,
      round,
      deadline,
      maxRounds: 5,
      completedRounds: round - 1,
      commits: round - 1,
      failures: 0,
      branch: fields.branch ?? "refs/heads/main",
      limitedPools: [],
    },
  );
  run.phase = "done";
  run.status = "succeeded";
  run.verification = "passed";
  run.verifiedFingerprint = fields.fingerprint;
  run.checkpoint = { ...run.checkpoint, fingerprint: fields.fingerprint };
  run.subtasks = [
    {
      id: "1",
      objective: fields.objective,
      dependencies: [],
      acceptanceCriteria: ["planner condition"],
      status: "succeeded",
      implemented: fields.fingerprint,
    },
  ];
  run.autopilot!.reviewedFingerprint = fields.fingerprint;
  if (fields.commit) {
    run.autopilot!.commit = fields.commit;
    run.autopilot!.delivery = { at: 1, retained: false };
  } else {
    run.autopilot!.noWork = true;
  }
  run.review = fields.review;
  fields.prepare?.(run);
  store.save(run);
  store.release(run);
  return run;
}

it("separates a review with no criteria from an absent delivery receipt", () => {
  const { root, state } = fixture();
  const store = new Store(state);
  try {
    for (const mode of ["none", "lost", "stale"] as const) {
      const run = saveReviewRound(store, root, mode, 1, {
        initial: workspace(root),
        options: scopedReviewOptions("保留键盘帮助", mode === "none" ? "" : "上下键可用"),
        fingerprint: "d".repeat(40),
        objective: "保留键盘帮助",
        review: mode === "none" ? "PASS" : "PASS\n[A1] 私有复审说明",
        commit: "a".repeat(40),
        prepare: (row) => {
          if (mode === "lost") delete row.autopilot!.delivery;
          if (mode === "stale") delete row.autopilot!.reviewedFingerprint;
          if (mode === "none") row.subtasks![0]!.acceptanceCriteria = [];
        },
      });
      const terminal = formatCruiseTerminalSummary(store, mode)!;
      const brief = cruiseBrief(store, mode, root)!;
      const title = reportSummary(brief).heading;
      expect(terminal).toContain("aaaaaaaaaaaa");
      expect(terminal).not.toContain("私有复审说明");
      if (mode === "none") {
        expect(terminal).toContain("no acceptance criteria specified");
        expect(terminal).not.toMatch(/unknown|no open criteria/);
        expect(brief.results[0]?.reviewItems).toEqual({ total: 0, observed: 0 });
        expect(title).toContain("巡航交付");
      } else {
        expect(terminal).toContain("Acceptance unknown");
        expect(terminal).toContain("status " + run.id);
        expect(title).toContain("验收信息不完整");
      }
    }
  } finally {
    store.close();
  }
});

it("does not hide a previous commit's open checks inside a later group", () => {
  const { root, state } = fixture();
  const store = new Store(state);
  try {
    for (const round of [1, 2]) {
      saveReviewRound(store, root, "group", round, {
        initial: workspace(root),
        options: scopedReviewOptions("搜索", "保留方向键"),
        fingerprint: String(round).repeat(40),
        objective: "搜索",
        review: round === 1 ? "PASS\n[A1?] 真机验证" : "PASS\n[A1] 已确认",
        commit: (round === 1 ? "a" : "b").repeat(40),
        branch: round === 1 ? "refs/heads/main" : "refs/heads/unrelated",
      });
    }
    const brief = cruiseBrief(store, "group", root)!;
    expect(brief.commits).toBe(2);
    expect(brief.results).toHaveLength(1);
    expect(reportSummary(brief).heading).toContain("待核对");
    expect(formatCruiseTerminalSummary(store, "group")).toContain(
      "manual check · commit aaaaaaaaaaaa",
    );
  } finally {
    store.close();
  }
});

it("keeps prior delivery unknown when the available history starts at an empty second round", () => {
  const { root, state } = fixture();
  const store = new Store(state);
  try {
    saveEmptyPlanRound(store, root, "gap", 2, {
      initial: workspace(root),
      options: scopedReviewOptions("检查键盘", "保留方向键"),
      fingerprint: "d".repeat(40),
    });
    const brief = cruiseBrief(store, "gap", root)!;
    const summary = reportSummary(brief);
    expect(summary.notStarted).toBe(false);
    expect(summary.heading).toContain("轮次记录不完整");
    const text = formatCruiseTerminalSummary(store, "gap")!;
    expect(text).toContain("Earlier delivery and acceptance are unknown");
    expect(text).toContain("status --cruise-history gap");
    expect(text).not.toMatch(/no open criteria|Implementation never started/);
  } finally {
    store.close();
  }
});

it.each(["changed checks", "invented pending", "independent", "no earlier commit"] as const)(
  "carries only evidenced reviews into the final summary (%s)",
  (mode) => {
    const { root, state } = fixture();
    const store = new Store(state);
    const cruiseId = "terminal-link";
    const commit = "a".repeat(40);
    const fingerprint = "d".repeat(40);
    const fields = {
      initial: { root, head: commit, fingerprint, changes: [] },
      fingerprint,
      options: scopedReviewOptions("优化搜索", "保留方向键"),
    };
    try {
      if (mode !== "no earlier commit")
        saveReviewRound(store, root, cruiseId, 1, {
          ...fields,
          initial: workspace(root),
          objective: "优化搜索",
          review: "PASS\n[A1] 已确认",
          commit,
        });
      if (mode === "independent" || mode === "no earlier commit") {
        const review = saveReviewRound(store, root, cruiseId, mode === "independent" ? 2 : 1, {
          ...fields,
          options: scopedReviewOptions("复核快捷键", "保留方向键"),
          objective: "复核快捷键",
          review: "PASS\n[A1?] 私有核对说明",
        });
        const text = formatCruiseTerminalSummary(store, cruiseId)!;
        expect(text).toContain("manual check");
        expect(text).toContain("保留方向键");
        expect(text).toContain("status " + review.id);
        expect(text).not.toMatch(/no open criteria|manual check · commit|私有核对说明/);
        expect(reportSummary(cruiseBrief(store, cruiseId, root)!).heading).toContain("待核对");
      } else {
        saveEmptyPlanRound(store, root, cruiseId, 2, fields, (empty) => {
          const prior = empty.autopilot!.priorDelivery!;
          if (mode === "changed checks") prior.checks = "agent";
          else prior.manualChecks = [1];
        });
        const text = formatCruiseTerminalSummary(store, cruiseId)!;
        expect(text).toContain("Acceptance unknown");
        expect(text).not.toMatch(/no open criteria|manual check/);
        expect(reportSummary(cruiseBrief(store, cruiseId, root)!).heading).toContain(
          "验收信息不完整",
        );
      }
    } finally {
      store.close();
    }
  },
);

function saveEmptyPlanRound(
  store: Store,
  root: string,
  cruiseId: string,
  round: number,
  fields: {
    initial: Run["initial"];
    options: ReturnType<typeof options>;
    fingerprint: string;
    branch?: string;
  },
  prepare?: (run: Run) => void,
) {
  const run = store.create(
    root,
    fields.initial,
    "Autopilot: evaluate the next improvement",
    fields.options,
    undefined,
    undefined,
    {
      id: cruiseId,
      round,
      deadline,
      maxRounds: 5,
      completedRounds: round - 1,
      commits: round - 1,
      failures: 0,
      branch: fields.branch ?? "refs/heads/main",
      limitedPools: [],
    },
  );
  run.phase = "done";
  run.status = "succeeded";
  run.checkpoint = { ...run.checkpoint, fingerprint: fields.fingerprint };
  run.subtasks = [];
  run.autopilot!.noWork = true;
  prepare?.(run);
  store.save(run);
  store.release(run);
  return run;
}

it("follows a linked read-only re-review that adds a manual check without another commit", () => {
  const { root, state } = fixture();
  const store = new Store(state);
  const cruiseId = "recheck-add";
  const goal = "修复搜索";
  const acceptance = "清空后仍为空\n保留方向键";
  const commit = "c".repeat(40);
  const fingerprint = "d".repeat(40);
  try {
    saveReviewRound(store, root, cruiseId, 1, {
      initial: workspace(root),
      options: scopedReviewOptions(goal, acceptance),
      fingerprint,
      review: "PASS\n[A1] search.test.mjs 覆盖延迟响应\n[A2] 方向键已验证",
      objective: "修复搜索",
      commit,
    });
    const before = cruiseBrief(store, cruiseId, root)!;
    expect(reportSummary(before).heading).not.toContain("待核对");

    saveReviewRound(store, root, cruiseId, 2, {
      initial: { root, fingerprint, head: commit, changes: [] },
      options: scopedReviewOptions(goal, acceptance),
      fingerprint,
      review: "PASS\n[A1] search.test.mjs 覆盖延迟响应\n[A2?] 请在真机上按方向键",
      objective: "只读复核验收条件",
    });
    const [first, second] = [
      ...store.cruiseRuns(undefined, undefined, undefined, { cruiseId, chronological: true }),
    ];
    expect(second!.autopilot).toMatchObject({ noWork: true, round: 2 });
    expect(second!.autopilot.commit).toBeUndefined();
    expect(second!.subtasks).toHaveLength(1);
    expect(second!.autopilot.priorDelivery).toEqual({
      round: 1,
      commit,
      checks: "passed",
      objective: goal,
    });

    const report = cruiseBrief(store, cruiseId, root)!;
    expect(report.commits).toBe(1);
    expect(report.rounds).toBe(2);
    expect(reportSummary(report)).toEqual({
      heading: "验收条件待核对",
      next: "展开成果，查看还需核对的条件和对应文件。",
      notStarted: false,
    });
    expect(report.results.find((item) => item.runId === first!.id)).toMatchObject({
      outcome: "committed",
      reviewItems: { total: 2, observed: 2 },
      latestReviewItems: { total: 2, observed: 1 },
    });
    const recheck = report.results.find((item) => item.runId === second!.id);
    expect(recheck).toMatchObject({
      outcome: "no-change",
      reviewItems: { total: 2, observed: 1 },
    });
    expect(cruiseEvidence(store, first!)).toMatchObject({
      checklist: [
        { criterion: "清空后仍为空", kind: "observed", note: "search.test.mjs 覆盖延迟响应" },
        { criterion: "保留方向键", kind: "observed", note: "方向键已验证" },
      ],
    });
    expect(cruiseEvidence(store, second!)).toMatchObject({
      priorDelivery: { round: 1, commit, checks: "passed" },
      checklist: [
        { criterion: "清空后仍为空", kind: "observed", note: "search.test.mjs 覆盖延迟响应" },
        { criterion: "保留方向键", kind: "manual", note: "请在真机上按方向键" },
      ],
    });
  } finally {
    store.close();
  }
});

it("clears the old pending summary when a linked read-only re-review supplies missing evidence", () => {
  const { root, state } = fixture();
  const store = new Store(state);
  const cruiseId = "recheck-fill";
  const goal = "修复搜索";
  const acceptance = "清空后仍为空\n保留方向键";
  const commit = "c".repeat(40);
  const fingerprint = "d".repeat(40);
  try {
    saveReviewRound(store, root, cruiseId, 1, {
      initial: workspace(root),
      options: scopedReviewOptions(goal, acceptance),
      fingerprint,
      review: "PASS\n[A1] search.test.mjs 覆盖延迟响应",
      objective: "修复搜索",
      commit,
    });
    expect(reportSummary(cruiseBrief(store, cruiseId, root)!).heading).toContain("待核对");

    saveReviewRound(store, root, cruiseId, 2, {
      initial: { root, fingerprint, head: commit, changes: [] },
      options: scopedReviewOptions(goal, acceptance),
      fingerprint,
      review: "PASS\n[A1] search.test.mjs 覆盖延迟响应\n[A2] 方向键已验证",
      objective: "只读复核验收条件",
    });
    const [first, second] = [
      ...store.cruiseRuns(undefined, undefined, undefined, { cruiseId, chronological: true }),
    ];
    expect(second!.autopilot).toMatchObject({ noWork: true, round: 2 });
    expect(second!.autopilot.commit).toBeUndefined();
    expect(second!.subtasks).toHaveLength(1);
    expect(second!.autopilot.priorDelivery).toEqual({
      round: 1,
      commit,
      checks: "passed",
      objective: goal,
      missingEvidence: [2],
    });

    const report = cruiseBrief(store, cruiseId, root)!;
    expect(report.commits).toBe(1);
    expect(report.rounds).toBe(2);
    expect(reportSummary(report)).toEqual({
      heading: "巡航交付了 1 项成果",
      next: "展开成果核对文件和审查记录，再决定是否继续。",
      notStarted: false,
    });
    expect(report.results.find((item) => item.runId === first!.id)).toMatchObject({
      outcome: "committed",
      reviewItems: { total: 2, observed: 1 },
      latestReviewItems: { total: 2, observed: 2 },
    });
    expect(report.results.find((item) => item.runId === second!.id)).toMatchObject({
      outcome: "no-change",
      reviewItems: { total: 2, observed: 2 },
    });
    expect(cruiseEvidence(store, first!)).toMatchObject({
      checklist: [
        { criterion: "清空后仍为空", kind: "observed", note: "search.test.mjs 覆盖延迟响应" },
        { criterion: "保留方向键", kind: "missing" },
      ],
    });
    expect(cruiseEvidence(store, second!)).toMatchObject({
      priorDelivery: { round: 1, commit, checks: "passed", missingEvidence: [2] },
      checklist: [
        { criterion: "清空后仍为空", kind: "observed", note: "search.test.mjs 覆盖延迟响应" },
        { criterion: "保留方向键", kind: "observed", note: "方向键已验证" },
      ],
    });
  } finally {
    store.close();
  }
});

it("keeps pending criteria when a read-only re-review checkpoint differs from its starting workspace", () => {
  const { root, state } = fixture();
  const store = new Store(state);
  const cruiseId = "recheck-version";
  const goal = "修复搜索";
  const acceptance = "清空后仍为空\n保留方向键";
  const commit = "c".repeat(40);
  const fingerprint = "d".repeat(40);
  const startFingerprint = "e".repeat(40);
  try {
    saveReviewRound(store, root, cruiseId, 1, {
      initial: workspace(root),
      options: scopedReviewOptions(goal, acceptance),
      fingerprint,
      review: "PASS\n[A1] search.test.mjs 覆盖延迟响应",
      objective: "修复搜索",
      commit,
    });
    expect(reportSummary(cruiseBrief(store, cruiseId, root)!).heading).toContain("待核对");

    saveReviewRound(store, root, cruiseId, 2, {
      initial: { root, fingerprint: startFingerprint, head: commit, changes: [] },
      options: scopedReviewOptions(goal, acceptance),
      fingerprint,
      review: "PASS\n[A1] search.test.mjs 覆盖延迟响应\n[A2] 方向键已验证",
      objective: "只读复核验收条件",
    });
    const [first, second] = [
      ...store.cruiseRuns(undefined, undefined, undefined, { cruiseId, chronological: true }),
    ];
    expect(second!.initial.fingerprint).toBe(startFingerprint);
    expect(second!.checkpoint.fingerprint).toBe(fingerprint);
    expect(second!.autopilot.reviewedFingerprint).toBe(fingerprint);
    expect(second!.autopilot.noWork).toBe(true);
    expect(second!.autopilot.commit).toBeUndefined();
    expect(cruiseEvidence(store, second!).checklist?.map(({ kind }) => kind)).toEqual([
      "observed",
      "observed",
    ]);

    const report = cruiseBrief(store, cruiseId, root)!;
    expect(report.commits).toBe(1);
    expect(report.rounds).toBe(2);
    expect(reportSummary(report)).toEqual({
      heading: "验收条件待核对",
      next: "展开成果，查看还需核对的条件和对应文件。",
      notStarted: false,
    });
    const committed = report.results.find((item) => item.runId === first!.id);
    expect(committed).toMatchObject({
      outcome: "committed",
      reviewItems: { total: 2, observed: 1 },
    });
    expect(committed?.latestReviewItems).toBeUndefined();
  } finally {
    store.close();
  }
});

// All three reviewed rounds address the same two conditions. The final plan
// is empty. Each card keeps its own evidence, even when the summary moves on.
type Check = "observed" | "manual" | "missing";
type RecheckCase = {
  name: string;
  checks: [Check, Check, Check];
  latest: 1 | 2 | 3;
  branch?: string;
  moved?: true;
  unreviewed?: true;
  lostReceipt?: true;
  conflictingNotes?: true;
  strayReceipt?: true;
};
const rechecks: RecheckCase[] = [
  { name: "missing evidence", checks: ["observed", "observed", "missing"], latest: 3 },
  { name: "new manual check", checks: ["observed", "observed", "manual"], latest: 3 },
  { name: "cleared check", checks: ["observed", "manual", "observed"], latest: 3 },
  {
    name: "confirmed branch",
    branch: "refs/heads/main",
    checks: ["manual", "manual", "observed"],
    latest: 3,
  },
  { name: "empty branch", branch: "", checks: ["manual", "manual", "observed"], latest: 1 },
  { name: "blank branch", branch: "   ", checks: ["manual", "manual", "observed"], latest: 1 },
  { name: "changed checkout", moved: true, checks: ["observed", "manual", "observed"], latest: 2 },
  {
    name: "wrong check number",
    conflictingNotes: true,
    checks: ["manual", "observed", "observed"],
    latest: 1,
  },
  {
    name: "unexpected delivery",
    strayReceipt: true,
    checks: ["observed", "manual", "observed"],
    latest: 2,
  },
  {
    name: "missing review target",
    unreviewed: true,
    checks: ["observed", "manual", "observed"],
    latest: 2,
  },
  {
    name: "missing delivery receipt",
    lostReceipt: true,
    checks: ["missing", "observed", "observed"],
    latest: 1,
  },
];
it.each(rechecks)(
  "keeps CLI and desktop reviews consistent after two rechecks and an empty plan ($name)",
  (scenario) => {
    const { root, state } = fixture();
    const store = new Store(state);
    const cruiseId = "recheck-chain";
    const commit = "c".repeat(40);
    const carried = {
      round: 1,
      commit,
      checks: "passed" as const,
      objective: "修复搜索",
      manualChecks: [2],
    };
    const notes = {
      observed: "[A2] 方向键已验证",
      manual: "[A2?] 请在真机上按方向键",
      missing: "",
    };
    const counts = (kind: Check) => ({ total: 2, observed: kind === "observed" ? 2 : 1 });
    function fields(round: number) {
      const fingerprint = (scenario.moved && round >= 3 ? "e" : "d").repeat(40);
      return {
        initial: round === 1 ? workspace(root) : { root, fingerprint, head: commit, changes: [] },
        options: scopedReviewOptions("修复搜索", "清空后仍为空\n保留方向键"),
        fingerprint,
        branch: scenario.branch ?? "refs/heads/main",
      };
    }
    try {
      scenario.checks.forEach((kind, index) => {
        const round = index + 1;
        saveReviewRound(store, root, cruiseId, round, {
          ...fields(round),
          review:
            "PASS\n第" +
            round +
            "轮私有审查意见\n[A1] search.test.mjs 覆盖延迟响应\n" +
            notes[kind],
          objective: round === 1 ? "修复搜索" : "只读复核第" + round + "轮",
          ...(round === 1 && { commit }),
          prepare: (run) => {
            const data = run.autopilot!;
            if (round === 1 && scenario.lostReceipt) delete data.delivery;
            if (round === 2 && scenario.branch !== undefined) data.priorDelivery = carried;
            if (round === 2 && scenario.conflictingNotes) data.priorDelivery!.manualChecks = [1];
            if (round === 3 && scenario.strayReceipt)
              data.priorDelivery = { round: 1, commit, checks: "passed" };
            if (round === 3 && scenario.unreviewed) delete data.reviewedFingerprint;
          },
        });
      });
      saveEmptyPlanRound(store, root, cruiseId, 4, fields(4));
      const runs = [
        ...store.cruiseRuns(undefined, undefined, undefined, { cruiseId, chronological: true }),
      ];
      expect(runs).toHaveLength(4);
      if (scenario.branch !== undefined) expect(runs[1]!.autopilot.priorDelivery).toEqual(carried);
      const report = cruiseBrief(store, cruiseId, root)!;
      expect(report).toMatchObject({ commits: 1, rounds: 4, ending: "no-work" });
      const current = scenario.checks[scenario.latest - 1]!;
      const ending = formatCruiseTerminalSummary(store, cruiseId)!;
      expect(ending.match(/Round 1 · cccccccccccc/g)).toHaveLength(1);
      expect(ending).not.toMatch(/私有审查意见|请在真机|search\.test\.mjs/);
      if (current === "observed") {
        expect(ending).toContain("no open criteria");
        expect(ending).not.toMatch(/保留方向键|unknown|Acceptance pending/);
      } else {
        const kind = current === "missing" ? "missing evidence" : "manual check";
        expect(ending).toContain("[2] " + kind + " · commit cccccccccccc · 保留方向键");
        expect(ending).not.toContain("no open criteria");
      }
      expect(reportSummary(report)).toEqual({
        heading: current === "observed" ? "巡航交付了 1 项成果" : "验收条件待核对",
        next:
          current === "observed"
            ? "展开成果核对文件和审查记录，再决定是否继续。"
            : "展开成果，查看还需核对的条件和对应文件。",
        notStarted: false,
      });
      scenario.checks.forEach((kind, index) => {
        const run = runs[index]!;
        const row = report.results.find((item) => item.runId === run.id);
        expect(row?.outcome).toBe(index === 0 ? "committed" : "no-change");
        if (index === 0) expect(row?.commit).toBe(commit);
        const unknown = index === 2 && scenario.unreviewed;
        expect(row?.reviewItems).toEqual(unknown ? undefined : counts(kind));
        expect(row?.latestReviewItems).toEqual(
          index === 0 && scenario.latest > 1 ? counts(current) : undefined,
        );
        expect(cruiseEvidence(store, run).checklist?.map((item) => item.kind)).toEqual(
          unknown ? undefined : ["observed", kind],
        );
      });

      const cli = formatRunDetail(store.describe(runs[3]!.id), [], runs);
      expect(cli).not.toContain("私有审查意见");
      expect(JSON.stringify(report)).not.toContain("私有审查意见");
      if (scenario.latest !== 3) {
        expect(cli).toContain(
          "Acceptance: unknown · execution succeeded · previous criteria could not be linked reliably",
        );
        expect(cli).not.toContain("Acceptance: no open criteria");
        expect(cli).not.toContain("Linked delivery");
        return;
      }
      expect(cli).toContain("Linked delivery (round 1): " + commit + " · passed");
      if (current === "observed") {
        expect(cli).toContain(
          "Acceptance: no open criteria in the latest linked review · execution succeeded",
        );
        expect(cli).not.toContain("[2]");
        expect(cli).not.toContain("保留方向键");
      } else {
        const reason = current === "manual" ? "manual check" : "missing evidence";
        expect(cli).toContain(
          "Acceptance: still pending · execution succeeded · user acceptance not confirmed",
        );
        expect(cli).toContain("[2] " + reason + " · commit " + commit + " · 保留方向键");
      }
    } finally {
      store.close();
    }
  },
);

it.each([false, true])(
  "keeps pending criteria when the next review cannot be linked (new commit = %s)",
  (newCommit) => {
    const goal = "修复搜索";
    const acceptance = "清空后仍为空\n保留方向键";
    const scenarios: {
      name: string;
      firstAcceptance?: string;
      secondAcceptance?: string;
      secondGoal?: string;
      secondHead?: string;
      prepareSecond?: (run: Run) => void;
    }[] = [
      {
        name: "changed acceptance with the same line count",
        secondAcceptance: "清空后仍为空\n保留分页位置",
      },
      {
        name: "changed credentials that cleaning would hide",
        firstAcceptance: "保留 https://demo:one@example.invalid/settings\n保留方向键",
        secondAcceptance: "保留 https://demo:two@example.invalid/settings\n保留方向键",
      },
      {
        name: "changed goal",
        secondGoal: "调整输出格式",
      },
      {
        name: "different branch with a stale delivery reference",
        prepareSecond: (run) => {
          run.autopilot!.branch = "refs/heads/stale";
        },
      },
      {
        name: "inconsistent delivery check type",
        prepareSecond: (run) => {
          run.autopilot!.priorDelivery!.checks = "agent";
        },
      },
      {
        name: "mismatched reviewed fingerprint",
        prepareSecond: (run) => {
          run.autopilot!.reviewedFingerprint = "e".repeat(40);
        },
      },
      {
        name: "missing starting commit link",
        secondHead: "f".repeat(40),
      },
    ];
    for (const scenario of scenarios) {
      const { root, state } = fixture();
      const store = new Store(state);
      const cruiseId = "recheck-protect";
      const commit = "c".repeat(40);
      const fingerprint = "d".repeat(40);
      const originalAcceptance = scenario.firstAcceptance ?? acceptance;
      try {
        saveReviewRound(store, root, cruiseId, 1, {
          initial: workspace(root),
          options: scopedReviewOptions(goal, originalAcceptance),
          fingerprint,
          review: "PASS\n[A1] search.test.mjs 覆盖延迟响应",
          objective: "修复搜索",
          commit,
        });
        saveReviewRound(store, root, cruiseId, 2, {
          initial: {
            root,
            fingerprint,
            head: scenario.secondHead ?? commit,
            changes: [],
          },
          options: scopedReviewOptions(
            scenario.secondGoal ?? goal,
            scenario.secondAcceptance ?? originalAcceptance,
          ),
          fingerprint,
          review: "PASS\n[A1] search.test.mjs 覆盖延迟响应\n[A2] 方向键已验证",
          objective: "复核验收条件",
          ...(newCommit && { commit: "b".repeat(40) }),
          prepare: (r) => {
            // Simulate a stale handoff with the right line count but the wrong source.
            if (r.autopilot!.priorDelivery) r.autopilot!.priorDelivery.missingEvidence = [2];
            scenario.prepareSecond?.(r);
          },
        });
        const [first, second] = [
          ...store.cruiseRuns(undefined, undefined, undefined, { cruiseId, chronological: true }),
        ];
        expect(second!.autopilot.noWork, scenario.name).toBe(newCommit ? undefined : true);
        expect(second!.autopilot.commit, scenario.name).toBe(
          newCommit ? "b".repeat(40) : undefined,
        );
        if (scenario.secondHead === undefined)
          expect(second!.autopilot.priorDelivery?.commit, scenario.name).toBe(commit);
        else expect(second!.autopilot.priorDelivery, scenario.name).toBeUndefined();

        const report = cruiseBrief(store, cruiseId, root)!;
        expect(report.commits, scenario.name).toBe(newCommit ? 2 : 1);
        expect(report.rounds, scenario.name).toBe(2);
        const summary = reportSummary(report);
        expect(summary, scenario.name).toMatchObject({
          heading: "验收条件待核对",
          next: "展开成果，查看还需核对的条件和对应文件。",
        });
        const committed = report.results.find((item) => item.runId === first!.id);
        expect(committed?.reviewItems, scenario.name).toEqual({ total: 2, observed: 1 });
        const originalKinds = cruiseEvidence(store, first!).checklist?.map(({ kind }) => kind);
        expect(originalKinds, scenario.name).toEqual(["observed", "missing"]);
        const recheck = report.results.find((item) => item.runId === second!.id);
        expect(recheck?.outcome, scenario.name).toBe(newCommit ? "committed" : "no-change");
      } finally {
        store.close();
      }
    }
  },
);

it("shows the original acceptance, all step criteria and the review that triggered repair", () => {
  const { root, state } = fixture();
  const store = new Store(state);
  try {
    const goal = "🟦".repeat(3999) + "!";
    const acceptance = "🟦".repeat(799) + "!";
    const criteria = Array.from({ length: 20 }, (_, i) => String(i) + " retain " + "x".repeat(500));
    add(
      store,
      root,
      "evidence",
      1,
      { correction: { feedback: "BLOCK\n缺少快捷键场景", fingerprint: "previous" } },
      "succeeded",
      true,
      workspace(root),
      (run) => {
        run.options.cruiseTask = goal;
        run.options.acceptance = acceptance;
        run.subtasks = [
          {
            id: "1",
            objective: "搜索",
            acceptanceCriteria: criteria,
            dependencies: [],
            status: "succeeded",
          },
        ];
        run.review = "PASS";
      },
    );
    const [saved] = store.cruiseRuns(1, 0, undefined, { cruiseId: "evidence" });
    expect(cruiseBrief(store, "evidence", root)?.task).toBe(goal);
    expect(cruiseEvidence(store, saved!)).toMatchObject({
      criteria,
      acceptance,
      correction: "BLOCK\n缺少快捷键场景",
      review: "PASS",
    });
  } finally {
    store.close();
  }
});

it("separates an idle stop from a deadline, a checkpoint resume and an unfinished final round", () => {
  const { root, state } = fixture();
  const store = new Store(state);
  try {
    const journey = { startedAt: 4000, stoppedAt: 9000, events: [] };
    add(store, root, "idle", 1, { deadline: 12000, noWork: true, journey });
    expect(cruiseBrief(store, "idle", root)).toMatchObject({
      ending: "no-work",
      startedAt: 4000,
      stoppedAt: 9000,
      partial: false,
      concerns: [],
    });
    expect(reportSummary(cruiseBrief(store, "idle", root)!).heading).toContain("没有进入实施");
    expect(store.chatHeads(root)[0]?.cruiseOutcome).toBe("no-task");
    add(store, root, "over", 1, {
      deadline: 6500,
      commit: "abc",
      journey: { ...journey, events: [{ kind: "resume", phase: "plan", at: 5200 }] },
    });
    expect(cruiseBrief(store, "over", root)).toMatchObject({
      ending: "deadline",
      resumes: 1,
      relays: 0,
      recoveries: 0,
    });
    add(store, root, "failed", 1, { deadline: 6500, journey }, "failed");
    expect(cruiseBrief(store, "failed", root)?.ending).toBe("unfinished");
    add(store, root, "abandoned", 1, { deadline: 16000 }, "cancelled");
    expect(cruiseBrief(store, "abandoned", root)).toMatchObject({
      ending: "cancelled",
      partial: true,
    });
  } finally {
    store.close();
  }
});

it("credits a repair handoff only when the replacement writer answers", () => {
  const { root, state } = fixture();
  const store = new Store(state);
  try {
    const events: CruiseJourney["events"] = [
      { at: 1, phase: "implement", kind: "reply", agent: "opencode" },
      { at: 2, phase: "repair", kind: "reply", agent: "opencode" },
      { at: 3, phase: "review", kind: "reply", agent: "codex" },
      { at: 4, phase: "repair", kind: "escalate", agent: "codex" },
    ];
    function read(id: string, ...extra: typeof events) {
      add(store, root, id, 1, { journey: { startedAt: 0, events: [...events, ...extra] } });
      return cruiseBrief(store, id, root)!;
    }
    function statusOf(id: string) {
      const [saved] = store.cruiseRuns(1, 0, undefined, { cruiseId: id });
      return formatRunDetail(store.describe(saved!.id), store.attempts(saved!.id));
    }
    expect(read("dispatched").relays).toBe(0);
    expect(read("review", { at: 5, phase: "review", kind: "reply", agent: "codex" }).relays).toBe(
      0,
    );
    expect(read("same", { at: 5, phase: "repair", kind: "reply", agent: "opencode" }).relays).toBe(
      0,
    );
    const reply = { at: 5, phase: "repair", kind: "reply", agent: "codex" } as const;
    add(store, root, "partial", 1, {
      journey: { startedAt: 1, truncated: true, events: [events[3]!, reply] },
    });
    expect(cruiseBrief(store, "partial", root)).toMatchObject({ partial: true, relays: 0 });
    add(store, root, "truncated-origin", 1, {
      journey: { startedAt: 1, truncated: true, events: [events[0]!, events[3]!, reply] },
    });
    expect(cruiseBrief(store, "truncated-origin", root)).toMatchObject({
      partial: true,
      relays: 0,
    });
    const report = read("answered", reply, { ...reply, at: 6 });
    expect(report).toMatchObject({ incidents: 0, relays: 1, recoveries: 0 });
    const relay = report.events.find((e) => e.kind === "relay")!;
    expect(relay).toMatchObject({
      at: 5,
      phase: "repair",
      from: "OpenCode",
      agent: "Codex",
      reason: "repair",
    });
    expect(handoffLabel(relay)).toBe("OpenCode 修复未通过，Codex 已接手并返回结果。");
    const status = statusOf("answered");
    expect(status.match(/Confirmed handoff ·/g)).toHaveLength(1);
    expect(status).toContain(
      "Confirmed handoff · replacement replied after failed repairs · round 1 · OpenCode → Codex · at 1970-01-01T00:00:00.005Z",
    );
    expect(status).not.toContain("PASS");
    for (const id of ["dispatched", "review", "same", "partial", "truncated-origin"]) {
      const text = statusOf(id);
      expect(text).not.toContain("Confirmed handoff ·");
      expect(text).not.toContain("OpenCode → Codex");
    }
    expect(statusOf("partial")).toContain("Handoff unconfirmed · incomplete history");
    expect(statusOf("truncated-origin")).toContain("Handoff unconfirmed · incomplete history");
    add(store, root, "no-origin", 1, {
      journey: { startedAt: 1, events: [{ at: 4, phase: "repair", kind: "quota" }, reply] },
    });
    expect(cruiseBrief(store, "no-origin", root)?.relays).toBe(0);
    expect(statusOf("no-origin")).not.toContain("Confirmed handoff ·");
    const quota = read(
      "limited",
      { at: 5, phase: "repair", kind: "quota", agent: "codex" },
      { at: 6, phase: "repair", kind: "escalate", agent: "zcode" },
      { at: 7, phase: "repair", kind: "reply", agent: "zcode" },
    );
    expect(quota).toMatchObject({ incidents: 1, relays: 1 });
    expect(handoffLabel(quota.events.find((e) => e.kind === "relay")!)).toContain("Codex 受限后");
    const quotaStatus = statusOf("limited");
    expect(quotaStatus).toContain(
      "Confirmed handoff · replacement replied after a quota or rate limit",
    );
    expect(quotaStatus).toContain("Codex → ZCode");
    expect(quotaStatus).not.toContain("failed repairs");
  } finally {
    store.close();
  }
});

it("separates replied handoffs from committed rounds in both desktop report languages", () => {
  const { root, state } = fixture();
  const store = new Store(state);
  try {
    const events: CruiseJourney["events"] = [
      { at: 1, phase: "implement", kind: "reply", agent: "opencode" },
      { at: 2, phase: "repair", kind: "escalate", agent: "codex" },
      { at: 3, phase: "repair", kind: "reply", agent: "codex" },
    ];
    for (let round = 1; round <= 4; round++) {
      add(
        store,
        root,
        "replies",
        round,
        {
          commits: round === 4 ? 1 : 0,
          journey: { startedAt: 0, events },
          ...(round === 3 && { commit: "c".repeat(40) }),
        },
        round === 3 ? "succeeded" : "failed",
      );
    }
    const report = cruiseBrief(store, "replies", root)!;
    expect(report).toMatchObject({ rounds: 4, commits: 1, relays: 4 });

    setLanguage("zh-CN", "zh-CN");
    const zh = cruiseCountLabels(report);
    expect(zh).toContain("共 4 轮");
    expect(zh).toContain("本地提交 1 次");
    expect(zh).toContain("接手方已回复 4 次");
    expect(zh).not.toContain("接力成功 4 次");

    setLanguage("en", "en-US");
    const en = cruiseCountLabels(report);
    expect(en).toContain("4 rounds");
    expect(en).toContain("1 local commit");
    expect(en).toContain("4 handoffs with a reply");
    expect(en).not.toContain("4 handoffs");
  } finally {
    setLanguage("zh-CN", "zh-CN");
    store.close();
  }
});

it.each(["codex", "codex-ghp-demo"])(
  "protects account names in repair handoffs to %s without changing history",
  (agent) => {
    const { root, state } = fixture();
    const store = new Store(state);
    try {
      const journey: CruiseJourney = {
        startedAt: 1,
        events: [
          { at: 2, phase: "implement", kind: "reply", agent: "opencode" },
          { at: 3, phase: "repair", kind: "escalate", agent },
          { at: 4, phase: "repair", kind: "reply", agent },
        ],
      };
      const round = add(
        store,
        root,
        "accounts",
        1,
        { journey },
        "running",
        false,
        workspace(root),
        (run) => {
          run.executor = agent;
          run.options.collaboration = "auto";
          run.options.config.localAccounts = {
            opencode: { automatic: true, order: [{ id: "opencode", label: "默认账号" }] },
            codex: { automatic: true, order: [{ id: "codex", label: "工作 · sk-private" }] },
          };
          run.options.config.accountPools = { codex: [{ id: "ghp-demo", home: root }] };
        },
      );
      const repair = turn(store, round, "repair", "running", agent);
      const live = store.openLive(round, repair.id, agent, "implement");
      const before = rawState(state);
      const [entry] = store.cruiseRuns(1, 0, undefined, { cruiseId: "accounts" });
      const report = cruiseBrief(store, "accounts", root)!;
      expect(report.events.find((event) => event.kind === "relay")).toMatchObject({
        from: "OpenCode · 默认账号",
        agent: "Codex · 已隐藏",
        reason: "repair",
      });
      const evidence = cruiseEvidence(store, entry!);
      expect(evidence.stages.at(-1)?.agent).toBe("Codex · 已隐藏");
      expect(JSON.stringify({ report, evidence })).not.toMatch(/sk-private|ghp-demo/);
      const saved = store.describe(round.id);
      const attempts = store.attempts(round.id);
      const detail = formatRunDetail(saved, attempts, [], undefined, cruiseContext(store, saved));
      expect(detail).not.toMatch(/sk-private|ghp-demo/);
      if (agent !== "codex") expect(detail.match(/Codex · 已隐藏/g), detail).toHaveLength(4);
      expect(attempts[0]?.agent).toBe(agent);
      expect(saved.executor).toBe(agent);
      expect(rawState(state)).toEqual(before);
      live.close();
    } finally {
      store.close();
    }
  },
);

it("credits only replies after an interruption in the affected phase", () => {
  const { root, state } = fixture();
  const store = new Store(state);
  try {
    add(store, root, "trip", 1, {
      journey: {
        startedAt: 1,
        events: [
          { at: 2, phase: "plan", agent: "codex", kind: "quota" },
          { at: 3, phase: "plan", agent: "zcode", kind: "reply" },
          { at: 4, phase: "implement", agent: "opencode", kind: "transport" },
          { at: 5, phase: "review", agent: "codex", kind: "reply" },
        ],
      },
    });
    add(store, root, "trip", 2, {
      commits: 0,
      journey: { startedAt: 6, events: [{ at: 7, phase: "plan", agent: "codex", kind: "reply" }] },
    });
    const report = cruiseBrief(store, "trip", root)!;
    expect(report).toMatchObject({ incidents: 2, relays: 1, recoveries: 0 });
    expect(report.events.map((e) => e.kind)).toEqual([
      "start",
      "quota",
      "relay",
      "transport",
      "return",
      "stop",
    ]);
    expect(report.events.find((e) => e.kind === "return")?.round).toBe(2);
  } finally {
    store.close();
  }
});

function turn(
  store: Store,
  run: Run,
  phase: Run["phase"],
  state: Attempt["state"],
  agent?: Run["activeAgent"],
  extra: Pick<Attempt, "beforeTurn" | "failureKind" | "reason"> & { legacyProbe?: boolean } = {},
) {
  run.phase = phase;
  if (agent) run.activeAgent = agent;
  const attempt = store.begin(run, agent);
  const { legacyProbe = false, ...fields } = extra;
  if (agent && !fields.beforeTurn && !legacyProbe)
    attempt.probe = {
      version: "test",
      authenticated: true,
      models: [],
      quota: { status: "unknown", windows: [] },
    };
  Object.assign(attempt, { state, ...fields });
  store.checkpoint(run, attempt);
  return attempt;
}

it("distinguishes a requested stop, a blocked round and confirmed completion", () => {
  const now = deadline - 1000;
  const record: DesktopCruise = {
    cruiseId: "relay",
    runId: "round",
    status: "running",
    cancelRequested: true,
    commits: 2,
    deadline: new Date(deadline).toISOString(),
    stage: { phase: "review", agent: { label: "Agent", quota: [{ usedPercent: 99.8 }] } },
  };
  const describe = (row: DesktopCruise) => cruiseScene(row, cruiseDeadlineHint(row, now), now);
  expect(describe(record)).toMatchObject({
    pace: "rest",
    story: expect.stringContaining("等当前任务停止"),
  });
  expect(describe({ ...record, status: "blocked" })).toMatchObject({
    pace: "alert",
    story: expect.stringContaining("确认任务已停止"),
  });
  expect(describe({ ...record, status: "cancelled" }).title).toContain("已取消");
  expect(describe({ ...record, status: "succeeded" })).toMatchObject({
    pace: "done",
    story: expect.stringContaining("2 次本地提交"),
  });
  expect(
    describe({ ...record, status: "succeeded", stage: { phase: "done", noWork: true } }).pace,
  ).toBe("rest");
  const empty = {
    ...record,
    status: "succeeded",
    commits: 0,
    stage: { phase: "done", noWork: true },
  } as const;
  expect(describe({ ...empty, round: 1 }).title).toContain("没有进入实施");
  expect(describe({ ...empty, round: 2 }).title).not.toContain("没有进入实施");
  expect(describe({ ...record, cancelRequested: false }).energy).toContain("不足 1%");
  expect(
    describe({ ...record, cancelRequested: false, stage: { phase: "review", waiting: true } }).pace,
  ).toBe("rest");
});

it("keeps panel readings local to one workspace, agent and handoff", () => {
  const now = deadline - 60_000;
  const cruise: DesktopCruise = {
    cruiseId: "relay",
    runId: "round",
    status: "running",
    cancelRequested: false,
    commits: 0,
    cwd: "/a",
    deadline: new Date(deadline).toISOString(),
    stage: {
      phase: "plan",
      agent: {
        label: "Same label",
        quotaId: "worker",
        startedAt: now,
        quota: [{ usedPercent: 92 }],
      },
    },
  };
  const scene = (cwd: string, id: string, requestedAt: number, at = now + 1000) =>
    cruiseScene(cruise, cruiseDeadlineHint(cruise, at), at, {
      cwd,
      requestedAt,
      windows: new Map([
        [
          id,
          [
            { name: "weekly", usedPercent: 20 },
            { name: "primary", usedPercent: 100, resetsAt: new Date(now + 2000).toISOString() },
          ],
        ],
      ]),
    });
  expect(scene("/b", "worker", now).energy).toBe("接棒时额度剩 8%");
  expect(scene("/a", "other", now).energy).toBe("接棒时额度剩 8%");
  expect(scene("/a", "worker", now - 1).energy).toBe("接棒时额度剩 8%");
  expect(scene("/a", "worker", now)).toMatchObject({ pace: "tired", energy: "额度剩 0%" });
  expect(scene("/a", "worker", now, now + 2000).pace).toBe("run");
});

it("follows the actual relay, redacts the task and drops the previous agent's quota", async () => {
  const f = fixture();
  const store = new Store(f.state);
  const calls: string[] = [];
  const controller = new DesktopController(store, adapters(calls));
  const now = deadline - 60_000;
  try {
    const run = add(store, f.root, "relay", 1, {}, "running", false);
    const task = {
      id: "1",
      objective: "修复草稿丢失 token=secret\n调试细节",
      acceptanceCriteria: ["切换项目后草稿仍在"],
    };
    expect(selectImprovement(run, JSON.stringify({ subtasks: [task] }))).toBe(true);
    run.activeSubtask = "1";
    run.phase = "implement";
    run.activeAgent = "codex";
    const probe = {
      version: "test",
      authenticated: true,
      models: ["private-model"],
      quota: {
        status: "ok" as const,
        windows: [
          { name: "weekly", usedPercent: 75 },
          { name: "short", usedPercent: 92, resetsAt: new Date(now + 5000).toISOString() },
          { name: "expired", usedPercent: 100, resetsAt: new Date(now).toISOString() },
        ],
      },
    };
    const turn = store.begin(run, run.activeAgent, "private-reason", probe);
    const read = () => controller.cruises({ page: 0 }).cruises[0]!;
    const first = read();
    expect(store.chatHeads(f.root)[0]?.cruising).toBe(true);
    expect(first.stage).toMatchObject({
      agent: { label: "Codex", mark: "codex", quotaId: "codex", startedAt: turn.startedAt },
      objective: "修复草稿丢失 token=[redacted]",
    });
    expect(JSON.stringify(first)).not.toMatch(/private-model|private-reason|secret|调试细节/);
    expect(store.cruises()[0]).not.toHaveProperty("stage");
    const scene = (at: number) => cruiseScene(first, cruiseDeadlineHint(first, at), at);
    expect(scene(now)).toMatchObject({ pace: "tired", energy: expect.stringContaining("8%") });
    expect(scene(now + 5000)).toMatchObject({ pace: "run" });
    expect(scene(now + 5000).energy).toBeUndefined();
    expect(scene(deadline).pace).toBe("walk");
    try {
      setLanguage("en", "en-US");
      expect(scene(now).title).toBe("Codex is working on the task");
      expect(scene(deadline).title).toBe("Codex is finishing up");
    } finally {
      setLanguage("zh-CN", "zh-CN");
    }

    store.checkpoint(run, { ...turn, state: "failed" });
    expect(read().stage?.agent).toBeUndefined();
    run.activeAgent = "opencode";
    const relay = store.begin(run, run.activeAgent, undefined, {
      ...probe,
      quota: { status: "unknown", windows: probe.quota.windows },
    });
    const second = read();
    expect(second.stage?.agent).toEqual({
      label: "OpenCode",
      mark: "opencode",
      quotaId: "opencode",
      startedAt: expect.any(Number),
    });
    expect(second.stage?.previous).toBe("Codex");
    const history = controller.cruiseHistory({ cruiseId: "relay", page: 0 });
    expect(history.current).toEqual(second);
    expect(
      controller.cruiseHistory({ cruiseId: "relay", page: 0, status: ["running"] }).current,
    ).toBeUndefined();
    expect(history.rounds[0]?.objective).toBe(first.stage?.objective);
    expect(cruiseScene(second, cruiseDeadlineHint(second, now), now).pace).toBe("run");

    run.phase = "test";
    store.checkpoint(run, { ...relay, state: "succeeded" });
    store.begin(run);
    const local = read();
    expect(local.stage?.agent).toBeUndefined();
    expect(cruiseScene(local, cruiseDeadlineHint(local, now), now).title).toBe("正在运行检查");
    store.requestCancel("relay");
    const stopping = read();
    expect(cruiseScene(stopping, cruiseDeadlineHint(stopping, deadline), deadline).pace).toBe(
      "rest",
    );
    expect(calls).toEqual([]);
  } finally {
    await controller.close();
  }
});

it("uses one attempt query across workspaces and keeps custom agents distinct from native names", async () => {
  const f = fixture();
  const store = new Store(f.state);
  const controller = new DesktopController(store, adapters([]));
  try {
    const custom = add(store, join(f.root, "notes"), "notes", 1, {}, "running", false);
    custom.options.config.agents.codex = { label: "飞鸟", command: ["private-command"] };
    custom.activeAgent = "codex";
    store.begin(custom, custom.activeAgent);
    const pooled = add(store, join(f.root, "photo"), "photo", 1, {}, "running", false);
    pooled.options.config.accountPools = {
      codex: [{ id: "work", home: join(f.root, "private-account") }],
    };
    pooled.activeAgent = "codex-work";
    store.begin(pooled, pooled.activeAgent);
    const query = vi.spyOn(store, "attemptsFor");
    const page = controller.cruises({ page: 0 });
    expect(query).toHaveBeenCalledExactlyOnceWith([pooled.id, custom.id]);
    expect(page.cruises.map((row) => row.stage?.agent)).toEqual([
      { label: "Codex · work", mark: "codex" },
      { label: "飞鸟" },
    ]);
    expect(JSON.stringify(page)).not.toMatch(/private-account|private-command/);
  } finally {
    await controller.close();
  }
});

it("shows first development and sequential repairs, resetting progress for a new round", async () => {
  const f = fixture();
  const store = new Store(f.state);
  const controller = new DesktopController(store, adapters([]));
  try {
    const root = join(f.root, "project");
    const first = add(store, root, "progress", 1, {}, "running", false);
    const read = () =>
      controller.cruises({ page: 0 }).cruises.find((row) => row.cruiseId === "progress")!;
    turn(store, first, "plan", "succeeded", "zcode");
    expect(read().stage?.progress).toBeUndefined();
    expect(cruiseProgressLabel(read().stage?.progress)).toBe("");

    const developing = turn(store, first, "implement", "running", "opencode");
    expect(read().stage?.progress).toEqual({ repairs: 0 });
    expect(cruiseProgressLabel(read().stage?.progress)).toBe("首次开发");
    store.checkpoint(first, { ...developing, state: "succeeded" });

    turn(store, first, "test", "failed");
    const repair = turn(store, first, "repair", "running", "opencode");
    expect(read().stage).toMatchObject({
      agent: { label: "OpenCode" },
      progress: { repairs: 1 },
    });
    expect(cruiseProgressLabel(read().stage?.progress)).toBe("第 1 次修复");
    store.checkpoint(first, { ...repair, state: "succeeded" });
    turn(store, first, "retest", "succeeded");
    expect(cruiseProgressLabel(read().stage?.progress)).toBe("第 1 次修复");
    turn(store, first, "review", "succeeded", "opencode");
    expect(cruiseProgressLabel(read().stage?.progress)).toBe("第 1 次修复");
    const secondRepair = turn(store, first, "repair", "running", "opencode");
    expect(read().stage?.progress).toEqual({ repairs: 2 });
    expect(cruiseProgressLabel(read().stage?.progress)).toBe("第 2 次修复");
    expect(cruiseProgressLabel(read().stage?.progress)).not.toMatch(/共|下一/);
    store.checkpoint(first, { ...secondRepair, state: "succeeded" });
    turn(store, first, "commit", "succeeded");
    first.phase = "done";
    first.status = "succeeded";
    store.save(first);
    store.release(first);
    expect(read().stage?.progress).toEqual({ repairs: 2 });

    const second = add(
      store,
      root,
      "progress",
      2,
      { completedRounds: 1, commits: 1 },
      "running",
      false,
    );
    expect(read().stage?.progress).toBeUndefined();
    turn(store, second, "plan", "succeeded", "zcode");
    turn(store, second, "implement", "running", "opencode");
    expect(read().stage?.progress).toEqual({ repairs: 0 });
    expect(cruiseProgressLabel(read().stage?.progress)).toBe("首次开发");
    const history = controller.cruiseHistory({ cruiseId: "progress", page: 0 });
    expect(history.current?.runId).toBe(second.id);
    expect(history.current?.stage?.progress).toEqual({ repairs: 0 });
  } finally {
    await controller.close();
  }
});

it("does not inflate repair progress for probes, reconnects or agent handoffs", async () => {
  const f = fixture();
  const store = new Store(f.state);
  const controller = new DesktopController(store, adapters([]));
  try {
    const root = join(f.root, "project");
    const run = add(store, root, "relay", 1, {}, "running", false);
    const stage = () => controller.cruises({ page: 0 }).cruises[0]!.stage;
    turn(store, run, "plan", "succeeded", "zcode");
    turn(store, run, "implement", "succeeded", "opencode");
    turn(store, run, "test", "failed");
    // Legacy probe cleanup records lacked beforeTurn and real turn evidence.
    turn(store, run, "repair", "uncertain", "opencode", {
      legacyProbe: true,
      failureKind: "transport",
      reason: "Probe cleanup unconfirmed",
    });
    expect(stage()?.progress).toEqual({ repairs: 0 });
    // An undispatched probe cleanup keeps the phase but is not a repair turn.
    turn(store, run, "repair", "interrupted", "opencode", { beforeTurn: true });
    expect(stage()?.progress).toEqual({ repairs: 0 });
    turn(store, run, "repair", "interrupted", "opencode", { failureKind: "transport" });
    expect(stage()?.progress).toEqual({ repairs: 1 });
    // Reconnect retry and quota relay continue the same repair stage.
    turn(store, run, "repair", "failed", "opencode", { failureKind: "quota" });
    turn(store, run, "repair", "succeeded", "codex");
    expect(stage()?.progress).toEqual({ repairs: 1 });
    turn(store, run, "retest", "failed");
    turn(store, run, "repair", "failed", "opencode", { failureKind: "quota" });
    expect(stage()?.progress).toEqual({ repairs: 2 });
    turn(store, run, "repair", "running", "codex");
    expect(stage()).toMatchObject({
      progress: { repairs: 2 },
      previous: "OpenCode",
    });
    expect(cruiseProgressLabel(stage()?.progress)).toBe("第 2 次修复");
    expect(JSON.stringify(stage())).not.toMatch(/transport|"quota"/);
  } finally {
    await controller.close();
  }
});

it("omits progress for records without enough attempt evidence", async () => {
  const f = fixture();
  const store = new Store(f.state);
  const controller = new DesktopController(store, adapters([]));
  try {
    const root = join(f.root, "project");
    add(store, root, "old", 1, {}, "succeeded");
    const old = controller.cruises({ page: 0 }).cruises.find((row) => row.cruiseId === "old")!;
    expect(old.stage?.progress).toBeUndefined();
    expect(cruiseProgressLabel(old.stage?.progress)).toBe("");
    expect(
      controller.cruiseHistory({ cruiseId: "old", page: 0 }).current?.stage?.progress,
    ).toBeUndefined();

    const planOnly = add(store, root, "plan-only", 1, {}, "running", false);
    turn(store, planOnly, "plan", "succeeded", "zcode");
    const planning = controller
      .cruises({ page: 0 })
      .cruises.find((row) => row.cruiseId === "plan-only")!;
    expect(planning.stage?.progress).toBeUndefined();
    store.release(planOnly);

    const probeOnly = add(store, root, "probe-only", 1, {}, "running", false);
    turn(store, probeOnly, "plan", "succeeded", "zcode");
    turn(store, probeOnly, "implement", "uncertain", "opencode", { legacyProbe: true });
    const probing = controller
      .cruises({ page: 0 })
      .cruises.find((row) => row.cruiseId === "probe-only")!;
    expect(probing.stage?.progress).toBeUndefined();
  } finally {
    await controller.close();
  }
});

it("shows skipped tasks beside commits in the cruise list without claiming isolation", async () => {
  const f = fixture();
  const store = new Store(f.state);
  const controller = new DesktopController(store, adapters([]));
  vi.stubGlobal("document", new FakeDocument());
  try {
    const root = join(f.root, "project");
    const cruiseId = "skipped-delivery";
    add(store, root, cruiseId, 1, { commits: 0, commit: "a".repeat(40) });
    const firstBlocked = add(store, root, cruiseId, 2, { commits: 1 }, "failed");
    const skipped = [{ runId: firstBlocked.id, objective: "Review blocked one" }];
    add(store, root, cruiseId, 3, {
      commits: 1,
      commit: "b".repeat(40),
      skipped: [...skipped],
    });
    const secondBlocked = add(
      store,
      root,
      cruiseId,
      4,
      { commits: 2, skipped: [...skipped] },
      "failed",
    );
    skipped.push({ runId: secondBlocked.id, objective: "Review blocked two" });
    const thirdBlocked = add(
      store,
      root,
      cruiseId,
      5,
      { commits: 2, skipped: [...skipped] },
      "failed",
    );
    skipped.push({ runId: thirdBlocked.id, objective: "Review blocked three" });
    const task = "Finish the cruise";
    const latest = add(
      store,
      root,
      cruiseId,
      6,
      {
        commits: 2,
        skipped: [...skipped],
        noWork: true,
        completedRounds: 5,
      },
      "succeeded",
      true,
      workspace(root),
      (run) => {
        run.options.cruiseTask = task;
      },
    );
    const delivered = add(store, root, "plain-delivery", 1, {
      commits: 0,
      commit: "d".repeat(40),
    });

    const records = controller.cruises({ page: 0 }).cruises;
    const record = records.find((item) => item.cruiseId === cruiseId)!;
    expect(record).toMatchObject({
      runId: latest.id,
      status: "succeeded",
      round: 6,
      commits: 2,
      stage: { task, noWork: true, skipped: 3 },
    });
    // Skipped tasks are cumulative in the saved newest round; older rounds repeat them.
    const history = controller.cruiseHistory({ cruiseId, page: 0 });
    expect(history.rounds.map((round) => round.status)).toEqual([
      "succeeded",
      "failed",
      "failed",
      "succeeded",
      "failed",
      "succeeded",
    ]);
    expect(history.rounds.map((round) => round.commit)).toEqual([
      undefined,
      undefined,
      undefined,
      "b".repeat(40),
      undefined,
      "a".repeat(40),
    ]);
    expect(history.rounds[0]).toMatchObject({
      runId: latest.id,
      status: "succeeded",
      outcome: "no-task",
    });
    expect(record.stage).not.toHaveProperty("isolated");
    // In this fixture the three skipped tasks are failed rounds, so the existing
    // cruise report's pending list can open those rounds without claiming isolation.
    const brief = cruiseBrief(store, cruiseId, root)!;
    expect(brief.concerns.map((item) => item.runId).sort()).toEqual(
      [firstBlocked.id, secondBlocked.id, thirdBlocked.id].sort(),
    );
    expect(brief.concerns.every((item) => !item.isolated)).toBe(true);
    expect(reportSummary(brief).heading).toBe("3 项待处理");

    const row = cruiseRow(record, vi.fn()).row;
    const result = row.querySelector<HTMLElement>(".cruise-result");
    const state = row.querySelector<HTMLElement>(".cruise-state");
    const time = row.querySelector<HTMLElement>(".cruise-deadline-time");
    expect(result?.textContent).toBe("2 次提交");
    expect(state?.textContent).toBe("3 项已跳过");
    expect(state?.dataset.state).toBe("unverified");
    expect(state?.dataset.skipped).toBe("true");
    expect(time?.hidden).toBe(false);
    expect(time?.textContent).toBeTruthy();
    expect(row.textContent).not.toContain("已交付");
    expect(row.textContent).not.toContain("已隔离");

    const scene = cruiseScene(record, cruiseDeadlineHint(record, deadline), deadline);
    expect(scene.title).toBe("3 项任务被跳过");
    expect(scene.story).toBe("本地提交 2 次");
    expect(scene.pace).toBe("alert");
    expect(scene.title + scene.story).not.toMatch(/已交付|已隔离|isolated/);

    const normal = records.find((item) => item.cruiseId === "plain-delivery")!;
    expect(normal.runId).toBe(delivered.id);
    expect(normal.stage?.skipped).toBeUndefined();
    const normalRow = cruiseRow(normal, vi.fn()).row;
    const normalResult = normalRow.querySelector<HTMLElement>(".cruise-result");
    const normalState = normalRow.querySelector<HTMLElement>(".cruise-state");
    const normalTime = normalRow.querySelector<HTMLElement>(".cruise-deadline-time");
    expect(normalResult?.textContent).toBe("1 次提交");
    expect(normalState?.textContent).toBe("已交付");
    expect(normalState?.dataset.skipped).toBeUndefined();
    expect(normalTime?.hidden).toBe(false);
    expect(normalRow.textContent).not.toContain("跳过");
    expect(cruiseScene(normal, cruiseDeadlineHint(normal, deadline), deadline)).toEqual({
      pace: "done",
      title: "这一轮顺利完成",
      story: "这趟巡航已留下 1 次本地提交。",
    });
    expect(
      cruiseScene(
        { ...normal, stage: { ...normal.stage!, noWork: true, task: "Finish a single task" } },
        cruiseDeadlineHint(normal, deadline),
        deadline,
      ),
    ).toEqual({
      pace: "rest",
      title: "这趟巡航已结束",
      story: "这趟巡航已留下 1 次本地提交。",
    });

    setLanguage("en", "en-US");
    const englishRow = cruiseRow(record, vi.fn()).row;
    const englishResult = englishRow.querySelector<HTMLElement>(".cruise-result");
    const englishState = englishRow.querySelector<HTMLElement>(".cruise-state");
    const englishTime = englishRow.querySelector<HTMLElement>(".cruise-deadline-time");
    expect(englishResult?.textContent).toBe("2 commits");
    expect(englishState?.textContent).toBe("3 skipped");
    expect(englishState?.dataset.skipped).toBe("true");
    expect(englishTime?.hidden).toBe(false);
    expect(englishRow.textContent).not.toContain("Delivered");

    const englishScene = cruiseScene(record, cruiseDeadlineHint(record, deadline), deadline);
    expect(englishScene.title).toBe("3 tasks skipped");
    expect(englishScene.story).toContain("2 local commits");
    expect(englishScene.story).not.toMatch(/delivered|isolated/i);

    const englishNormal = cruiseRow(normal, vi.fn()).row;
    const englishNormalResult = englishNormal.querySelector<HTMLElement>(".cruise-result");
    const englishNormalState = englishNormal.querySelector<HTMLElement>(".cruise-state");
    const englishNormalTime = englishNormal.querySelector<HTMLElement>(".cruise-deadline-time");
    expect(englishNormalResult?.textContent).toBe("1 commit");
    expect(englishNormalState?.textContent).toBe("Delivered");
    expect(englishNormalState?.dataset.skipped).toBeUndefined();
    expect(englishNormalTime?.hidden).toBe(false);
    expect(cruiseScene(normal, cruiseDeadlineHint(normal, deadline), deadline)).toEqual({
      pace: "done",
      title: "Round complete",
      story: "This cruise made 1 local commit.",
    });

    const worktree = "/project/cruise-5d3ef4a0-3343-4215-aa33-d24390e589e7";
    const named = cruiseRow(
      {
        ...record,
        cwd: worktree,
        stage: {
          ...record.stage!,
          task: "Keep focus on the file. Preserve all drafts.",
          projectName: "My project",
        },
      },
      vi.fn(),
    ).row;
    expect(named.querySelector(".cruise-record-project")?.textContent).toBe(
      "Keep focus on the file",
    );
    expect(named.querySelector(".cruise-byline")?.textContent).toContain("My project");
    expect(named.querySelector(".cruise-meta")?.textContent).toContain(englishTime!.textContent);
    expect(named.textContent).not.toContain("5d3ef4a0");
    expect(named.title).toContain(worktree);
    expect(named.title).toContain("Preserve all drafts.");
  } finally {
    setLanguage("zh-CN", "zh-CN");
    await controller.close();
    vi.unstubAllGlobals();
  }
});

it("pages cruises in Store order with a fixed size and an accurate last page", async () => {
  const f = fixture();
  const calls: string[] = [];
  const store = new Store(f.state);
  const controller = new DesktopController(store, adapters(calls));
  try {
    const root = join(f.root, "project");
    for (let index = 1; index <= 12; index++)
      add(store, root, "cruise-" + String(index).padStart(2, "0"), 1);
    // A later round moves cruise-01 to the front without adding a second cruise.
    add(store, root, "cruise-01", 2, { completedRounds: 1, commits: 1 });

    const first = controller.cruises({ page: 0 });
    expect(first).toMatchObject({ page: 0, size: CRUISE_PAGE_SIZE, hasNext: true });
    expect(first.cruises).toMatchObject(store.cruises(CRUISE_PAGE_SIZE, 0, undefined, true));
    expect(first.cruises.map((cruise) => cruise.cruiseId)).toEqual([
      "cruise-01",
      "cruise-12",
      "cruise-11",
      "cruise-10",
      "cruise-09",
      "cruise-08",
      "cruise-07",
      "cruise-06",
      "cruise-05",
      "cruise-04",
    ]);

    const second = controller.cruises({ page: 1 });
    expect(second).toMatchObject({ page: 1, size: CRUISE_PAGE_SIZE, hasNext: false });
    expect(second.cruises).toMatchObject(
      store.cruises(CRUISE_PAGE_SIZE, CRUISE_PAGE_SIZE, undefined, true),
    );
    expect(second.cruises.map((cruise) => cruise.cruiseId)).toEqual(["cruise-03", "cruise-02"]);
    expect([...first.cruises, ...second.cruises].map((cruise) => cruise.cruiseId)).toEqual(
      store.cruises().map((cruise) => cruise.cruiseId),
    );
    expect(calls).toEqual([]);
  } finally {
    await controller.close();
  }
});

it("returns empty first and out-of-range pages, and an exact full page has no next", async () => {
  const f = fixture();
  const store = new Store(f.state);
  const controller = new DesktopController(store, adapters([]));
  try {
    expect(controller.cruises({ page: 0 })).toEqual({
      page: 0,
      size: CRUISE_PAGE_SIZE,
      cruises: [],
      hasNext: false,
    });
    expect(controller.cruises({ page: 9 })).toEqual({
      page: 9,
      size: CRUISE_PAGE_SIZE,
      cruises: [],
      hasNext: false,
    });

    const root = join(f.root, "project");
    for (let index = 1; index <= CRUISE_PAGE_SIZE; index++)
      add(store, root, "cruise-" + String(index).padStart(2, "0"), 1);

    const full = controller.cruises({ page: 0 });
    expect(full.cruises).toHaveLength(CRUISE_PAGE_SIZE);
    expect(full.hasNext).toBe(false);
    expect(controller.cruises({ page: 1 })).toEqual({
      page: 1,
      size: CRUISE_PAGE_SIZE,
      cruises: [],
      hasNext: false,
    });
  } finally {
    await controller.close();
  }
});

it("excludes ordinary runs and legacy records without a cruise id", async () => {
  const f = fixture();
  const store = new Store(f.state);
  const controller = new DesktopController(store, adapters([]));
  try {
    const root = join(f.root, "project");
    const ordinary = store.create(root, workspace(root), "Plain task", options());
    store.release(ordinary);
    const legacy = store.create(
      root,
      workspace(root),
      "Autopilot with the old one-round shape",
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
    legacy.status = "succeeded";
    store.save(legacy);
    store.release(legacy);
    const live = add(store, root, "cruise-live", 1);

    const page = controller.cruises({ page: 0 });
    expect(page.cruises).toEqual([
      expect.objectContaining({ cruiseId: "cruise-live", runId: live.id }),
    ]);
    expect(page.cruises.map((cruise) => cruise.runId)).not.toContain(ordinary.id);
    expect(page.cruises.map((cruise) => cruise.runId)).not.toContain(legacy.id);
    expect(page.hasNext).toBe(false);
  } finally {
    await controller.close();
  }
});

it("reads one page without changing runs, attempts, cancel flags or leases, and calls no adapter", async () => {
  const f = fixture();
  const calls: string[] = [];
  const createAdapters = vi.spyOn(runtime, "createAdapters").mockImplementation(() => {
    throw new Error("Cruise list reads must not initialize agents");
  });
  const store = new Store(f.state);
  const controller = new DesktopController(store, adapters(calls));
  const liveRoot = join(f.root, "live");
  const leaseRoot = join(f.root, "lease");
  try {
    const live = add(store, liveRoot, "cruise-live", 1, {}, "running", false);
    store.begin(live, "codex", "fixture");
    store.requestCancel("cruise-live");
    // A workspace edit lease in another project must survive a list read too.
    const raw = new DatabaseSync(join(f.state, "runs.sqlite"));
    raw
      .prepare("INSERT INTO workspace_edits(root, owner) VALUES (?, ?)")
      .run(leaseRoot, process.pid);
    raw.close();
    add(store, join(f.root, "other"), "cruise-other", 1);
    add(store, join(f.root, "failed"), "cruise-failed", 1, {}, "failed");

    const beforeRun = store.describe(live.id);
    const beforeAttempts = store.attempts(live.id);
    const beforeState = rawState(f.state);
    expect(store.workspaceBusy(liveRoot)).toBe(true);

    const page = controller.cruises({ page: 0 });
    const filtered = controller.cruises({ page: 0, status: "running" });
    const union = controller.cruises({ page: 0, status: ["running", "failed"] });

    expect(page.cruises.find((cruise) => cruise.cruiseId === "cruise-live")).toMatchObject({
      runId: live.id,
      status: "running",
      cancelRequested: true,
    });
    expect(filtered.cruises).toEqual([expect.objectContaining({ cruiseId: "cruise-live" })]);
    expect(union.cruises.map((cruise) => cruise.cruiseId)).toEqual([
      "cruise-failed",
      "cruise-live",
    ]);
    expect(store.describe(live.id)).toEqual(beforeRun);
    expect(store.attempts(live.id)).toEqual(beforeAttempts);
    expect(store.workspaceBusy(liveRoot)).toBe(true);
    expect(store.cancelRequested(live.id)).toBe(true);
    expect(rawState(f.state)).toEqual(beforeState);
    expect(calls).toEqual([]);
    expect(createAdapters).not.toHaveBeenCalled();
  } finally {
    await controller.close();
  }
});

it("filters by each cruise's newest round status and reports an exited running round as blocked", async () => {
  const f = fixture();
  const calls: string[] = [];
  const store = new Store(f.state);
  const controller = new DesktopController(store, adapters(calls));
  try {
    const root = join(f.root, "project");
    add(store, root, "cruise-a", 1, {}, "succeeded");
    const a2 = add(store, root, "cruise-a", 2, { commits: 0, completedRounds: 1 }, "failed");
    add(store, root, "cruise-b", 1, {}, "failed");
    const b2 = add(store, root, "cruise-b", 2, { commits: 0, completedRounds: 1 }, "succeeded");

    const exited = add(store, join(f.root, "exited"), "cruise-exited", 1, {}, "running", false);
    const exitedProcess = spawnSync(process.execPath, ["-e", ""]);
    expect(exitedProcess.pid).toBeTypeOf("number");
    const raw = new DatabaseSync(join(f.state, "runs.sqlite"));
    try {
      raw.prepare("UPDATE runs SET owner = ? WHERE id = ?").run(exitedProcess.pid!, exited.id);
    } finally {
      raw.close();
    }
    const live = add(store, join(f.root, "live"), "cruise-live", 1, {}, "running", false);

    const succeeded = controller.cruises({ page: 0, status: "succeeded" });
    expect(succeeded.cruises.map((cruise) => cruise.runId)).toEqual([b2.id]);
    expect(succeeded.cruises.map((cruise) => cruise.cruiseId)).not.toContain("cruise-a");

    const failed = controller.cruises({ page: 0, status: "failed" });
    expect(failed.cruises.map((cruise) => cruise.runId)).toEqual([a2.id]);
    expect(failed.cruises.map((cruise) => cruise.cruiseId)).not.toContain("cruise-b");

    const blocked = controller.cruises({ page: 0, status: "blocked" });
    expect(blocked.cruises).toEqual([
      expect.objectContaining({
        cruiseId: "cruise-exited",
        runId: exited.id,
        status: "blocked",
      }),
    ]);

    const running = controller.cruises({ page: 0, status: "running" });
    expect(running.cruises).toEqual([
      expect.objectContaining({ cruiseId: "cruise-live", runId: live.id }),
    ]);

    const all = controller.cruises({ page: 0 });
    expect(all.cruises.map((cruise) => cruise.cruiseId)).toEqual([
      "cruise-live",
      "cruise-exited",
      "cruise-b",
      "cruise-a",
    ]);
    expect(all.cruises).toMatchObject(store.cruises(CRUISE_PAGE_SIZE, 0, undefined, true));
    expect(calls).toEqual([]);
  } finally {
    await controller.close();
  }
});

it("rejects invalid cruise status filters before querying the store", async () => {
  const f = fixture();
  const calls: string[] = [];
  const store = new Store(f.state);
  const controller = new DesktopController(store, adapters(calls));
  const query = vi.spyOn(store, "cruiseRuns");
  try {
    add(store, join(f.root, "project"), "cruise-a", 1);
    query.mockClear();
    for (const status of [
      "unknown",
      "Running",
      "success",
      "",
      null,
      1,
      true,
      {},
      [],
      ["blocked", "unknown"],
      ["blocked", null],
      ["blocked", 1],
      [""],
      ["blocked", "blocked", "unknown"],
    ])
      expect(() => controller.cruises({ page: 0, status })).toThrow();
    expect(query).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  } finally {
    await controller.close();
  }
});

it("filters a status union by newest round with interleaved, repeated and unordered statuses", async () => {
  const f = fixture();
  const calls: string[] = [];
  const store = new Store(f.state);
  const controller = new DesktopController(store, adapters(calls));
  try {
    const root = join(f.root, "project");
    add(store, root, "cruise-a", 1, {}, "failed");
    const a2 = add(store, root, "cruise-a", 2, { commits: 0, completedRounds: 1 }, "succeeded");
    add(store, root, "cruise-b", 1, {}, "succeeded");
    const b2 = add(store, root, "cruise-b", 2, { commits: 0, completedRounds: 1 }, "blocked");
    add(store, root, "cruise-c", 1, {}, "blocked");
    const c2 = add(store, root, "cruise-c", 2, { commits: 0, completedRounds: 1 }, "failed");
    const d1 = add(store, root, "cruise-d", 1, {}, "failed");
    const e1 = add(store, root, "cruise-e", 1, {}, "cancelled");
    const other = add(store, root, "cruise-other", 1, {}, "succeeded");
    const dead = add(store, join(f.root, "dead"), "cruise-dead", 1, {}, "running", false);
    const exited = spawnSync(process.execPath, ["-e", ""]);
    expect(exited.pid).toBeTypeOf("number");
    const raw = new DatabaseSync(join(f.state, "runs.sqlite"));
    try {
      raw.prepare("UPDATE runs SET owner = ? WHERE id = ?").run(exited.pid!, dead.id);
    } finally {
      raw.close();
    }
    const before = rawState(f.state);

    const expected = [dead.id, d1.id, c2.id, b2.id];
    const union = controller.cruises({ page: 0, status: ["blocked", "failed"] });
    expect(union.cruises.map((cruise) => cruise.runId)).toEqual(expected);
    expect(union.cruises.find((cruise) => cruise.runId === dead.id)?.status).toBe("blocked");
    expect(union.cruises).toMatchObject(
      store.cruises(CRUISE_PAGE_SIZE, 0, ["blocked", "failed"], true),
    );
    expect(
      controller.cruises({ page: 0, status: ["failed", "blocked", "failed", "blocked"] }).cruises,
    ).toEqual(union.cruises);
    expect(
      controller
        .cruises({ page: 0, status: ["blocked", "blocked"] })
        .cruises.map((cruise) => cruise.runId),
    ).toEqual([dead.id, b2.id]);
    expect(controller.cruises({ page: 0, status: "blocked" }).cruises).toMatchObject(
      store.cruises(CRUISE_PAGE_SIZE, 0, "blocked", true),
    );
    expect(controller.cruises({ page: 0, status: ["failed", "failed"] }).cruises).toEqual(
      controller.cruises({ page: 0, status: "failed" }).cruises,
    );
    expect(union.cruises.map((cruise) => cruise.runId)).not.toContain(a2.id);
    expect(union.cruises.map((cruise) => cruise.runId)).not.toContain(e1.id);
    expect(union.cruises.map((cruise) => cruise.runId)).not.toContain(other.id);

    const all = controller.cruises({ page: 0, status: undefined });
    expect(all.cruises.map((cruise) => cruise.runId)).toEqual([
      dead.id,
      other.id,
      e1.id,
      d1.id,
      c2.id,
      b2.id,
      a2.id,
    ]);
    expect(all.cruises).toMatchObject(store.cruises(CRUISE_PAGE_SIZE, 0, undefined, true));
    expect(rawState(f.state)).toEqual(before);
    expect(calls).toEqual([]);
  } finally {
    await controller.close();
  }
});

it("paginates single and combined status filters without gaps or empty next pages", async () => {
  const f = fixture();
  const store = new Store(f.state);
  const controller = new DesktopController(store, adapters([]));
  try {
    const root = join(f.root, "project");
    const blocked: string[] = [];
    const combined: string[] = [];
    for (let i = 0; i < CRUISE_PAGE_SIZE; i++) {
      const run = add(store, root, "blocked-" + i, 1, {}, "blocked");
      blocked.unshift(run.id);
      combined.unshift(run.id);
      if (i % 3 === 0) {
        combined.unshift(add(store, root, "failed-" + i, 1, {}, "failed").id);
      }
      add(store, root, "other-" + i, 1, {}, "succeeded");
    }

    const full = controller.cruises({ page: 0, status: "blocked" });
    expect(full).toMatchObject({ page: 0, size: CRUISE_PAGE_SIZE, hasNext: false });
    expect(full.cruises.map((row) => row.runId)).toEqual(blocked);
    expect(controller.cruises({ page: 1, status: "blocked" }).cruises).toEqual([]);

    const status = ["failed", "blocked"];
    const first = controller.cruises({ page: 0, status });
    const second = controller.cruises({ page: 1, status });
    expect(first).toMatchObject({ page: 0, size: CRUISE_PAGE_SIZE, hasNext: true });
    expect(first.cruises).toHaveLength(CRUISE_PAGE_SIZE);
    expect(second).toMatchObject({ page: 1, size: CRUISE_PAGE_SIZE, hasNext: false });
    expect([...first.cruises, ...second.cruises].map((row) => row.runId)).toEqual(combined);
    expect(controller.cruises({ page: 2, status })).toEqual({
      page: 2,
      size: CRUISE_PAGE_SIZE,
      cruises: [],
      hasNext: false,
    });
    expect(controller.cruises({ page: 0, status: ["cancelled", "unverified"] })).toEqual({
      page: 0,
      size: CRUISE_PAGE_SIZE,
      cruises: [],
      hasNext: false,
    });
  } finally {
    await controller.close();
  }
});

it("deduplicates multi-status arrays before querying and keeps single-status compatibility", async () => {
  const f = fixture();
  const store = new Store(f.state);
  const controller = new DesktopController(store, adapters([]));
  const query = vi.spyOn(store, "cruiseRuns");
  try {
    const root = join(f.root, "project");
    add(store, root, "cruise-succeeded", 1, {}, "succeeded");
    const failed = add(store, root, "cruise-failed", 1, {}, "failed");
    const blocked = add(store, root, "cruise-blocked", 1, {}, "blocked");

    query.mockClear();
    const all = controller.cruises({ page: 0, status: undefined });
    expect(all.cruises).toEqual(controller.cruises({ page: 0 }).cruises);

    const single = controller.cruises({ page: 0, status: "failed" });
    expect(single.cruises.map((cruise) => cruise.runId)).toEqual([failed.id]);

    const union = controller.cruises({
      page: 0,
      status: ["blocked", "failed", "blocked"],
    });
    expect(union.cruises.map((cruise) => cruise.runId)).toEqual([blocked.id, failed.id]);
    expect(query.mock.lastCall?.[2]).toEqual(["blocked", "failed"]);

    const singleArray = controller.cruises({ page: 0, status: ["failed"] });
    expect(singleArray.cruises).toEqual(single.cruises);
  } finally {
    await controller.close();
  }
});

it("resets paging when switching or clearing filters and preserves selection while paging", () => {
  let state = openCruiseList();
  expect(state).toEqual({ page: 0, hasNext: false, statuses: [] });
  expect(cruiseRequest(state)).toEqual({ page: 0 });

  state = filterCruises(state, ["failed", "blocked", "failed"]);
  expect(state).toEqual({ page: 0, hasNext: false, statuses: ["failed", "blocked"] });
  expect(cruiseRequest(state)).toEqual({ page: 0, status: ["failed", "blocked"] });

  state = showCruisePage(state, 1, true);
  expect(cruisePageTarget(state, "previous")).toBe(0);
  expect(cruisePageTarget(state, "next")).toBe(2);
  expect(cruiseRequest(state)).toEqual({ page: 1, status: ["failed", "blocked"] });

  state = showCruisePage(state, 2, false);
  expect(cruisePageTarget(state, "next")).toBeUndefined();
  expect(cruisePageTarget(state, "previous")).toBe(1);
  expect(cruiseRequest(state)).toEqual({ page: 2, status: ["failed", "blocked"] });

  state = filterCruises(state, ["blocked", "blocked", "running"]);
  expect(state).toEqual({ page: 0, hasNext: false, statuses: ["running", "blocked"] });

  state = showCruisePage(state, 1, true);
  state = clearCruiseFilter(state);
  expect(state).toEqual(openCruiseList());
  expect(cruiseRequest(state)).toEqual({ page: 0 });

  const reopened = showCruisePage(filterCruises(state, ["failed"]), 3, true);
  expect(reopened).toMatchObject({ page: 3, hasNext: true, statuses: ["failed"] });
  expect(openCruiseList()).toEqual({ page: 0, hasNext: false, statuses: [] });
  expect(filterCruises(openCruiseList(), [])).toEqual(openCruiseList());
});
