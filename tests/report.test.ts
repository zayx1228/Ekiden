import { describe, expect, it } from "vitest";

import { formatCruiseResult } from "../src/cli-cruise-ending.js";
import { configureCliLanguage } from "../src/cli-language.js";
import { optionsSchema } from "../src/config.js";
import { formatCruiseClosing, formatRunDetail, formatRunList } from "../src/report.js";
import type { CruiseJourney } from "../src/run.js";
import type { Attempt, Run, RunListing } from "../src/store.js";

function fakeRun(partial: Partial<Run> = {}): Run {
  const workspace = { root: "", fingerprint: "", head: "", changes: [] };
  return {
    id: "run-1",
    cwd: "C:\\project",
    root: "",
    request: "request",
    options: optionsSchema.parse({ config: {} }),
    initial: workspace,
    checkpoint: workspace,
    phase: "implement",
    status: "running",
    verification: "pending",
    sessions: {},
    fallbackUsed: false,
    tokenSum: 0,
    ...partial,
  };
}

describe("formatRunList", () => {
  it("renders run status, phase, subtask progress and cwd", () => {
    const runs: RunListing[] = [
      {
        id: "run-1",
        phase: "done",
        status: "succeeded",
        cwd: "C:\\project",
        subtaskTotal: 2,
        subtaskSucceeded: 2,
      },
      {
        id: "run-2",
        phase: "implement",
        status: "blocked",
        cwd: "D:\\other",
        subtaskTotal: 0,
        subtaskSucceeded: 0,
      },
    ];
    const text = formatRunList(runs);
    const lines = text.split("\n");

    expect(lines[0]).toMatch(/ID\s+STATUS\s+PHASE\s+SUBTASKS\s+CWD/);
    expect(lines[2]).toContain("run-1");
    expect(lines[2]).toContain("2/2");
    expect(lines[3]).toContain("run-2");
    expect(lines[3]).toContain("blocked");
  });

  it("handles an empty history", () => {
    expect(formatRunList([])).toBe("No runs.");
  });
});

describe("formatRunDetail", () => {
  it("reserves round usage labels for cruises, including zero and unknown reports", () => {
    const single = fakeRun();
    const cruise = fakeRun({
      autopilot: { id: "trip", round: 1, deadline: 1000, branch: "refs/heads/main" },
    });
    const turn: Attempt = { id: "turn", agent: "codex", phase: "implement", state: "running" };
    expect(formatRunDetail(single, [turn])).not.toContain("this round");
    expect(formatRunDetail(cruise, [turn])).toContain("this round usage not reported");
    turn.usage = { total: 0 };
    expect(formatRunDetail(cruise, [turn])).toContain("this round reported 0 tokens");
    turn.usage = { total: 60 };
    cruise.tokenSum = single.tokenSum = 200;
    expect(formatRunDetail(single, [turn])).toContain("phase implement · 260 tokens");
    expect(formatRunDetail(cruise, [turn])).toContain("this round reported 260 tokens");
  });

  it("distinguishes missing usage from zero and counts a live snapshot only once", () => {
    const run = fakeRun();
    const attempt: Attempt = {
      id: "1",
      phase: "agent",
      agent: "codex",
      state: "running",
      model: "sol",
    };
    expect(formatRunDetail(run, [attempt])).toContain("usage not reported");
    attempt.usage = { total: 0 };
    expect(formatRunDetail(run, [attempt])).toContain("0 tokens");
    run.tokenSum = 200;
    attempt.usage = { total: 60, cachedInput: 20 };
    const finished: Attempt = { ...attempt, id: "2", state: "succeeded", usage: { total: 200 } };
    const detail = formatRunDetail(run, [finished, attempt]);
    expect(detail).toContain("260 tokens");
    expect(detail).toContain("20 cached input  sol");
  });

  it("renders run state, subtasks and attempt routing", () => {
    const run = fakeRun({
      status: "blocked",
      phase: "implement",
      message: "Workspace changed",
      tokenSum: 123,
      verification: "failed",
      executor: "opencode",
      activeSubtask: "b",
      subtasks: [
        {
          id: "a",
          objective: "Objective a",
          dependencies: [],
          acceptanceCriteria: [],
          status: "succeeded",
          verification: "passed",
        },
        {
          id: "b",
          objective: "Objective b",
          dependencies: ["a"],
          acceptanceCriteria: [],
          status: "running",
        },
      ],
    });
    const attempts: Attempt[] = [
      {
        id: "1",
        phase: "implement",
        agent: "opencode",
        state: "succeeded",
        subtaskId: "a",
        usage: { total: 10 },
      },
    ];
    const text = formatRunDetail({ ...run, cancelRequested: true }, attempts);

    expect(text).toContain("State: blocked · phase implement · 123 tokens");
    expect(text).toContain("Cancellation: requested");
    expect(text).not.toContain("Stop unconfirmed");
    expect(formatRunDetail({ ...run, locked: true }, attempts)).toContain(
      "Stop unconfirmed: the workspace may still change.",
    );
    expect(text).toContain("Message: Workspace changed");
    expect(text).toContain("Verification: failed");
    expect(text).toContain("Active subtask: b");
    expect(text).toContain("  - a [succeeded · passed] Objective a");
    expect(text).toContain("  - b [running] Objective b");
    expect(text).toContain("  - implement  opencode  succeeded  subtask a  10 tokens");
  });

  it("omits the subtask section for legacy single-task runs", () => {
    expect(formatRunDetail(fakeRun(), [])).not.toContain("Subtasks:");
  });

  function priorRun(
    prior: Partial<NonNullable<NonNullable<Run["autopilot"]>["priorDelivery"]>> = {},
    options: { acceptance?: string; round?: number; head?: string } = {},
  ) {
    const commit = "b".repeat(40);
    const workspace = { root: "", fingerprint: "", head: options.head ?? commit, changes: [] };
    return fakeRun({
      status: "succeeded",
      phase: "done",
      options: optionsSchema.parse({
        config: {},
        acceptance: options.acceptance ?? "First\n\nSecond\nThird",
      }),
      initial: workspace,
      checkpoint: workspace,
      autopilot: {
        id: "cruise",
        round: options.round ?? 2,
        deadline: 1000,
        branch: "refs/heads/main",
        priorDelivery: {
          round: 1,
          commit,
          checks: "passed",
          manualChecks: [2],
          missingEvidence: [3],
          ...prior,
        },
      },
    });
  }

  it("keeps out-of-range previous criteria unknown without consulting planner criteria", () => {
    const commit = "b".repeat(40);
    const run = priorRun(
      { manualChecks: [2, 9], missingEvidence: [] },
      { acceptance: "Only user condition" },
    );
    run.subtasks = [
      {
        id: "1",
        objective: "Check",
        dependencies: [],
        acceptanceCriteria: ["Planner secret"],
        status: "succeeded",
      },
    ];
    const text = formatRunDetail(run, []);
    expect(text).toContain("Acceptance: still pending · execution succeeded");
    expect(text).toContain(`[2] manual check · commit ${commit} · criterion text unavailable`);
    expect(text).toContain(`[9] manual check · commit ${commit} · criterion text unavailable`);
    expect(text).not.toContain("Only user condition");
    expect(text).not.toContain("Planner secret");
  });

  it.each([
    { label: "wrong round", round: 3, head: "b".repeat(40) },
    { label: "different starting commit", round: 2, head: "c".repeat(40) },
  ])("keeps previous open criteria unknown for $label", ({ round, head }) => {
    const commit = "b".repeat(40);
    const text = formatRunDetail(priorRun({}, { round, head }), []);
    expect(text).toContain(
      "Acceptance: unknown · execution succeeded · previous criteria could not be linked reliably",
    );
    expect(text).toContain(
      "Previous delivery record does not match this round or starting commit; its open criteria are unknown.",
    );
    expect(text).not.toContain("Second");
    expect(text).not.toContain("Third");
    expect(text).not.toContain(commit);
  });

  it("does not echo malformed previous delivery fields and redacts provider tokens", () => {
    const malformed = priorRun({ commit: "api_key=secret-commit" });
    const malformedText = formatRunDetail(malformed, []);
    expect(malformedText).not.toContain("api_key=secret-commit");
    expect(malformedText).toContain("Acceptance: unknown");
    expect(malformedText).toContain("Previous delivery record does not match");

    const badRefs = priorRun({
      manualChecks: ["api_key=secret-ref"] as unknown as number[],
      missingEvidence: [3],
    });
    const badText = formatRunDetail(badRefs, []);
    expect(badText).not.toContain("api_key=secret-ref");
    expect(badText).toContain("Previous criteria references are invalid; their status is unknown.");
    expect(badText).toContain(`[3] missing evidence · commit ${"b".repeat(40)} · Third`);
    expect(badText).toContain("  - unknown condition reference · commit ");
    expect(badText).toContain("Acceptance: unknown");

    const redacted = priorRun(
      { manualChecks: [2], missingEvidence: [] },
      { acceptance: "First\nKeep ghp_0123456789abcdef" },
    );
    const redactedText = formatRunDetail(redacted, []);
    expect(redactedText).toContain("[2] manual check");
    expect(redactedText).toContain("[redacted]");
    expect(redactedText).not.toContain("ghp_0123456789abcdef");
  });

  it("redacts URL credentials while keeping the open criterion, category and commit visible", () => {
    const commit = "b".repeat(40);
    const text = formatRunDetail(
      priorRun(
        { manualChecks: [2], missingEvidence: [] },
        { acceptance: "First\nKeep https://demo:fictional-pass@example.invalid/p" },
      ),
      [],
    );
    expect(text).toContain(
      `[2] manual check · commit ${commit} · Keep https://[redacted]@example.invalid/p`,
    );
    expect(text).toContain("Acceptance: still pending");
    expect(text).not.toContain("fictional-pass");
    expect(text).not.toContain("https://demo:");
  });

  it("keeps acceptance unknown after a commit when an empty plan has no prior delivery", () => {
    const run = priorRun();
    const round = run.autopilot!;
    round.commits = 1;
    round.noWork = true;
    delete round.priorDelivery;

    const text = formatRunDetail(run, []);
    expect(text).toContain("Acceptance: unknown · execution succeeded");
    expect(text).not.toContain("Previous delivery:");
    expect(text).not.toContain(run.initial.head);
    expect(text).not.toMatch(/First|Second|Third/);
  });

  it("does not infer previous acceptance from a round number or a commit count alone", () => {
    const run = priorRun();
    const round = run.autopilot!;
    delete round.priorDelivery;
    round.commits = 0;
    expect(formatRunDetail(run, [])).not.toContain("Acceptance:");

    round.commits = 1;
    delete run.options.acceptance;
    expect(formatRunDetail(run, [])).not.toContain("Acceptance:");
  });

  it("keeps acceptance unknown when linked delivery has no criterion numbers", () => {
    const run = priorRun({}, { acceptance: "First\nSecond" });
    delete run.autopilot!.priorDelivery!.manualChecks;
    delete run.autopilot!.priorDelivery!.missingEvidence;
    run.options.cruiseTask = "Shared goal";
    const text = formatRunDetail(run, []);
    expect(text).toContain(
      "Acceptance: unknown · execution succeeded · previous criteria could not be linked reliably",
    );
    expect(text).toContain(
      "Previous delivery did not carry linked acceptance notes; open criteria are unknown.",
    );
    expect(text).not.toContain("Second");
    expect(text).not.toContain("[2]");
  });

  it("hides an unlinked previous delivery commit even when it has no criterion numbers", () => {
    const commit = "b".repeat(40);
    const run = priorRun({}, { head: "c".repeat(40) });
    delete run.autopilot!.priorDelivery!.manualChecks;
    delete run.autopilot!.priorDelivery!.missingEvidence;
    const text = formatRunDetail(run, []);
    expect(text).toContain(
      "Acceptance: unknown · execution succeeded · previous criteria could not be linked reliably",
    );
    expect(text).toContain("Previous delivery record does not match");
    expect(text).not.toContain("Previous delivery:");
    expect(text).not.toContain(commit);
  });

  const reviewCommit = "c".repeat(40);
  const reviewFingerprint = "d".repeat(40);

  function reviewChain(acceptance = "Fix stale input\n\nKeep shortcuts\nTest focus") {
    const makeOptions = () =>
      optionsSchema.parse({
        config: {},
        cruiseTask: "Repair search",
        acceptance,
      });
    const atCommit = () => ({
      root: "",
      fingerprint: reviewFingerprint,
      head: reviewCommit,
      changes: [],
    });
    const commitRound = fakeRun({
      id: "commit-round",
      status: "succeeded",
      phase: "done",
      verification: "passed",
      verifiedFingerprint: reviewFingerprint,
      options: makeOptions(),
      initial: { root: "", fingerprint: "e".repeat(40), head: "0".repeat(40), changes: [] },
      checkpoint: atCommit(),
      subtasks: [
        {
          id: "one",
          objective: "Repair stale input",
          dependencies: [],
          acceptanceCriteria: ["stale input fixed"],
          status: "succeeded",
          implemented: reviewFingerprint,
          verification: "passed",
        },
      ],
      review: "PASS\nPrivate review one\n[A1] fixed\n[A2] shortcuts covered\n[A3] focus covered",
      autopilot: {
        id: "history-cruise",
        round: 1,
        deadline: 1000,
        maxRounds: 5,
        branch: "refs/heads/main",
        commit: reviewCommit,
        delivery: { at: 1, retained: false },
        reviewedFingerprint: reviewFingerprint,
      },
    });
    const recheck = (id: string, round: number, review: string) =>
      fakeRun({
        id,
        status: "succeeded",
        phase: "done",
        verification: "passed",
        verifiedFingerprint: reviewFingerprint,
        options: makeOptions(),
        initial: atCommit(),
        checkpoint: atCommit(),
        subtasks: [
          {
            id: "one",
            objective: "Recheck acceptance",
            dependencies: [],
            acceptanceCriteria: ["rechecked"],
            status: "succeeded",
            implemented: reviewFingerprint,
            verification: "passed",
          },
        ],
        review,
        autopilot: {
          id: "history-cruise",
          round,
          deadline: 1000,
          maxRounds: 5,
          branch: "refs/heads/main",
          noWork: true,
          reviewedFingerprint: reviewFingerprint,
        },
      });
    const first = recheck(
      "recheck-2",
      2,
      "PASS\nPrivate review two\n[A1] fixed\n[A2?] Private shortcut manual\n",
    );
    first.autopilot!.priorDelivery = { round: 1, commit: reviewCommit, checks: "passed" };
    const second = recheck(
      "recheck-3",
      3,
      "PASS\nPrivate review three\n[A1] fixed\n[A2] shortcuts covered again\n",
    );
    const last = fakeRun({
      id: "empty-plan-4",
      status: "succeeded",
      phase: "done",
      options: makeOptions(),
      initial: atCommit(),
      checkpoint: atCommit(),
      autopilot: {
        id: "history-cruise",
        round: 4,
        deadline: 1000,
        maxRounds: 5,
        commits: 1,
        branch: "refs/heads/main",
        noWork: true,
      },
    });
    return {
      commitRound,
      first,
      second,
      last,
      earlier: [commitRound, first, second],
    };
  }

  function expectUnlinked(text: string) {
    expect(text).toContain(
      "Acceptance: unknown · execution succeeded · previous criteria could not be linked reliably",
    );
    expect(text).not.toContain("Test focus");
    expect(text).not.toContain(reviewCommit);
    expect(text).not.toContain("Private review");
  }

  it("shows linked open criteria after one read-only review before an empty plan", () => {
    const chain = reviewChain();
    const last = structuredClone(chain.last);
    last.id = "empty-plan-3";
    last.autopilot!.round = 3;
    const text = formatRunDetail(last, [], [chain.commitRound, chain.first]);
    expect(text).toContain(
      "Acceptance: still pending · execution succeeded · user acceptance not confirmed",
    );
    expect(text).toContain(`Linked delivery (round 1): ${reviewCommit} · passed`);
    expect(text).toContain(`[2] manual check · commit ${reviewCommit} · Keep shortcuts`);
    expect(text).toContain(`[3] missing evidence · commit ${reviewCommit} · Test focus`);
  });

  it("uses the latest of consecutive read-only reviews before an empty plan", () => {
    const chain = reviewChain();
    const text = formatRunDetail(chain.last, [], chain.earlier);
    expect(text).toContain(
      "Acceptance: still pending · execution succeeded · user acceptance not confirmed",
    );
    expect(text).toContain(`Linked delivery (round 1): ${reviewCommit} · passed`);
    expect(text).toContain(
      "Previous open criteria (numbers follow nonempty lines of your acceptance):",
    );
    expect(text).toContain(`[3] missing evidence · commit ${reviewCommit} · Test focus`);
    expect(text).not.toContain("[2]");
    expect(text).not.toContain("Keep shortcuts");
    for (const privateText of [
      "Private review one",
      "Private review two",
      "Private review three",
      "Private shortcut manual",
    ])
      expect(text).not.toContain(privateText);

    // Stored handoff data is untouched: only the human CLI view reads history.
    const withoutHistory = formatRunDetail(chain.last, []);
    expect(withoutHistory).toContain("Acceptance: unknown · execution succeeded");
    expect(withoutHistory).not.toContain("Linked delivery");
  });

  it("keeps execution success separate when the latest linked review has no open criteria", () => {
    const chain = reviewChain();
    chain.second.review = "PASS\n[A1] fixed\n[A2] shortcuts covered again\n[A3] focus covered";
    const text = formatRunDetail(chain.last, [], chain.earlier);
    expect(text).toContain(
      "Acceptance: no open criteria in the latest linked review · execution succeeded",
    );
    expect(text).toContain(`Linked delivery (round 1): ${reviewCommit} · passed`);
    expect(text).not.toContain("[2]");
    expect(text).not.toContain("[3]");
  });

  it("keeps acceptance unknown for a missing or conflicting delivery link", () => {
    const missing = reviewChain();
    delete missing.first.autopilot!.priorDelivery;
    expectUnlinked(formatRunDetail(missing.last, [], missing.earlier));

    const conflict = reviewChain();
    conflict.second.review = "PASS\n[A1] fixed\n[A2] covered\n[A3] covered";
    conflict.first.autopilot!.priorDelivery = {
      round: 1,
      commit: "f".repeat(40),
      checks: "passed",
    };
    expectUnlinked(formatRunDetail(conflict.last, [], conflict.earlier));

    const later = reviewChain();
    later.second.review = "PASS\n[A1] fixed\n[A2] covered\n[A3] covered";
    later.second.autopilot!.priorDelivery = {
      round: 2,
      commit: "f".repeat(40),
      checks: "passed",
    };
    expectUnlinked(formatRunDetail(later.last, [], later.earlier));
  });

  it("rejects a missing direct receipt or a mismatched review target", () => {
    const chain = reviewChain();
    const direct = structuredClone(chain.last);
    direct.id = "empty-plan-2";
    direct.autopilot!.round = 2;
    expectUnlinked(formatRunDetail(direct, [], [chain.commitRound]));

    const mismatched = structuredClone(chain.last);
    mismatched.review = "PASS\n[A1] fixed\n[A2] covered\n[A3] covered";
    mismatched.subtasks = [
      {
        id: "stale",
        objective: "Old check",
        dependencies: [],
        acceptanceCriteria: ["old"],
        status: "succeeded",
        implemented: "e".repeat(40),
      },
    ];
    mismatched.autopilot!.reviewedFingerprint = "e".repeat(40);
    expectUnlinked(formatRunDetail(mismatched, [], chain.earlier));
  });

  it("requires the reviewed version at both ends of the empty round", () => {
    const moved = reviewChain();
    moved.first.review = "PASS\n[A1] fixed\n[A2] covered\n[A3] covered";
    const other = "f".repeat(40);
    moved.first.initial.fingerprint = other;
    moved.first.checkpoint.fingerprint = other;
    moved.first.verifiedFingerprint = other;
    moved.first.autopilot!.reviewedFingerprint = other;
    moved.first.subtasks![0]!.implemented = other;
    const last = structuredClone(moved.last);
    last.id = "empty-plan-3";
    last.autopilot!.round = 3;
    expectUnlinked(formatRunDetail(last, [], [moved.commitRound, moved.first]));

    const chain = reviewChain();
    const shifted = structuredClone(chain.last);
    shifted.checkpoint.fingerprint = other;
    expectUnlinked(formatRunDetail(shifted, [], chain.earlier));
  });

  it("preserves unknown acceptance when any read-only review link is unreliable", () => {
    const check = (mutate: (chain: ReturnType<typeof reviewChain>) => void) => {
      const chain = reviewChain();
      mutate(chain);
      const text = formatRunDetail(chain.last, [], chain.earlier);
      expectUnlinked(text);
      expect(text).toContain("Acceptance: unknown");
    };
    check((chain) => {
      chain.first.options.cruiseTask = "Different goal";
    });
    check((chain) => {
      chain.first.options.acceptance = "Fix stale input\n\nKeep shortcuts\nTest  focus";
    });
    check((chain) => {
      chain.first.autopilot!.branch = "refs/heads/other";
    });
    check((chain) => {
      chain.second.root = "D:\\other";
    });
    check((chain) => {
      chain.second.autopilot!.reviewedFingerprint = "e".repeat(40);
    });
    check((chain) => {
      chain.first.initial.fingerprint = "e".repeat(40);
    });
    check((chain) => {
      chain.second.initial.head = "f".repeat(40);
    });
    check((chain) => {
      delete chain.commitRound.autopilot!.delivery;
    });
    check((chain) => {
      chain.first.autopilot!.priorDelivery!.checks = "agent";
    });
    check((chain) => {
      chain.first.autopilot!.priorDelivery!.manualChecks = [1];
    });
    check((chain) => {
      chain.commitRound.review = "PASS\n[A1?] Private manual\n[A2] covered\n[A3] done";
      chain.first.autopilot!.priorDelivery!.missingEvidence = [1];
    });
    check((chain) => {
      chain.second.autopilot!.priorDelivery = {
        round: 1,
        commit: reviewCommit,
        checks: "passed",
      };
    });
    const { last, commitRound, second } = reviewChain();
    expectUnlinked(formatRunDetail(last, [], [commitRound, second]));
  });

  it.each([undefined, null, "   "])(
    "keeps status readable when branch metadata is %s",
    (branch) => {
      const chain = reviewChain();
      for (const round of [...chain.earlier, chain.last])
        Object.assign(round.autopilot!, { branch });
      const detail = formatRunDetail(chain.last, [], chain.earlier);
      expectUnlinked(detail);
      expect(detail).toContain("Acceptance: unknown");
      expect(detail).toContain("round 4 · unknown ·");
    },
  );

  it("matches the original criteria but displays only redacted text", () => {
    const chain = reviewChain("First\nSecond\nCheck https://demo:one@example.invalid");
    chain.second.options.config.autopilotFocus = "Private project scope";
    const text = formatRunDetail(chain.last, [], chain.earlier);
    expect(text).toContain(`[3] missing evidence · commit ${reviewCommit}`);
    expect(text).toContain("Check https://[redacted]@example.invalid");
    expect(text).not.toContain("demo:");
    expect(text).not.toContain("Private project scope");

    chain.first.options.acceptance = "First\nSecond\nCheck https://demo:two@example.invalid";
    const changed = formatRunDetail(chain.last, [], chain.earlier);
    expectUnlinked(changed);
    expect(changed).not.toContain("demo:");
  });

  it("streams chronological reviews only up to the requested round and rejects duplicates", () => {
    const { last, earlier, first } = reviewChain();
    function* history() {
      yield* earlier;
      yield last;
      throw new Error("Read a future round");
    }
    expect(formatRunDetail(last, [], history())).toContain("missing evidence · commit");
    expectUnlinked(formatRunDetail(last, [], [earlier[0]!, first, ...earlier.slice(1)]));
  });

  it("does not borrow a later read-only review when viewing an earlier empty plan", () => {
    const chain = reviewChain();
    const future = structuredClone(chain.second);
    future.id = "future-5";
    future.autopilot!.round = 5;
    future.review = "PASS\n[A1] fixed\n[A2] covered\n[A3] focus covered";
    const text = formatRunDetail(chain.last, [], [...chain.earlier, future]);
    expect(text).toContain(`[3] missing evidence · commit ${reviewCommit} · Test focus`);
    expect(text).not.toContain("Acceptance: unknown");
  });

  function immediateCommitChain() {
    const { commitRound: first, last } = reviewChain("Fix stale input\nKeep shortcuts\nTest focus");
    const firstCommit = first.autopilot!.commit!;
    const secondCommit = "b".repeat(40);
    const second = structuredClone(first);
    second.id = "commit-2";
    second.initial = structuredClone(first.checkpoint);
    const fingerprint = "e".repeat(40);
    second.checkpoint = { ...second.initial, head: secondCommit, fingerprint };
    second.verifiedFingerprint = second.subtasks![0]!.implemented = fingerprint;
    second.review =
      "PASS\nPrivate review two\n[A1] fixed again\n[A2] shortcuts covered\n[A3] focus covered";
    second.autopilot = {
      ...first.autopilot!,
      round: 2,
      commit: secondCommit,
      delivery: { at: 2, retained: false },
      reviewedFingerprint: fingerprint,
      priorDelivery: { round: 1, commit: firstCommit, checks: "passed" },
    };
    last.id = "empty-plan-3";
    last.initial = structuredClone(second.checkpoint);
    last.checkpoint = structuredClone(second.checkpoint);
    last.autopilot = {
      ...last.autopilot!,
      round: 3,
      commits: 2,
      priorDelivery: { round: 2, commit: secondCommit, checks: "passed" },
    };
    return { first, second, last, firstCommit, secondCommit };
  }

  it("checks the previous review without accepting the writer's current changes", () => {
    const { second, last, secondCommit } = immediateCommitChain();
    delete last.autopilot!.noWork;
    last.status = "running";
    last.phase = "implement";
    last.verification = "pending";
    last.checkpoint.fingerprint = "edit in progress";
    const evidence = () =>
      formatRunDetail(last, [], [second], undefined, { latest: true, active: true });
    expect(evidence()).toContain("Previous review · all criteria had evidence");
    expect(evidence()).toContain("Current round still in progress");
    expect(evidence()).toContain("Previous delivery: " + secondCommit);
    expect(evidence()).not.toMatch(/Acceptance: (unknown|no open)|Private review/);
    expect(formatRunDetail(last, [])).toContain("Acceptance: unknown");
    for (const change of [
      (r: Run) => {
        r.options.acceptance += "\nnew criterion";
      },
      (r: Run) => {
        r.review = "PASS\n[A1] seen\n[A2?] Private review\n[A3] seen";
      },
      (r: Run) => {
        delete r.autopilot!.delivery;
      },
      (r: Run) => {
        r.autopilot!.round--;
      },
    ]) {
      const bad = structuredClone(second);
      change(bad);
      const unknown = formatRunDetail(last, [], [bad]);
      expect(unknown).toContain("Acceptance: unknown");
      expect(unknown).not.toMatch(/Previous review · all|Private review/);
    }
  });

  it("recovers verified empty open-item notes from the immediate delivery on an empty plan", () => {
    const chain = immediateCommitChain();
    const explicitEmpty = structuredClone(chain.last);
    explicitEmpty.autopilot!.priorDelivery = {
      ...explicitEmpty.autopilot!.priorDelivery!,
      manualChecks: [],
      missingEvidence: [],
    };
    for (const last of [chain.last, explicitEmpty]) {
      const text = formatRunDetail(last, [], [chain.first, chain.second]);
      expect(text).toContain(
        "Acceptance: no open criteria in the latest linked review · execution succeeded",
      );
      expect(text).toContain(`Previous delivery: ${chain.secondCommit} · passed`);
      expect(text).not.toContain("Previous delivery did not carry linked acceptance notes");
      expect(text).not.toContain("Acceptance: unknown");
      expect(text).not.toContain("user acceptance not confirmed");
      expect(text).not.toContain("Private review");
      expect(text).not.toContain(chain.firstCommit);
    }
    const withoutHistory = formatRunDetail(chain.last, [], []);
    expect(withoutHistory).toContain("Acceptance: unknown · execution succeeded");
    expect(withoutHistory).toContain(
      "Previous delivery did not carry linked acceptance notes; open criteria are unknown.",
    );
  });

  it("recovers verified empty notes for a second-round empty plan after one delivery", () => {
    const chain = immediateCommitChain();
    const last = structuredClone(chain.last);
    last.id = "empty-plan-2";
    last.initial = structuredClone(chain.first.checkpoint);
    last.checkpoint = structuredClone(chain.first.checkpoint);
    last.autopilot!.round = 2;
    last.autopilot!.commits = 1;
    last.autopilot!.priorDelivery = { round: 1, commit: chain.firstCommit, checks: "passed" };
    const text = formatRunDetail(last, [], [chain.first]);
    expect(text).toContain(
      "Acceptance: no open criteria in the latest linked review · execution succeeded",
    );
    expect(text).toContain(`Previous delivery: ${chain.firstCommit} · passed`);
    expect(text).not.toContain("Previous delivery did not carry linked acceptance notes");
    expect(text).not.toContain("Acceptance: unknown");
    expect(text).not.toContain("Private review");
    expect(formatRunDetail(last, [], [])).toContain("Acceptance: unknown · execution succeeded");

    const noReceipt = immediateCommitChain();
    delete noReceipt.first.autopilot!.delivery;
    const missing = structuredClone(last);
    missing.initial = structuredClone(noReceipt.first.checkpoint);
    missing.checkpoint = structuredClone(noReceipt.first.checkpoint);
    const unknown = formatRunDetail(missing, [], [noReceipt.first]);
    expect(unknown).toContain("Acceptance: unknown · execution succeeded");
    expect(unknown).toContain(
      "Previous delivery did not carry linked acceptance notes; open criteria are unknown.",
    );
    expect(unknown).not.toContain("Acceptance: no open criteria");
  });

  it("localizes the recovered empty-notes summary in Chinese", () => {
    const chain = immediateCommitChain();
    try {
      configureCliLanguage(["--lang=zh-CN"]);
      const text = formatRunDetail(chain.last, [], [chain.first, chain.second]);
      expect(text).toContain("验收 · 最新已关联复核没有待核对条件 · 执行已完成");
      expect(text).toContain(`上一轮交付 · ${chain.secondCommit} · 通过`);
      expect(text).not.toContain("上一轮交付未携带已关联的验收说明");
      expect(text).not.toContain("Private review");
    } finally {
      configureCliLanguage(["--lang=en"]);
    }
  });

  it("keeps missing notes unknown when the immediate delivery is absent, mismatched or conflicting", () => {
    const expectUnknown = (text: string) => {
      expect(text).toContain(
        "Acceptance: unknown · execution succeeded · previous criteria could not be linked reliably",
      );
      expect(text).toContain(
        "Previous delivery did not carry linked acceptance notes; open criteria are unknown.",
      );
      expect(text).not.toContain("Acceptance: no open criteria");
      expect(text).not.toContain("Private review");
      expect(text).not.toContain("Keep shortcuts");
      expect(text).not.toContain("Test focus");
    };

    const missing = immediateCommitChain();
    expectUnknown(formatRunDetail(missing.last, [], [missing.first]));

    const duplicate = immediateCommitChain();
    expectUnknown(
      formatRunDetail(
        duplicate.last,
        [],
        [duplicate.first, duplicate.second, structuredClone(duplicate.second)],
      ),
    );

    const branch = immediateCommitChain();
    branch.second.autopilot!.branch = "refs/heads/other";
    expectUnknown(formatRunDetail(branch.last, [], [branch.first, branch.second]));

    const acceptance = immediateCommitChain();
    acceptance.second.options.acceptance = "Fix stale input\nKeep shortcuts\nTest  focus";
    expectUnknown(formatRunDetail(acceptance.last, [], [acceptance.first, acceptance.second]));

    const checks = immediateCommitChain();
    checks.last.autopilot!.priorDelivery!.checks = "agent";
    expectUnknown(formatRunDetail(checks.last, [], [checks.first, checks.second]));

    const manualConflict = immediateCommitChain();
    manualConflict.second.review =
      "PASS\n[A1] fixed\n[A2?] Private manual note\n[A3] focus covered";
    expectUnknown(
      formatRunDetail(manualConflict.last, [], [manualConflict.first, manualConflict.second]),
    );

    const missingConflict = immediateCommitChain();
    missingConflict.second.review = "PASS\n[A1] fixed\n[A2] shortcuts covered";
    expectUnknown(
      formatRunDetail(missingConflict.last, [], [missingConflict.first, missingConflict.second]),
    );

    const unreviewed = immediateCommitChain();
    delete unreviewed.second.autopilot!.reviewedFingerprint;
    expectUnknown(formatRunDetail(unreviewed.last, [], [unreviewed.first, unreviewed.second]));
  });

  it("shows confirmed handoffs without raw custom ids and localizes them in Chinese", () => {
    const relay = (events?: CruiseJourney["events"], truncated = false) =>
      fakeRun({
        status: "succeeded",
        phase: "done",
        autopilot: {
          id: "relay",
          round: 2,
          deadline: 1000,
          branch: "refs/heads/main",
          ...(events !== undefined && {
            journey: { startedAt: 1, ...(truncated && { truncated: true }), events },
          }),
        },
      });
    const events: CruiseJourney["events"] = [
      { at: 1, phase: "implement", kind: "reply", agent: "opencode" },
      { at: 2, phase: "repair", kind: "reply", agent: "opencode" },
      { at: 3, phase: "review", kind: "reply", agent: "codex" },
      { at: 4, phase: "repair", kind: "escalate", agent: "codex" },
      { at: 5, phase: "repair", kind: "reply", agent: "codex" },
      { at: 6, phase: "repair", kind: "reply", agent: "codex" },
    ];
    const text = formatRunDetail(relay(events), []);
    expect(text.match(/Confirmed handoff ·/g)).toHaveLength(1);
    expect(text).toContain(
      "Confirmed handoff · replacement replied after failed repairs · round 2 · OpenCode → Codex · at 1970-01-01T00:00:00.005Z",
    );
    expect(text).not.toContain("PASS");
    expect(text).not.toContain("accepted");

    const incomplete = formatRunDetail(relay(events, true), []);
    expect(incomplete).not.toContain("Confirmed handoff ·");
    expect(incomplete).not.toContain("OpenCode → Codex");
    expect(incomplete).toContain("Handoff unconfirmed · incomplete history");

    const replyOnly: CruiseJourney["events"] = [
      { at: 1, phase: "implement", kind: "reply", agent: "opencode" },
    ];
    const quotaOnly: CruiseJourney["events"] = [
      { at: 2, phase: "repair", kind: "quota", agent: "codex" },
    ];
    const noHandoff: CruiseJourney["events"] = [
      { at: 1, phase: "implement", kind: "reply", agent: "opencode" },
      { at: 2, phase: "review", kind: "reply", agent: "codex" },
    ];
    for (const run of [relay(), relay(replyOnly, true), relay(quotaOnly, true)]) {
      const missing = formatRunDetail(run, []);
      expect(missing).not.toContain("Confirmed handoff ·");
      expect(missing).not.toContain("failed repairs");
      expect(missing).toContain("Handoff unconfirmed · incomplete history");
    }
    const complete = formatRunDetail(relay(noHandoff), []);
    expect(complete).not.toContain("Confirmed handoff ·");
    expect(complete).not.toContain("Handoff unconfirmed");

    const quota = formatRunDetail(
      relay([
        { at: 1, phase: "implement", kind: "reply", agent: "opencode" },
        { at: 2, phase: "repair", kind: "quota", agent: "codex" },
        { at: 3, phase: "repair", kind: "reply", agent: "zcode" },
      ]),
      [],
    );
    expect(quota).toContain("replacement replied after a quota or rate limit");
    expect(quota).toContain("Codex → ZCode");
    expect(quota).not.toContain("failed repairs");

    const privateRun = formatRunDetail(
      relay([
        { at: 1, phase: "implement", kind: "reply", agent: "private-worker" },
        { at: 2, phase: "repair", kind: "escalate", agent: "private-replacer" },
        { at: 3, phase: "repair", kind: "reply", agent: "private-replacer" },
      ]),
      [],
    );
    expect(privateRun).toContain("original Agent → Agent");
    expect(privateRun).not.toContain("private-worker");
    expect(privateRun).not.toContain("private-replacer");

    const customRun = formatRunDetail(
      fakeRun({
        status: "succeeded",
        phase: "done",
        options: optionsSchema.parse({
          config: {
            agents: {
              "custom-worker": {
                label: "Hand\u202eoff\nFake https://demo:fictional-pass@example.invalid/p",
                command: ["node"],
              },
              "custom-replacer": {
                label: "Replacement\nghp_0123456789abcdef",
                command: ["node"],
              },
            },
          },
        }),
        autopilot: {
          id: "relay",
          round: 2,
          deadline: 1000,
          branch: "refs/heads/main",
          journey: {
            startedAt: 1,
            events: [
              { at: 1, phase: "implement", kind: "reply", agent: "custom-worker" },
              { at: 2, phase: "repair", kind: "escalate", agent: "custom-replacer" },
              { at: 3, phase: "repair", kind: "reply", agent: "custom-replacer" },
            ],
          },
        },
      }),
      [],
    );
    const customLine = customRun.split("\n").find((line) => line.startsWith("Confirmed handoff ·"));
    expect(customLine).toBeDefined();
    expect(customLine).toContain(
      "Handoff Fake https://[redacted]@example.invalid/p → Replacement [redacted]",
    );
    expect(customRun).not.toContain("fictional-pass");
    expect(customRun).not.toContain("ghp_0123456789abcdef");
    expect(customRun.split("\n").some((line) => line.startsWith("Fake "))).toBe(false);

    const declared = relay(events);
    declared.options = optionsSchema.parse({
      config: { agents: { opencode: { label: "工作 · sk-private", command: ["node"] } } },
    });
    expect(formatRunDetail(declared, [])).not.toContain("sk-private");

    const accounts = relay(events);
    accounts.options.config.localAccounts = {
      opencode: { automatic: true, order: [{ id: "opencode", label: "默认账号" }] },
      codex: { automatic: true, order: [{ id: "codex", label: "工作 · sk-private" }] },
    };
    try {
      configureCliLanguage(["--lang=en"]);
      const englishAccounts = formatRunDetail(accounts, []);
      expect(englishAccounts).toContain("OpenCode · 默认账号 → Codex · Hidden");
      expect(englishAccounts).not.toContain("sk-private");
      configureCliLanguage(["--lang=zh-CN"]);
      const chineseAccounts = formatRunDetail(accounts, []);
      expect(chineseAccounts).toContain("OpenCode · 默认账号 → Codex · 已隐藏");
      expect(chineseAccounts).not.toContain("sk-private");
      const chinese = formatRunDetail(relay(events), []);
      expect(chinese).toContain(
        "已确认交接 · 返修未通过，接手方已回复 · 第 2 轮 · OpenCode → Codex · 时间 1970-01-01T00:00:00.005Z",
      );
      for (const run of [
        relay(),
        relay(events, true),
        relay(replyOnly, true),
        relay(quotaOnly, true),
      ]) {
        const missing = formatRunDetail(run, []);
        expect(missing).not.toContain("已确认交接");
        expect(missing).not.toContain("返修未通过");
        expect(missing).toContain("交接未确认 · 历史记录不完整");
      }
      const chineseComplete = formatRunDetail(relay(noHandoff), []);
      expect(chineseComplete).not.toContain("已确认交接");
      expect(chineseComplete).not.toContain("交接未确认");
    } finally {
      configureCliLanguage(["--lang=en"]);
    }
  });

  it("keeps recorded open criteria instead of replacing them from history", () => {
    const cases: {
      field: "manualChecks" | "missingEvidence";
      value: number[];
      reason: string;
      criterion: string;
    }[] = [
      { field: "manualChecks", value: [2], reason: "manual check", criterion: "Keep shortcuts" },
      { field: "missingEvidence", value: [3], reason: "missing evidence", criterion: "Test focus" },
    ];
    for (const { field, value, reason, criterion } of cases) {
      const chain = immediateCommitChain();
      chain.last.autopilot!.priorDelivery![field] = value;
      const text = formatRunDetail(chain.last, [], [chain.first, chain.second]);
      expect(text).toContain(
        "Acceptance: still pending · execution succeeded · user acceptance not confirmed",
      );
      expect(text).toContain(
        `[${value[0]}] ${reason} · commit ${chain.secondCommit} · ${criterion}`,
      );
      expect(text).not.toContain("Acceptance: no open criteria");
    }
  });

  const idle = { latest: true, active: false, pendingNotes: false };
  function ended(partial: Partial<Run> = {}, facts: Partial<NonNullable<Run["autopilot"]>> = {}) {
    const workspace = { root: "", fingerprint: "f".repeat(40), head: "c".repeat(40), changes: [] };
    return fakeRun({
      status: "succeeded",
      phase: "done",
      initial: workspace,
      checkpoint: workspace,
      autopilot: {
        id: "cruise",
        round: 3,
        deadline: Date.now() + 3_600_000,
        branch: "refs/heads/main",
        ...facts,
      },
      ...partial,
    });
  }

  function idlePlan() {
    return ended(
      { id: "empty", message: "No independently verifiable improvement was found." },
      { noWork: true },
    );
  }

  function question(deadline = Date.now() + 3_600_000) {
    return ended(
      { id: "ask", status: "blocked", message: "Which option should win?" },
      { needsInput: true, deadline },
    );
  }

  function detail(run: Run) {
    return formatRunDetail(run, [], [], undefined, idle);
  }

  function inChinese(check: () => void) {
    try {
      configureCliLanguage(["--lang=zh-CN"]);
      check();
    } finally {
      configureCliLanguage(["--lang=en"]);
    }
  }

  it("does not invent a commit count or print an unsafe history command for legacy skipped work", () => {
    const task = { runId: "previous", objective: "private task" };
    const run = ended({}, { id: "unexpected $(command)", noWork: true, skipped: [task] });
    const summary = detail(run);
    expect(summary).toContain("Through this round · 1 skipped");
    expect(summary).not.toMatch(/unexpected|private task|status --cruise-history|0 local commits/);
  });

  it("separates isolated worktree setup from verification on empty and implemented rounds", () => {
    const reason = "prepare isolated worktree";
    const prepare = { id: "prepare", phase: "test", state: "succeeded", reason } as const;
    const read = () => formatRunDetail(idlePlan(), [prepare], [], undefined, idle);
    expect(read()).toContain("Verification: not run");
    expect(read()).toContain("  - worktree setup  -  succeeded");
    expect(read()).not.toContain("  - test  -  succeeded");
    inChinese(() => {
      expect(read()).toContain("验证 · 未执行");
      expect(read()).toContain("  - 工作树准备  -  已完成");
      expect(read()).not.toContain("  - 验证  -  已完成");
    });
    const attempts = formatRunDetail(ended(), [
      prepare,
      { id: "test", phase: "test", state: "succeeded" },
      { ...prepare, id: "agent", agent: "dev" },
      { ...prepare, id: "retest", phase: "retest" },
    ]);
    expect(attempts.match(/worktree setup/g)).toHaveLength(1);
    expect(attempts).toContain("  - test  -  succeeded");
    expect(attempts).toContain("  - retest  -  succeeded");
    expect(prepare.phase).toBe("test");
  });

  it("explains an empty plan and what to do next in both languages without changing history", () => {
    const run = idlePlan();
    const before = structuredClone(run);
    const text = detail(run);
    expect(text).toContain("Stop reason: Empty plan");
    expect(text).toContain("Verification: not run · no task was selected in this round");
    expect(text).toContain("The cruise stopped early");
    expect(text).toContain("autopilot --cwd");
    expect(text).not.toMatch(/Verification: (pending|passed)|automatic|restart/);
    const closing = formatCruiseClosing(run, idle);
    expect(closing).toContain("Stop reason: Empty plan");
    expect(closing).toContain("Run status empty to check acceptance criteria");
    inChinese(() => {
      const zh = detail(run);
      expect(zh).toContain("状态 · 无新任务");
      expect(zh.match(/未找到可独立验证的改进/g)).toHaveLength(1);
      expect(zh).toContain("验证 · 未执行 · 本轮未选中任务");
      expect(zh).toContain("停止原因 · 空计划");
      expect(zh).toContain("重新运行 autopilot");
      expect(zh).not.toMatch(/No independently verifiable|验证 · (待处理|通过)|自动重启/);
      const end = formatCruiseClosing(run, idle);
      expect(end).toContain("巡航已提前停止，无需等待。");
      expect(end).toContain("运行 status empty 查看验收条件");
    });
    expect(run).toEqual(before);
  });

  it("keeps open conditions from a partial delivery in status and in the closing summary", () => {
    const run = priorRun({ round: 2 }, { round: 3 });
    run.autopilot!.noWork = true;
    run.verification = "pending";
    const text = detail(run);
    expect(text).toContain(
      "Acceptance: still pending · execution succeeded · user acceptance not confirmed",
    );
    expect(text).toContain("[2] manual check · commit " + "b".repeat(40) + " · Second");
    expect(text).toContain("[3] missing evidence · commit " + "b".repeat(40) + " · Third");
    expect(text).toContain("Review the open criteria shown above before accepting");
    expect(text).toContain("Verification: not run");
    expect(text).not.toContain("Acceptance: no open criteria");
    expect(formatCruiseClosing(run, idle)).toContain("Open acceptance criteria remain");
    inChinese(() => {
      expect(detail(run)).toContain("验收 · 仍待核对 · 执行已完成 · 尚未确认用户验收");
      expect(formatCruiseClosing(run, idle)).toContain("仍有验收条件待核对");
    });
  });

  it("reports an actual read-only recheck separately, including manual criteria", () => {
    const { first } = reviewChain("Fix stale input\nKeep shortcuts");
    first.message = "Review passed without a workspace change.";
    const text = detail(first);
    expect(text).toContain("Verification: passed");
    expect(text).toContain("Stop reason: Read-only recheck");
    expect(text).toContain("Private shortcut manual");
    expect(text).toContain("Acceptance: still pending");
    expect(text).not.toContain("Empty plan");
    expect(formatCruiseClosing(first, idle)).not.toContain("Private shortcut manual");
    inChinese(() => {
      expect(detail(first)).toContain("消息 · 审查通过，工作区没有改动。");
      expect(detail(first)).toContain("停止原因 · 只读复核");
      expect(detail(first)).toContain("验证 · 通过");
      expect(detail(first)).not.toMatch(/空计划|验证 · 待处理/);
    });
  });

  it("requires a matching version even without any acceptance lines", () => {
    const { first } = reviewChain();
    first.options = optionsSchema.parse({ config: {} });
    first.subtasks![0]!.acceptanceCriteria = [];
    first.review = "PASS\nNo itemized lines";
    first.message = "Review passed without a workspace change.";
    expect(detail(first)).toContain("Stop reason: Read-only recheck");
    first.autopilot!.reviewedFingerprint = "0".repeat(40);
    expect(detail(first)).toContain("Stop reason: No-change round");
    const neverPassed = () =>
      expect(detail(first)).not.toMatch(
        /Read-only recheck|Review passed without|审查通过|只读复核/,
      );
    neverPassed();
    inChinese(neverPassed);
  });

  it.each([
    [{ latest: false }, "Check the newest round"],
    [{ latest: true, active: true }, "still active"],
    [{ latest: true, pendingNotes: true }, "Queued notes remain"],
  ] as const)("does not claim a final stop for an empty round with %j", (context, why) => {
    const run = idlePlan();
    const text = formatRunDetail(run, [], [], undefined, context);
    const closing = formatCruiseClosing(run, context);
    expect(text).toContain(why);
    expect(closing).toContain(why);
    expect(text + closing).not.toMatch(/no need to wait|autopilot --cwd/);
  });

  it("distinguishes request, unconfirmed stop and confirmed cancellation", () => {
    const waiting = { ...idlePlan(), cancelRequested: true };
    const running = { ...waiting, status: "running" as const };
    const confirmed = { ...waiting, status: "cancelled" as const };
    const locked = { ...confirmed, locked: true };
    for (const run of [waiting, running, locked]) {
      const text = formatRunDetail(run, [], [], undefined, idle);
      expect(text).toContain("Cancellation: requested");
      expect(text + formatCruiseClosing(run, idle)).not.toMatch(
        /cruise stopped|no need to wait|autopilot --cwd/i,
      );
    }
    expect(detail(waiting)).toContain("the stop is not confirmed");
    expect(detail(locked)).toContain("Stop unconfirmed");
    expect(formatCruiseClosing(locked, idle)).toContain("Stop unconfirmed");
    expect(detail(confirmed)).toContain("Stop reason: Cancelled");
  });

  it("never announces a confirmed stop while a cruise attempt is unsettled", () => {
    const run = {
      ...fakeRun({
        status: "blocked",
        message: "Could not confirm the current operation stopped. No receipt",
        autopilot: { round: 1, deadline: Date.now() + 60_000, branch: "refs/heads/main" },
      }),
      locked: true,
    };
    const event = {
      event: "autopilot",
      message: "Stopped after 1 rounds · 0 local commits (stop unconfirmed)",
    };
    try {
      configureCliLanguage(["--lang=zh-CN"]);
      const summary = formatCruiseResult(event);
      expect(summary).toContain("1 轮 · 0 次本地提交（尚未确认停止）");
      expect(summary).not.toContain("已停止");
      const closing = formatCruiseClosing(run, { latest: true })!;
      expect(closing).toContain("尚未确认停止");
      expect(closing).toContain("停止残留进程");
      expect(closing).toContain("--acknowledge-unknown");
      expect(closing).not.toContain(`resume ${run.id}`);
      expect(closing).not.toMatch(/已停止|无需等待|开始新巡航/);
      const detail = formatRunDetail(run, [], [], undefined, { latest: true });
      expect(detail).toContain(closing);
      expect(detail).toContain("消息 · 当前操作是否停止仍待确认。No receipt");
      expect(detail).not.toContain("Could not confirm the current operation stopped.");
    } finally {
      configureCliLanguage(["--lang=en"]);
    }
  });

  it("offers only a valid current decision, leaving an expired question verbatim", () => {
    const run = question();
    expect(detail(run)).toContain("Decision 1 needed · Which option should win?");
    expect(formatCruiseClosing(run, idle)).toContain('resume ask --answer "1=your decision"');
    const expired = question(Date.now() - 1_000);
    expired.message = "Run timed out";
    inChinese(() => {
      expect(detail(run)).toContain("等待你的第 1 个决定 · Which option should win?");
      expect(detail(run)).toContain('resume ask --answer "1=你的决定"');
      expect(detail(expired)).toContain("消息 · Run timed out");
      expect(detail(expired)).toContain("答复期限已过");
      expect(detail(expired)).not.toMatch(/本轮执行超时|--answer/);
    });
  });

  it.each([
    { latest: false, active: false },
    { latest: true, active: true },
  ])("does not restart or answer a stale or active round ($latest, $active)", (context) => {
    const cases = [
      ended({ status: "blocked" }),
      ended({ status: "blocked", phase: "repair", failureKind: "timeout" }),
      ended({ status: "cancelled" }),
      ended({ status: "failed", verification: "failed" }),
      question(),
    ];
    for (const run of cases) {
      const text = formatRunDetail(run, [], [], undefined, context);
      const closing = formatCruiseClosing(run, context) ?? "";
      expect(text + closing).not.toMatch(/--answer|autopilot --cwd|resume \w|the cruise stopped/i);
    }
  });

  it("separates the saved deadline from the round timer and the time history is opened", () => {
    const deadline = Date.now() - 60_000;
    const journey = { startedAt: deadline - 10_000, stoppedAt: deadline - 5_000, events: [] };
    const success = ended(
      { verification: "passed" },
      { deadline, commit: "a".repeat(40), journey },
    );
    expect(detail(success)).not.toContain("Deadline reached");
    const timeout = ended({
      phase: "implement",
      status: "blocked",
      failureKind: "timeout",
      message: "Run timed out",
    });
    expect(detail(timeout)).toContain("run resume " + timeout.id);
    for (const stoppedAt of [deadline - 5000, deadline, deadline + 5000]) {
      journey.stoppedAt = stoppedAt;
      Object.assign(timeout.autopilot!, { deadline, journey });
      for (const text of [detail(timeout), formatCruiseClosing(timeout, idle)]) {
        expect(text).toContain("Round timed out");
        expect(text).not.toMatch(/Deadline reached|resume run/);
      }
    }
    expect(detail(success)).toContain("Deadline reached · no new rounds can start.");
    expect(detail(success)).toContain("the original deadline is not extended");
    expect(detail(ended({}, { maxRounds: 3 }))).toContain("Round limit reached");
  });

  it("never promises another round when a queued note meets the deadline or round limit", () => {
    const context = { ...idle, pendingNotes: true };
    const run = idlePlan();
    const round = run.autopilot!;
    round.deadline = Date.now() - 10_000;
    round.journey = { startedAt: round.deadline - 10_000, stoppedAt: round.deadline, events: [] };
    for (const text of [
      formatRunDetail(run, [], [], undefined, context),
      formatCruiseClosing(run, context),
    ]) {
      expect(text).toContain("Deadline reached");
      expect(text).not.toMatch(/stopped early|for the next round/);
    }
    round.deadline = Date.now() + 10_000;
    round.maxRounds = round.round;
    expect(formatCruiseClosing(run, context)).toContain("Round limit reached");
    expect(formatCruiseClosing(run, context)).not.toMatch(/stopped early|for the next round/);
  });

  it("distinguishes a quota wait before dispatch from a quota error after a real plan", () => {
    const deadline = Date.now() - 10_000;
    const run = ended(
      { status: "blocked", phase: "plan", failureKind: "quota" },
      { deadline, journey: { startedAt: deadline - 10_000, stoppedAt: deadline, events: [] } },
    );
    const attempts: Attempt[] = [{ id: "probe", phase: "plan", state: "failed", beforeTurn: true }];
    expect(formatCruiseClosing(run, idle, attempts)).toContain("Deadline reached");
    attempts.push({ id: "plan", phase: "plan", state: "failed" });
    expect(formatCruiseClosing(run, idle, attempts)).not.toContain("Deadline reached");
  });

  it.each([
    ["No changes after blocking review", "审查阻塞后没有改动"],
    ["No changes after failed verification", "验证失败后没有改动"],
    ["The correction discarded the entire implementation", "整改丢弃了全部实现"],
    [
      "The correction reverted to the workspace that failed review",
      "整改退回到了未通过审查的工作区",
    ],
  ])("localizes a recorded correction failure in status and events (%s)", (message, localized) => {
    const feedback = "BLOCK\nPrivate review";
    const run = fakeRun({
      status: "blocked",
      phase: "done",
      message,
      review: feedback,
      autopilot: {
        round: 1,
        deadline: Date.now() + 60_000,
        branch: "refs/heads/main",
        correction: { feedback, fingerprint: "rejected" },
      },
    });
    const result = { event: "result", message: "blocked: " + message };
    const failed = { event: "autopilot", message: "Round 1 failed: " + message };
    expect(formatRunDetail(run, [])).toContain("Message: " + message);
    try {
      configureCliLanguage(["--lang=zh-CN"]);
      const detail = formatRunDetail(run, []);
      expect(detail).toContain("消息 · " + localized);
      expect(detail).not.toContain("Private review");
      expect(formatCruiseResult(result, () => run)).toBe("已阻塞: " + localized);
      expect(formatCruiseResult(failed, () => run)).toBe("第 1 轮失败 · " + localized);
      const stop = {
        event: "autopilot",
        message: "Stopped after 1 rounds · 0 local commits (review blocked)",
      };
      expect(formatCruiseResult(stop, () => run)).toContain("返修失败");
      const otherRound = { ...stop, message: stop.message.replace("1 rounds", "2 rounds") };
      expect(formatCruiseResult(otherRound, () => run)).toContain("审查未通过");
      const error = { ...run, failureKind: "unknown" as const };
      expect(formatCruiseResult(stop, () => error)).toContain("审查未通过");
      expect(formatCruiseResult(result, () => error)).toContain(message);
      expect(formatRunDetail(error, [])).toContain("消息 · " + message);
      expect(run.message).toBe(message);
    } finally {
      configureCliLanguage(["--lang=en"]);
    }
  });

  it("preserves free text, including messages identical to system messages", () => {
    const failed = ended({
      status: "failed",
      verification: "failed",
      message: "Keep the shortcut.",
    });
    expect(detail(failed)).toContain(
      "Verification failed · this round did not produce an accepted result.",
    );
    expect(detail(failed)).toContain("Inspect the failed checks and preserved workspace");
    inChinese(() => {
      expect(detail(failed)).toContain("消息 · Keep the shortcut.");
      expect(detail(failed)).toContain("停止原因 · 验证失败");
      const error = ended({ status: "failed", failureKind: "unknown", message: "Run timed out" });
      expect(detail(error)).toContain("消息 · Run timed out");
      expect(detail(error)).toContain("停止原因 · 本轮失败");
    });
  });

  it.each(["agent", "workflow"])("keeps cruise guidance out of ordinary %s runs", (mode) => {
    const run = fakeRun({
      status: "failed",
      message: "Run timed out",
      failureKind: "timeout",
      options: optionsSchema.parse({ config: {}, mode }),
    });
    expect(detail(run)).not.toMatch(/Stop reason:|Next step:|start a new cruise/);
    expect(formatCruiseClosing(run, idle)).toBeUndefined();
    inChinese(() => expect(detail(run)).toContain("消息 · Run timed out"));
  });
});
