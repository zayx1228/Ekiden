import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { afterEach, expect, it, vi } from "vitest";

import { add, rawState, workspace } from "./helpers/cruise-history.js";
import { FakeElement } from "./helpers/fake-dom.js";
import { cruiseRound } from "../src/cruise-results.js";
import { cruiseBrief, cruiseEvidence } from "../src/desktop/cruise-report.js";
import { evidenceBody } from "../src/desktop/cruise-evidence-view.js";
import { historyRow, reportSummary } from "../src/desktop/cruise-records.js";
import { setLanguage } from "../src/i18n.js";
import { invalidReviewMessage } from "../src/run-status.js";
import { Store, type Run } from "../src/store.js";

vi.setConfig({ testTimeout: 30_000 });

const base = realpathSync(tmpdir());
const fixtures: string[] = [];

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  setLanguage("zh-CN", "zh-CN");
  for (const fixture of fixtures.splice(0))
    if (dirname(fixture) === base && basename(fixture).startsWith("ekiden-cruise-stops-"))
      rmSync(fixture, { recursive: true, force: true });
});

function fixture() {
  const root = mkdtempSync(join(base, "ekiden-cruise-stops-"));
  fixtures.push(root);
  return { root, state: join(root, "state") };
}

function fakeDocument() {
  vi.stubGlobal("document", {
    createElement: (tag: string) => new FakeElement(tag),
  });
}

function textOf(element: FakeElement): string {
  return [element.textContent, ...element.children.map(textOf)].filter(Boolean).join(" ");
}

function detailText(row: ReturnType<typeof rowFor>, evidence: ReturnType<typeof cruiseEvidence>) {
  fakeDocument();
  const item = { ...cruiseRound(row), verification: row.verification, editable: true };
  return textOf(evidenceBody(item, evidence) as unknown as FakeElement);
}

function rowFor(store: Store, cruiseId: string, id: string) {
  return [...store.cruiseRuns(20, 0, undefined, { cruiseId })].find((run) => run.id === id)!;
}

function timedOut(phase: Run["phase"]): (run: Run) => void {
  return (run) => {
    run.phase = phase;
    run.failureKind = "timeout";
    run.message = "Run timed out";
    run.subtasks = [
      {
        id: "one",
        objective: "整理项目说明",
        dependencies: [],
        acceptanceCriteria: ["保留标题"],
        status: "running",
        implemented: "implementation",
      },
    ];
    run.checkpoint = {
      ...run.checkpoint,
      fingerprint: phase === "repair" ? "partial-repair" : "implementation",
      changes: [" M README.md"],
    };
  };
}

it("separates timeouts, check failure and real review rejection in details", () => {
  const f = fixture();
  const store = new Store(f.state);
  try {
    const root = join(f.root, "project");
    const reviewTimeout = add(
      store,
      root,
      "review-timeout",
      1,
      {},
      "blocked",
      true,
      workspace(root),
      (run) => {
        timedOut("review")(run);
        run.verification = "passed";
      },
    );
    const repairTimeout = add(
      store,
      root,
      "repair-timeout",
      1,
      {},
      "blocked",
      true,
      workspace(root),
      (run) => {
        timedOut("repair")(run);
        // Historical failure evidence remains in the checkpoint but is not the final cause.
        run.verification = "failed";
        run.tests = "earlier failed check";
        run.review = "BLOCK\nNeeds repair";
        run.autopilot!.correction = {
          feedback: "BLOCK\nNeeds repair",
          fingerprint: "implementation",
        };
        run.autopilot!.repairBaseline = "implementation";
      },
    );
    const checkFailed = add(
      store,
      root,
      "check-failed",
      1,
      {},
      "failed",
      true,
      workspace(root),
      (run) => {
        run.phase = "done";
        run.verification = "failed";
        run.message = "Verification failed after one repair for subtask one";
        run.tests = "failed check";
        run.subtasks = [
          {
            id: "one",
            objective: "整理项目说明",
            dependencies: [],
            acceptanceCriteria: ["保留标题"],
            status: "failed",
            implemented: "implementation",
          },
        ];
        run.checkpoint = {
          ...run.checkpoint,
          fingerprint: "implementation",
          changes: [" M README.md"],
        };
      },
    );
    const reviewRejected = add(
      store,
      root,
      "review-rejected",
      1,
      {},
      "blocked",
      true,
      workspace(root),
      (run) => {
        run.phase = "done";
        run.verification = "passed";
        run.review = "BLOCK\nNeeds changes";
        run.message = "Review reported a blocking issue";
        run.subtasks = [
          {
            id: "one",
            objective: "整理项目说明",
            dependencies: [],
            acceptanceCriteria: ["保留标题"],
            status: "succeeded",
            implemented: "implementation",
          },
        ];
        run.checkpoint = {
          ...run.checkpoint,
          fingerprint: "implementation",
          changes: [" M README.md"],
        };
      },
    );
    const setupTimeout = add(
      store,
      root,
      "setup-timeout",
      1,
      { prepareWorktree: true },
      "blocked",
      true,
      workspace(root),
      (run) => {
        run.phase = "plan";
        run.failureKind = "timeout";
        run.message = "Run timed out";
      },
    );
    const repairFailureMessages = [
      "No changes after blocking review",
      "No changes after failed verification",
      "The correction discarded the entire implementation",
      "The correction reverted to the workspace that failed review",
    ];
    const repairFailures = repairFailureMessages.map((message, index) =>
      add(store, root, "repair-failed-" + index, 1, {}, "blocked", true, workspace(root), (run) => {
        run.phase = "done";
        run.verification = "failed";
        run.tests = "failed check";
        run.review = "BLOCK\nPlease correct note.txt";
        run.autopilot!.correction = {
          feedback: "BLOCK\nPlease correct note.txt",
          fingerprint: "rejected",
          failedFingerprint: "invalid",
        };
        run.message = message;
        run.subtasks = [
          {
            id: "one",
            objective: "整理项目说明",
            dependencies: [],
            acceptanceCriteria: ["保留标题"],
            status: "blocked",
            implemented: "invalid",
          },
        ];
        run.checkpoint = {
          ...run.checkpoint,
          fingerprint: "invalid",
          changes: [" M README.md"],
        };
      }),
    );
    const locked = add(
      store,
      root,
      "locked-timeout",
      1,
      {},
      "blocked",
      false,
      workspace(root),
      (run) => {
        timedOut("repair")(run);
        run.review = "BLOCK\nNeeds repair";
        run.message = "Could not confirm the current operation stopped. Run timed out";
      },
    );
    store.begin(locked, "codex", "fixture");
    store.release(locked);

    const before = rawState(f.state);

    const reviewRow = rowFor(store, "review-timeout", reviewTimeout.id);
    const reviewEvidence = cruiseEvidence(store, reviewRow);
    expect(reviewEvidence.stop).toEqual({ reason: "timeout", phase: "review" });
    expect(reviewEvidence.note).toBe("本轮执行超时。");
    const reviewText = detailText(reviewRow, reviewEvidence);
    expect(reviewText).toContain("停止阶段 审查");
    expect(reviewText).toContain("停止原因 本轮超时");
    expect(reviewText).not.toMatch(/Run timed out|审查未通过|验证失败/);

    const repairRow = rowFor(store, "repair-timeout", repairTimeout.id);
    const repairEvidence = cruiseEvidence(store, repairRow);
    expect(repairEvidence.stop).toEqual({ reason: "timeout", phase: "repair" });
    expect(repairEvidence.note).toBe("本轮执行超时。");
    const repairText = detailText(repairRow, repairEvidence);
    expect(repairText).toContain("停止阶段 修复");
    expect(repairText).toContain("停止原因 本轮超时");
    expect(repairText).not.toMatch(/Run timed out|审查未通过|验证失败/);
    expect(repairText).toContain("此前的检查记录为未通过");

    fakeDocument();
    const repairHistory = historyRow(cruiseRound(repairRow)) as unknown as FakeElement;
    const repairHistoryText = textOf(repairHistory);
    expect(repairHistory.dataset.outcome).toBe("timeout");
    expect(repairHistoryText).toContain("本轮超时");
    expect(repairHistoryText).toContain("修复");
    expect(repairHistoryText).not.toContain("审查未通过");

    const brief = cruiseBrief(store, "repair-timeout", root)!;
    expect(brief.concerns[0]?.stop).toEqual({ reason: "timeout", phase: "repair" });
    expect(reportSummary(brief).next).toContain("超时");
    expect(reportSummary(brief).next).not.toContain("审查");

    const checkRow = rowFor(store, "check-failed", checkFailed.id);
    const checkEvidence = cruiseEvidence(store, checkRow);
    expect(checkEvidence.stop).toEqual({ reason: "checks-failed", phase: "test" });
    const checkText = detailText(checkRow, checkEvidence);
    expect(checkText).toContain("停止阶段 验证");
    expect(checkText).toContain("停止原因 验证失败");
    expect(checkText).not.toMatch(/本轮超时|审查未通过/);

    const rejectedRow = rowFor(store, "review-rejected", reviewRejected.id);
    const rejectedEvidence = cruiseEvidence(store, rejectedRow);
    expect(rejectedEvidence.stop).toEqual({ reason: "review-blocked", phase: "review" });
    const rejectedText = detailText(rejectedRow, rejectedEvidence);
    expect(rejectedText).toContain("停止阶段 审查");
    expect(rejectedText).toContain("停止原因 审查未通过");
    expect(rejectedText).not.toMatch(/本轮超时|验证失败|下一轮/);

    const setupRow = rowFor(store, "setup-timeout", setupTimeout.id);
    const setupEvidence = cruiseEvidence(store, setupRow);
    expect(setupEvidence.stop).toEqual({ reason: "timeout", phase: "setup" });
    const setupText = detailText(setupRow, setupEvidence);
    expect(setupText).toContain("停止阶段 工作树初始化");
    expect(setupText).toContain("停止原因 本轮超时");
    expect(setupText).not.toContain("停止阶段 规划");
    fakeDocument();
    const setupHistory = historyRow(cruiseRound(setupRow)) as unknown as FakeElement;
    const setupHistoryText = textOf(setupHistory);
    expect(setupHistoryText).toContain("工作树初始化");
    expect(setupHistoryText).not.toContain("规划阶段超时");

    for (const [index, repairFailure] of repairFailures.entries()) {
      const cruiseId = "repair-failed-" + index;
      const row = rowFor(store, cruiseId, repairFailure.id);
      const evidence = cruiseEvidence(store, row);
      expect(evidence.stop).toEqual({ reason: "repair-failed", phase: "repair" });
      const text = detailText(row, evidence);
      expect(text).toContain("停止阶段 修复");
      expect(text).toContain("停止原因 修复未通过");
      expect(text).not.toMatch(/停止原因 (?:审查未通过|验证失败|本轮超时)/);
      expect(text).toContain("此前的检查记录为未通过");
      fakeDocument();
      const history = historyRow(cruiseRound(row)) as unknown as FakeElement;
      const historyText = textOf(history);
      expect(history.dataset.outcome).toBe("repair-failed");
      expect(historyText).toContain("修复未通过");
      expect(historyText).not.toContain("审查未通过");
      expect(reportSummary(cruiseBrief(store, cruiseId, root)!).next).toContain("修复未通过");
      const other = { ...row, review: "BLOCK\nUnrelated feedback" };
      expect(cruiseRound(other).stop?.reason).not.toBe("repair-failed");
      expect(cruiseEvidence(store, other).stop?.reason).not.toBe("repair-failed");
      const interrupted = cruiseRound({ ...row, phase: "repair", failureKind: "permission" });
      expect(interrupted.outcome).toBe("ended");
      expect(interrupted.stop).toBeUndefined();
    }

    const lockedRow = rowFor(store, "locked-timeout", locked.id);
    const lockedEvidence = cruiseEvidence(store, lockedRow);
    expect(lockedEvidence.stop).toEqual({ reason: "stop-unconfirmed" });
    const lockedText = detailText(lockedRow, lockedEvidence);
    expect(lockedText).toContain("停止原因 停止未确认");
    expect(lockedText).not.toContain("本轮超时");
    expect(rawState(f.state)).toEqual(before);
  } finally {
    store.close();
  }
});

it("keeps historical round details from prompting a direct resume after a newer round", () => {
  const f = fixture();
  const store = new Store(f.state);
  try {
    const root = join(f.root, "project");

    // Real timeout fixture with a following round: the old round describes only its stop.
    const oldTimeout = add(
      store,
      root,
      "old-timeout",
      1,
      {},
      "blocked",
      true,
      workspace(root),
      (run) => {
        timedOut("review")(run);
        run.verification = "passed";
      },
    );
    const newer = add(
      store,
      root,
      "old-timeout",
      2,
      {},
      "succeeded",
      true,
      workspace(root),
      (run) => {
        run.phase = "done";
        run.autopilot!.noWork = true;
        run.message = "No independently verifiable improvement was found.";
      },
    );

    // Saved historical system-message fixtures. User free text and questions stay verbatim.
    const oldMissing = add(
      store,
      root,
      "old-missing",
      1,
      {},
      "blocked",
      true,
      workspace(root),
      (run) => {
        run.phase = "review";
        run.message = invalidReviewMessage(run.id);
      },
    );
    add(store, root, "old-missing", 2, {}, "succeeded", true, workspace(root), (run) => {
      run.phase = "done";
      run.autopilot!.noWork = true;
      run.message = "No independently verifiable improvement was found.";
    });
    const oldAcknowledged = add(
      store,
      root,
      "old-acknowledged",
      1,
      {},
      "blocked",
      true,
      workspace(root),
      (run) => {
        run.phase = "done";
        run.message = "Workflow stop acknowledged. Resume the task to continue.";
      },
    );
    add(store, root, "old-acknowledged", 2, {}, "succeeded", true, workspace(root), (run) => {
      run.phase = "done";
      run.autopilot!.noWork = true;
      run.message = "No independently verifiable improvement was found.";
    });
    const question = "要保留哪个旧版格式？";
    const oldQuestion = add(
      store,
      root,
      "old-question",
      1,
      { needsInput: true },
      "blocked",
      true,
      workspace(root),
      (run) => {
        run.phase = "done";
        run.message = question;
      },
    );
    add(store, root, "old-question", 2, {}, "succeeded", true, workspace(root), (run) => {
      run.phase = "done";
      run.autopilot!.noWork = true;
      run.message = "No independently verifiable improvement was found.";
    });

    const timeoutRow = rowFor(store, "old-timeout", oldTimeout.id);
    const timeoutEvidence = cruiseEvidence(store, timeoutRow);
    expect(timeoutEvidence.stop).toEqual({ reason: "timeout", phase: "review" });
    expect(timeoutEvidence.note).not.toMatch(/resume|Run resume|继续该轮/i);
    expect(timeoutEvidence.note).not.toContain(oldTimeout.id);
    const timeoutText = detailText(timeoutRow, timeoutEvidence);
    expect(timeoutText).toContain("停止阶段 审查");
    expect(timeoutText).toContain("停止原因 本轮超时");
    expect(timeoutText).not.toMatch(/Run resume|从检查点继续/i);
    expect(timeoutText).not.toContain(oldTimeout.id);
    // The newer round remains the newest record, not the old timeout.
    expect(store.latestCruiseRun("old-timeout")?.id).toBe(newer.id);

    const missingRow = rowFor(store, "old-missing", oldMissing.id);
    const missingEvidence = cruiseEvidence(store, missingRow);
    expect(missingEvidence.stop).toEqual({ reason: "review-missing-verdict", phase: "review" });
    expect(missingEvidence.note).toContain("已有新轮次");
    expect(missingEvidence.note).not.toMatch(/resume|Run resume/i);
    expect(missingEvidence.note).not.toContain(oldMissing.id);
    const missingText = detailText(missingRow, missingEvidence);
    expect(missingText).toContain("停止阶段 审查");
    expect(missingText).toContain("停止原因 审查未给出判定");
    expect(missingText).not.toMatch(/Run resume|从检查点继续/i);
    expect(missingText).not.toContain(oldMissing.id);
    expect(missingText).not.toContain("审查未通过");

    const ackRow = rowFor(store, "old-acknowledged", oldAcknowledged.id);
    const ackEvidence = cruiseEvidence(store, ackRow);
    expect(ackEvidence.stop).toBeUndefined();
    expect(ackEvidence.note).toContain("已有新轮次");
    expect(ackEvidence.note).not.toMatch(/Resume the task|resume/i);
    const ackText = detailText(ackRow, ackEvidence);
    expect(ackText).not.toMatch(/Resume the task/i);
    expect(ackText).not.toContain("停止阶段");
    expect(ackText).not.toContain("停止原因");
    expect(ackText).not.toContain("本轮超时");
    expect(reportSummary(cruiseBrief(store, "old-acknowledged", root)!).next).not.toContain("超时");

    const questionRow = rowFor(store, "old-question", oldQuestion.id);
    const questionEvidence = cruiseEvidence(store, questionRow);
    expect(questionEvidence.note).toBe(question);
    expect(detailText(questionRow, questionEvidence)).toContain(question);
  } finally {
    store.close();
  }
});
