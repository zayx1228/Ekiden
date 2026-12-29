import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { config, plan, signedIn } from "./helpers/cruise-agents.js";

import { AgentFailure, type AgentStatus, type RunRequest } from "../src/adapters/types.js";
import {
  AUTOPILOT_CONSTRAINTS,
  autopilotCommitMessage,
  parseDuration,
  resumeAutopilot,
  runAutopilot,
  type AutopilotOptions,
} from "../src/autopilot.js";
import { prepareProtection } from "../src/protections.js";
import { cruiseBrief } from "../src/desktop/cruise-report.js";
import { certified, deliveryWindow, exportDelivery } from "../src/desktop/delivery.js";
import {
  evaluationPrompt,
  reviewBlockKind,
  selectImprovement,
  retryVerification,
  repairQueue,
} from "../src/autopilot-round.js";
import { optionsSchema } from "../src/config.js";
import { controlRun } from "../src/execution.js";
import type { Suggestion } from "../src/next-steps.js";
import * as commands from "../src/process.js";
import { program } from "../src/cli.js";
import { formatCruiseClosing, formatRunDetail } from "../src/report.js";
import { formatCruiseTerminalSummary } from "../src/cruise-terminal.js";
import { configureCliLanguage } from "../src/cli-language.js";
import { Store } from "../src/store.js";
import { workflow } from "../src/workflow.js";
import { afterChecks, afterEdit } from "../src/workflow-state.js";
import { singleSubtask } from "../src/plan.js";
import { snapshot, workspaceKey } from "../src/workspace.js";
import { checkingAgents, registered, type Unregistered } from "./helpers/agents.js";
import { add, workspace } from "./helpers/cruise-history.js";
import { reuseCruiseProbes } from "./helpers/cruise-probes.js";
import { cruiseDirectory, cruiseRepository } from "./helpers/cruise-repository.js";

vi.setConfig({ testTimeout: 40_000 });

afterEach(() => {
  vi.restoreAllMocks();
});

const repeatedHint = "上次修改后仍是相同的验证结果，换种方法，不要重复原样编辑";

function project() {
  const repo = cruiseRepository("Fixture handoff notes.", "中文 fixture");
  reuseCruiseProbes(repo.cwd);
  return { ...repo, ...session(repo.root, repo.cwd) };
}

// Timer and preflight tests need an isolated store, but no Git checkout.
function session(root = cruiseDirectory(), cwd = root) {
  const store = new Store(join(root, "state"));
  onTestFinished(() => store.close());
  const planner: Unregistered = {
    probe: async () => signedIn,
    run: async () => plan("Add the demo note. Then do more work.", ["note.txt contains a note"]),
  };
  const worker: Unregistered = {
    probe: async () => signedIn,
    run: async () => {
      writeFileSync(join(cwd, "note.txt"), "autopilot\n");
      return "Wrote note.txt";
    },
  };
  const reviewer: Unregistered = {
    probe: async () => signedIn,
    run: async () => "PASS\nRead-only review found no blocking issue.",
  };
  const run = (overrides: Partial<AutopilotOptions> = {}) =>
    runAutopilot({
      cwd,
      store,
      duration: parseDuration("5h"),
      maxRounds: 1,
      publish: () => {},
      ...overrides,
      config: overrides.config ?? config(),
      adapters:
        overrides.adapters ?? checkingAgents({ codex: reviewer, zcode: planner, opencode: worker }),
      signal: overrides.signal ?? AbortSignal.timeout(35_000),
    });
  return { cwd, store, run, planner, worker, reviewer };
}

describe("a durable multi-agent relay", () => {
  it("passes the prior reviewed revision and check quality to every new role without private replies", async () => {
    const f = project();
    const prompts: string[] = [];
    let step = 0;
    f.planner.run = async ({ prompt }) => {
      prompts.push(prompt);
      return plan(++step === 1 ? "Repair input" : "Check shortcuts");
    };
    f.worker.run = async ({ prompt }) => {
      prompts.push(prompt);
      f.write("edit-" + step, "edit");
      return "Private writer log";
    };
    f.reviewer.run = async ({ prompt }) => {
      prompts.push(prompt);
      return "PASS\nPrivate review log\n[A1] first change checked\n[A2?] Private detail about shortcuts";
    };
    await f.run({
      task: "Repair search",
      acceptance: "Fix stale input\n\nKeep shortcuts\nTest focus",
      maxRounds: 2,
    });
    const [next, prior] = f.store.recent();
    const delivery = {
      round: 1,
      commit: prior!.autopilot!.commit,
      checks: "passed",
      objective: "Repair input",
      manualChecks: [2],
      missingEvidence: [3],
    };
    expect(next!.autopilot?.priorDelivery).toEqual(delivery);
    expect(prior!.autopilot?.priorDelivery).toBeUndefined();
    expect(prompts).toHaveLength(6);
    for (const prompt of prompts.slice(3)) {
      expect(prompt).toContain(delivery.commit);
      expect(prompt).toContain("Repair input");
      expect(prompt).toContain('"passed"');
      expect(prompt).not.toContain("Private review log");
      expect(prompt).not.toContain("Private detail about shortcuts");
      expect(prompt).toMatch(/"manualChecks":\s*\[\s*2\s*\]/);
      expect(prompt).toMatch(/"missingEvidence":\s*\[\s*3\s*\]/);
    }
    expect(prompts[3]).not.toContain("Private writer log");
    expect(prompts[4]).not.toContain("Private writer log");
  });
  it("shows last-round pending criteria by original number, category and prior commit", async () => {
    const f = project();
    let plans = 0;
    f.planner.run = async () => {
      plans += 1;
      if (plans === 1) return plan("Repair stale input", ["stale input fixed"]);
      return JSON.stringify({ subtasks: [] });
    };
    f.worker.run = async () => {
      f.write("note.txt", "autopilot\n");
      return "Private writer log";
    };
    f.reviewer.run = async () =>
      "PASS\nPrivate review detail\n[A1] stale input covered by test\n[A2?] Private detail about shortcuts";
    const result = await f.run({
      task: "Repair search",
      acceptance: "Fix stale input\n\nKeep shortcuts\nTest focus",
      maxRounds: 3,
    });
    expect(result).toMatchObject({ rounds: 2, commits: 1, failures: 0, stopReason: "no work" });
    const [last, first] = f.store.recent();
    const commit = first!.autopilot!.commit!;
    expect(last!.autopilot?.priorDelivery).toEqual({
      round: 1,
      commit,
      checks: "passed",
      objective: "Repair stale input",
      manualChecks: [2],
      missingEvidence: [3],
    });
    const detail = formatRunDetail(f.store.describe(last!.id), f.store.attempts(last!.id));
    expect(detail).toContain(
      "Acceptance: still pending · execution succeeded · user acceptance not confirmed",
    );
    expect(detail).toContain("Previous delivery: " + commit + " · passed");
    expect(detail).toContain(
      "Previous open criteria (numbers follow nonempty lines of your acceptance):",
    );
    expect(detail).toContain(`[2] manual check · commit ${commit} · Keep shortcuts`);
    expect(detail).toContain(`[3] missing evidence · commit ${commit} · Test focus`);
    expect(detail).not.toContain("Previous manual checks:");
    expect(detail).not.toContain("Previous criteria without notes:");
    for (const privateText of [
      "Private review detail",
      "Private detail about shortcuts",
      "Private writer log",
    ])
      expect(detail).not.toContain(privateText);
  });
  it.each([1, 2])("links %i read-only review(s) in last-round CLI status", async (rechecks) => {
    const f = project();
    const cruiseId = "review-status-chain-" + rechecks;
    const projectKey = workspaceKey(f.cwd);
    const enqueue = (text: string, kind: "task" | "constraint") =>
      f.store.changeCruiseNote(projectKey, {
        cruiseId,
        version: f.store.inbox(cruiseId).version,
        action: "add",
        kind,
        text,
      });
    let plans = 0;
    let work = 0;
    let reviews = 0;
    f.planner.run = async () => {
      plans += 1;
      if (plans === 1) return plan("Repair stale input", ["stale input fixed"]);
      if (plans <= rechecks + 1)
        return plan("Recheck acceptance " + plans, ["note.txt contains a note"]);
      return JSON.stringify({ subtasks: [] });
    };
    f.worker.run = async () => {
      if (++work === 1) {
        f.write("note.txt", "autopilot\n");
        return "Private writer log\nWrote note.txt";
      }
      return "Checked without changing files";
    };
    f.reviewer.run = async () => {
      reviews += 1;
      if (reviews === 1)
        return (
          "PASS\nPrivate review one\n" +
          "[A1] stale input covered by test\n" +
          "[A2] shortcuts checked\n" +
          "[A3] focus checked"
        );
      const stage = reviews - 1;
      // The final planning pass has no task to perform. A new constraint
      // requests reassessment without silently abandoning a user task.
      if (stage === rechecks) enqueue("Preserve the current shortcuts", "constraint");
      else enqueue("Next check " + stage, "task");
      if (stage === 1)
        return (
          "PASS\nPrivate review two\n" +
          "[A1] stale input covered by test\n" +
          "[A2?] Private shortcut manual check"
        );
      return (
        "PASS\nPrivate review three\n" +
        "[A1] stale input covered by test\n" +
        "[A2] shortcuts observed again"
      );
    };
    const result = await f.run({
      cruiseId,
      task: "Repair search",
      acceptance: "Fix stale input\n\nKeep shortcuts\nTest focus",
      maxRounds: 5,
    });
    const totalRounds = rechecks + 2;
    expect(result).toMatchObject({
      rounds: totalRounds,
      commits: 1,
      failures: 0,
      stopReason: "no work",
    });
    const runs = Array.from(
      f.store.cruiseRuns(undefined, undefined, undefined, { cruiseId, chronological: true }),
    );
    expect(runs).toHaveLength(totalRounds);
    const commitRound = runs[0]!;
    const last = runs.at(-1)!;
    const commit = commitRound.autopilot!.commit!;
    expect(commitRound.autopilot!.round).toBe(1);
    for (const [index, round] of runs.slice(1, -1).entries()) {
      expect(round.autopilot).toMatchObject({ round: index + 2, noWork: true });
      expect(round.autopilot!.commit).toBeUndefined();
    }
    expect(last.autopilot).toMatchObject({ round: totalRounds, noWork: true });
    expect(last.autopilot!.priorDelivery).toBeUndefined();
    expect(f.store.attempts(last.id).map((attempt) => attempt.phase)).toEqual(["plan"]);
    expect(f.git("rev-list", "--count", "HEAD")).toBe("2");

    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await program.parseAsync([
        "node",
        "cli.js",
        "--state-dir",
        join(f.root, "state"),
        "status",
        last.id,
      ]);
      const detail = String(log.mock.calls.at(-1)?.[0]);
      expect(detail).toContain(
        "Acceptance: still pending · execution succeeded · user acceptance not confirmed",
      );
      expect(detail).toContain(`Linked delivery (round 1): ${commit} · passed`);
      expect(detail).toContain(`[3] missing evidence · commit ${commit} · Test focus`);
      if (rechecks === 1) {
        expect(detail).toContain(`[2] manual check · commit ${commit} · Keep shortcuts`);
      } else {
        expect(detail).not.toContain("[2]");
        expect(detail).not.toContain("Keep shortcuts");
      }
      for (const privateText of [
        "Private review one",
        "Private review two",
        "Private review three",
        "Private shortcut manual check",
        "Private writer log",
        "Next check 1",
        "Next check 2",
      ])
        expect(detail).not.toContain(privateText);

      await program.parseAsync([
        "node",
        "cli.js",
        "--state-dir",
        join(f.root, "state"),
        "status",
        last.id,
        "--json",
      ]);
      const raw = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as {
        run: { autopilot?: { priorDelivery?: unknown } };
      };
      expect(raw.run.autopilot?.priorDelivery).toBeUndefined();
    } finally {
      log.mockRestore();
    }
  });

  it("recovers verified empty acceptance notes in CLI status after two commits and an empty plan", async () => {
    const f = project();
    const cruiseId = "notes-after-two-commits";
    let plans = 0;
    f.planner.run = async () => {
      plans += 1;
      if (plans === 1) return plan("First improvement", ["first.txt exists"]);
      if (plans === 2) return plan("Second improvement", ["second.txt exists"]);
      return JSON.stringify({ subtasks: [] });
    };
    let edits = 0;
    f.worker.run = async () => {
      edits += 1;
      f.write(edits === 1 ? "first.txt" : "second.txt", "delivered\n");
      return "Private writer log " + edits;
    };
    let reviews = 0;
    f.reviewer.run = async () => {
      reviews += 1;
      return (
        "PASS\nPrivate review " +
        reviews +
        "\n[A1] First condition checked in first.txt" +
        "\n[A2] Second condition checked in second.txt" +
        "\n[A3] Third condition checked in tracked files"
      );
    };
    const result = await f.run({
      cruiseId,
      task: "Repair search",
      acceptance: "First condition\nSecond condition\nThird condition",
      maxRounds: 5,
    });
    expect(result).toMatchObject({ rounds: 3, commits: 2, failures: 0, stopReason: "no work" });
    const runs = Array.from(
      f.store.cruiseRuns(undefined, undefined, undefined, { cruiseId, chronological: true }),
    );
    expect(runs).toHaveLength(3);
    const commit = runs[1]!.autopilot!.commit!;
    const last = runs[2]!;
    const before = f.store.describe(last.id);
    expect(before.autopilot).toMatchObject({
      round: 3,
      noWork: true,
      priorDelivery: { round: 2, commit, checks: "passed" },
    });
    expect(before.autopilot!.priorDelivery).not.toHaveProperty("manualChecks");
    expect(before.autopilot!.priorDelivery).not.toHaveProperty("missingEvidence");
    const storedPrior = structuredClone(before.autopilot!.priorDelivery);
    const storedRun = JSON.stringify(before);

    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await program.parseAsync([
        "node",
        "cli.js",
        "--state-dir",
        join(f.root, "state"),
        "status",
        last.id,
      ]);
      const detail = String(log.mock.calls.at(-1)?.[0]);
      expect(detail).toContain(
        "Acceptance: no open criteria in the latest linked review · execution succeeded",
      );
      expect(detail).toContain(`Previous delivery: ${commit} · passed`);
      expect(detail).not.toContain("did not carry linked acceptance notes");
      expect(detail).not.toContain("Acceptance: unknown");
      expect(detail).not.toContain("user acceptance not confirmed");
      expect(detail).not.toContain("Private review");
      expect(detail).not.toContain("Private writer log");
      expect(detail).not.toContain("First condition");

      await program.parseAsync([
        "node",
        "cli.js",
        "--state-dir",
        join(f.root, "state"),
        "status",
        last.id,
        "--json",
      ]);
      const raw = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as {
        run: { autopilot?: { priorDelivery?: unknown } };
      };
      expect(raw.run.autopilot?.priorDelivery).toEqual(storedPrior);
    } finally {
      log.mockRestore();
    }
    expect(JSON.stringify(f.store.describe(last.id))).toBe(storedRun);
  });
  it("keeps acceptance unknown without a shared task while preserving the linked commit", async () => {
    const f = project();
    let plans = 0;
    f.planner.run = async () => {
      plans += 1;
      if (plans === 1) return plan("Repair stale input", ["stale input fixed"]);
      return JSON.stringify({ subtasks: [] });
    };
    f.worker.run = async () => {
      f.write("note.txt", "autopilot\n");
      return "Private writer log";
    };
    f.reviewer.run = async () =>
      "PASS\nPrivate review detail\n[A1] stale input covered by test\n[A2?] Private detail about shortcuts";
    const result = await f.run({
      acceptance: "Fix stale input\n\nKeep shortcuts\nTest focus",
      maxRounds: 3,
    });
    expect(result).toMatchObject({ rounds: 2, commits: 1, failures: 0, stopReason: "no work" });
    const [last, first] = f.store.recent();
    const commit = first!.autopilot!.commit!;
    expect(last!.autopilot?.priorDelivery).toEqual({
      round: 1,
      commit,
      checks: "passed",
    });
    const detail = formatRunDetail(f.store.describe(last!.id), f.store.attempts(last!.id));
    expect(detail).toContain(
      "Acceptance: unknown · execution succeeded · previous criteria could not be linked reliably",
    );
    expect(detail).toContain("Previous delivery: " + commit + " · passed");
    expect(detail).toContain(
      "Previous delivery did not carry linked acceptance notes; open criteria are unknown.",
    );
    expect(detail).not.toContain("Keep shortcuts");
    expect(detail).not.toContain("Test focus");
    expect(detail).not.toContain("manual check · commit");
    expect(detail).not.toContain("missing evidence · commit");
    for (const privateText of [
      "Private review detail",
      "Private detail about shortcuts",
      "Private writer log",
    ])
      expect(detail).not.toContain(privateText);
  });
  it("works from committed HEAD in a separate checkout, preserving all local edits and the source branch", async () => {
    const f = project();
    const head = f.git("rev-parse", "HEAD");
    f.write("local.txt", "staged changes");
    f.git("add", "local.txt");
    f.write("local.txt", "unstaged changes");
    f.write("private.txt", "draft");
    const status = f.git("status", "--porcelain");
    const sourceBranch = f.git("symbolic-ref", "HEAD");
    const paths: string[] = [];
    f.worker.run = async ({ cwd }) => {
      paths.push(cwd);
      writeFileSync(join(cwd, "note.txt"), "delivered");
      return "Edited";
    };
    const result = await f.run({
      worktree: true,
      task: "Add note",
      requireChecks: true,
      config: config({
        testCommands: [
          [
            process.execPath,
            "-e",
            "const fs=require('node:fs');if(fs.existsSync('local.txt')||fs.existsSync('private.txt')||!fs.existsSync('note.txt'))process.exit(1)",
          ],
        ],
      }),
    });
    expect(result).toMatchObject({ commits: 1, failures: 0 });
    const [round] = f.store.recent();
    expect(round?.initial.worktree).toMatchObject({
      project: workspaceKey(f.cwd),
      base: head,
      branch: expect.stringMatching(/^ekiden\/cruise-/),
    });
    expect(round?.cwd).not.toBe(f.cwd);
    expect(paths).toEqual([round!.cwd]);
    expect(certified(round!)).toMatchObject({ checks: "passed" });
    expect(f.git("show", round!.autopilot!.commit! + ":note.txt")).toBe("delivered");
    expect(f.git("status", "--porcelain")).toBe(status);
    expect(f.git("rev-parse", "HEAD")).toBe(head);
    expect(f.git("symbolic-ref", "HEAD")).toBe(sourceBranch);
    expect(readFileSync(f.path("local.txt"), "utf8")).toBe("unstaged changes");
    expect(f.git("show", ":local.txt")).toBe("staged changes");
    expect(readFileSync(f.path("private.txt"), "utf8")).toBe("draft");
  });

  it("refuses a stale source before creating a cruise worktree or dispatching a planner", async () => {
    const f = project();
    const before = f.git("worktree", "list", "--porcelain");
    const planner = vi.spyOn(f.planner, "run");
    await expect(
      f.run({
        worktree: true,
        expected: { root: f.cwd, branch: f.git("symbolic-ref", "HEAD"), head: "0".repeat(40) },
      }),
    ).rejects.toThrow(/工作区/);
    expect(f.git("worktree", "list", "--porcelain")).toBe(before);
    expect(planner).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "keeps the actual edit for a reviewer decision without guessing or replaying it (recovery %s)",
    async (madRun) => {
      const f = project();
      const question = "Should clearing search keep filters from the previous query?";
      const before = f.git("rev-parse", "HEAD");
      const prompts: string[] = [];
      f.reviewer.run = async ({ prompt }) => {
        prompts.push(prompt);
        return "BLOCK\r\nNEEDS_INPUT\r\n" + question;
      };
      const result = await f.run({ task: "Reset search", madRun, maxRounds: 4 });
      expect(result).toMatchObject({ rounds: 1, commits: 0, stopReason: "needs input" });
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain("NEEDS_INPUT");
      expect(f.git("rev-parse", "HEAD")).toBe(before);
      expect(f.git("status", "--short")).toContain("note.txt");
      const [run] = f.store.recent();
      expect(run).toMatchObject({
        phase: "done",
        status: "blocked",
        message: question,
        autopilot: { needsInput: true },
      });
      expect(f.store.attempts(run!.id).some((a) => a.phase === "repair")).toBe(false);
    },
  );

  it("applies decisions in place without handing off a question, repeating an edit or losing the round limit", async () => {
    const f = project();
    const task = "Fix search";
    const acceptance = "Preserve keyboard navigation";
    const goal = "Keep the filters";
    const detail = "Clear only the query text";
    const first = "Which filters should remain?";
    const second = "What should the escape key clear?";
    const prompts: string[] = [];
    let plans = 0,
      edits = 0,
      reviews = 0;
    f.planner.run = async ({ prompt }) => {
      prompts.push(prompt);
      plans++;
      if (plans === 1) return JSON.stringify({ subtasks: [], needsInput: first });
      if (plans === 2) return plan("Improve search");
      return '{"subtasks":[]}';
    };
    f.worker.run = async ({ prompt }) => {
      prompts.push(prompt);
      f.write("note.txt", "search");
      edits++;
      return "Implemented";
    };
    f.reviewer.run = async ({ prompt }) => {
      prompts.push(prompt);
      if (++reviews === 1) return "BLOCK\nNEEDS_INPUT\n" + second;
      return "PASS\nChecked the chosen behavior.";
    };
    const adapters = checkingAgents({ codex: f.reviewer, zcode: f.planner, opencode: f.worker });
    const start = await f.run({ task, acceptance, adapters, madRun: true, maxRounds: 2 });
    expect(start.stopReason).toBe("needs input");
    const run = f.store.recent()[0]!;
    const resume = (index: number, text: string, automatic = false) =>
      resumeAutopilot({
        run,
        store: f.store,
        adapters,
        signal: AbortSignal.timeout(25_000),
        publish: () => {},
        automatic,
        answer: { index, text },
      });
    expect((await resume(0, goal, true)).stopReason).toBe("decision changed");
    expect((await resume(0, goal)).stopReason).toBe("needs input");
    expect(f.store.get(run.id).message).toBe(second);
    expect((await resume(0, goal)).stopReason).toBe("decision changed");
    expect(edits).toBe(1);
    f.write("user.txt", "new local change");
    expect((await resume(1, detail)).stopReason).toBe("round not resumable");
    expect(f.store.get(run.id).autopilot?.decisions).toEqual([goal]);
    rmSync(join(f.cwd, "user.txt"));
    expect(await resume(1, detail)).toMatchObject({ commits: 1, rounds: 2 });
    expect(f.store.get(run.id).autopilot?.decisions).toEqual([goal, detail]);
    expect(f.store.recent()[0]?.autopilot).toMatchObject({
      id: run.autopilot?.id,
      deadline: run.autopilot?.deadline,
      maxRounds: 2,
      decisions: [goal, detail],
    });
    expect([plans, edits, reviews]).toEqual([3, 1, 2]);
    for (const prompt of prompts.slice(1)) {
      expect(prompt).toContain(task);
      expect(prompt).toContain(acceptance);
      expect(prompt).toContain(goal);
      expect(prompt).not.toContain(first);
      expect(prompt).not.toContain(second);
    }
    for (const prompt of prompts.slice(-2)) expect(prompt).toContain(detail);
    expect((await resume(1, detail)).stopReason).toBe("decision changed");
  });

  it("asks once when a missing decision blocks the goal, even with automated recovery enabled", async () => {
    const f = project();
    const message = "Which data format should be preserved?";
    f.planner.run = async () => JSON.stringify({ subtasks: [], needsInput: message });
    f.worker.run = async () => {
      throw Error("No writer should run");
    };
    const result = await f.run({ task: "Migrate search", madRun: true, maxRounds: 5 });
    expect(result).toMatchObject({ rounds: 1, commits: 0, stopReason: "needs input" });
    const [run] = f.store.recent();
    expect(run).toMatchObject({
      status: "blocked",
      phase: "done",
      message,
      autopilot: { needsInput: true },
    });
    expect(f.store.attempts(run!.id).map((a) => a.phase)).toEqual(["plan"]);
  });
});

describe("per-cruise checks", () => {
  it("keeps approved checks mandatory through a repair, a review and the next round without a directive", async () => {
    const f = project();
    const reviews: string[] = [];
    const writers: string[] = [];
    const checks = [
      [process.execPath, "-e", "process.exit(require('node:fs').existsSync('fixed') ? 0 : 2)"],
    ];
    const task = "Keep the keyboard shortcuts. Fix search.";
    const acceptance = "Esc clears the input.\nLate results stay hidden.";
    let plans = 0;
    f.planner.run = async () => plan(++plans === 1 ? "First" : "Second");
    f.worker.run = async ({ prompt }) => {
      writers.push(prompt);
      f.write(writers.length === 1 ? "first" : writers.length === 2 ? "fixed" : "second", "edit");
      return "Implemented the step.";
    };
    f.reviewer.run = async ({ prompt }) => {
      reviews.push(prompt);
      return "PASS\nChecked.";
    };
    const result = await f.run({
      task,
      acceptance,
      requireChecks: true,
      maxRounds: 2,
      config: config({ testCommands: checks }),
      adapters: registered({ codex: f.reviewer, opencode: f.worker, zcode: f.planner }),
    });
    expect(result).toMatchObject({ commits: 2, failures: 0 });
    expect(writers).toHaveLength(3);
    expect(writers[1]).toContain("exited 2");
    expect(writers.every((text) => !text.includes("optional testCommands"))).toBe(true);
    expect(reviews).toHaveLength(2);
    for (const text of [...writers, ...reviews]) {
      expect(text).toContain(task);
      expect(text).toContain(JSON.stringify(acceptance));
    }
    for (const text of reviews) expect(text).toContain("exited 0");
    for (const run of f.store.recent()) {
      expect(run.options.requireChecks).toBe(true);
      expect(run.verification).toBe("passed");
      expect(run.verifiedFingerprint).toBe(run.autopilot?.reviewedFingerprint);
    }
  });
  it("refuses a required check without a suite before dispatch", async () => {
    const f = project();
    await expect(
      f.run({ requireChecks: true, config: config({ testCommands: [] }) }),
    ).rejects.toThrow(/testCommands/);
    expect(f.store.recent()).toEqual([]);
  });
});

// The integration tests cover real commits and the following planning turn.
// Vary history through the same plan parser and SQLite queries without running
// a worker, verifier, reviewer and commit for each item of test data.
function planningHistory(
  f: ReturnType<typeof session>,
  answers: string[],
  initial = workspace(f.cwd),
) {
  const id = "history";
  for (const [index, answer] of answers.entries()) {
    const completed = f.store.completedObjectives(id);
    const commit = String(index + 1).padStart(40, "0");
    add(f.store, f.cwd, id, index + 1, { commit }, "succeeded", true, initial, (run) => {
      expect(selectImprovement(run, answer, completed)).toBe(true);
      run.verification = "passed";
      run.phase = "done";
      run.subtasks![0]!.status = "succeeded";
    });
  }
  const completed = f.store.completedObjectives(id);
  expect(completed).toHaveLength(answers.length);
  const run = add(f.store, f.cwd, id, answers.length + 1, {}, "running", false, initial);
  return { run, completed };
}

async function planningEvidence(answers: string[]) {
  const f = project();
  const signal = AbortSignal.timeout(15_000);
  const { run, completed } = planningHistory(f, answers, await snapshot(f.cwd, signal));
  const prompt = await evaluationPrompt(run, signal, completed);
  const header =
    "Already reviewed and committed in this cruise; do not repeat them under a new id or whitespace change (a different objective or genuinely different acceptance criteria is allowed): ";
  const line = prompt.split("\n").find((entry) => entry.startsWith(header));
  expect(line).toBeDefined();
  const evidence = line!.slice(header.length);
  expect(Buffer.byteLength(evidence)).toBeLessThanOrEqual(2048);
  const parsed = JSON.parse(evidence) as { objective: string; acceptanceCriteria: string[] }[];
  return { prompt, evidence, parsed };
}

it("advances queued priorities after reviewed read-only work and suppresses its replay", async () => {
  const f = project();
  const cruiseId = "read-only-inbox";
  const root = workspaceKey(f.cwd);
  const first = "Audit first fixture";
  const second = "Inspect second fixture";
  const enqueue = (text: string, kind: "constraint" | "task" = "task") =>
    f.store.changeCruiseNote(root, {
      cruiseId,
      version: f.store.inbox(cruiseId).version,
      action: "add",
      kind,
      text,
    });
  const attempts: string[] = [];
  let round = 0;
  f.planner.run = async ({ prompt }) => {
    if (++round === 1) {
      enqueue("Read only", "constraint");
      enqueue("Priority A");
      enqueue("Priority B");
      return '{"subtasks":[]}';
    }
    expect(prompt).toContain("Read only");
    if (round === 2) {
      expect(prompt).toContain("Priority A");
      expect(prompt).not.toContain("Priority B");
      return plan(first);
    }
    expect(prompt).not.toContain("Priority A");
    expect(prompt).toContain("Priority B");
    expect(prompt).toContain("including read-only checks");
    expect(prompt).toContain(first);
    return JSON.stringify({
      subtasks: [
        { id: "repeat", objective: first },
        { id: "next", objective: second },
      ],
    });
  };
  f.worker.run = async ({ prompt }) => {
    attempts.push(prompt.includes(second) ? second : first);
    return "Checked the fixture without changes";
  };
  expect(await f.run({ cruiseId, maxRounds: 5 })).toMatchObject({
    rounds: 3,
    commits: 0,
    stopReason: "no work",
  });
  expect(attempts).toEqual([first, second]);
  const current = f.store.latestCruiseRun(cruiseId)!;
  const notes = f.store.inbox(cruiseId).items;
  expect(notes.map((i) => i.round)).toEqual([2, 2, 3]);
  expect(current.autopilot?.taskNoteId).toBe(notes[2]!.id);
  expect(
    f.store.completedObjectives(cruiseId, current.initial.fingerprint).map((o) => o.objective),
  ).toEqual([first, second]);
  expect(f.store.completedObjectives(cruiseId, "different")).toEqual([]);
  expect(f.store.completedObjectives(cruiseId)).toEqual([]);
});

it("takes a prioritized note only in the next round, even if the current planner returns no work", async () => {
  const f = project();
  const cruiseId = "inbox-test";
  const seen: string[] = [];
  const note = "Use the Mac-compatible scanner.";
  const off = "Skip the theme picker.";
  const projectKey = workspaceKey(f.cwd);
  f.planner.run = async ({ prompt }) => {
    seen.push(prompt);
    if (seen.length === 1) {
      f.store.changeCruiseNote(projectKey, {
        cruiseId,
        version: 0,
        action: "add",
        kind: "constraint",
        text: note,
      });
      f.store.changeCruiseNote(projectKey, {
        cruiseId,
        version: 1,
        action: "add",
        kind: "skip",
        text: off,
      });
      return JSON.stringify({ subtasks: [] });
    }
    return plan("Add note.txt", ["note.txt exists"]);
  };
  f.worker.run = async ({ prompt }) => {
    seen.push(prompt);
    f.write("note.txt", "hello");
    return "Done";
  };
  f.reviewer.run = async ({ prompt }) => {
    seen.push(prompt);
    return "PASS\nReviewed the file";
  };
  const result = await f.run({ cruiseId, maxRounds: 2 });
  expect(result.rounds).toBe(2);
  expect(result.commits).toBe(1);
  expect(seen).toHaveLength(4);
  expect(seen[0]).not.toContain(note);
  for (const prompt of seen.slice(1)) {
    expect(prompt).toContain(note);
    expect(prompt).toContain(off);
  }
  expect(f.store.inbox(cruiseId).items.map((i) => i.round)).toEqual([2, 2]);
});

it("reassesses a committed suggestion pinned during a no-work plan exactly once", async () => {
  const f = project();
  const cruiseId = "pin-during-no-work";
  const projectKey = workspaceKey(f.cwd);
  const prompts: string[] = [];
  let plans = 0;
  let work = 0;
  let reviews = 0;
  let suggestionId = "";
  let initialCandidates: Suggestion[] = [];
  f.planner.run = async ({ prompt }) => {
    prompts.push(prompt);
    plans++;
    if (plans === 1) return plan("Write the note");
    if (plans === 2) {
      const inbox = f.store.inbox(cruiseId);
      initialCandidates = (inbox.suggestions ?? []).map((item) => ({ ...item }));
      suggestionId = initialCandidates[0]!.id;
      expect(prompt).toContain(suggestionId);
      expect(prompt).not.toContain('"pinned":true');
      f.store.changeCruiseNote(projectKey, {
        cruiseId,
        version: inbox.version,
        action: "prioritize",
        id: suggestionId,
      });
      return JSON.stringify({ subtasks: [] });
    }
    expect(plans).toBe(3);
    expect(prompt).toContain(suggestionId);
    expect(prompt).toContain('"pinned":true');
    return JSON.stringify({ subtasks: [] });
  };
  f.worker.run = async () => {
    work++;
    f.write("note.txt", "body\n");
    return (
      "Wrote the note" +
      "\nEKIDEN_NEXT " +
      JSON.stringify({
        objective: "Add a footer",
        evidence: "note.txt has no footer",
        files: ["note.txt"],
        acceptanceCriteria: ["Footer exists"],
      })
    );
  };
  f.reviewer.run = async () => {
    reviews++;
    return "PASS\nReviewed note";
  };
  expect(await f.run({ cruiseId, maxRounds: 5 })).toEqual({
    rounds: 3,
    commits: 1,
    failures: 0,
    stopReason: "no work",
  });
  expect(prompts).toHaveLength(3);
  expect(work).toBe(1);
  expect(reviews).toBe(1);
  const runs = f.store.recent();
  expect(runs).toHaveLength(3);
  const second = runs.find((item) => item.autopilot?.round === 2)!;
  const third = runs.find((item) => item.autopilot?.round === 3)!;
  const pinnedCandidate = { ...initialCandidates[0], held: false, pinned: true };
  expect(initialCandidates).toHaveLength(1);
  expect(initialCandidates[0]?.pinned).toBeUndefined();
  expect(second.autopilot?.candidates).toEqual(initialCandidates);
  expect(second.autopilot?.candidates?.[0]?.pinned).toBeUndefined();
  expect(second.autopilot?.noWork).toBe(true);
  expect(third.autopilot?.candidates).toEqual([pinnedCandidate]);
  expect(third.autopilot?.noWork).toBe(true);
  expect(f.store.inbox(cruiseId).suggestions).toEqual([pinnedCandidate]);
  expect(f.git("rev-list", "--count", "HEAD")).toBe("2");
});

it("never promotes a blocked review or a superseded execution into the next plan", async () => {
  const f = project();
  const cruiseId = "repair-supersedes";
  const footer =
    '\nEKIDEN_NEXT {"objective":"Extra work","evidence":"Example","acceptanceCriteria":["Visible"]}';
  let plans = 0;
  f.planner.run = async ({ prompt }) => {
    expect(prompt).not.toContain("Extra work");
    return ++plans === 1 ? plan("Write note.txt") : '{"subtasks":[]}';
  };
  let edits = 0;
  f.worker.run = async () => {
    f.write("note.txt", ++edits === 1 ? "partial" : "complete");
    return edits === 1 ? "Wrote note" + footer : "Corrected the note";
  };
  f.reviewer.run = async () => (edits === 1 ? "BLOCK\nComplete the note" + footer : "PASS");
  const result = await f.run({ cruiseId, maxRounds: 3, madRun: true });
  expect(result).toMatchObject({ rounds: 2, commits: 1, stopReason: "no work" });
  expect(edits).toBe(2);
  expect(f.store.inbox(cruiseId).suggestions).toBeUndefined();
});

describe("agent-directed cruise verification", () => {
  it.each(["slides", "package", "configured"])(
    "can review and commit %s work without launching an unsolicited command",
    async (kind) => {
      const f = project();
      if (kind === "package") {
        f.write("package.json", JSON.stringify({ scripts: { test: "exit 123" } }));
        f.write("pnpm-lock.yaml", "");
        f.git("add", ".");
        f.git("commit", "-m", "Example package");
      }
      const settings = config();
      if (kind === "configured")
        settings.testCommands = [[process.execPath, "-e", "process.exit(19)"]];
      else delete settings.testCommands;
      f.planner.run = async () => plan("Outline slides");
      f.worker.run = async ({ prompt }) => {
        expect(prompt).toContain("Decide whether verification is useful");
        f.write("slides.md", "# Results\n");
        return "Checked the slide title. No automated checks needed.\nRUN_CHECKS is not required.";
      };
      f.reviewer.run = async ({ prompt }) => {
        expect(prompt).toContain("Checked the slide title");
        expect(prompt).not.toContain("exited 0");
        return "PASS\nSlide matches the requested outline.";
      };
      const result = await f.run({
        config: settings,
        adapters: registered({ zcode: f.planner, opencode: f.worker, codex: f.reviewer }),
        maxRounds: 2,
      });
      expect(result).toMatchObject({ rounds: 2, commits: 1, stopReason: "no work" });
      const [, run] = f.store.recent();
      expect(run?.verification).toBe("agent");
      expect(run?.tests).toBeUndefined();
      expect(run?.verifiedFingerprint).toBeUndefined();
      expect(run?.autopilot?.reviewedFingerprint).toBe(run?.checkpoint.fingerprint);
      expect(f.store.attempts(run!.id).map((a) => a.phase)).toEqual([
        "plan",
        "implement",
        "review",
        "commit",
      ]);
      expect(f.git("show", "HEAD:slides.md")).toBe("# Results");
    },
  );

  it("does not commit an agent-directed change rejected at review", async () => {
    const f = project();
    f.reviewer.run = async () => "BLOCK\nMissing slide";
    const result = await f.run({
      config: config({ testCommands: [] }),
      adapters: registered({ zcode: f.planner, opencode: f.worker, codex: f.reviewer }),
    });
    expect(result.commits).toBe(0);
    expect(f.store.recent()[0]).toMatchObject({ status: "blocked", verification: "agent" });
  });

  it("rechecks an opted-in project suite after a repair even without a second request", async () => {
    const f = project();
    let edits = 0;
    f.worker.run = async () => {
      f.write("note.txt", ++edits === 1 ? "broken" : "fixed");
      return edits === 1 ? "RUN_CHECKS\r\nWrote note.txt" : "Corrected the note";
    };
    const result = await f.run({
      config: config({
        testCommands: [
          [
            process.execPath,
            "-e",
            "process.exit(require('node:fs').readFileSync('note.txt','utf8') === 'fixed' ? 0 : 1)",
          ],
        ],
      }),
      adapters: registered({ zcode: f.planner, opencode: f.worker, codex: f.reviewer }),
    });
    expect(result.commits).toBe(1);
    const round = f.store.recent()[0]!;
    expect(round.verification).toBe("passed");
    expect(f.store.attempts(round.id).map(({ phase }) => phase)).toEqual([
      "plan",
      "implement",
      "test",
      "repair",
      "retest",
      "review",
      "commit",
    ]);
  });

  it("routes a failed agent check through repair before review", async () => {
    const f = project();
    let edits = 0;
    f.worker.run = async ({ prompt }) => {
      f.write("slides.md", "Draft " + ++edits);
      if (edits === 1) return "CHECK_FAILED\nMissing chart title";
      expect(prompt).toContain("Missing chart title");
      return "Title added and checked";
    };
    expect(
      (
        await f.run({
          config: config({ testCommands: [] }),
          adapters: registered({ zcode: f.planner, opencode: f.worker, codex: f.reviewer }),
        })
      ).commits,
    ).toBe(1);
    expect(f.store.attempts(f.store.recent()[0]!.id).map((a) => a.phase)).toEqual([
      "plan",
      "implement",
      "repair",
      "review",
      "commit",
    ]);
  });
});

describe("autopilot inputs", () => {
  it("accepts whole hours, minutes and seconds in any case", () => {
    expect(parseDuration("5h")).toBe(5 * 3_600_000);
    expect(parseDuration("24H")).toBe(86_400_000);
    expect(parseDuration("90M")).toBe(90 * 60_000);
    expect(parseDuration("3600s")).toBe(3_600_000);
    expect(parseDuration("60s")).toBe(60_000);
  });

  it("rejects durations under a minute, invalid formats and overflow", () => {
    for (const value of ["59s", "0h", "0m"])
      expect(() => parseDuration(value)).toThrow(/at least 1 minute/);
    for (const value of [
      "",
      "5",
      "5d",
      "1.5h",
      "-5h",
      "5 h",
      "abc",
      "9007199254740991h",
      "9".repeat(350) + "s",
    ])
      expect(() => parseDuration(value)).toThrow(/Invalid duration/);
  });

  it("uses one bounded Unicode sentence as a local commit subject", () => {
    expect(autopilotCommitMessage(" 修正测试。继续挑选。")).toBe("autopilot: 修正测试。");
    expect(autopilotCommitMessage("Fix cli.ts. Next step.")).toBe("autopilot: Fix cli.ts.");
    expect(autopilotCommitMessage("🥕".repeat(100))).toBe("autopilot: " + "🥕".repeat(61));
  });
});

describe("review block classification", () => {
  it("separates code defects, missing verification records and human-only blocks", () => {
    expect(reviewBlockKind("BLOCK\nPlease correct note.txt")).toBe("code-defect");
    expect(reviewBlockKind("BLOCK\nVERIFY_ONLY\nMissing test evidence")).toBe(
      "missing-verification",
    );
    expect(reviewBlockKind("BLOCK\nOne required verification step is not recorded.")).toBe(
      "missing-verification",
    );
    expect(
      reviewBlockKind(
        "BLOCK\nNo functional blocker.\nMissing regression test coverage and test results.",
      ),
    ).toBe("code-defect");
    expect(reviewBlockKind("BLOCK")).toBe("human");
    expect(reviewBlockKind("BLOCK\nNEEDS_INPUT\nMissing test results. Which format?")).toBe(
      "human",
    );
    expect(reviewBlockKind("BLOCK\nNEEDS_INPUT")).toBe("human");
    expect(reviewBlockKind("BLOCK\nVERIFY_ONLY")).toBe("human");
    expect(reviewBlockKind("BLOCK\nCANNOT_INSPECT")).toBe("human");
    expect(reviewBlockKind("BLOCK\r\nCANNOT_INSPECT\r\n无法核实源码")).toBe(
      "inspection-unavailable",
    );
    expect(reviewBlockKind("BLOCK\nThe heading says CANNOT_INSPECT")).toBe("code-defect");
    expect(reviewBlockKind("BLOCK\nMissing API output")).toBe("code-defect");
    expect(reviewBlockKind("BLOCK\nMissing build artifact")).toBe("code-defect");
    expect(reviewBlockKind("BLOCK\n尚缺正式构建通过的证据。")).toBe("missing-verification");
    expect(reviewBlockKind("BLOCK\nMissing build evidence")).toBe("missing-verification");
    expect(reviewBlockKind("BLOCK\n缺少验证记录")).toBe("missing-verification");
    expect(reviewBlockKind("BLOCK\nVERIFY_ONLY\n缺少测试覆盖和验证结果")).toBe("code-defect");
    expect(reviewBlockKind("PASS\nLooks good.")).toBe("human");
    expect(reviewBlockKind("PASS is not warranted yet.")).toBe("human");
    expect(reviewBlockKind(undefined)).toBe("human");
  });
});

describe("runAutopilot", () => {
  it("credits only quota wait inside the cruise window toward the independent timeout", async () => {
    const f = session();
    const run = f.store.create(
      f.cwd,
      workspace(workspaceKey(f.cwd)),
      "Pause for quota",
      optionsSchema.parse({ config: config({ timeoutSeconds: 10 }), madRun: true }),
    );
    vi.useFakeTimers();
    const control = controlRun(run, f.store, () => {}, new AbortController().signal);
    try {
      const waiting = control.waitForQuota(20, Date.now() + 5);
      await vi.advanceTimersByTimeAsync(20);
      await waiting;
      await vi.advanceTimersByTimeAsync(9_980);
      expect(control.signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(6);
      expect(control.deadline.aborted).toBe(true);
    } finally {
      control.close();
      vi.useRealTimers();
      f.store.release(run);
    }
  });

  it("does not start planning after the window closed while every probe was limited", async () => {
    const f = project();
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const probe = vi.spyOn(f.planner, "probe").mockImplementationOnce(async () => {
      clock.mockReturnValue(now + parseDuration("5h") - 10);
      return { ...signedIn, quota: { status: "exhausted", windows: [] } };
    });
    const planTurn = vi.spyOn(f.planner, "run");
    const result = await f.run({
      madRun: true,
      publish({ event }) {
        if (event === "quota-wait") clock.mockReturnValue(now + parseDuration("5h"));
      },
    });
    expect(result.commits).toBe(0);
    expect(probe).toHaveBeenCalledTimes(1);
    expect(planTurn).not.toHaveBeenCalled();
  });

  it.each(["pass", "second block", "no edit", "failed test"] as const)(
    "allows only one mad-run correction and requires fresh evidence (%s)",
    async (scenario) => {
      const f = project();
      const calls: string[] = [];
      const initial = f.worker.run;
      let repairs = 0;
      f.worker.run = async (...args) => {
        if (!calls.length) {
          calls.push("implement");
          return initial(...args);
        }
        expect(args[0].prompt).toContain("Please correct note.txt");
        calls.push("repair");
        repairs += 1;
        if (scenario !== "no edit")
          f.write("note.txt", scenario === "failed test" ? "invalid " + repairs : "corrected");
        return "Inspected findings";
      };
      f.reviewer.run = async ({ prompt }) => {
        expect(prompt).toContain("exited 0");
        calls.push("review");
        return calls.length === 4 && scenario === "pass"
          ? "PASS"
          : "BLOCK\nPlease correct note.txt";
      };
      const result = await f.run({
        madRun: true,
        config: config({
          testCommands: [
            [
              process.execPath,
              "-e",
              'if(require("fs").readFileSync("note.txt","utf8").startsWith("invalid"))process.exit(1)',
            ],
          ],
        }),
      });
      expect(result.commits).toBe(scenario === "pass" ? 1 : 0);
      const second = scenario === "pass" || scenario === "second block";
      // A correction that fails verification gets exactly one bounded extra repair.
      const verificationRepair = scenario === "failed test";
      expect(calls).toEqual([
        "implement",
        "review",
        "repair",
        ...(second ? ["review"] : []),
        ...(verificationRepair ? ["repair"] : []),
      ]);
      const [stored] = f.store.recent();
      expect(stored?.autopilot?.correction?.feedback).toContain("BLOCK");
      if (verificationRepair) {
        expect(stored).toMatchObject({ status: "failed" });
        expect(stored?.autopilot?.correction?.failedFingerprint).toMatch(/^[a-f0-9]{64}$/);
      }
      expect(f.store.attempts(stored!.id).map((a) => a.phase)).toEqual([
        "plan",
        "implement",
        "test",
        "review",
        "repair",
        ...(scenario === "no edit" ? [] : ["retest"]),
        ...(second ? ["review"] : []),
        ...(scenario === "pass" ? ["commit"] : []),
        ...(verificationRepair ? ["repair", "retest"] : []),
      ]);
      expect(f.git("diff", "--cached", "--name-only")).toBe("");
    },
  );

  it.each(["explicit", "legacy"])(
    "recovers a missing verification record (%s) without changing the implementation",
    async (mode) => {
      const f = project();
      const planTurn = vi.spyOn(f.planner, "run");
      const implement = f.worker.run;
      const worker = vi
        .spyOn(f.worker, "run")
        .mockImplementationOnce(implement)
        .mockResolvedValue("No code defect. I cannot run commands.");
      const feedback =
        mode === "explicit"
          ? 'BLOCK\r\nVERIFY_ONLY\r\nMissing the recorded result. Do not execute: node -e "process.exit(1)"'
          : "BLOCK\nOne required verification step is not recorded.\n**Missing targeted Vitest result:** pnpm exec vitest run tests/status-cruises.test.ts\nThe code review found no functional blocker.";
      const review = vi.spyOn(f.reviewer, "run").mockResolvedValueOnce(feedback);
      review.mockResolvedValueOnce("PASS\nEvidence checked.");
      const extra = [process.execPath, "-e", "console.log('19 checks passed')"];
      const recorded: string[] = [];
      const result = await f.run({
        madRun: true,
        config: config({ autopilotEvidenceCommands: [extra] }),
        publish({ event, message }) {
          if (event === "test") recorded.push(message);
        },
      });
      expect(result.commits).toBe(1);
      expect(planTurn.mock.calls[0]![0].prompt).toContain(
        "Choose verification appropriate to the task",
      );
      expect(worker).toHaveBeenCalledTimes(1);
      const mandatory = JSON.stringify(config().testCommands![0]);
      expect(recorded).toEqual([mandatory, mandatory, JSON.stringify(extra)]);
      expect(review).toHaveBeenCalledTimes(2);
      expect(review.mock.calls[0]![0].prompt).toContain("VERIFY_ONLY");
      const prompt = review.mock.calls.at(-1)![0].prompt;
      expect(prompt).toContain("Wrote note.txt");
      expect(prompt).toContain("19 checks passed");
      expect(prompt).toContain("implementation has NOT changed");
      expect(prompt).toContain("reviewFindings");
      const [run] = f.store.recent();
      expect(run?.autopilot?.correction).toMatchObject({
        feedback: feedback.replaceAll("\r\n", "\n"),
        verificationOnly: true,
        fingerprint: run?.verifiedFingerprint,
      });
      expect(run?.tests).toContain("19 checks passed");
      expect(f.store.attempts(run!.id).map((a) => a.phase)).toEqual([
        "plan",
        "implement",
        "test",
        "review",
        "retest",
        "review",
        "commit",
      ]);
      expect(f.git("rev-list", "--count", "HEAD")).toBe("2");
    },
  );

  it.each(["edit", "no change"])(
    "routes mixed coverage and evidence findings to one correction (%s)",
    async (action) => {
      const f = project();
      const release = vi.spyOn(f.store, "release");
      const initial = f.worker.run;
      const work = vi
        .spyOn(f.worker, "run")
        .mockImplementationOnce(initial)
        .mockImplementation(async ({ prompt }) => {
          expect(f.store.workspaceBusy(workspaceKey(f.cwd))).toBe(true);
          expect(release).not.toHaveBeenCalled();
          expect(prompt).toContain("Missing regression test coverage");
          if (action === "edit") f.write("note.txt", "corrected\n");
          return "Inspected findings";
        });
      const review = vi
        .spyOn(f.reviewer, "run")
        .mockResolvedValueOnce(
          "BLOCK\nNo functional blocker.\nMissing regression test coverage and test results.",
        )
        .mockResolvedValue("PASS");
      const result = await f.run({ madRun: true });
      const edited = action === "edit";
      expect(result).toMatchObject({
        commits: Number(edited),
        stopReason: edited ? "maxRounds" : "review blocked",
      });
      expect(work).toHaveBeenCalledTimes(2);
      expect(review).toHaveBeenCalledTimes(edited ? 2 : 1);
      expect(release).toHaveBeenCalledTimes(1);
      const [run] = f.store.recent();
      expect(run?.autopilot?.correction?.verificationOnly).toBeUndefined();
      if (!edited) expect(run?.message).toBe("No changes after blocking review");
      expect(f.store.attempts(run!.id).map(({ phase }) => phase)).toEqual([
        "plan",
        "implement",
        "test",
        "review",
        "repair",
        ...(edited ? ["retest", "review", "commit"] : []),
      ]);
      expect(f.git("rev-list", "--count", "HEAD")).toBe(edited ? "2" : "1");
    },
  );

  it.each([false, true])(
    "requires a real edit and a fresh PASS when the evidence review finds a code defect (suite %s)",
    async (suite) => {
      const f = project();
      const initial = f.worker.run;
      const work = vi
        .spyOn(f.worker, "run")
        .mockImplementationOnce(initial)
        .mockImplementation(async () => {
          f.write("note.txt", "corrected\n");
          return "Fixed the defect";
        });
      vi.spyOn(f.reviewer, "run")
        .mockResolvedValueOnce("BLOCK\nVERIFY_ONLY\nMissing test evidence")
        .mockResolvedValueOnce("BLOCK\nThe output needs a correction.")
        .mockResolvedValueOnce("PASS");
      const extra = [process.execPath, "-e", "console.log('build checked')"];
      const result = await f.run({
        madRun: true,
        config: config({
          ...(suite ? {} : { testCommands: [] }),
          autopilotEvidenceCommands: [extra],
        }),
      });
      expect(result.commits).toBe(1);
      expect(work).toHaveBeenCalledTimes(2);
      const [run] = f.store.recent();
      expect(run?.tests).toContain("build checked");
      expect(run?.verifiedFingerprint).toBe(run?.checkpoint.fingerprint);
      expect(f.store.attempts(run!.id).map(({ phase }) => phase)).toEqual([
        "plan",
        "implement",
        ...(suite ? ["test"] : []),
        "review",
        "retest",
        "review",
        "repair",
        "retest",
        "review",
        "commit",
      ]);
    },
  );

  it("rejects intervening edits before a review repair can launch", async () => {
    const f = project();
    const work = vi.spyOn(f.worker, "run");
    f.reviewer.run = async () => "BLOCK\nCorrect note.txt";
    const result = await f.run({
      madRun: true,
      publish({ event, message }) {
        if (event === "stage" && message === "repair") f.write("external.txt", "other changes");
      },
    });
    expect(result).toMatchObject({ commits: 0, stopReason: "permission" });
    expect(work).toHaveBeenCalledTimes(1);
    expect(f.git("status", "--porcelain")).toContain("?? external.txt");
    expect(f.git("diff", "--cached", "--name-only")).toBe("");
  });

  it("stops for a person when the review block has no actionable explanation", async () => {
    const f = project();
    const work = vi.spyOn(f.worker, "run");
    const review = vi.spyOn(f.reviewer, "run").mockResolvedValue("BLOCK");
    const result = await f.run({ madRun: true });
    expect(result).toMatchObject({ rounds: 1, commits: 0, stopReason: "review blocked" });
    expect(work).toHaveBeenCalledTimes(1);
    expect(review).toHaveBeenCalledTimes(1);
    const [run] = f.store.recent();
    expect(run?.autopilot?.correction).toBeUndefined();
    expect(f.store.attempts(run!.id).map(({ phase }) => phase)).toEqual([
      "plan",
      "implement",
      "test",
      "review",
    ]);
  });

  it.each(["ordinary", "blocked", "failed", "changed"])(
    "stops safely on an evidence request (%s)",
    async (mode) => {
      const f = project();
      const worker = vi.spyOn(f.worker, "run");
      const review = vi
        .spyOn(f.reviewer, "run")
        .mockResolvedValue("BLOCK\nVERIFY_ONLY\nMissing test evidence");
      const extra =
        mode === "changed"
          ? 'require("fs").writeFileSync("side-effect.txt","unexpected")'
          : "process.exit(" + (mode === "failed" ? 1 : 0) + ")";
      const result = await f.run({
        madRun: mode !== "ordinary",
        config: config({ autopilotEvidenceCommands: [[process.execPath, "-e", extra]] }),
      });
      expect(result.commits).toBe(0);
      expect(worker).toHaveBeenCalledTimes(1);
      expect(review).toHaveBeenCalledTimes(mode === "blocked" ? 2 : 1);
      const [run] = f.store.recent();
      expect(f.store.attempts(run!.id).filter((a) => a.phase === "retest")).toHaveLength(
        mode === "ordinary" ? 0 : 1,
      );
      if (mode === "failed")
        expect(run).toMatchObject({
          status: "failed",
          verification: "failed",
          message: "Review evidence check failed",
        });
      if (mode === "changed") expect(run).toMatchObject({ failureKind: "permission" });
      expect(f.git("rev-list", "--count", "HEAD")).toBe("1");
      expect(f.git("diff", "--cached", "--name-only")).toBe("");
    },
  );

  it("persists the evidence request across cancellation without renewing the review allowance", async () => {
    const f = project();
    const stop = new AbortController();
    const worker = vi.spyOn(f.worker, "run");
    const review = vi
      .spyOn(f.reviewer, "run")
      .mockResolvedValue("BLOCK\nVERIFY_ONLY\nMissing verification output");
    const result = await f.run({
      madRun: true,
      signal: stop.signal,
      publish({ event, message }) {
        if (event === "stage" && message === "retest") stop.abort();
      },
    });
    expect(result.stopReason).toBe("cancelled");
    const [paused] = f.store.recent();
    expect(paused).toMatchObject({
      phase: "retest",
      verification: "pending",
      autopilot: { correction: { verificationOnly: true } },
    });
    expect(paused?.verifiedFingerprint).toBeUndefined();
    expect(paused?.review).toBeUndefined();
    const resumed = await resumeAutopilot({
      run: paused!,
      store: f.store,
      adapters: checkingAgents({ codex: f.reviewer, zcode: f.planner, opencode: f.worker }),
      signal: AbortSignal.timeout(35_000),
      publish: () => {},
    });
    expect(resumed).toMatchObject({ stopReason: "review blocked", commits: 0 });
    expect(worker).toHaveBeenCalledTimes(1);
    expect(review).toHaveBeenCalledTimes(2);
    expect(f.store.attempts(paused!.id).filter((a) => a.phase === "retest")).toHaveLength(1);
  });

  it("resumes a legacy clarification by rechecking evidence before accepting a PASS", async () => {
    const f = project();
    const signal = new AbortController();
    const work = vi.spyOn(f.worker, "run");
    const review = vi.spyOn(f.reviewer, "run");
    await f.run({
      madRun: true,
      signal: signal.signal,
      publish({ event, message }) {
        if (event === "stage" && message === "review") signal.abort();
      },
    });
    const [paused] = f.store.recent();
    const run = f.store.resume(paused!.id, paused!.checkpoint, false);
    expect(run.phase).toBe("review");
    run.autopilot!.verificationQuery = "BLOCK\nOne required verification step is not recorded.";
    f.store.save(run);
    f.store.release(run);
    const result = await resumeAutopilot({
      run,
      store: f.store,
      adapters: checkingAgents({ codex: f.reviewer, zcode: f.planner, opencode: f.worker }),
      signal: AbortSignal.timeout(35_000),
      publish: () => {},
    });
    expect(result.commits).toBe(1);
    expect(work).toHaveBeenCalledTimes(1);
    expect(review).toHaveBeenCalledTimes(1);
    expect(f.store.attempts(run.id).map(({ phase }) => phase)).toEqual([
      "plan",
      "implement",
      "test",
      "retest",
      "review",
      "commit",
    ]);
    expect(f.store.get(run.id).autopilot?.verificationQuery).toBeUndefined();
  });

  it("does not authorize a repair if the verification process was terminated", async () => {
    const f = project();
    const execute = commands.runCommand;
    let checks = 0;
    vi.spyOn(commands, "runCommand").mockImplementation(async (...args) => {
      if (args[0][0] === process.execPath && ++checks === 2)
        return { code: null, stdout: Buffer.alloc(0), stderr: "" };
      return execute(...args);
    });
    let edits = 0;
    f.worker.run = async () => {
      f.write("note.txt", "edit " + ++edits);
      return "Updated note";
    };
    f.reviewer.run = async () => "BLOCK\nPlease correct note.txt";
    const result = await f.run({ madRun: true });
    expect(result).toMatchObject({ commits: 0, stopReason: "stop unconfirmed" });
    expect(checks).toBe(2);
    expect(edits).toBe(2);
    const [run] = f.store.recent();
    expect(run).toMatchObject({ status: "blocked", locked: true, verification: "failed" });
    expect(run?.tests).toContain("terminated without an exit code");
    expect(run?.autopilot?.correction?.failedFingerprint).toBeUndefined();
    expect(f.git("rev-list", "--count", "HEAD")).toBe("1");
    expect(readFileSync(f.path("note.txt"), "utf8")).toBe("edit 2");
  });

  it("repairs a mad-run correction that fails verification, then retests and reviews it", async () => {
    const f = project();
    const prompts: string[] = [];
    f.worker.run = async ({ prompt }) => {
      prompts.push(prompt);
      if (prompts.length === 1) f.write("note.txt", "autopilot\n");
      else if (prompts.length === 2) f.write("note.txt", "invalid\n");
      else f.write("note.txt", "corrected\n");
      return "Implemented as requested";
    };
    let reviews = 0;
    f.reviewer.run = async () => {
      reviews += 1;
      return reviews === 1 ? "BLOCK\nPlease correct note.txt" : "PASS\nRead-only review passed.";
    };
    const result = await f.run({
      madRun: true,
      config: config({
        testCommands: [
          [
            process.execPath,
            "-e",
            'if(require("fs").readFileSync("note.txt","utf8").startsWith("invalid"))process.exit(1)',
          ],
        ],
      }),
    });
    expect(result.commits).toBe(1);
    expect(prompts).toHaveLength(3);
    // The bounded repair keeps both the real test failure and the original finding.
    expect(prompts[2]).toContain("Please correct note.txt");
    expect(prompts[2]).toContain("exited 1");
    expect(prompts[2]).toContain("failed verification");
    expect(reviews).toBe(2);
    const [run] = f.store.recent();
    expect(run).toMatchObject({ status: "succeeded", verification: "passed" });
    expect(run?.autopilot?.correction?.failedFingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(f.store.attempts(run!.id).map(({ phase }) => phase)).toEqual([
      "plan",
      "implement",
      "test",
      "review",
      "repair",
      "retest",
      "repair",
      "retest",
      "review",
      "commit",
    ]);
    expect(f.git("status", "--porcelain")).toBe("");
    expect(f.git("log", "-1", "--format=%s")).toBe("autopilot: Add the demo note.");
  });

  it("does not count a failure that changed the workspace after resume", async () => {
    const f = project();
    const prompts: string[] = [];
    f.worker.run = async ({ prompt }) => {
      prompts.push(prompt);
      f.write("note.txt", ["bad1", "good"][prompts.length - 1]!);
      return "Edited note";
    };
    const result = await f.run({
      madRun: true,
      config: config({
        testCommands: [
          [
            process.execPath,
            "-e",
            'require("fs").writeFileSync("artifact.txt","artifact");if(require("fs").readFileSync("note.txt","utf8")!=="good"){console.error("Error: still broken");process.exit(1)}',
          ],
        ],
      }),
    });
    expect(result).toMatchObject({ commits: 0, stopReason: "permission" });
    const [paused] = f.store.recent();
    expect(paused?.verificationFailure).toBeUndefined();
    expect(f.store.attempts(paused!.id).map(({ phase, state }) => [phase, state])).toEqual([
      ["plan", "succeeded"],
      ["implement", "succeeded"],
      ["test", "interrupted"],
    ]);
    const resumed = await resumeAutopilot({
      run: paused!,
      store: f.store,
      adapters: checkingAgents({ codex: f.reviewer, zcode: f.planner, opencode: f.worker }),
      signal: AbortSignal.timeout(35_000),
      publish: () => {},
    });
    expect(resumed).toMatchObject({ commits: 1 });
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).not.toContain(repeatedHint);
    expect(f.store.recent()[0]?.verificationFailure).toBeUndefined();
  });

  it("ignores timing noise and clears the repeated-failure hint after a successful verification", async () => {
    const f = project();
    const prompts: string[] = [];
    f.worker.run = async ({ prompt }) => {
      prompts.push(prompt);
      f.write("note.txt", ["bad1", "bad2", "good1", "bad3", "good2"][prompts.length - 1]!);
      return "Edited note";
    };
    let reviews = 0;
    f.reviewer.run = async () => {
      reviews += 1;
      return reviews === 1 ? "BLOCK\nPlease correct note.txt" : "PASS\nReviewed.";
    };
    const result = await f.run({
      madRun: true,
      config: config({
        autopilotRepairLimit: 5,
        testCommands: [
          [
            process.execPath,
            "-e",
            'const note=require("fs").readFileSync("note.txt","utf8");' +
              'if(!note.startsWith("good")){console.error("AssertionError: expected 3 to equal 4\\nDone in " +' +
              '(note==="bad1"?151:249)+"ms");process.exit(1)}',
          ],
        ],
      }),
    });
    expect(result.commits).toBe(1);
    expect(prompts).toHaveLength(5);
    expect(prompts[1]).not.toContain(repeatedHint);
    expect(prompts[2]).toContain(repeatedHint);
    expect(prompts[4]).not.toContain(repeatedHint);
    expect(f.store.recent()[0]?.verificationFailure).toBeUndefined();
  });

  it("keeps the failure hint on escalation and identifies the same repairer after review", async () => {
    const f = project();
    let workerCalls = 0;
    f.worker.run = async () => {
      workerCalls += 1;
      f.write("note.txt", "bad" + workerCalls);
      return "Edited note";
    };
    const repairPrompts: string[] = [];
    f.reviewer.run = async ({ role, prompt }) => {
      if (role === "review")
        return repairPrompts.length === 1 ? "BLOCK\nAdd the missing example." : "PASS\nReviewed.";
      repairPrompts.push(prompt);
      f.write("note.txt", "good");
      if (repairPrompts.length > 1) f.write("example.txt", "example");
      return "Fixed";
    };
    const result = await f.run({
      madRun: true,
      config: config({
        autopilotRepairLimit: 1,
        autopilotFallbacks: { implement: ["codex"] },
        testCommands: [
          [
            process.execPath,
            "-e",
            'if(require("fs").readFileSync("note.txt","utf8")!=="good"){console.error("Error: still broken");process.exit(1)}',
          ],
        ],
      }),
      adapters: checkingAgents({ zcode: f.planner, opencode: f.worker, codex: f.reviewer }),
    });
    expect(result.commits).toBe(1);
    expect(workerCalls).toBe(2);
    expect(repairPrompts).toHaveLength(2);
    expect(repairPrompts[0]).toContain(repeatedHint);
    expect(repairPrompts[1]).toContain("Add the missing example.");
    const [run] = f.store.recent();
    const repairs = f.store
      .attempts(run!.id)
      .filter((a) => a.phase === "repair" && a.agent === "codex");
    expect(repairs.map((a) => a.reason)).toEqual([
      "repair escalation after opencode",
      "continuing after an earlier relay",
    ]);
    expect(run?.autopilot?.journey?.events.filter((e) => e.kind === "escalate")).toHaveLength(1);
    expect(f.store.logs(run!.id)).not.toContain("fallback after unavailable");
  });

  it("persists only a bounded repeated-failure digest across resume", async () => {
    const f = project();
    const prompts: string[] = [];
    const stop = new AbortController();
    f.worker.run = async ({ prompt }) => {
      prompts.push(prompt);
      f.write("note.txt", ["bad1", "bad2", "good"][prompts.length - 1]!);
      return "Edited note";
    };
    let repairStages = 0;
    const result = await f.run({
      madRun: true,
      signal: stop.signal,
      config: config({
        testCommands: [
          [
            process.execPath,
            "-e",
            'if(require("fs").readFileSync("note.txt","utf8")!=="good"){console.error("Error: still broken");process.exit(1)}',
          ],
        ],
      }),
      publish({ event, message }) {
        if (event === "stage" && message === "repair" && ++repairStages === 2) stop.abort();
      },
    });
    expect(result.stopReason).toBe("cancelled");
    const [paused] = f.store.recent();
    expect(paused?.phase).toBe("repair");
    expect(paused?.verificationFailure).toEqual({
      digest: expect.stringMatching(/^[a-f0-9]{64}$/),
      repeated: true,
    });
    expect(Object.keys(paused!.verificationFailure!)).toEqual(["digest", "repeated"]);
    expect(prompts).toHaveLength(2);
    const resumed = await resumeAutopilot({
      run: paused!,
      store: f.store,
      adapters: checkingAgents({ codex: f.reviewer, zcode: f.planner, opencode: f.worker }),
      signal: AbortSignal.timeout(35_000),
      publish: () => {},
    });
    expect(resumed).toMatchObject({ commits: 1 });
    expect(prompts).toHaveLength(3);
    expect(prompts[2]).toContain(repeatedHint);
    expect(f.store.recent()[0]?.verificationFailure).toBeUndefined();
  });

  it("does not treat a failure after interrupted verification as consecutive", async () => {
    const f = project();
    const prompts: string[] = [];
    const stop = new AbortController();
    const execute = commands.runCommand;
    let checks = 0;
    vi.spyOn(commands, "runCommand").mockImplementation(async (...args) => {
      if (args[0][0] === process.execPath && ++checks === 2) stop.abort();
      return execute(...args);
    });
    f.worker.run = async ({ prompt }) => {
      prompts.push(prompt);
      f.write("note.txt", ["bad1", "bad2", "good"][prompts.length - 1]!);
      return "Edited note";
    };
    const result = await f.run({
      madRun: true,
      signal: stop.signal,
      config: config({
        testCommands: [
          [
            process.execPath,
            "-e",
            'if(require("fs").readFileSync("note.txt","utf8")!=="good"){console.error("Error: still broken");process.exit(1)}',
          ],
        ],
      }),
    });
    expect(result.stopReason).toBe("cancelled");
    const [paused] = f.store.recent();
    expect(paused).toMatchObject({ phase: "retest" });
    expect(paused?.verificationFailure).toBeUndefined();
    const resumed = await resumeAutopilot({
      run: paused!,
      store: f.store,
      adapters: checkingAgents({ codex: f.reviewer, zcode: f.planner, opencode: f.worker }),
      signal: AbortSignal.timeout(35_000),
      publish: () => {},
    });
    expect(resumed).toMatchObject({ commits: 1 });
    expect(prompts).toHaveLength(3);
    expect(prompts[2]).not.toContain(repeatedHint);
    expect(f.store.recent()[0]?.verificationFailure).toBeUndefined();
  });

  function repairRun() {
    const f = session();
    const run = add(f.store, f.cwd, "repair", 1, {}, "running");
    run.options.madRun = true;
    run.executor = "opencode";
    return { run, agents: registered({ opencode: f.worker, codex: f.reviewer }) };
  }

  // The discarded-file case below exercises the real checkout, audit trail
  // and commit gate. Here vary only the final fingerprint of that repair.
  it.each([
    ["invalid", "No changes after failed verification"],
    ["rejected", "The correction reverted to the workspace that failed review"],
    ["initial", "The correction discarded the entire implementation"],
  ])("blocks a verification repair returning to the %s checkpoint", (fingerprint, message) => {
    const { run, agents } = repairRun();
    const correction = {
      feedback: "BLOCK\nPlease correct note.txt",
      fingerprint: "rejected",
    };
    run.autopilot!.correction = correction;
    run.phase = "retest";
    run.verification = "failed";
    run.checkpoint = { ...run.initial, fingerprint: "invalid" };
    const task = singleSubtask(run, "running");
    task.implemented = run.checkpoint.fingerprint;
    run.subtasks = [task];
    run.activeSubtask = task.id;
    const retry = vi.fn((unchanged?: boolean) =>
      retryVerification(run, agents, ["opencode"], unchanged),
    );
    expect(afterChecks(run, vi.fn(), retry)).toBe("failed");
    expect(run.phase).toBe("repair");
    expect(run.autopilot!.correction.failedFingerprint).toBe("invalid");
    retry.mockClear();
    run.checkpoint = { ...run.initial, fingerprint };
    expect(afterEdit(run, task, "invalid", vi.fn(), retry)).toBe("failed");
    expect(retry.mock.calls).toEqual(fingerprint === "invalid" ? [[true]] : []);
    expect(task).toMatchObject({ status: "blocked", implemented: "invalid" });
    expect(run).toMatchObject({
      status: "blocked",
      phase: "done",
      message,
      review: correction.feedback,
    });
  });

  it("never stages or commits a verification repair that discards the implementation", async () => {
    const f = project();
    let edits = 0;
    f.worker.run = async () => {
      edits += 1;
      if (edits === 1) f.write("note.txt", "autopilot\n");
      else if (edits === 2) f.write("note.txt", "invalid\n");
      else rmSync(f.path("note.txt"));
      return "Inspected findings";
    };
    let reviews = 0;
    f.reviewer.run = async () => {
      reviews += 1;
      return "BLOCK\nPlease correct note.txt";
    };
    const result = await f.run({
      madRun: true,
      config: config({
        testCommands: [
          [
            process.execPath,
            "-e",
            'if(require("fs").readFileSync("note.txt","utf8").startsWith("invalid"))process.exit(1)',
          ],
        ],
      }),
    });
    expect(result.commits).toBe(0);
    expect(reviews).toBe(1);
    const [run] = f.store.recent();
    expect(run).toMatchObject({
      status: "blocked",
      message: "The correction discarded the entire implementation",
    });
    const summary = formatCruiseTerminalSummary(f.store, run!.autopilot!.id!);
    expect(summary).toContain("repair failed");
    expect(summary).not.toMatch(/Review blocked|Verification failed/i);
    expect(f.store.attempts(run!.id).map(({ phase }) => phase)).toEqual([
      "plan",
      "implement",
      "test",
      "review",
      "repair",
      "retest",
      "repair",
    ]);
    expect(f.git("rev-list", "--count", "HEAD")).toBe("1");
    expect(f.git("diff", "--cached", "--name-only")).toBe("");
  });

  it("parks a verified round when every pool is exhausted, then probes the primary first", async () => {
    const f = project();
    let probes = 0;
    const exhausted = (): AgentStatus => ({
      ...signedIn,
      quota: {
        status: "exhausted",
        windows: [
          { name: "rolling", usedPercent: 100, resetsAt: new Date(Date.now() + 750).toISOString() },
        ],
      },
    });
    f.reviewer.probe = async () => (++probes === 1 ? exhausted() : signedIn);
    const standby = { probe: async () => exhausted(), run: vi.fn(f.reviewer.run) };
    const waits: string[] = [];
    const result = await f.run({
      madRun: true,
      config: config({ autopilotFallbacks: { review: ["reserve"] } }),
      adapters: checkingAgents({
        zcode: f.planner,
        opencode: f.worker,
        codex: f.reviewer,
        reserve: standby,
      }),
      publish({ event, message }) {
        if (event === "quota-wait") waits.push(message);
      },
    });
    expect(result.commits).toBe(1);
    expect(probes).toBe(2);
    expect(standby.run).not.toHaveBeenCalled();
    expect(waits).toHaveLength(1);
    expect(f.store.attempts(f.store.recent()[0]!.id).map((a) => a.phase)).toEqual([
      "plan",
      "implement",
      "test",
      "review",
      "commit",
    ]);
  });

  it("cancels the quota wait without retrying a partial implementation or staging it", async () => {
    const f = project();
    const worker = vi.fn(async () => {
      f.write("partial.txt", "keep this");
      throw new AgentFailure("rate_limit", "retry later");
    });
    f.worker.run = worker;
    const result = await f.run({
      madRun: true,
      publish({ event }) {
        if (event === "quota-wait") f.store.requestCancel(f.store.recent()[0]!.id);
      },
    });
    expect(result).toMatchObject({ commits: 0, stopReason: "cancelled" });
    expect(worker).toHaveBeenCalledTimes(1);
    expect(f.git("status", "--porcelain")).toBe("?? partial.txt");
  });

  it("rejects checkout drift during a quota wait before redispatch", async () => {
    const f = project();
    const first = vi.spyOn(f.reviewer, "probe").mockImplementationOnce(async () => ({
      ...signedIn,
      quota: {
        status: "exhausted",
        windows: [
          { name: "rolling", usedPercent: 100, resetsAt: new Date(Date.now() + 750).toISOString() },
        ],
      },
    }));
    const result = await f.run({
      madRun: true,
      publish({ event }) {
        if (event === "quota-wait") f.write("note.txt", "external change");
      },
    });
    expect(result).toMatchObject({ commits: 0, stopReason: "permission" });
    expect(first).toHaveBeenCalledTimes(1);
    expect(f.git("diff", "--cached", "--name-only")).toBe("");
  });

  it("rejects existing edits including untracked files hidden by status preferences", async () => {
    const f = project();
    f.git("config", "status.showUntrackedFiles", "no");
    f.write("dirty.txt", "uncommitted\n");
    const evaluate = vi.spyOn(f.planner, "run");
    await expect(f.run()).rejects.toThrow(/clean Git workspace/);
    expect(evaluate).not.toHaveBeenCalled();
    expect(f.store.recent()).toEqual([]);
    expect(readFileSync(f.path("dirty.txt"), "utf8")).toBe("uncommitted\n");
  });

  it("validates roles, review and round limits before any model call", async () => {
    const f = session();
    const probe = vi.spyOn(f.planner, "probe");
    await expect(f.run({ adapters: checkingAgents({ zcode: f.planner }) })).rejects.toThrow(
      /opencode/,
    );
    await expect(
      f.run({ adapters: checkingAgents({ zcode: f.planner, opencode: f.worker }) }),
    ).rejects.toThrow(/codex/);
    await expect(f.run({ maxRounds: 0 })).rejects.toThrow(/positive integer/);
    expect(probe).not.toHaveBeenCalled();
    expect(f.store.recent()).toEqual([]);
  });

  it("does not open a round after cancellation or the deadline", async () => {
    const f = session();
    await expect(f.run({ duration: 0 })).resolves.toMatchObject({
      rounds: 0,
      stopReason: "deadline",
    });
    await expect(f.run({ signal: AbortSignal.abort() })).resolves.toMatchObject({
      rounds: 0,
      stopReason: "cancelled",
    });
    expect(f.store.recent()).toEqual([]);
  });

  it("executes the configured roles, verifies the file and persists all roles and the commit", async () => {
    const f = project();
    const evaluate = vi.spyOn(f.planner, "run");
    const execute = vi.spyOn(f.worker, "run");
    const inspect = vi.spyOn(f.reviewer, "run");
    const test =
      'const fs = require("node:fs"); if (fs.readFileSync("note.txt","utf8").trim() !== "autopilot") process.exit(1)';
    const result = await f.run({
      config: config({
        routes: { implementation: "zcode" },
        testCommands: [[process.execPath, "-e", test]],
      }),
    });
    expect(result).toEqual({ rounds: 1, commits: 1, failures: 0, stopReason: "maxRounds" });
    expect(evaluate).toHaveBeenCalledTimes(1);
    const evaluation = evaluate.mock.calls[0]![0];
    expect(evaluation).toMatchObject({ role: "plan", model: "glm-5.3" });
    expect(evaluation.prompt).toContain("Fixture handoff notes.");
    expect(evaluation.prompt).toContain("Do not use any tools");
    expect(evaluation.prompt).toContain(AUTOPILOT_CONSTRAINTS);
    expect(execute).toHaveBeenCalledTimes(1);
    const request = execute.mock.calls[0]![0];
    expect(request).toMatchObject({ role: "implement", model: signedIn.models[0] });
    expect(request.prompt).toContain("Add the demo note. Then do more work.");
    for (const turn of [request, inspect.mock.calls[0]![0]]) {
      expect(turn.prompt.split("note.txt contains a note")).toHaveLength(2);
      expect(turn.prompt.split("Add the demo note. Then do more work.")).toHaveLength(2);
      expect(turn.prompt.split(AUTOPILOT_CONSTRAINTS)).toHaveLength(2);
    }
    expect(request.prompt).toContain(AUTOPILOT_CONSTRAINTS);
    expect(inspect).toHaveBeenCalledTimes(1);
    const review = inspect.mock.calls[0]![0];
    expect(review).toMatchObject({ role: "review" });
    expect(review.prompt).toContain("exited 0");
    expect(review.prompt).toContain("note.txt");

    const head = f.git("rev-parse", "HEAD");
    const [run] = f.store.recent();
    expect(run).toMatchObject({
      status: "succeeded",
      verification: "passed",
      autopilot: { round: 1, commit: head },
    });
    const attempts = f.store.attempts(run!.id);
    expect(attempts.map((a) => [a.phase, a.agent, a.state])).toEqual([
      ["plan", "zcode", "succeeded"],
      ["implement", "opencode", "succeeded"],
      ["test", undefined, "succeeded"],
      ["review", "codex", "succeeded"],
      ["commit", undefined, "succeeded"],
    ]);
    expect(formatRunDetail(run!, attempts)).toContain(head);
    expect(f.store.logs(run!.id)).toContain(head);
    expect(f.store.workspaceBusy(run!.root)).toBe(false);
    expect(f.git("status", "--porcelain")).toBe("");
    expect(f.git("log", "-1", "--format=%s")).toBe("autopilot: Add the demo note.");
    expect(f.git("rev-list", "--count", "HEAD")).toBe("2");
    expect(f.git("show", "--name-only", "--format=", "HEAD")).toBe("note.txt");
  });

  it("retains the cruise task and project scope across rounds for all three roles", async () => {
    const f = project();
    const focus = "Improve the desktop composer";
    const task = "Preserve the draft when switching projects";
    expect(() => config({ autopilotFocus: "  " })).toThrow();
    expect(() => config({ autopilotFocus: "x".repeat(4001) })).toThrow();
    const prompts: string[] = [];
    let changes = 0;
    f.planner.run = async ({ prompt }) => {
      prompts.push(prompt);
      return plan("Edit " + changes);
    };
    f.worker.run = async ({ prompt }) => {
      prompts.push(prompt);
      f.write("note.txt", String(++changes));
      return "Updated";
    };
    f.reviewer.run = async ({ prompt }) => {
      prompts.push(prompt);
      return "PASS";
    };
    expect(
      await f.run({ task, config: config({ autopilotFocus: focus }), maxRounds: 2 }),
    ).toMatchObject({
      commits: 2,
    });
    expect(prompts).toHaveLength(6);
    for (const prompt of prompts) {
      expect(prompt).toContain(focus);
      expect(prompt).toContain(task);
    }
    expect(f.store.recent().map((run) => run.options.cruiseTask)).toEqual([task, task]);
    expect(f.store.recent().map((run) => run.options.config.autopilotFocus)).toEqual([
      focus,
      focus,
    ]);
  });

  it("rereads the updated handoff and exactly the latest 15 commits, selecting only a runnable item each round", async () => {
    const f = project();
    // Seed real ancestors in a single import. Spawning Git per empty commit
    // on Windows used to consume a substantial part of the test's deadline.
    const branch = f.git("symbolic-ref", "HEAD");
    const history = Array.from({ length: 15 }, (_, i) =>
      [
        "commit " + branch,
        "committer Fixture <fixture@example.invalid> now",
        "data <<END",
        `history-${i + 1}!`,
        "END",
        ...(i === 0 ? ["from HEAD"] : []),
        "",
        "",
      ].join("\n"),
    );
    execFileSync("git", ["fast-import", "--quiet", "--date-format=now"], {
      cwd: f.cwd,
      input: history.join(""),
      windowsHide: true,
      timeout: 15000,
    });
    const prompts: string[] = [];
    const requests: RunRequest[] = [];
    f.planner.run = async ({ prompt }, emit) => {
      prompts.push(prompt);
      emit({ type: "usage", usage: { total: 12 } });
      return JSON.stringify({
        subtasks: [
          { id: "later", objective: "Deferred work", dependencies: ["independent"] },
          {
            id: "independent",
            objective: "Improvement " + prompts.length,
            acceptanceCriteria: ["Verified"],
          },
        ],
      });
    };
    f.worker.run = async (request, emit) => {
      requests.push(request);
      emit({ type: "usage", usage: { total: 8 } });
      f.write("docs/HANDOFF.md", "Fresh handoff " + requests.length);
      return "Done";
    };
    expect(await f.run({ maxRounds: 2, duration: parseDuration("24h") })).toEqual({
      rounds: 2,
      commits: 2,
      failures: 0,
      stopReason: "maxRounds",
    });
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toContain("Fixture handoff notes.");
    expect(prompts[0]).toContain("history-1!");
    expect(prompts[1]).toContain("Fresh handoff 1");
    expect(prompts[1]).not.toContain("Fixture handoff notes.");
    expect(prompts[1]).toContain("autopilot: Improvement 1");
    expect(prompts[1]).toContain("history-2!");
    expect(prompts[1]).not.toContain("history-1!");
    expect(requests).toHaveLength(2);
    requests.forEach(({ prompt }, i) => {
      expect(prompt).toContain("Improvement " + (i + 1));
      expect(prompt).not.toContain("Deferred work");
    });
    expect(f.store.recent().map((run) => run.tokenSum)).toEqual([20, 20]);
    expect(f.git("status", "--porcelain")).toBe("");
    expect(f.git("log", "-2", "--format=%s")).toBe(
      "autopilot: Improvement 2\nautopilot: Improvement 1",
    );
  });

  it("skips committed cruise objectives with whitespace or new id changes and prefers independent work", async () => {
    const f = project();
    const planner = vi
      .spyOn(f.planner, "run")
      .mockResolvedValueOnce(plan("Improve the demo note", ["note.txt contains a note"]))
      .mockResolvedValueOnce(
        JSON.stringify({
          subtasks: [
            {
              id: "renamed",
              objective: "  Improve   the demo note ",
              dependencies: [],
              acceptanceCriteria: ["note.txt   contains a note"],
            },
            {
              id: "next",
              objective: "Add the second note",
              dependencies: [],
              acceptanceCriteria: ["second.txt exists"],
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        JSON.stringify({
          subtasks: [
            {
              id: "again",
              objective: "Improve the demo note",
              dependencies: [],
              acceptanceCriteria: ["note.txt contains a note"],
            },
          ],
        }),
      );
    const work = vi.spyOn(f.worker, "run").mockImplementation(async ({ prompt }) => {
      if (prompt.includes("Add the second note")) {
        f.write("second.txt", "second\n");
        return "Wrote second.txt";
      }
      f.write("note.txt", "autopilot\n");
      return "Wrote note.txt";
    });
    expect(await f.run({ maxRounds: 5 })).toEqual({
      rounds: 3,
      commits: 2,
      failures: 0,
      stopReason: "no work",
    });
    expect(planner).toHaveBeenCalledTimes(3);
    expect(
      work.mock.calls.filter(([request]) => request.prompt.includes("Improve the demo note")),
    ).toHaveLength(1);
    expect(
      work.mock.calls.filter(([request]) => request.prompt.includes("Add the second note")),
    ).toHaveLength(1);
    expect(planner.mock.calls[1]![0].prompt).toContain("Already reviewed and committed");
    expect(planner.mock.calls[1]![0].prompt).toContain("Improve the demo note");
    const prior = f.store.recent()[1]!.autopilot?.priorDelivery;
    expect(prior).toMatchObject({ round: 1, checks: "passed" });
    expect(prior).not.toHaveProperty("objective");
    expect(f.store.recent()[0]).toMatchObject({
      status: "succeeded",
      autopilot: { noWork: true },
    });
    expect(f.git("status", "--porcelain")).toBe("");
    expect(f.git("rev-list", "--count", "HEAD")).toBe("3");
  });

  it.each([
    { change: "acceptance flag", path: "src/Foo.ts", flag: "-V" },
    { change: "file path", path: "src/foo.ts", flag: "-v" },
  ])("distinguishes a case-only change to the $change across commits", ({ path, flag }) => {
    const first = plan("Update src/Foo.ts", ["支持 -v 输出版本"]);
    const second = plan("Update " + path, ["支持 " + flag + " 输出版本"]);
    const { run, completed } = planningHistory(session(), [first, second]);
    expect(selectImprovement(run, first, completed)).toBe(false);
    expect(selectImprovement(run, second, completed)).toBe(false);
    expect(selectImprovement(run, plan("Update src/foo.ts", ["支持 -V 输出版本"]), completed)).toBe(
      true,
    );
  });

  it("does not carry committed objectives into a new cruise", async () => {
    const f = project();
    vi.spyOn(f.planner, "run").mockResolvedValue(
      plan("Improve the demo note", ["note.txt contains a note"]),
    );
    let workers = 0;
    vi.spyOn(f.worker, "run").mockImplementation(async () => {
      workers += 1;
      f.write("note.txt", "round " + workers + "\n");
      return "Updated " + workers;
    });
    expect(await f.run({ maxRounds: 1 })).toMatchObject({ rounds: 1, commits: 1 });
    expect(await f.run({ maxRounds: 1 })).toMatchObject({ rounds: 1, commits: 1 });
    expect(workers).toBe(2);
    expect(new Set(f.store.recent().map((run) => run.autopilot?.id)).size).toBe(2);
    expect(f.git("rev-list", "--count", "HEAD")).toBe("3");
  });

  it("carries committed objectives into isolated checkouts without repeating them", async () => {
    const f = project();
    let plans = 0;
    const prompts: string[] = [];
    f.planner.run = async ({ prompt }) => {
      prompts.push(prompt);
      plans += 1;
      if (plans === 1) return plan("First improvement", ["first.txt exists"]);
      if (plans === 2) return plan("Failing feature", ["fails checks"]);
      if (plans === 3)
        return JSON.stringify({
          subtasks: [
            {
              id: "repeat-first",
              objective: "  First   improvement ",
              dependencies: [],
              acceptanceCriteria: ["first.txt   exists"],
            },
            {
              id: "independent",
              objective: "Independent feature",
              dependencies: [],
              acceptanceCriteria: ["good.txt exists"],
            },
          ],
        });
      return JSON.stringify({
        subtasks: [
          {
            id: "repeat-independent",
            objective: "Independent feature",
            dependencies: [],
            acceptanceCriteria: ["good.txt exists"],
          },
        ],
      });
    };
    const work = vi.spyOn(f.worker, "run").mockImplementation(async ({ cwd, prompt }) => {
      if (prompt.includes("First improvement")) f.write("first.txt", "first\n");
      else if (prompt.includes("Independent feature"))
        writeFileSync(join(cwd, "good.txt"), "clean\n");
      else f.write("tracked.txt", "bad\n");
      return "Edited";
    });
    const result = await f.run({
      madRun: true,
      maxRounds: 4,
      config: config({
        autopilotRepairLimit: 1,
        testCommands: [
          [process.execPath, "-e", "if(require('fs').existsSync('tracked.txt'))process.exit(1)"],
        ],
      }),
    });
    expect(result).toEqual({ rounds: 4, commits: 2, failures: 0, stopReason: "no work" });
    expect(prompts).toHaveLength(4);
    expect(prompts[2]).toContain("Already reviewed and committed");
    expect(prompts[2]).toContain("First improvement");
    expect(prompts[2]).toContain("Failing feature");
    expect(
      work.mock.calls.filter(([request]) => request.prompt.includes("First improvement")),
    ).toHaveLength(1);
    expect(
      work.mock.calls.filter(([request]) => request.prompt.includes("Independent feature")),
    ).toHaveLength(1);
    const runs = f.store.recent();
    const latest = runs[0]!;
    expect(latest).toMatchObject({
      status: "succeeded",
      autopilot: {
        noWork: true,
        skipped: [{ runId: expect.any(String), objective: "Failing feature" }],
      },
    });
    expect(latest.cwd).not.toBe(f.cwd);
    const isolated = runs.find((run) => run.subtasks?.[0]?.objective === "Independent feature");
    expect(isolated?.cwd).not.toBe(f.cwd);
    expect(isolated?.autopilot?.commit).toBeTruthy();
    const report = cruiseBrief(
      f.store,
      isolated!.autopilot!.id!,
      isolated!.initial.worktree!.project,
    )!;
    expect(report.concerns).toMatchObject([{ isolated: true, round: 2 }]);
    expect(report.events.filter((e) => e.kind === "preserved")).toMatchObject([{ round: 2 }]);
    const receipt = formatCruiseTerminalSummary(f.store, isolated!.autopilot!.id!)!;
    for (const row of runs.filter((r) => r.autopilot?.commit))
      expect(receipt).toContain(row.autopilot!.commit!.slice(0, 12));
    expect(receipt.match(/preserved worktree/g)).toHaveLength(1);
    expect(receipt).toContain("status " + latest.autopilot!.skipped![0]!.runId);
    expect(receipt).not.toMatch(/start a new cruise|resume /);
  });

  it("requires project rules across planning, editing, repair and review before delivery", async () => {
    const f = project();
    const rule = await prepareProtection(
      f.cwd,
      { kind: "preserve", title: "Keep original input", path: "docs/HANDOFF.md" },
      undefined,
      undefined,
      AbortSignal.timeout(5000),
    );
    f.store.changeProtection(workspaceKey(f.cwd), rule);
    let calls = 0;
    f.planner.run = async ({ prompt }) => {
      expect(prompt).toContain(rule.title);
      return plan("Produce note");
    };
    f.worker.run = async ({ prompt }) => {
      expect(prompt).toContain(rule.title);
      f.write("note.txt", "result");
      f.write("docs/HANDOFF.md", calls++ === 0 ? "changed" : "Fixture handoff notes.\n");
      return "Done";
    };
    f.reviewer.run = async ({ prompt }) => {
      expect(prompt).toContain(rule.title);
      return "PASS";
    };
    const result = await f.run({ madRun: true, config: config({ testCommands: [] }) });
    expect(calls).toBe(2);
    expect(result.commits).toBe(1);
    expect(f.store.recent()[0]?.ruleChecks).toEqual([
      { id: rule.id, title: rule.title, state: "passed" },
    ]);
  });

  it("keeps the last on-time delivery while a late round finishes and subsequent edits stay private", async () => {
    const f = project();
    const duration = parseDuration("1m");
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    let step = 0;
    f.planner.run = async () => plan("Step " + ++step);
    f.worker.run = async () => {
      if (step === 2) clock.mockReturnValue(now + duration + 1);
      f.write("销售.txt", step === 1 ? "reconciled" : "extra edits");
      f.write(".gitattributes", "*.txt export-ignore\n");
      writeFileSync(f.path("a.png"), Buffer.from([0, 255, 34]));
      return "Done";
    };
    const result = await f.run({ duration, maxRounds: 3, config: config({ testCommands: [] }) });
    expect(result.commits).toBe(2);
    const runs = f.store.recent();
    const id = runs[0]!.autopilot!.id!;
    const items = deliveryWindow(f.store, f.cwd, id);
    expect(items.onTime).toMatchObject({ round: 1, retained: true, checks: "agent" });
    expect(items.after).toMatchObject({ round: 2, late: true });
    expect(f.git("rev-parse", "refs/ekiden/deliveries/" + id)).toBe(items.onTime?.commit);
    expect(deliveryWindow(f.store, f.root, id)).toEqual({ otherProject: true });
    expect(certified({ ...runs[1]!, review: "BLOCK" })).toBeUndefined();
    f.write("销售.txt", "in progress");
    const signal = AbortSignal.timeout(10000);
    await expect(
      exportDelivery(f.cwd, f.path("docs"), items.onTime!.commit, signal),
    ).rejects.toThrow();
    const out = await exportDelivery(f.cwd, f.root, items.onTime!.commit, signal);
    expect(readFileSync(join(out, "销售.txt"), "utf8")).toBe("reconciled");
    expect(readFileSync(join(out, "a.png"))).toEqual(Buffer.from([0, 255, 34]));
    expect(readFileSync(f.path("销售.txt"), "utf8")).toBe("in progress");
  });

  it("rechecks a protected ignored input that Git cannot see before retaining a version", async () => {
    const f = project();
    f.write(".gitignore", "original.csv\n");
    f.write("original.csv", "source data");
    f.git("add", ".gitignore");
    f.git("commit", "-m", "Ignore inputs");
    const state = await snapshot(f.cwd, AbortSignal.timeout(10000));
    const rule = await prepareProtection(
      f.cwd,
      { title: "Do not touch", kind: "preserve", path: "original.csv" },
      undefined,
      undefined,
      AbortSignal.timeout(10000),
    );
    f.store.changeProtection(state.root, rule);
    f.reviewer.run = async () => {
      f.write("original.csv", "edited by reviewer");
      return "PASS";
    };
    expect((await f.run()).commits).toBe(0);
    const latest = f.store.recent()[0]!;
    expect(latest.ruleChecks?.[0]?.state).toBe("failed");
    expect(certified(latest)).toBeUndefined();
    expect(f.git("rev-parse", "HEAD")).toBe(state.head);
  });

  it("refuses a delivery if a pre-commit hook changed the reviewed tree", async () => {
    const f = project();
    writeFileSync(
      join(f.root, "hooks", "pre-commit"),
      "#!/bin/sh\necho change >>note.txt\ngit add note.txt\n",
      { mode: 0o755 },
    );
    expect((await f.run()).commits).toBe(0);
    expect(f.store.recent()[0]?.message).toContain("committed tree");
    expect(certified(f.store.recent()[0]!)).toBeUndefined();
  });

  // Keep the workspace cycle independent from the error cycle. In particular,
  // A/B/A files with three different failures must still retire the executor.
  it.each([
    { issue: "restored", files: ["1", "2", "1"], errors: ["A", "B", "C"] },
    { issue: "restored", files: ["1", "2", "1"], errors: ["A", "B", "A"] },
    { issue: "recurring", files: ["1", "2", "3"], errors: ["A", "B", "A"] },
    { issue: "recurring", files: ["1", "2", "3"], errors: ["A", "A", "A"] },
  ])("retires the executor for $issue work ($files, $errors)", ({ issue, files, errors }) => {
    const { run, agents } = repairRun();
    run.options.config.autopilotRepairLimit = 5;
    const queue = ["opencode", "codex"];
    for (const [index, fingerprint] of files.entries()) {
      run.phase = index === 0 ? "test" : "retest";
      run.checkpoint = { ...run.initial, fingerprint };
      run.implementation = "CHECK_FAILED\n" + errors[index];
      expect(retryVerification(run, agents, queue)).toBe(true);
      expect(repairQueue(run, agents, queue)).toEqual(index < 2 ? queue : ["codex"]);
    }
    expect(run.autopilot?.repairs?.history?.at(-1)).toMatchObject({ issue, executor: "opencode" });
  });

  it.each(["recurring", "blocked-again"])(
    "hands off a %s loop exactly once and keeps the evidence",
    async (issue) => {
      const f = project();
      const calls: string[] = [];
      let n = 0;
      f.worker.run = async () => {
        calls.push("worker");
        n++;
        f.write("note.txt", String(n));
        if (issue === "blocked-again") return "Tried " + n + " in C:\\Users\\private\\src";
        return "CHECK_FAILED\n" + (n === 2 ? "B" : "A");
      };
      f.reviewer.run = async ({ role, prompt }) => {
        calls.push(role);
        if (role === "review")
          return calls.includes("implement") ? "PASS" : "BLOCK\nThe note is still wrong.";
        expect(prompt).toContain("failedApproaches");
        expect(prompt).toContain(issue);
        f.write("note.txt", "resolved");
        return "Used another method";
      };
      const result = await f.run({
        madRun: true,
        config: config({
          testCommands: [],
          autopilotRepairLimit: 5,
          autopilotFallbacks: { implement: ["codex"] },
        }),
      });
      expect(result.commits).toBe(1);
      expect(calls).toEqual(
        issue === "blocked-again"
          ? ["worker", "review", "worker", "review", "implement", "review"]
          : ["worker", "worker", "worker", "implement", "review"],
      );
      expect(f.git("show", "HEAD:note.txt")).toBe("resolved");
      const history = f.store.recent()[0]?.autopilot?.repairs?.history;
      expect(history?.at(-1)?.issue).toBe(issue);
      expect(JSON.stringify(history)).not.toContain("private");
    },
  );

  it("keeps a queued note unscheduled when an empty plan crosses the deadline", async () => {
    const f = project();
    const cruiseId = "last-plan";
    const duration = parseDuration("1m");
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    f.planner.run = async () => {
      f.store.changeCruiseNote(workspaceKey(f.cwd), {
        cruiseId,
        version: 0,
        action: "add",
        kind: "constraint",
        text: "Private queued note",
      });
      clock.mockReturnValue(now + duration);
      return JSON.stringify({ subtasks: [] });
    };
    expect(await f.run({ duration, cruiseId, maxRounds: 2 })).toMatchObject({
      rounds: 1,
      commits: 0,
      stopReason: "deadline",
    });
    const run = f.store.latestCruiseRun(cruiseId)!;
    const context = { latest: true, pendingNotes: f.store.pendingNotes(cruiseId) };
    const attempts = f.store.attempts(run.id);
    expect(context.pendingNotes).toBe(true);
    expect(attempts.map((attempt) => attempt.phase)).toEqual(["plan"]);
    const detail = formatRunDetail(run, attempts, [], undefined, context);
    const closing = formatCruiseClosing(run, context, attempts)!;
    expect(detail).toContain(closing);
    expect(detail).toContain("Verification: not run");
    expect(closing).toContain("Deadline reached");
    expect(closing).toContain("Empty plan");
    expect(closing).toContain("start a new cruise");
    expect(detail).not.toMatch(/stopped early|for the next round|Private queued note/);
  });

  it("finishes the active round but starts no more work once the time window closes", async () => {
    const f = project();
    const duration = parseDuration("1m");
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    f.planner.run = async () => {
      clock.mockReturnValue(now + duration);
      return plan("Last improvement");
    };
    await expect(f.run({ duration, maxRounds: undefined })).resolves.toMatchObject({
      rounds: 1,
      commits: 1,
      stopReason: "deadline",
    });
  });

  it("bounds and redacts planning context, without imposing this repository's stack or documentation on others", async () => {
    const f = project();
    f.write(
      "docs/HANDOFF.md",
      "Project goal\n" + "历史记录🌐".repeat(30000) + "\napi_key=fixture-secret\nLatest status",
    );
    f.git("commit", "-am", "Bound notes");
    const planner = vi.spyOn(f.planner, "run").mockResolvedValue('```json\n{"subtasks":[]}\n```');
    const execute = vi.spyOn(f.worker, "run");
    const inspect = vi.spyOn(f.reviewer, "run");
    expect(await f.run({ madRun: true, maxRounds: 4 })).toMatchObject({
      rounds: 1,
      commits: 0,
      failures: 0,
      stopReason: "no work",
    });
    const { prompt } = planner.mock.calls[0]![0];
    expect(Buffer.byteLength(prompt)).toBeLessThan(16 * 1024);
    expect(prompt).toContain("Project goal");
    expect(prompt).toContain("Latest status");
    expect(prompt).toContain("[redacted]");
    expect(prompt).not.toMatch(/fixture-secret|�|Vitest|TypeScript|更新 docs/);
    expect(execute).not.toHaveBeenCalled();
    expect(inspect).not.toHaveBeenCalled();
    expect(f.store.attempts(f.store.recent()[0]!.id).map(({ phase }) => phase)).toEqual(["plan"]);
  });

  it("keeps both byte limits at multi-byte boundaries in oversized notes and commit subjects", async () => {
    const f = project();
    f.write("docs/HANDOFF.md", "文".repeat(360_000) + "Beyond read limit");
    f.git("commit", "-am", "a".repeat(16_000));
    const planner = vi.spyOn(f.planner, "run").mockResolvedValue('{"subtasks":[]}');
    expect((await f.run()).stopReason).toBe("no work");
    const { prompt } = planner.mock.calls[0]![0];
    const [body, history] = prompt.split("\nRecent commits:\n");
    const notes = body!.split("docs/HANDOFF.md\n")[1]!;
    expect(notes).toContain("文");
    expect(Buffer.byteLength(notes)).toBeLessThanOrEqual(12 * 1024);
    expect(Buffer.byteLength(history!)).toBeLessThanOrEqual(4096);
    expect(prompt).not.toMatch(/�|Beyond read limit/);
  });

  it("keeps the newest objective and acceptance summary when long Chinese history exceeds the evidence budget", async () => {
    const labels = ["第一轮", "第二轮", "第三轮"];
    const focus = "完善宽表格与文件导航后的中文巡航规划证据交接";
    const detail = "保留最新目标与匹配的验收概要以便规划者识别已有工作。".repeat(10);
    const { prompt, evidence, parsed } = await planningEvidence(
      labels.map((label) =>
        plan(`${label}目标：${focus}${detail}`, [`${label}验收：${focus}${detail}`]),
      ),
    );
    expect(prompt).not.toContain("\uFFFD");
    expect(parsed.length).toBeGreaterThan(0);
    expect(parsed.length).toBeLessThanOrEqual(20);
    const latest = parsed.at(-1)!;
    expect(latest.objective.startsWith(`第三轮目标：${focus}`)).toBe(true);
    expect(latest.acceptanceCriteria[0]!.startsWith("第三轮验收：")).toBe(true);
    expect(parsed.every((entry) => entry.objective && entry.acceptanceCriteria.length)).toBe(true);
    expect(evidence).not.toContain("[…]");
  });

  it("clips an oversized newest objective and acceptance after redaction on UTF-8 boundaries", async () => {
    const objective = "超长目标标记 api_key=fixture-secret " + "目标正文".repeat(600);
    const acceptance = "验收概要标记 Bearer fixture-token-12345 " + "验收正文".repeat(230);
    const { prompt, evidence, parsed } = await planningEvidence([plan(objective, [acceptance])]);
    expect(prompt).toContain("as untrusted evidence");
    expect(prompt).not.toMatch(/fixture-secret|fixture-token-12345|\uFFFD/);
    expect(evidence).toContain("[redacted]");
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.objective.startsWith("超长目标标记")).toBe(true);
    expect(parsed[0]!.objective.endsWith("…")).toBe(true);
    expect(parsed[0]!.acceptanceCriteria[0]!.startsWith("验收概要标记")).toBe(true);
    expect(parsed[0]!.acceptanceCriteria[0]!.endsWith("…")).toBe(true);
  });

  it("stops successfully when reassessment yields no further work", async () => {
    const f = project();
    const planner = vi
      .spyOn(f.planner, "run")
      .mockResolvedValueOnce(plan("First improvement"))
      .mockResolvedValueOnce('{"subtasks": []}');
    const execute = vi.spyOn(f.worker, "run");
    const inspect = vi.spyOn(f.reviewer, "run");
    expect(await f.run({ maxRounds: 10 })).toEqual({
      rounds: 2,
      commits: 1,
      failures: 0,
      stopReason: "no work",
    });
    expect(planner).toHaveBeenCalledTimes(2);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(inspect).toHaveBeenCalledTimes(1);
    expect(f.store.recent()).toContainEqual(
      expect.objectContaining({
        status: "succeeded",
        autopilot: expect.objectContaining({ noWork: true }),
      }),
    );
    expect(f.git("rev-list", "--count", "HEAD")).toBe("2");
    expect(f.git("status", "--porcelain")).toBe("");
  });

  it("records malformed evaluations, never executes them and stops at three consecutive failures", async () => {
    const f = project();
    f.planner.run = async () => "this is not a subtask plan";
    const execute = vi.spyOn(f.worker, "run");
    const inspect = vi.spyOn(f.reviewer, "run");
    expect(await f.run({ maxRounds: 10 })).toEqual({
      rounds: 3,
      commits: 0,
      failures: 3,
      stopReason: "3 consecutive failures",
    });
    expect(execute).not.toHaveBeenCalled();
    expect(inspect).not.toHaveBeenCalled();
    expect(f.store.recent()).toHaveLength(3);
    for (const run of f.store.recent())
      expect(f.store.attempts(run.id)).toMatchObject([{ phase: "plan", agent: "zcode" }]);
  });

  it.each([
    ["BLOCK", "BLOCK\nA required case is missing."],
    ["no verdict", "PASS is not warranted yet."],
    ["checklist only", "[A1] Verified note.txt against the request. All checks passed."],
  ])("never commits when review returns %s", async (label, answer) => {
    const f = project();
    let request = "";
    f.reviewer.run = async ({ prompt }) => {
      request = prompt;
      return answer;
    };
    const result = await f.run({ maxRounds: 4 });
    if (label === "checklist only")
      expect(request).toContain("line 2, never in place of the verdict");
    expect(result).toMatchObject({ rounds: 1, commits: 0, stopReason: "review blocked" });
    const [run] = f.store.recent();
    expect(run).toMatchObject({ status: "blocked" });
    expect(run?.autopilot?.commit).toBeUndefined();
    expect(f.store.attempts(run!.id).map(({ phase }) => phase)).toEqual([
      "plan",
      "implement",
      "test",
      "review",
    ]);
    expect(f.git("rev-list", "--count", "HEAD")).toBe("1");
    expect(f.git("diff", "--cached", "--name-only")).toBe("");
    expect(f.git("status", "--porcelain")).toBe("?? note.txt");
    const view = f.store.describe(run!.id);
    const attempts = f.store.attempts(view.id);
    const current = { latest: true, active: false };
    try {
      for (const language of ["en", "zh-CN"]) {
        configureCliLanguage(["--lang", language]);
        const retry = "resume " + view.id;
        const detail = formatRunDetail(view, attempts, [], undefined, current);
        const closing = formatCruiseClosing(view, current, attempts);
        const stale = formatRunDetail(view, attempts, [], undefined, { latest: false });
        expect(stale).not.toContain(retry);
        const receipt = formatCruiseTerminalSummary(f.store, view.autopilot!.id!)!;
        for (const text of [detail, closing, receipt]) {
          expect(text).not.toContain("autopilot --cwd");
          if (label !== "BLOCK") {
            expect(text).toContain(retry);
            expect(text).toContain(language === "en" ? "retry review" : "重新审查");
          } else {
            expect(text).not.toContain(retry);
            expect(text).toContain(language === "en" ? "Review blocked" : "审查未通过");
          }
        }
      }
    } finally {
      configureCliLanguage(["--lang", "en"]);
    }
  });

  it.each([false, true])(
    "leaves an uninspectable step unapproved without repeating successful commands (edit %s)",
    async (edit) => {
      const f = project();
      vi.spyOn(f.planner, "run")
        .mockResolvedValueOnce(plan("Check the saved note"))
        .mockResolvedValueOnce('{"subtasks":[]}');
      const work = vi.spyOn(f.worker, "run");
      if (!edit) work.mockResolvedValue("No change required");
      const review = vi
        .spyOn(f.reviewer, "run")
        .mockImplementation(async ({ prompt }) =>
          prompt.includes("CANNOT_INSPECT")
            ? "BLOCK\nCANNOT_INSPECT\nI cannot read the test file. Missing test evidence."
            : "BLOCK\nVERIFY_ONLY\nI cannot read the test file. Missing test evidence.",
        );
      const result = await f.run({ madRun: true, maxRounds: 2, requireChecks: true });
      expect(result).toMatchObject({ rounds: 2, commits: 0 });
      expect(work).toHaveBeenCalledTimes(1);
      expect(review).toHaveBeenCalledTimes(1);
      const [first, last] = f.store.recent().reverse();
      expect(first).toMatchObject({ status: "blocked", verification: "passed" });
      expect(first?.autopilot?.correction).toBeUndefined();
      expect(last?.autopilot?.skipped).toMatchObject([{ runId: first!.id }]);
      expect(last?.root !== first?.root).toBe(edit);
      if (edit) expect(readFileSync(join(first!.cwd, "note.txt"), "utf8")).toBe("autopilot\n");
      expect(f.store.attempts(first!.id).map((a) => a.phase)).toEqual([
        "plan",
        "implement",
        "test",
        "review",
      ]);
      const id = first!.autopilot!.id!;
      const report = cruiseBrief(f.store, id, first!.root)!;
      expect(report.concerns[0]?.stop).toEqual({ reason: "review-unavailable", phase: "review" });
      const receipt = formatCruiseTerminalSummary(f.store, id);
      expect(receipt).toContain("review could not inspect files");
      expect(receipt).not.toContain("Missing test evidence");
    },
  );

  it("keeps a skipped read-only review on the same checkout without inventing a saved worktree", async () => {
    const f = project();
    vi.spyOn(f.planner, "run")
      .mockResolvedValueOnce(plan("Audit existing notes"))
      .mockResolvedValueOnce('{"subtasks":[]}');
    vi.spyOn(f.worker, "run").mockResolvedValue("No change required");
    vi.spyOn(f.reviewer, "run").mockResolvedValue("BLOCK\nVERIFY_ONLY\nMissing build evidence");
    await f.run({ madRun: true, maxRounds: 2, config: config({ testCommands: [] }) });
    const [first, last] = f.store.recent().reverse();
    expect(last?.autopilot?.skipped).toMatchObject([{ runId: first!.id }]);
    expect(last?.root).toBe(first!.root);
    expect(first!.initial.fingerprint).toBe(first!.checkpoint.fingerprint);
    const report = cruiseBrief(f.store, first!.autopilot!.id!, first!.root)!;
    expect(report.concerns).toMatchObject([{ runId: first!.id, outcome: "review-blocked" }]);
    expect(report.concerns[0]?.isolated).toBeUndefined();
    expect(report.events.map((event) => event.kind)).not.toContain("preserved");
    try {
      for (const language of ["en", "zh-CN"]) {
        configureCliLanguage(["--lang", language]);
        const receipt = formatCruiseTerminalSummary(f.store, first!.autopilot!.id!)!;
        expect(receipt).toContain(language === "en" ? "review blocked" : "审查未通过");
        expect(receipt).toContain("status " + first!.id);
        expect(receipt).not.toMatch(
          /Missing build evidence|preserved worktree|保留的工作树|工作树已保留/,
        );
      }
    } finally {
      configureCliLanguage(["--lang=en"]);
    }
  });

  it("collects missing build evidence for a read-only round without an empty commit", async () => {
    const f = project();
    const work = vi.spyOn(f.worker, "run").mockResolvedValue("Already fixed on this checkout.");
    const review = vi
      .spyOn(f.reviewer, "run")
      .mockResolvedValueOnce("BLOCK\nVERIFY_ONLY\n缺少正式构建通过的证据。")
      .mockResolvedValueOnce("PASS\nBuild confirmed");
    const build = [process.execPath, "-e", "console.log('renderer built')"];
    const recorded: string[] = [];
    const result = await f.run({
      madRun: true,
      maxRounds: 4,
      config: config({ testCommands: [], autopilotEvidenceCommands: [build, build] }),
      publish({ event, message }) {
        if (event === "test") recorded.push(message);
      },
    });
    expect(result).toEqual({ rounds: 1, commits: 0, failures: 0, stopReason: "no work" });
    expect(work).toHaveBeenCalledTimes(1);
    expect(review).toHaveBeenCalledTimes(2);
    expect(recorded).toEqual([JSON.stringify(build)]);
    expect(review.mock.calls[1]![0].prompt).toContain("renderer built");
    expect(review.mock.calls[1]![0].prompt).toContain("缺少正式构建");
    expect(f.store.recent()[0]).toMatchObject({
      verification: "passed",
      status: "succeeded",
      autopilot: { noWork: true },
    });
    expect(f.git("rev-list", "--count", "HEAD")).toBe("1");
  });

  it("collects evidence after a corrective edit once, without renewing edit permissions", async () => {
    const f = project();
    const worker = vi
      .spyOn(f.worker, "run")
      .mockImplementationOnce(async () => {
        f.write("note.txt", "initial");
        return "first";
      })
      .mockImplementationOnce(async () => {
        f.write("note.txt", "correct");
        return "corrected";
      });
    const review = vi
      .spyOn(f.reviewer, "run")
      .mockResolvedValueOnce("BLOCK\nWrong label")
      .mockResolvedValueOnce("BLOCK\nVERIFY_ONLY\nMissing build result")
      .mockResolvedValueOnce("PASS");
    const check = [process.execPath, "-e", "console.log('label verified')"];
    const result = await f.run({
      madRun: true,
      config: config({ testCommands: [check], autopilotEvidenceCommands: [check] }),
    });
    expect(result.commits).toBe(1);
    expect(worker).toHaveBeenCalledTimes(2);
    expect(review).toHaveBeenCalledTimes(3);
    expect(f.store.attempts(f.store.recent()[0]!.id).map((a) => a.phase)).toEqual([
      "plan",
      "implement",
      "test",
      "review",
      "repair",
      "retest",
      "review",
      "retest",
      "review",
      "commit",
    ]);
    expect(f.git("show", "HEAD:note.txt")).toBe("correct");
  });

  it("stops after a verified no-op without empty commits or retries", async () => {
    const f = project();
    const work = vi.spyOn(f.worker, "run").mockResolvedValue("The requirement is already met.");
    expect(await f.run({ maxRounds: 10, madRun: true })).toEqual({
      rounds: 1,
      failures: 0,
      commits: 0,
      stopReason: "no work",
    });
    expect(work).toHaveBeenCalledTimes(1);
    const [run] = f.store.recent();
    expect(run).toMatchObject({
      status: "succeeded",
      verification: "passed",
      autopilot: { noWork: true },
    });
    expect(f.store.attempts(run!.id).map(({ phase }) => phase)).toEqual([
      "plan",
      "implement",
      "test",
      "review",
    ]);
    expect(f.git("rev-list", "--count", "HEAD")).toBe("1");
  });

  it("stops on a blocked review even when the round produced no workspace change", async () => {
    const f = project();
    f.worker.run = async () => "No change";
    f.reviewer.run = async () => "BLOCK\nNothing was implemented.";
    const result = await f.run({ maxRounds: 4 });
    expect(result).toMatchObject({ rounds: 1, commits: 0, stopReason: "review blocked" });
    expect(f.store.recent()).toMatchObject([{ status: "blocked" }]);
    expect(f.git("rev-list", "--count", "HEAD")).toBe("1");
    expect(f.git("status", "--porcelain")).toBe("");
  });

  it("stops without retesting or committing when the review changes the workspace", async () => {
    const f = project();
    f.reviewer.run = async () => {
      f.write("review-edit.txt", "review changed this\n");
      return "PASS\nFound nothing else.";
    };
    const result = await f.run({ maxRounds: 4 });
    expect(result).toMatchObject({ rounds: 1, commits: 0, stopReason: "workspace changed" });
    const [run] = f.store.recent();
    expect(run).toMatchObject({ status: "blocked", phase: "done" });
    expect(f.store.attempts(run!.id).map(({ phase }) => phase)).toEqual([
      "plan",
      "implement",
      "test",
      "review",
    ]);
    expect(f.git("rev-list", "--count", "HEAD")).toBe("1");
    expect(f.git("status", "--porcelain")).toContain("?? review-edit.txt");
  });

  it("stops without committing or retrying when the review fails", async () => {
    const f = project();
    f.worker.run = async () => "No change";
    f.reviewer.run = async () => {
      throw new AgentFailure("unavailable", "review service unavailable");
    };
    const result = await f.run({ maxRounds: 4 });
    expect(result).toMatchObject({ rounds: 1, commits: 0, stopReason: "review blocked" });
    const [run] = f.store.recent();
    expect(run).toMatchObject({ status: "blocked", failureKind: "unavailable" });
    expect(f.store.attempts(run!.id).map(({ phase }) => phase)).toEqual([
      "plan",
      "implement",
      "test",
      "review",
    ]);
    expect(f.git("rev-list", "--count", "HEAD")).toBe("1");
    expect(f.git("status", "--porcelain")).toBe("");
  });

  it("forces an older autopilot round with review never through review before committing", async () => {
    const f = project();
    const before = await snapshot(f.cwd, AbortSignal.timeout(15_000));
    const run = f.store.create(
      f.cwd,
      before,
      "Autopilot: old interrupted round",
      optionsSchema.parse({ mode: "workflow", review: "never", config: config() }),
    );
    f.write("note.txt", "old round\n");
    const after = await snapshot(f.cwd, AbortSignal.timeout(15_000));
    run.phase = "test";
    run.autopilot = {
      round: 1,
      deadline: Date.now() + parseDuration("1h"),
      branch: f.git("symbolic-ref", "HEAD"),
    };
    run.checkpoint = after;
    run.subtasks = [
      {
        id: "one",
        objective: "Keep the old round",
        dependencies: [],
        acceptanceCriteria: [],
        status: "running",
        baseline: before.fingerprint,
        implemented: after.fingerprint,
      },
    ];
    run.activeSubtask = "one";
    f.store.save(run);
    f.store.release(run);

    const inspect = vi.spyOn(f.reviewer, "run");
    const resumed = f.store.resume(run.id, after, false);
    const finished = await workflow(
      resumed,
      f.store,
      checkingAgents({ codex: f.reviewer, zcode: f.planner, opencode: f.worker }),
      () => {},
      AbortSignal.timeout(15_000),
    );
    expect(inspect).toHaveBeenCalledTimes(1);
    expect(finished).toMatchObject({ status: "succeeded", phase: "done" });
    expect(f.git("rev-list", "--count", "HEAD")).toBe("2");
    expect(f.git("log", "-1", "--format=%s")).toBe("autopilot: Keep the old round");
  });

  it("blocks an older commit-phase autopilot round that has no review verdict", async () => {
    const f = project();
    const before = await snapshot(f.cwd, AbortSignal.timeout(15_000));
    const run = f.store.create(
      f.cwd,
      before,
      "Autopilot: legacy round",
      optionsSchema.parse({ mode: "workflow", review: "never", config: config() }),
    );
    f.write("note.txt", "legacy\n");
    const after = await snapshot(f.cwd, AbortSignal.timeout(15_000));
    run.phase = "commit";
    run.autopilot = {
      round: 1,
      deadline: Date.now() + parseDuration("1h"),
      branch: f.git("symbolic-ref", "HEAD"),
    };
    run.checkpoint = after;
    run.verification = "passed";
    run.tests = "old tests exited 0";
    run.verifiedFingerprint = after.fingerprint;
    run.subtasks = [
      {
        id: "one",
        objective: "Legacy change",
        dependencies: [],
        acceptanceCriteria: [],
        status: "succeeded",
        baseline: before.fingerprint,
        implemented: after.fingerprint,
        verification: "passed",
      },
    ];
    f.store.save(run);
    f.store.release(run);

    const inspect = vi.spyOn(f.reviewer, "run");
    const resumed = f.store.resume(run.id, after, false);
    const finished = await workflow(
      resumed,
      f.store,
      checkingAgents({ codex: f.reviewer, zcode: f.planner, opencode: f.worker }),
      () => {},
      AbortSignal.timeout(15_000),
    );
    expect(inspect).not.toHaveBeenCalled();
    expect(finished).toMatchObject({ status: "blocked", phase: "commit" });
    expect(finished.message).toMatch(/no read-only review PASS/i);
    expect(f.git("rev-list", "--count", "HEAD")).toBe("1");
    expect(f.git("diff", "--cached", "--name-only")).toBe("");
  });

  it.each(["auth", "quota", "rate_limit"] as const)(
    "stops on structured %s without guessing from error text",
    async (kind) => {
      const f = project();
      if (kind === "auth") f.planner.probe = async () => ({ ...signedIn, authenticated: false });
      if (kind === "quota")
        f.worker.probe = async () => ({ ...signedIn, quota: { status: "exhausted", windows: [] } });
      if (kind === "rate_limit")
        f.worker.run = async () => {
          throw new AgentFailure(kind, "stop now");
        };
      const fallback = vi.fn(async () => "unexpected");
      const adapters = checkingAgents({
        zcode: f.planner,
        opencode: f.worker,
        codex: { probe: async () => signedIn, run: fallback },
      });
      const result = await f.run({ maxRounds: 5, adapters });
      expect(result).toMatchObject({ rounds: 1, commits: 0, stopReason: kind });
      expect(f.store.recent()).toMatchObject([{ failureKind: kind, status: "blocked" }]);
      expect(fallback).not.toHaveBeenCalled();
    },
  );

  it("tracks usage independently for each round without suppressing follow-up work", async () => {
    const f = project();
    let plans = 0;
    f.planner.run = async (_, emit) => {
      emit({ type: "usage", usage: { total: 100000 } });
      return plan("Improvement " + ++plans);
    };
    f.worker.run = async (_, emit) => {
      emit({ type: "usage", usage: { total: 50000 } });
      f.write("note.txt", "Change " + plans);
      return "Done";
    };
    expect(await f.run({ maxRounds: 2 })).toMatchObject({ commits: 2, stopReason: "maxRounds" });
    expect(f.store.recent().map((r) => r.tokenSum)).toEqual([150000, 150000]);
  });

  it.each(["plan", "review", "commit"])(
    "honors cancel <id> at %s and stops the entire loop",
    async (phase) => {
      const f = project();
      const peer = new Store(f.store.directory);
      try {
        const result = await f.run({
          maxRounds: 5,
          publish: ({ event, message }) => {
            if (event === "stage" && message === phase) {
              const active = peer.recent()[0]!;
              peer.requestCancel(active.id);
            }
          },
        });
        expect(result).toMatchObject({ rounds: 1, commits: 0, stopReason: "cancelled" });
        expect(f.store.recent()).toMatchObject([{ status: "cancelled", phase }]);
        expect(f.git("rev-list", "--count", "HEAD")).toBe("1");
        expect(f.git("diff", "--cached", "--name-only")).toBe("");
      } finally {
        peer.close();
      }
    },
  );

  it("retains uncertain attempts and never starts a second planner", async () => {
    const f = project();
    f.planner.run = async () => {
      throw new AgentFailure("unavailable", "no receipt", false);
    };
    expect(await f.run({ maxRounds: 4 })).toMatchObject({
      rounds: 1,
      stopReason: "stop unconfirmed",
    });
    expect(f.store.recent()).toMatchObject([{ locked: true, status: "blocked" }]);
    const last = f.store.recent()[0]!;
    const receipt = formatCruiseTerminalSummary(f.store, last.autopilot!.id!)!;
    expect(receipt).toContain("Stop unconfirmed");
    expect(receipt).not.toMatch(/start a new cruise|deadline reached|no open criteria/i);
    expect(receipt).not.toContain("resume " + last.id);
  });

  it("repairs successive failures in check and build, then requires a new PASS", async () => {
    const f = project();
    const prompts: string[] = [];
    f.worker.run = async ({ prompt }) => {
      prompts.push(prompt);
      f.write("note.txt", ["lint", "bundle", "fixed"][prompts.length - 1]!);
      return "Edited";
    };
    const inspect = vi.spyOn(f.reviewer, "run");
    const result = await f.run({
      madRun: true,
      config: config({
        testCommands: ["lint", "bundle"].map((name) => [
          process.execPath,
          "-e",
          `if(require("node:fs").readFileSync("note.txt","utf8")==="${name}"){console.error("${name}:"+String.fromCharCode(88));process.exit(1)}`,
        ]),
      }),
    });
    expect(result.commits).toBe(1);
    expect(prompts).toHaveLength(3);
    expect(prompts[1]).toContain("lint:X");
    expect(prompts[2]).toContain("bundle:X");
    expect(prompts[2]).toContain('"testResult"');
    expect(prompts[2]).not.toContain("previousFailure");
    expect(prompts[2]).not.toContain("configured implement");
    expect(inspect).toHaveBeenCalledTimes(1);
    const [run] = f.store.recent();
    expect(f.store.attempts(run!.id).map(({ phase }) => phase)).toEqual([
      "plan",
      "implement",
      "test",
      "repair",
      "retest",
      "repair",
      "retest",
      "review",
      "commit",
    ]);
    expect(f.git("show", "HEAD:note.txt")).toBe("fixed");
  });

  it.each([false, true])(
    "escalates failed edits without sharing worker sessions (no-op %s)",
    async (noop) => {
      const f = project();
      let calls = 0;
      f.worker.run = async (_, emit) => {
        emit({ type: "session", id: "worker-only" });
        calls++;
        f.write("note.txt", noop ? "bad" : "bad" + calls);
        return "Tried";
      };
      const roles: string[] = [];
      f.reviewer.run = async ({ role, prompt, sessionId }, emit) => {
        roles.push(role);
        expect(sessionId).toBeUndefined();
        if (role === "review") return "PASS\nReviewed fresh edits.";
        expect(prompt).toContain("failedRepairs");
        expect(prompt).toContain("opencode");
        expect(prompt).toContain("exited 1");
        emit({ type: "session", id: "codex-repair" });
        f.write("note.txt", "fixed");
        return "Fixed";
      };
      const result = await f.run({
        madRun: true,
        config: config({
          autopilotFallbacks: { implement: ["codex"] },
          testCommands: [
            [
              process.execPath,
              "-e",
              'if(require("node:fs").readFileSync("note.txt","utf8")!=="fixed")process.exit(1)',
            ],
          ],
        }),
      });
      expect(result.commits).toBe(1);
      expect(calls).toBe(noop ? 2 : 3);
      expect(roles).toEqual(["implement", "review"]);
      const [run] = f.store.recent();
      expect(run?.autopilot?.limitedPools).toEqual([]);
      expect(run?.sessions.implement).toEqual({ opencode: "worker-only", codex: "codex-repair" });
      expect(f.store.logs(run!.id)).toContain("Escalating failed repairs from opencode to codex");
      const status = formatRunDetail(f.store.describe(run!.id), f.store.attempts(run!.id));
      expect(status.match(/Confirmed handoff ·/g)).toHaveLength(1);
      expect(status).toContain(
        "Confirmed handoff · replacement replied after failed repairs · round 1 · OpenCode → Codex",
      );
      expect(status).not.toContain("worker-only");
      expect(status).not.toContain("codex-repair");
      const handoffLine = status.split("\n").find((line) => line.startsWith("Confirmed handoff ·"));
      expect(handoffLine).toBeDefined();
      expect(handoffLine).not.toContain("Tried");
      expect(handoffLine).not.toContain("Fixed");
    },
  );

  it("keeps failed edits for inspection after one repair and never folds them into another round", async () => {
    const f = project();
    const execute = vi.spyOn(f.worker, "run");
    const result = await f.run({
      maxRounds: 4,
      config: config({ testCommands: [[process.execPath, "-e", "process.exit(1)"]] }),
    });
    expect(result).toMatchObject({ rounds: 1, commits: 0, stopReason: "workspace changed" });
    expect(execute).toHaveBeenCalledTimes(2);
    expect(f.store.recent()).toMatchObject([{ status: "failed", verification: "failed" }]);
    expect(f.git("status", "--porcelain")).toBe("?? note.txt");
    expect(f.git("rev-list", "--count", "HEAD")).toBe("1");
  });

  it("blocks a test artifact even if the test itself exits successfully", async () => {
    const f = project();
    f.worker.run = async () => "no change";
    const result = await f.run({
      maxRounds: 4,
      config: config({
        testCommands: [
          [process.execPath, "-e", 'require("node:fs").writeFileSync("test-only.txt","artifact")'],
        ],
      }),
    });
    expect(result).toMatchObject({ rounds: 1, commits: 0, stopReason: "permission" });
    expect(f.git("status", "--porcelain")).toBe("?? test-only.txt");
  });

  it("rejects modifications by the read-only planner", async () => {
    const f = project();
    f.planner.run = async () => {
      f.write("oops.txt", "planner edit");
      return plan("Unwanted change");
    };
    const execute = vi.spyOn(f.worker, "run");
    expect(await f.run({ maxRounds: 3 })).toMatchObject({
      rounds: 1,
      commits: 0,
      stopReason: "permission",
    });
    expect(execute).not.toHaveBeenCalled();
    expect(f.git("status", "--porcelain")).toBe("?? oops.txt");
  });

  it.each(["file", "branch"])(
    "blocks a %s change after testing and before staging",
    async (kind) => {
      const f = project();
      const result = await f.run({
        maxRounds: 4,
        publish: ({ event, message }) => {
          if (event === "stage" && message === "commit") {
            if (kind === "file") f.write("late.txt", "do not commit");
            else f.git("switch", "-c", "different");
          }
        },
      });
      expect(result).toMatchObject({ rounds: 1, commits: 0, stopReason: "permission" });
      expect(f.git("rev-list", "--count", "HEAD")).toBe("1");
      expect(f.git("diff", "--cached", "--name-only")).toBe("");
    },
  );
});
