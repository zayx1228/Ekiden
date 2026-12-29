import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { config, plan, signedIn } from "./helpers/cruise-agents.js";

import { AgentFailure } from "../src/adapters/types.js";
import {
  parseDuration,
  resumeAutopilot,
  runAutopilot,
  type AutopilotOptions,
} from "../src/autopilot.js";
import { optionsSchema } from "../src/config.js";
import type { Suggestion } from "../src/next-steps.js";
import { desktopCruises } from "../src/desktop/cruise-detail.js";
import { formatCruiseClosing, formatRunDetail } from "../src/report.js";
import { formatCruiseTerminalSummary } from "../src/cruise-terminal.js";
import { Store } from "../src/store.js";
import { workflow } from "../src/workflow.js";
import { snapshot } from "../src/workspace.js";
import { canRetrySetup } from "../src/worktree-setup.js";
import { checkingAgents, specFor, type Unregistered } from "./helpers/agents.js";
import { reuseCruiseProbes } from "./helpers/cruise-probes.js";
import { cruiseDirectory, cruiseRepository } from "./helpers/cruise-repository.js";

vi.setConfig({ testTimeout: 240_000 });

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function project() {
  const { root, cwd, path, write, git } = cruiseRepository("Cruise fixture notes.");
  reuseCruiseProbes(cwd);

  const directory = join(root, "state");
  let store = new Store(directory);
  onTestFinished(() => store.close());

  const planner: Unregistered = {
    probe: async () => signedIn,
    run: async () => plan("First improvement"),
  };
  const worker: Unregistered = {
    probe: async () => signedIn,
    run: async () => {
      write("note.txt", "autopilot\n");
      return "Wrote note.txt";
    },
  };
  const reviewer: Unregistered = {
    probe: async () => signedIn,
    run: async () => "PASS\nRead-only review found no blocking issue.",
  };
  const all = () => checkingAgents({ zcode: planner, opencode: worker, codex: reviewer });
  const run = (overrides: Partial<AutopilotOptions> = {}) =>
    runAutopilot({
      cwd,
      store,
      duration: parseDuration("5h"),
      maxRounds: 1,
      publish: () => {},
      ...overrides,
      config: overrides.config ?? config(),
      adapters: overrides.adapters ?? all(),
      signal: overrides.signal ?? AbortSignal.timeout(35_000),
    });
  const reopen = () => {
    store.close();
    store = new Store(directory);
    return store;
  };
  return {
    root,
    cwd,
    path,
    write,
    git,
    get store() {
      return store;
    },
    reopen,
    all,
    run,
    planner,
    worker,
    reviewer,
  };
}

describe("autopilot cruise resume", () => {
  it("restarts a capable planner with restricted tools and no inherited session", async () => {
    const f = project();
    f.planner.run = async (_, emit) => {
      emit({ type: "session", id: "legacy-plan" });
      return JSON.stringify({ subtasks: [], needsInput: "Which view?" });
    };
    expect((await f.run()).stopReason).toBe("needs input");
    const [run] = f.reopen().recent();
    expect(run?.sessions.plan?.zcode).toBe("legacy-plan");
    const spec = specFor("zcode");
    const isolated = {
      ...spec,
      capabilities: { ...spec.capabilities, readOnlyPlanning: true },
    };
    f.planner.run = async (request, emit) => {
      expect(request.readOnlyPlanning).toBe(true);
      for (const key of [
        "sessionId",
        "tools",
        "channel",
        "sample",
        "confirmCommand",
        "onCommandSuccess",
      ])
        expect(request).not.toHaveProperty(key);
      expect(request.prompt).toContain("Search view");
      emit({ type: "session", id: "unexpected-native-session" });
      return plan("Update search");
    };
    f.worker.run = async (request) => {
      expect(request.readOnlyPlanning).toBeUndefined();
      f.write("note.txt", "search");
      return "Done";
    };
    const result = await resumeAutopilot({
      run: run!,
      store: f.store,
      adapters: checkingAgents({
        zcode: { ...f.planner, spec: isolated },
        opencode: f.worker,
        codex: f.reviewer,
      }),
      signal: AbortSignal.timeout(35_000),
      publish: () => {},
      answer: { index: 0, text: "Search view" },
    });
    expect(result.commits).toBe(1);
    expect(f.store.get(run!.id).sessions.plan?.zcode).toBeUndefined();
    expect(JSON.stringify(f.store.attempts(run!.id))).not.toContain("unexpected-native-session");
  });

  it("shows the shared round timer at review without extending it after a repair", async () => {
    const f = project();
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const observed: string[] = [];
    const cutoffs: (number | undefined)[] = [];
    function inspect() {
      const [row] = f.store.cruiseRuns(1, 0, undefined, {});
      const attempts = f.store.attempts(row!.id);
      observed.push(formatRunDetail(row!, attempts));
      cutoffs.push(desktopCruises(f.store, [row!])[0]!.stage?.roundExpiresAt);
    }
    let calls = 0;
    f.worker.run = async () => {
      inspect();
      vi.advanceTimersByTime(++calls === 1 ? 6_000 : 2_000);
      f.write("note.txt", "draft " + calls);
      return "changed";
    };
    let reviews = 0;
    f.reviewer.run = async () => {
      inspect();
      return ++reviews === 1 ? "BLOCK\nAdd an example" : "PASS";
    };
    expect((await f.run({ config: config({ timeoutSeconds: 10 }), madRun: true })).commits).toBe(1);
    inspect();
    expect(cutoffs).toEqual([now + 10_000, now + 4_000, now + 4_000, now + 2_000, undefined]);
    for (const [index, seconds] of [10, 4, 4, 2].entries()) {
      expect(observed[index]).toContain("Round timer · about " + seconds + "s remaining");
      expect(observed[index]).toContain(new Date(now + parseDuration("5h")).toISOString());
    }
    expect(observed.at(-1)).not.toContain("Round timer");
  });

  it.each(["test", "retest"] as const)(
    "never replays a previously inferred package script when resuming %s",
    async (phase) => {
      const f = project();
      const signal = AbortSignal.timeout(35_000);
      const before = await snapshot(f.cwd, signal);
      const run = f.store.create(
        f.cwd,
        before,
        "Prepare slides",
        optionsSchema.parse({
          mode: "workflow",
          review: "always",
          config: config({ testCommands: [[process.execPath, "-e", "process.exit(23)"]] }),
        }),
        undefined,
        undefined,
        {
          id: "inferred",
          round: 1,
          deadline: Date.now() + 60_000,
          maxRounds: 1,
          branch: f.git("symbolic-ref", "HEAD"),
        },
      );
      f.write("slides.md", "# Outline");
      run.checkpoint = await snapshot(f.cwd, signal);
      Object.assign(run.options, { defaultTestScript: "old package script" });
      run.phase = phase;
      run.activeSubtask = "one";
      run.subtasks = [
        {
          id: "one",
          objective: "Outline slides",
          status: "running",
          dependencies: [],
          acceptanceCriteria: [],
          baseline: before.fingerprint,
          implemented: run.checkpoint.fingerprint,
        },
      ];
      run.implementation = "Wrote slides.md";
      if (phase === "retest") run.verification = "failed";
      f.store.save(run);
      f.store.release(run);
      const store = f.reopen();
      expect(store.latestCruiseRun("inferred")?.options.config.testCommands).toBeUndefined();
      const recovered = store.get(run.id);
      expect(recovered.options.config.testCommands).toBeUndefined();
      const result = await resumeAutopilot({
        run: recovered,
        adapters: f.all(),
        store,
        automatic: true,
        publish: () => {},
        signal,
      });
      expect(result.commits).toBe(phase === "test" ? 1 : 0);
      expect(store.attempts(run.id).map((a) => a.phase)).toEqual(
        phase === "test" ? ["review", "commit"] : [],
      );
      expect(store.get(run.id).verification).toBe(phase === "test" ? "agent" : "failed");
    },
  );

  it.each(["supervised", "manual", "interactive", "unsafe", "permission", "modified"] as const)(
    "distinguishes an interrupted read-only review from a verdict (%s)",
    async (mode) => {
      const f = project();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      const plans = vi
        .spyOn(f.planner, "run")
        .mockResolvedValueOnce(plan("Improve index"))
        .mockResolvedValueOnce(mode === "manual" ? '{"subtasks":[]}' : plan("Keyboard guide"));
      const edit = vi.spyOn(f.worker, "run").mockImplementation(async ({ cwd, prompt }) => {
        writeFileSync(
          join(cwd, prompt.includes("Keyboard guide") ? "keys.txt" : "index.txt"),
          "draft",
        );
        return "Saved draft";
      });
      const review = vi
        .spyOn(f.reviewer, "run")
        .mockImplementationOnce(async ({ cwd }, _emit, signal) => {
          if (mode === "modified") writeFileSync(join(cwd, "index.txt"), "reviewer edit");
          vi.advanceTimersByTime(10_000);
          expect(signal.aborted).toBe(true);
          if (mode === "permission") throw new AgentFailure("permission", "Not allowed");
          throw new AgentFailure("interrupted", "Review interrupted", mode !== "unsafe");
        })
        .mockResolvedValueOnce("PASS");
      const worker = new Store(f.store.directory, "watch-review");
      onTestFinished(() => worker.close());
      const result = await f.run({
        store: worker,
        config: config({ timeoutSeconds: 10 }),
        task: "Improve documentation",
        maxRounds: 2,
        worktree: true,
        madRun: true,
        collaboration: true,
        unattended: mode !== "interactive",
        requireChecks: true,
      });
      const first = worker.recent()[0]!;
      expect(first).toMatchObject({ phase: "review", status: "blocked", failureKind: "timeout" });
      expect(first.review).toBeUndefined();
      expect(first.autopilot?.commit).toBeUndefined();
      expect(plans).toHaveBeenCalledTimes(1);
      expect(edit).toHaveBeenCalledTimes(1);
      expect(review).toHaveBeenCalledTimes(1);
      if (mode !== "supervised" && mode !== "manual") {
        expect(result.stopReason).toBe(mode === "unsafe" ? "stop unconfirmed" : "timeout");
        return;
      }
      expect(result.stopReason).toBe("isolate");
      const finished = await resumeAutopilot({
        run: first,
        store: f.store,
        adapters: f.all(),
        automatic: mode === "supervised",
        publish: () => {},
        signal: new AbortController().signal,
      });
      expect(finished.commits).toBe(1);
      expect(review).toHaveBeenCalledTimes(2);
      if (mode === "manual") {
        expect(edit).toHaveBeenCalledTimes(1);
        expect(f.store.get(first.id).autopilot?.commit).toBeTruthy();
        return;
      }
      const next = f.store.recent()[0]!;
      expect(next.cwd).not.toBe(first.cwd);
      expect(next.autopilot?.skipped).toEqual([{ runId: first.id, objective: "Improve index" }]);
      expect(next.autopilot?.deadline).toBe(first.autopilot?.deadline);
      expect(f.store.get(first.id).autopilot?.commit).toBeUndefined();
      expect(readFileSync(join(first.cwd, "index.txt"), "utf8")).toBe("draft");
      expect(f.git("diff", "--name-only", first.initial.head, next.autopilot!.commit!)).toBe(
        "keys.txt",
      );
    },
  );

  it.each([
    "isolate",
    "supervised",
    "permission",
    "auth",
    "manual",
    "limit",
    "interactive",
    "unsafe",
    "cancel",
    "direct",
    "expired",
    "stale",
  ] as const)(
    "only parks an interrupted repair after a confirmed isolated timeout (%s)",
    async (mode) => {
      const f = project();
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      const controller = new AbortController();
      const plans = vi
        .spyOn(f.planner, "run")
        .mockResolvedValueOnce(plan("Repair the index"))
        .mockResolvedValueOnce(
          mode === "manual" ? '{"subtasks":[]}' : plan("Document keyboard shortcuts"),
        );
      const prompts: string[] = [];
      f.worker.run = async ({ cwd, prompt }, _emit, signal) => {
        const writes = prompts.push(prompt);
        if (writes === 1) {
          vi.advanceTimersByTime(2_000);
          writeFileSync(join(cwd, "index.txt"), "draft");
          return "First draft";
        }
        if (writes === 2) {
          writeFileSync(join(cwd, "index.txt"), "partial repair");
          if (mode === "cancel") controller.abort();
          if (mode === "expired") clock.mockReturnValue(now + parseDuration("5h"));
          vi.advanceTimersByTime(10_000);
          expect(signal.aborted).toBe(true);
          if (mode === "permission") throw new AgentFailure("permission", "Command rejected");
          if (mode === "auth") throw new AgentFailure("auth", "Sign in required");
          throw new AgentFailure("interrupted", "Agent interrupted", mode !== "unsafe");
        }
        if (mode === "manual") {
          writeFileSync(join(cwd, "index.txt"), "finished");
          return "Finished the repair";
        }
        writeFileSync(join(cwd, "keys.txt"), "independent");
        return "Added shortcuts";
      };
      const review = vi
        .spyOn(f.reviewer, "run")
        .mockResolvedValueOnce("BLOCK\nCorrect the index")
        .mockResolvedValueOnce("PASS");
      const worker =
        mode === "supervised" || mode === "manual"
          ? new Store(f.store.directory, "worker-one")
          : f.store;
      if (worker !== f.store) onTestFinished(() => worker.close());
      const launch = () =>
        f.run({
          store: worker,
          config: config({ timeoutSeconds: 10 }),
          signal: controller.signal,
          task: "Repair the index and document keyboard shortcuts",
          maxRounds: mode === "limit" ? 1 : 2,
          worktree: mode !== "direct",
          madRun: true,
          collaboration: true,
          unattended: mode !== "interactive",
          requireChecks: true,
          publish({ event, message }) {
            if (mode === "stale" && event === "result" && message.includes("timed out")) {
              const latest = f.store.recent()[0]!;
              writeFileSync(join(latest.cwd, "external.txt"), "outside edit");
            }
          },
        });
      if (mode === "stale") await expect(launch()).rejects.toThrow(/changed before handoff/);
      else {
        const stage = await launch();
        if (mode === "limit") expect(stage.stopReason).toBe("maxRounds");
        if (worker !== f.store) {
          expect(stage.stopReason).toBe("isolate");
          const previous = worker.recent()[0]!;
          expect(previous.locked).toBeFalsy();
          expect(prompts.length).toBe(2);
          const resume = () =>
            resumeAutopilot({
              run: previous,
              store: f.store,
              adapters: f.all(),
              automatic: mode === "supervised",
              publish: () => {},
              signal: controller.signal,
            });
          await resume();
          if (mode === "manual") {
            expect(f.store.get(previous.id).autopilot?.commit).toBeDefined();
            expect(
              f.store
                .attempts(previous.id)
                .some((a) => a.phase === "repair" && a.state === "succeeded"),
            ).toBe(true);
            expect(
              f.store.attempts(previous.id).filter((a) => a.phase === "implement"),
            ).toHaveLength(1);
            return;
          }
        }
      }
      const rows = f.reopen().recent();
      const first = rows.at(-1)!;
      expect(first.autopilot?.commit).toBeUndefined();
      expect(readFileSync(join(first.cwd, "index.txt"), "utf8")).toBe("partial repair");
      expect(first.failureKind).toBe("timeout");
      if (mode === "unsafe") expect(first.locked).toBe(true);
      if (mode === "permission" || mode === "auth")
        expect(f.store.attempts(first.id).at(-1)?.failureKind).toBe(mode);
      if (mode !== "isolate" && mode !== "supervised") {
        expect(rows).toHaveLength(1);
        expect(plans).toHaveBeenCalledTimes(1);
        expect(prompts.length).toBe(2);
        return;
      }
      expect(first).toMatchObject({ phase: "repair", status: "blocked" });
      const summary = formatCruiseTerminalSummary(f.store, first.autopilot!.id!)!;
      const issue = summary.split("\n").find((line) => line.includes("status " + first.id));
      expect(issue).toContain("timeout");
      expect(issue).not.toContain("review blocked");
      expect(f.store.attempts(first.id).at(-1)).toMatchObject({
        phase: "repair",
        state: "interrupted",
      });
      expect(rows).toHaveLength(2);
      expect(prompts).toHaveLength(3);
      expect(plans.mock.calls[0]![0].prompt).toContain("Round timer · 10s remaining");
      expect(prompts[0]).toContain("Round timer · 10s remaining");
      expect(review.mock.calls[0]![0].prompt).toContain("Round timer · 8s remaining");
      expect(prompts[1]).toContain("Round timer · 8s remaining");
      expect(prompts[2]).toContain("Round timer · 10s remaining");
      expect(review).toHaveBeenCalledTimes(2);
      const next = rows[0]!;
      expect(next.cwd).not.toBe(first.cwd);
      expect(next.autopilot?.skipped).toEqual([{ runId: first.id, objective: "Repair the index" }]);
      expect(next.autopilot?.deadline).toBe(first.autopilot?.deadline);
      expect(next.initial.head).toBe(first.initial.head);
      expect(next.verification).toBe("passed");
      expect(plans.mock.calls[1]![0].prompt).toContain(
        'Exclude these failed objectives: ["Repair the index"]',
      );
      expect(f.git("diff", "--name-only", first.initial.head, next.autopilot!.commit!)).toBe(
        "keys.txt",
      );
    },
  );

  it.each([false, true])(
    "keeps the edit across a confirmed repair stop and no-op continuation (legacy %s)",
    async (legacy) => {
      const f = project();
      let edits = 0;
      f.worker.run = async () => {
        if (++edits === 1) {
          f.write("note.txt", "broken");
          return "initial change";
        }
        if (edits === 2) {
          f.write("note.txt", "fixed");
          throw new AgentFailure("permission", "Optional check refused", true);
        }
        return "Confirmed the existing fix";
      };
      const first = await f.run({
        madRun: true,
        config: config({
          testCommands: [
            [
              process.execPath,
              "-e",
              "process.exit(require('fs').readFileSync('note.txt','utf8') === 'fixed' ? 0 : 1)",
            ],
          ],
        }),
      });
      expect(first).toMatchObject({ commits: 0, stopReason: "permission" });
      const [row] = f.store.recent();
      const stopped = f.store.get(row!.id);
      expect(stopped.phase).toBe("repair");
      expect(stopped.autopilot?.repairBaseline).toBe(stopped.subtasks?.[0]?.implemented);
      expect(stopped.autopilot?.repairBaseline).not.toBe(stopped.checkpoint.fingerprint);
      const resume = (automatic = false) => {
        const store = f.reopen();
        if (legacy && !automatic && edits === 2) {
          const open = store.resume.bind(store);
          vi.spyOn(store, "resume").mockImplementationOnce((...args) => {
            const run = open(...args);
            delete run.autopilot!.repairBaseline;
            return run;
          });
        }
        return resumeAutopilot({
          run: store.get(stopped.id),
          adapters: f.all(),
          store,
          automatic,
          publish: () => {},
          signal: AbortSignal.timeout(35_000),
        });
      };
      expect(await resume(true)).toMatchObject({ commits: 0, stopReason: "round not resumable" });
      if (legacy) {
        expect(await resume()).toMatchObject({ commits: 0, stopReason: "permission" });
        expect(f.store.get(stopped.id).phase).toBe("commit");
        expect(await resume(true)).toMatchObject({ commits: 0, stopReason: "round not resumable" });
      }
      expect(await resume()).toMatchObject({ rounds: 1, commits: 1 });
      const final = f.store.get(stopped.id);
      expect(final.autopilot?.repairBaseline).toBeUndefined();
      expect(final.subtasks?.[0]?.implemented).toBe(final.verifiedFingerprint);
      expect(f.git("show", "HEAD:note.txt")).toBe("fixed");
      const attempts = f.store.attempts(stopped.id);
      expect(attempts.slice(-4).map((a) => a.phase)).toEqual([
        "repair",
        "retest",
        "review",
        "commit",
      ]);
      expect(attempts.filter((a) => a.phase === "review")).toHaveLength(legacy ? 2 : 1);
    },
  );

  it.each(["timeout", "quota", "expired"])(
    "does not skip setup or start a late plan after isolation (%s)",
    async (mode) => {
      const f = project();
      const start = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(start);
      const duration = parseDuration("1m");
      const deadline = start + duration;
      // Drive only the run deadline. Real Git startup time must not consume
      // the simulated ten seconds before the isolated setup has even started.
      // The external AbortSignal and the subprocesses still run in real time.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      const planner = vi.spyOn(f.planner, "run");
      const probes = vi.spyOn(f.planner, "probe");
      if (mode === "quota") {
        probes.mockResolvedValueOnce(signedIn).mockResolvedValueOnce({
          ...signedIn,
          quota: { status: "exhausted", windows: [] },
        });
      }
      const result = await f.run({
        duration,
        madRun: true,
        maxRounds: 4,
        config: config({
          // Test the cruise cutoff and the round timeout independently.
          timeoutSeconds: mode === "timeout" ? 10 : 90,
          testCommands: [[process.execPath, "-e", "process.exit(1)"]],
          autopilotWorktreeSetup: [
            [
              process.execPath,
              "-e",
              mode === "timeout" ? "setTimeout(()=>{},30000)" : "process.exit(0)",
            ],
          ],
        }),
        publish({ event }) {
          if (event === "worktree-setup") {
            if (mode === "timeout") {
              // The command is spawned synchronously after the setup event.
              queueMicrotask(() => vi.advanceTimersByTime(10_000));
            } else clock.mockReturnValue(mode === "expired" ? deadline : deadline - 10);
          }
          if (event === "quota-wait") clock.mockReturnValue(deadline);
        },
      });
      expect(result).toMatchObject({ rounds: 2, commits: 0 });
      expect(planner).toHaveBeenCalledTimes(1);
      const latest = f.store.recent()[0]!;
      const attempts = f.store.attempts(latest.id);
      expect(attempts.map((a) => a.phase)).toEqual(["test"]);
      const context = { latest: true };
      const closing = formatCruiseClosing(latest, context, attempts)!;
      expect(formatRunDetail(latest, attempts, [], undefined, context)).toContain(closing);
      if (mode === "timeout") {
        expect(result.stopReason).toBe("worktree setup failed");
        expect(latest.failureKind).toBe("timeout");
        expect(latest.autopilot?.prepareWorktree).toBe(true);
        expect(closing).toContain("Round timed out");
      } else {
        expect(result.stopReason).toBe("deadline");
        expect(latest.autopilot?.prepareWorktree).toBeUndefined();
        expect(closing).toContain("Deadline reached");
        expect(closing).not.toContain("Round blocked");
        if (mode === "quota") {
          expect(f.store.logs(latest.id)).toContain("retrying from first choice in 1s");
          const submitted = { id: "sent", phase: "plan", state: "interrupted" } as const;
          const probe = { ...submitted, beforeTurn: true };
          expect(formatCruiseClosing(latest, context, [...attempts, probe])).toBe(closing);
          expect(formatCruiseClosing(latest, context, [...attempts, submitted])).not.toContain(
            "Deadline reached",
          );
        }
      }
    },
  );

  it.each(["EBUSY", "ERR_PNPM_NO_OFFLINE_TARBALL"])(
    "resumes only the failed setup step before dispatching the planner (%s)",
    async (failure) => {
      const f = project();
      const steps = join(f.root, "setup-calls.txt");
      const setup = (step: string) => [
        process.execPath,
        "-e",
        "const fs=require('node:fs'); const log=process.argv[1]; const step=process.argv[2];" +
          "fs.appendFileSync(log,step); if(fs.readFileSync(log,'utf8')==='ab'){console.error(process.argv[3]); process.exit(1)}",
        steps,
        step,
        failure,
      ];
      const planner = vi
        .spyOn(f.planner, "run")
        .mockResolvedValueOnce(plan("Broken task"))
        .mockResolvedValueOnce('{"subtasks":[]}');
      let result = await f.run({
        madRun: true,
        maxRounds: 3,
        config: config({
          testCommands: [[process.execPath, "-e", "process.exit(1)"]],
          autopilotWorktreeSetup: [setup("a"), setup("b"), setup("c")],
        }),
      });
      if (failure !== "EBUSY") {
        expect(result.stopReason).toBe("worktree setup failed");
        expect(readFileSync(steps, "utf8")).toBe("ab");
        const run = f.reopen().recent()[0]!;
        const resume = {
          run,
          adapters: f.all(),
          store: f.store,
          publish: () => {},
          signal: AbortSignal.timeout(35_000),
        };
        expect((await resumeAutopilot({ ...resume, automatic: true })).stopReason).toBe(
          "round not resumable",
        );
        // A user fixing the cache later can still resume before the cruise deadline.
        vi.spyOn(Date, "now").mockReturnValue(run.autopilot!.setup!.expires + 1000);
        result = await resumeAutopilot(resume);
      }
      expect(result).toMatchObject({ rounds: 2, commits: 0, stopReason: "no work" });
      expect(readFileSync(steps, "utf8")).toBe("abbc");
      expect(planner).toHaveBeenCalledTimes(2);
      const [next, first] = f.reopen().recent();
      expect(next?.autopilot?.deadline).toBe(first?.autopilot?.deadline);
      expect(next?.autopilot?.prepareWorktree).toBeUndefined();
      expect(next?.autopilot?.setup).toBeUndefined();
      expect(f.store.attempts(next!.id).map((t) => t.state)).toEqual([
        "succeeded",
        "interrupted",
        "succeeded",
        "succeeded",
        "succeeded",
      ]);
    },
  );

  it("rejects a saved setup retry after the user edits the isolated checkout", async () => {
    const f = project();
    const worker = new Store(f.store.directory, "setup-retry-worker");
    onTestFinished(() => worker.close());
    const steps = join(f.root, "setup-calls.txt");
    const setup = [
      process.execPath,
      "-e",
      "const fs=require('node:fs');fs.appendFileSync(process.argv[1],'a');" +
        "console.error('EBUSY');process.exit(1)",
      steps,
    ];
    const planner = vi
      .spyOn(f.planner, "run")
      .mockResolvedValueOnce(plan("Broken task"))
      .mockResolvedValue('{"subtasks":[]}');
    const configWithSetup = config({
      testCommands: [[process.execPath, "-e", "process.exit(1)"]],
      autopilotWorktreeSetup: [setup],
    });
    const isolated = await runAutopilot({
      cwd: f.cwd,
      store: worker,
      config: configWithSetup,
      adapters: f.all(),
      duration: parseDuration("5h"),
      maxRounds: 2,
      madRun: true,
      publish: () => {},
      signal: AbortSignal.timeout(35_000),
    });
    expect(isolated.stopReason).toBe("isolate");
    const cruiseId = worker.recent()[0]!.autopilot!.id!;
    const retried = await resumeAutopilot({
      run: worker.latestCruiseRun(cruiseId)!,
      store: worker,
      adapters: f.all(),
      automatic: true,
      publish: () => {},
      signal: AbortSignal.timeout(35_000),
    });
    expect(retried.stopReason).toBe("reconnect");
    const pending = worker.latestCruiseRun(cruiseId)!;
    const step = pending.autopilot!.setup!;
    expect(pending.cwd).not.toBe(f.cwd);
    expect(pending.cancelRequested).toBeFalsy();
    expect(pending.locked).toBeFalsy();
    expect(pending.failureKind).toBe("configuration");
    expect(pending.checkpoint.fingerprint).toBe(pending.initial.fingerprint);
    expect(pending.autopilot?.prepareWorktree).toBe(true);
    expect(step).toMatchObject({ next: 0, retries: 1 });
    expect(step.retryAt).toBeTypeOf("number");
    expect(step.retryAt!).toBeLessThan(Math.min(pending.autopilot!.deadline, step.expires));
    expect(canRetrySetup(pending, worker)).toBe(true);
    expect(readFileSync(steps, "utf8")).toBe("a");
    expect(planner).toHaveBeenCalledTimes(1);

    const edit = join(pending.cwd, "user-edit.txt");
    writeFileSync(edit, "keep me\n");
    expect(canRetrySetup(worker.latestCruiseRun(cruiseId)!, worker)).toBe(true);
    const messages: string[] = [];
    const rejected = await resumeAutopilot({
      run: worker.latestCruiseRun(cruiseId)!,
      store: worker,
      adapters: f.all(),
      automatic: true,
      publish: ({ message }) => messages.push(message),
      signal: AbortSignal.timeout(35_000),
    });
    expect(rejected).toMatchObject({ rounds: 2, commits: 0, stopReason: "round not resumable" });
    const output = messages.join("\n");
    expect(output).toContain("Round 2 cannot resume: Workspace changed after the checkpoint");
    expect(output).not.toContain("Resuming round 2");
    expect(readFileSync(steps, "utf8")).toBe("a");
    expect(planner).toHaveBeenCalledTimes(1);
    expect(readFileSync(edit, "utf8")).toBe("keep me\n");
    const after = worker.get(pending.id);
    expect(after.phase).toBe("plan");
    expect(after.status).toBe("blocked");
    expect(after.autopilot?.setup).toEqual(pending.autopilot?.setup);
    expect(after.checkpoint.fingerprint).toBe(pending.checkpoint.fingerprint);
    expect(after.autopilot?.commit).toBeUndefined();
    expect(f.git("rev-list", "--count", "HEAD")).toBe("1");
  });

  it.each([false, true])(
    "keeps the blocked evidence record and continues independent work (edits %s)",
    async (edited) => {
      const f = project();
      const planner = vi
        .spyOn(f.planner, "run")
        .mockResolvedValueOnce(plan("Check missing evidence"))
        .mockResolvedValueOnce(plan("Other task"));
      let writes = 0;
      f.worker.run = async ({ cwd }) => {
        if (++writes === 1) {
          if (edited) f.write("partial", "first");
          return "Checked";
        }
        writeFileSync(join(cwd, "other"), "independent");
        return "Done";
      };
      const block = "BLOCK\nVERIFY_ONLY\nMissing build result";
      const review = vi
        .spyOn(f.reviewer, "run")
        .mockResolvedValueOnce(block)
        .mockResolvedValueOnce(block)
        .mockResolvedValueOnce("PASS");
      const result = await f.run({ maxRounds: 2, madRun: true });
      expect(result).toEqual({ rounds: 2, commits: 1, failures: 0, stopReason: "maxRounds" });
      const [next, prior] = f.reopen().recent();
      expect(prior).toMatchObject({ status: "blocked", review: block });
      expect(next?.autopilot?.skipped).toEqual([
        { runId: prior!.id, objective: "Check missing evidence" },
      ]);
      expect(next?.cwd === prior?.cwd).toBe(!edited);
      expect(next?.autopilot?.deadline).toBe(prior?.autopilot?.deadline);
      expect(planner.mock.calls[1]![0].prompt).toContain("Check missing evidence");
      expect(review).toHaveBeenCalledTimes(3);
      expect(writes).toBe(2);
      expect(f.git("diff", "--name-only", prior!.initial.head, next!.autopilot!.commit!)).toBe(
        "other",
      );
    },
  );

  it("parks an evidence request without trusted checks and never runs reviewer commands", async () => {
    const f = project();
    const planner = vi
      .spyOn(f.planner, "run")
      .mockResolvedValueOnce(plan("Verify installation"))
      .mockResolvedValueOnce('{"subtasks":[]}');
    f.worker.run = async () => "No edits";
    const block = 'BLOCK\nVERIFY_ONLY\nRun node -e "process.exit(1)" for missing results';
    f.reviewer.run = async () => block;
    const result = await f.run({
      maxRounds: 2,
      madRun: true,
      config: config({ testCommands: [], autopilotEvidenceCommands: [] }),
    });
    expect(result).toEqual({ rounds: 2, commits: 0, failures: 0, stopReason: "no work" });
    const [next, prior] = f.reopen().recent();
    expect(prior).toMatchObject({ status: "blocked", review: block, verification: "agent" });
    expect(next?.cwd).toBe(prior?.cwd);
    expect(planner.mock.calls[1]![0].prompt).toContain("Verify installation");
    expect(f.store.attempts(prior!.id).map((a) => a.phase)).toEqual([
      "plan",
      "implement",
      "review",
    ]);
  });

  it("carries a failed task's quota, costs and exclusions into a clean checkout", async () => {
    const f = project();
    let plans = 0;
    f.planner.run = async ({ prompt }) => {
      if (++plans === 1) return plan("Failing feature");
      expect(prompt).toContain("Failing feature");
      return plan("Independent feature");
    };
    f.worker.run = async ({ cwd }, emit) => {
      emit({ type: "usage", usage: { total: 4 } });
      if (cwd === f.cwd) {
        f.write("tracked.txt", "bad");
        f.git("add", "tracked.txt");
        f.write("untracked.txt", "retained");
      } else writeFileSync(join(cwd, "good.txt"), "clean");
      return "Edited";
    };
    const result = await f.run({
      madRun: true,
      maxRounds: 2,
      config: config({
        autopilotRepairLimit: 1,
        testCommands: [
          [process.execPath, "-e", "if(require('fs').existsSync('tracked.txt'))process.exit(1)"],
        ],
      }),
    });
    expect(result).toEqual({ rounds: 2, commits: 1, failures: 0, stopReason: "maxRounds" });
    const [next, failed] = f.store.recent();
    expect(next?.autopilot).toMatchObject({
      deadline: failed!.autopilot!.deadline,
      failures: 1,
      limitedPools: failed!.autopilot!.limitedPools,
      skipped: [{ runId: failed!.id, objective: "Failing feature" }],
    });
    expect(next?.initial.head).toBe(failed?.initial.head);
    expect(f.git("diff", "--cached", "--name-only")).toBe("tracked.txt");
    expect(readFileSync(f.path("untracked.txt"), "utf8")).toBe("retained");
    expect(f.git("diff", "--name-only", "HEAD", next!.autopilot!.commit!)).toBe("good.txt");
  });

  it.each(["deadline", "cancelled", "drift"])(
    "never isolates across a %s boundary",
    async (mode) => {
      const f = project();
      const result = f.run({
        madRun: true,
        maxRounds: 3,
        config: config({ testCommands: [[process.execPath, "-e", "process.exit(1)"]] }),
        publish({ event, message }) {
          if (event !== "autopilot" || !message.startsWith("Round 1 failed")) return;
          const failed = f.store.recent()[0]!;
          if (mode === "deadline")
            vi.spyOn(Date, "now").mockReturnValue(failed.autopilot!.deadline);
          if (mode === "cancelled") f.store.requestCancel(failed.id);
          if (mode === "drift") f.write("outside.txt", "external");
        },
      });
      if (mode === "drift") await expect(result).rejects.toThrow(/changed before handoff/);
      else expect(await result).toMatchObject({ stopReason: mode, rounds: 1, commits: 0 });
      expect(f.store.recent()).toHaveLength(1);
      expect(f.git("worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
      expect(readFileSync(f.path("note.txt"), "utf8")).toBe("autopilot\n");
    },
  );

  it("fences simultaneous takeover and never retires a newer supervisor", () => {
    const directory = cruiseDirectory();
    const first = new Store(directory);
    onTestFinished(() => first.close());
    const second = new Store(directory);
    try {
      expect(first.claimSupervisor("id", "first")).toBe("claimed");
      expect(second.claimSupervisor("id", "second", "first")).toBe("busy");
      expect(second.claimSupervisor("id", "second", "stale")).toBe("superseded");
      second.retireSupervisor("id", "stale");
      expect(second.claimSupervisor("id", "second")).toBe("busy");
      first.retireSupervisor("id", "first");
      expect(second.claimSupervisor("id", "second", "first")).toBe("superseded");
      expect(second.orphanedSupervisors()).toEqual([]);
    } finally {
      second.close();
    }
  });

  it("carries committed observations to a different planner and survives an interrupted admission", async () => {
    const f = project();
    const cruiseId = "discover-and-resume";
    const finding = (objective: string) =>
      "\nEKIDEN_NEXT " +
      JSON.stringify({
        objective,
        evidence: "note.txt lacks an accessible heading",
        files: ["note.txt"],
        acceptanceCriteria: ["Heading exists"],
      });
    const inputs: string[] = [];
    f.planner.run = async ({ prompt }) => {
      inputs.push(prompt);
      if (inputs.length === 1) return plan("Write notes");
      if (inputs.length === 2) throw new AgentFailure("interrupted", "Planning interrupted");
      if (inputs.length === 3) {
        const suggestion = f.store.inbox(cruiseId).suggestions![0]!;
        return JSON.stringify({
          subtasks: [
            {
              id: "one",
              suggestionId: suggestion.id,
              objective: "Add an accessible heading",
              acceptanceCriteria: ["Heading exists"],
            },
          ],
        });
      }
      return '{"subtasks":[]}';
    };
    let writes = 0;
    f.worker.run = async ({ prompt }) => {
      expect(prompt).toContain("EKIDEN_NEXT");
      expect(prompt.includes("note.txt lacks an accessible heading")).toBe(writes === 1);
      expect(prompt).not.toContain("Fix the spelling");
      f.write("note.txt", ++writes === 1 ? "Notes" : "# Notes");
      return writes === 1 ? "Added note" + finding("Fix the spelling") : "Added heading";
    };
    f.reviewer.run = async ({ prompt }) => {
      expect(prompt).toContain("EKIDEN_NEXT");
      expect(prompt).not.toContain("Fix the spelling");
      if (writes === 2) expect(prompt).toContain("note.txt lacks an accessible heading");
      return writes === 1 ? "PASS\nChecked note" + finding("Improve heading") : "PASS";
    };
    const first = await f.run({ cruiseId, maxRounds: 4 });
    expect(first).toMatchObject({ rounds: 2, commits: 1, stopReason: "interrupted" });
    const [paused, completed] = f.store.recent();
    expect(completed?.review).toBe("PASS\nChecked note");
    expect(completed?.implementation).toBe("Added note");
    expect(inputs[0]).not.toContain("Optional observations");
    expect(inputs[1]).toContain("Improve heading");
    expect(inputs[1]).toContain("Fix the spelling");
    const store = f.reopen();
    const candidates = store.inbox(cruiseId).suggestions!;
    expect(candidates).toMatchObject([
      { role: "review", agent: "Codex", round: 1, commit: completed?.autopilot?.commit },
      { role: "implement", agent: "OpenCode", round: 1 },
    ]);
    expect(store.pendingNotes(cruiseId)).toBe(false);
    const result = await resumeAutopilot({
      run: store.get(paused!.id),
      adapters: f.all(),
      store,
      publish: () => {},
      signal: AbortSignal.timeout(35000),
    });
    expect(result).toEqual({ rounds: 3, commits: 2, failures: 0, stopReason: "no work" });
    expect(writes).toBe(2);
    expect(inputs[2]).toBe(inputs[1] + "\npreviousFailure: zcode · plan: interrupted");
    expect(inputs[3]).not.toContain("Optional observations");
    expect(store.inbox(cruiseId).suggestions).toEqual([]);
    const second = store.get(paused!.id);
    expect(second.autopilot?.candidates).toEqual(candidates);
    expect(second.subtasks?.[0]?.suggestionId).toBe(candidates[0]!.id);
  });

  it("carries a committed observation across a planner quota handoff without replaying work", async () => {
    const f = project();
    const cruiseId = "planner-handoff";
    const finding = (
      objective: string,
      evidence: string,
      files: string[],
      acceptanceCriteria: string[],
    ) => "\nEKIDEN_NEXT " + JSON.stringify({ objective, evidence, files, acceptanceCriteria });
    const headingEvidence = "note.txt lacks an accessible heading";
    const spellingEvidence = "docs/typo.md misspells the fixture term";
    const committed: Suggestion[] = [];
    const plannerCalls: { agent: "zcode" | "claude"; role: string; prompt: string }[] = [];
    const workerPrompts: string[] = [];
    const reviewerPrompts: string[] = [];
    let selected: Suggestion | undefined;
    let unselected: Suggestion | undefined;

    f.planner.run = async ({ role, prompt }) => {
      plannerCalls.push({ agent: "zcode", role, prompt });
      if (plannerCalls.length === 1) return plan("Write notes");
      throw new AgentFailure("quota", "zcode planning quota exhausted");
    };
    const backup: Unregistered = {
      probe: async () => signedIn,
      run: async ({ role, prompt }) => {
        plannerCalls.push({ agent: "claude", role, prompt });
        selected = committed.find((item) => item.evidence === headingEvidence);
        unselected = committed.find((item) => item.id !== selected?.id);
        expect(selected).toBeDefined();
        expect(unselected).toBeDefined();
        expect(prompt).toContain(selected!.id);
        expect(prompt).toContain(unselected!.id);
        return JSON.stringify({
          subtasks: [
            {
              id: "one",
              suggestionId: selected!.id,
              objective: "Add an accessible heading",
              dependencies: [],
              acceptanceCriteria: ["Heading exists"],
            },
          ],
        });
      },
    };
    f.worker.run = async ({ prompt }) => {
      workerPrompts.push(prompt);
      if (workerPrompts.length === 1) {
        f.write("note.txt", "Notes\n");
        return (
          "Added note" +
          finding(
            "Fix the spelling",
            spellingEvidence,
            ["docs/typo.md"],
            ["Terms spelled correctly"],
          )
        );
      }
      f.write("note.txt", "# Notes\n");
      return "Added accessible heading";
    };
    f.reviewer.run = async ({ prompt }) => {
      reviewerPrompts.push(prompt);
      if (reviewerPrompts.length === 1)
        return (
          "PASS\nChecked note." +
          finding("Improve heading", headingEvidence, ["note.txt"], ["Heading exists"])
        );
      return "PASS\nAccessible heading checked.";
    };

    const result = await f.run({
      cruiseId,
      maxRounds: 2,
      config: config({ autopilotFallbacks: { plan: ["claude"] } }),
      adapters: checkingAgents({
        zcode: f.planner,
        opencode: f.worker,
        codex: f.reviewer,
        claude: backup,
      }),
      publish({ event }) {
        if (event === "commit" && !committed.length)
          committed.push(
            ...(f.store.inbox(cruiseId).suggestions ?? []).map((item) => ({ ...item })),
          );
      },
    });
    expect(result).toEqual({ rounds: 2, commits: 2, failures: 0, stopReason: "maxRounds" });
    expect(committed).toHaveLength(2);
    expect(new Set(committed.map((item) => item.id)).size).toBe(2);
    expect(selected).toBeDefined();
    expect(unselected).toBeDefined();
    expect(selected!.id).not.toBe(unselected!.id);
    expect(plannerCalls.map(({ agent, role }) => [agent, role])).toEqual([
      ["zcode", "plan"],
      ["zcode", "plan"],
      ["claude", "plan"],
    ]);
    expect(plannerCalls[2]!.prompt).toContain(headingEvidence);
    expect(plannerCalls[2]!.prompt).toContain(spellingEvidence);
    expect(workerPrompts).toHaveLength(2);
    expect(reviewerPrompts).toHaveLength(2);
    for (const prompt of [workerPrompts[1]!, reviewerPrompts[1]!]) {
      expect(prompt).toContain(selected!.evidence);
      expect(prompt).not.toContain(unselected!.evidence);
      expect(prompt).not.toContain(unselected!.objective);
      expect(prompt).not.toContain(unselected!.id);
    }
    expect(workerPrompts[0]).toContain("Write notes");
    expect(workerPrompts[0]).not.toContain(headingEvidence);
    expect(workerPrompts[0]).not.toContain(spellingEvidence);
    expect(workerPrompts[1]).toContain("Add an accessible heading");
    expect(workerPrompts[1]).not.toContain("Write notes");
    expect(reviewerPrompts[1]).not.toContain("Write notes");

    const store = f.reopen();
    const [second, first] = store.recent();
    expect(store.recent()).toHaveLength(2);
    expect(first?.review).toMatch(/^PASS/);
    expect(first?.autopilot?.commit).toBeTruthy();
    expect(second?.review).toMatch(/^PASS/);
    expect(second?.autopilot?.commit).toBeTruthy();
    expect(first?.subtasks?.[0]?.objective).toBe("Write notes");
    expect(second?.subtasks?.[0]?.objective).toBe("Add an accessible heading");
    expect(second?.subtasks?.[0]?.suggestionId).toBe(selected!.id);
    expect(second?.autopilot?.candidates?.map((item) => item.id)).toEqual(
      committed.map((item) => item.id),
    );
    expect(second?.autopilot?.agents?.plan).toBe("claude");
    expect(store.inbox(cruiseId).suggestions?.map((item) => item.id)).toEqual([unselected!.id]);
    expect(
      store
        .attempts(second!.id)
        .map(({ phase, agent, state, failureKind }) => [phase, agent, state, failureKind]),
    ).toEqual([
      ["plan", "zcode", "failed", "quota"],
      ["plan", "claude", "succeeded", undefined],
      ["implement", "opencode", "succeeded", undefined],
      ["test", undefined, "succeeded", undefined],
      ["review", "codex", "succeeded", undefined],
      ["commit", undefined, "succeeded", undefined],
    ]);
    expect(store.attempts(first!.id).map(({ phase, state }) => [phase, state])).toEqual([
      ["plan", "succeeded"],
      ["implement", "succeeded"],
      ["test", "succeeded"],
      ["review", "succeeded"],
      ["commit", "succeeded"],
    ]);
    expect(f.git("rev-list", "--count", "HEAD")).toBe("3");
    expect(f.git("log", "--format=%s")).toBe(
      "autopilot: Add an accessible heading\nautopilot: Write notes\nFixture",
    );
    expect(f.git("show", `${first!.autopilot!.commit}:note.txt`)).toBe("Notes");
    expect(f.git("show", `${second!.autopilot!.commit}:note.txt`)).toBe("# Notes");
  });

  it("re-evaluates ambiguous, explicit and unique observations on successive commits", async () => {
    const f = project();
    const cruiseId = "observation-binding";
    // Every commit supplies the next planner's input. No evidence from a
    // completed objective may become a candidate for a later round.
    const steps = [
      { objective: "Write notes", text: "Notes" },
      { objective: "Add an accessible heading", text: "# Notes", choice: "ambiguous" },
      { objective: "Add an example", text: "# Notes\nExample", choice: "explicit" },
      { objective: "Link the example", text: "# Notes\n[Example](./example)", choice: "unique" },
    ];
    const acceptanceCriteria = ["Update the note"];
    const queues: Suggestion[][] = [];
    const planners: string[] = [];
    const workers: string[] = [];
    const reviewers: string[] = [];
    function finding(index: number, file: string) {
      const next = steps[index + 1];
      if (!next || (file !== "note.txt" && next.choice === "unique")) return "";
      return (
        "\nEKIDEN_NEXT " +
        JSON.stringify({
          objective: next.objective,
          evidence: file + " needs attention for " + next.objective,
          files: [file],
          acceptanceCriteria,
        })
      );
    }
    f.planner.run = async ({ prompt }) => {
      const index = planners.length;
      planners.push(prompt);
      const step = steps[index]!;
      // Deliberately pick the second result, never the first suggestion by default.
      const suggestionId = step.choice === "explicit" ? queues[index - 1]!.at(-1)!.id : undefined;
      return JSON.stringify({
        subtasks: [
          {
            id: "one",
            objective: step.objective,
            suggestionId,
            dependencies: [],
            acceptanceCriteria,
          },
        ],
      });
    };
    f.worker.run = async ({ prompt }) => {
      const index = workers.length;
      workers.push(prompt);
      f.write("note.txt", steps[index]!.text + "\n");
      return "Updated note." + finding(index, "note.txt");
    };
    f.reviewer.run = async ({ prompt }) => {
      const index = reviewers.length;
      reviewers.push(prompt);
      return "PASS\nChecked note." + finding(index, "docs/typo.md");
    };
    const result = await f.run({
      cruiseId,
      maxRounds: steps.length,
      publish({ event }) {
        if (event === "commit") queues.push(f.store.inbox(cruiseId).suggestions ?? []);
      },
    });
    expect(result).toEqual({ rounds: 4, commits: 4, failures: 0, stopReason: "maxRounds" });
    for (const turns of [planners, workers, reviewers]) expect(turns).toHaveLength(4);
    expect(queues.map((items) => items.length)).toEqual([2, 2, 1, 0]);
    const store = f.reopen();
    const history = store.recent().reverse();
    expect(history[0]?.subtasks?.[0]?.suggestionId).toBeUndefined();
    for (const [index, step] of steps.entries()) {
      if (!step.choice) continue;
      const candidates = queues[index - 1]!;
      const saved = history[index]!;
      expect(saved.autopilot?.candidates, step.choice).toEqual(candidates);
      expect(new Set(candidates.map((s) => s.id)).size).toBe(candidates.length);
      const files = step.choice === "unique" ? ["note.txt"] : ["docs/typo.md", "note.txt"];
      expect(candidates.map((item) => item.files)).toEqual(files.map((file) => [file]));
      expect(candidates.map((item) => item.evidence)).toEqual(
        files.map((file) => file + " needs attention for " + step.objective),
      );
      const selected = step.choice === "ambiguous" ? undefined : candidates.at(-1);
      expect(saved.subtasks?.[0]?.suggestionId, step.choice).toBe(selected?.id);
      for (const item of candidates) {
        expect(item.objective).toBe(step.objective);
        expect(planners[index]).toContain(item.evidence);
      }
      for (const prompt of [workers[index]!, reviewers[index]!]) {
        expect(prompt.includes("priorObservation"), step.choice).toBe(!!selected);
        for (const item of candidates) {
          if (item === selected) expect(prompt).toContain(item.evidence);
          else {
            expect(prompt).not.toContain(item.evidence);
            expect(prompt).not.toContain(item.id);
            if (item.files[0] === "docs/typo.md") expect(prompt).not.toContain("docs/typo.md");
          }
        }
      }
    }
    expect(store.inbox(cruiseId).suggestions).toEqual([]);
  });

  it("skips a committed objective when resuming an interrupted plan checkpoint", async () => {
    const f = project();
    let plans = 0;
    f.planner.run = async () => {
      plans += 1;
      if (plans === 2) throw new AgentFailure("interrupted", "Plan stopped");
      const duplicate = plans > 1;
      return JSON.stringify({
        subtasks: [
          {
            id: duplicate ? "again" : "first",
            objective: duplicate ? "  First   improvement " : "First improvement",
            dependencies: [],
            acceptanceCriteria: ["note.txt updated"],
          },
        ],
      });
    };
    let workers = 0;
    vi.spyOn(f.worker, "run").mockImplementation(async () => {
      workers += 1;
      f.write("note.txt", "complete " + workers + "\n");
      return "Done";
    });
    const first = await f.run({ maxRounds: 3 });
    expect(first).toMatchObject({ rounds: 2, commits: 1, stopReason: "interrupted" });
    const [paused] = f.store.recent();
    expect(paused).toMatchObject({
      phase: "plan",
      status: "blocked",
      failureKind: "interrupted",
    });
    const store = f.reopen();
    const result = await resumeAutopilot({
      run: store.get(paused!.id),
      adapters: f.all(),
      store,
      publish: () => {},
      signal: AbortSignal.timeout(35_000),
    });
    expect(result).toEqual({ rounds: 2, commits: 1, failures: 0, stopReason: "no work" });
    expect(plans).toBe(3);
    expect(workers).toBe(1);
    expect(store.recent()[0]).toMatchObject({
      status: "succeeded",
      autopilot: { id: paused!.autopilot!.id, round: 2, noWork: true },
    });
    expect(store.recent()).toHaveLength(2);
    expect(f.git("status", "--porcelain")).toBe("");
  });

  it("continues after an interruption between rounds without replaying the committed round", async () => {
    const f = project();
    let plans = 0;
    f.planner.run = async () => {
      plans++;
      return plan("Improvement " + plans);
    };
    let workers = 0;
    f.worker.run = async () => {
      workers++;
      f.write("note-" + workers + ".txt", "note\n");
      return "Done " + workers;
    };
    const reviews = vi.spyOn(f.reviewer, "run");
    const stop = new AbortController();
    const first = await f.run({
      maxRounds: 2,
      madRun: true,
      reviewer: "codex",
      config: config({ autopilotFallbacks: { review: ["codex"] } }),
      publish({ event }) {
        if (event === "commit") stop.abort();
      },
      signal: stop.signal,
    });
    expect(first).toMatchObject({ rounds: 1, commits: 1, stopReason: "cancelled" });

    const [roundOne] = f.store.recent();
    expect(roundOne?.autopilot).toMatchObject({
      id: expect.any(String),
      currentRunId: roundOne?.id,
      round: 1,
      completedRounds: 0,
      maxRounds: 2,
    });
    expect(roundOne?.options).toMatchObject({
      madRun: true,
      reviewer: "codex",
      review: "always",
      config: {
        roles: { plan: "zcode", implement: "opencode", review: "codex" },
        autopilotFallbacks: { review: ["codex"] },
      },
    });
    const roundOneId = roundOne!.id;
    const cruiseId = roundOne!.autopilot!.id!;
    const deadline = roundOne!.autopilot!.deadline;
    const roundOneAttempts = f.store.attempts(roundOneId).length;
    expect(roundOneAttempts).toBe(5);

    const store = f.reopen();
    const result = await resumeAutopilot({
      run: store.get(roundOneId),
      adapters: f.all(),
      store,
      publish: () => {},
      signal: AbortSignal.timeout(35_000),
    });
    expect(result).toEqual({ rounds: 2, commits: 2, failures: 0, stopReason: "maxRounds" });
    expect(plans).toBe(2);
    expect(workers).toBe(2);
    expect(reviews).toHaveBeenCalledTimes(2);
    expect(store.attempts(roundOneId)).toHaveLength(roundOneAttempts);

    const latest = store.recent()[0]!;
    expect(latest.autopilot).toMatchObject({
      id: cruiseId,
      round: 2,
      completedRounds: 1,
      deadline,
    });
    expect(latest.options).toMatchObject({
      madRun: true,
      reviewer: "codex",
      review: "always",
      config: {
        roles: { plan: "zcode", implement: "opencode", review: "codex" },
        autopilotFallbacks: { review: ["codex"] },
      },
    });
    expect(f.git("rev-list", "--count", "HEAD")).toBe("3");
    expect(f.git("log", "--format=%s")).toBe(
      "autopilot: Improvement 2\nautopilot: Improvement 1\nFixture",
    );

    // The older round's id still resolves the newest round of the same cruise.
    const older = await resumeAutopilot({
      run: store.get(roundOneId),
      adapters: f.all(),
      store,
      publish: () => {},
      signal: AbortSignal.timeout(35_000),
    });
    expect(older).toEqual({ rounds: 2, commits: 2, failures: 0, stopReason: "maxRounds" });
  });

  it("finishes an interrupted active round through single-round resume, then continues", async () => {
    const f = project();
    let plans = 0;
    f.planner.run = async () => {
      plans++;
      return plan("Improvement " + plans);
    };
    let workers = 0;
    f.worker.run = async () => {
      workers++;
      if (workers === 1) {
        f.write("note.txt", "partial\n");
        throw new AgentFailure("interrupted", "Implementation stopped");
      }
      f.write("note.txt", "complete " + workers + "\n");
      return "Done " + workers;
    };
    let reviews = 0;
    f.reviewer.run = async () => {
      reviews++;
      return "PASS\nFine.";
    };

    const first = await f.run({ maxRounds: 2 });
    expect(first).toMatchObject({ rounds: 1, commits: 0, stopReason: "interrupted" });
    const [interrupted] = f.store.recent();
    expect(interrupted?.phase).toBe("implement");
    expect(interrupted?.autopilot?.id).toBeTruthy();

    const store = f.reopen();
    const result = await resumeAutopilot({
      run: store.get(interrupted!.id),
      adapters: f.all(),
      store,
      publish: () => {},
      signal: AbortSignal.timeout(35_000),
    });
    expect(result).toEqual({ rounds: 2, commits: 2, failures: 0, stopReason: "maxRounds" });
    expect({ plans, workers, reviews }).toEqual({ plans: 2, workers: 3, reviews: 2 });
    expect(store.attempts(interrupted!.id).map(({ phase, state }) => [phase, state])).toEqual([
      ["plan", "succeeded"],
      ["implement", "interrupted"],
      ["implement", "succeeded"],
      ["test", "succeeded"],
      ["review", "succeeded"],
      ["commit", "succeeded"],
    ]);
    expect(f.git("rev-list", "--count", "HEAD")).toBe("3");
  });

  it("keeps per-round usage and the absolute deadline across resume", async () => {
    const f = project();
    let plans = 0;
    f.planner.run = async (_, emit) => {
      plans++;
      emit({ type: "usage", usage: { total: 12 } });
      return plan("Improvement " + plans);
    };
    let workers = 0;
    f.worker.run = async (_, emit) => {
      workers++;
      emit({ type: "usage", usage: { total: 8 } });
      f.write("note-" + workers + ".txt", "note\n");
      return "Done " + workers;
    };
    const stop = new AbortController();
    const first = await f.run({
      maxRounds: 2,
      publish({ event }) {
        if (event === "commit") stop.abort();
      },
      signal: stop.signal,
    });
    expect(first).toMatchObject({ rounds: 1, commits: 1, stopReason: "cancelled" });

    const [roundOne] = f.store.recent();
    const deadline = roundOne!.autopilot!.deadline;
    const store = f.reopen();
    const result = await resumeAutopilot({
      run: store.get(roundOne!.id),
      adapters: f.all(),
      store,
      publish: () => {},
      signal: AbortSignal.timeout(35_000),
    });
    expect(result).toEqual({ rounds: 2, commits: 2, failures: 0, stopReason: "maxRounds" });

    const [roundTwo] = store.recent();
    expect(store.recent().map((run) => run.tokenSum)).toEqual([20, 20]);
    expect(roundTwo!.autopilot).toMatchObject({ deadline, round: 2 });
  });

  it("does not open a round after the persisted deadline", async () => {
    const f = project();
    let plans = 0;
    f.planner.run = async () => {
      plans++;
      return plan("Improvement " + plans);
    };
    let workers = 0;
    f.worker.run = async () => {
      workers++;
      f.write("note-" + workers + ".txt", "note\n");
      return "Done " + workers;
    };
    const stop = new AbortController();
    await f.run({
      maxRounds: 3,
      publish({ event }) {
        if (event === "commit") stop.abort();
      },
      signal: stop.signal,
    });

    const [roundOne] = f.store.recent();
    const deadline = roundOne!.autopilot!.deadline;
    const store = f.reopen();
    const clock = vi.spyOn(Date, "now").mockReturnValue(deadline);
    try {
      const result = await resumeAutopilot({
        run: store.get(roundOne!.id),
        adapters: f.all(),
        store,
        publish: () => {},
        signal: AbortSignal.timeout(35_000),
      });
      expect(result).toEqual({ rounds: 1, commits: 1, failures: 0, stopReason: "deadline" });
    } finally {
      clock.mockRestore();
    }
    expect(plans).toBe(1);
    expect(workers).toBe(1);
    expect(store.recent()).toHaveLength(1);
  });

  it("requires stop confirmation before resuming an active round, then continues", async () => {
    const f = project();
    let plans = 0;
    f.planner.run = async () => {
      plans++;
      return plan("Improvement " + plans);
    };
    let workers = 0;
    f.worker.run = async () => {
      workers++;
      if (workers === 1) throw new AgentFailure("unavailable", "No receipt", false);
      f.write("note.txt", "complete " + workers + "\n");
      return "Done " + workers;
    };

    const first = await f.run({ maxRounds: 2 });
    expect(first).toMatchObject({ rounds: 1, commits: 0, stopReason: "stop unconfirmed" });
    const [active] = f.store.recent();
    expect(active).toMatchObject({ locked: true, status: "blocked" });
    const closing = formatCruiseClosing(active!, { latest: true });
    expect(closing).toContain("Stop unconfirmed");
    expect(closing).toContain("stop any remaining processes");
    expect(closing).toContain("--acknowledge-unknown");
    expect(closing).not.toContain(`resume ${active!.id}`);
    expect(closing).not.toMatch(/stopped early|start a new cruise/);

    const store = f.reopen();
    const blocked = await resumeAutopilot({
      run: store.get(active!.id),
      adapters: f.all(),
      store,
      publish: () => {},
      signal: AbortSignal.timeout(35_000),
    });
    expect(blocked).toMatchObject({ rounds: 1, commits: 0, stopReason: "round not resumable" });
    expect(plans).toBe(1);
    expect(workers).toBe(1);
    expect(store.recent()).toHaveLength(1);

    const resumed = await resumeAutopilot({
      run: store.get(active!.id),
      adapters: f.all(),
      store,
      publish: () => {},
      signal: AbortSignal.timeout(35_000),
      acknowledge: true,
    });
    expect(resumed).toEqual({ rounds: 2, commits: 2, failures: 0, stopReason: "maxRounds" });
    expect(plans).toBe(2);
    expect(workers).toBe(3);
    expect(store.recent()).toHaveLength(2);
  });

  it("cannot release another worker even when it owns the same round with the same PID", async () => {
    const f = project();
    const before = await snapshot(f.cwd, AbortSignal.timeout(15_000));
    const first = new Store(f.store.directory, "worker-a");
    const next = new Store(f.store.directory, "worker-b");
    try {
      const run = first.create(
        f.cwd,
        before,
        "cruise",
        optionsSchema.parse({ mode: "workflow", config: config() }),
        undefined,
        undefined,
        {
          id: "cruise",
          round: 1,
          deadline: Date.now() + 60000,
          branch: f.git("symbolic-ref", "HEAD"),
        },
      );
      f.store.releaseExitedCruiseWorker("other", "worker-a");
      expect(f.store.describe(run.id).status).toBe("running");
      f.store.releaseExitedCruiseWorker("cruise", "worker-a");
      const resumed = next.resume(run.id, before, false);
      f.store.releaseExitedCruiseWorker("cruise", "worker-a");
      expect(f.store.describe(run.id).status).toBe("running");
      next.save(resumed);
      next.release(resumed);
    } finally {
      first.close();
      next.close();
    }
  });

  it("leaves ordinary single-round resume unchanged", async () => {
    const f = project();
    const before = await snapshot(f.cwd, AbortSignal.timeout(15_000));
    const run = f.store.create(
      f.cwd,
      before,
      "Ordinary task",
      optionsSchema.parse({ mode: "workflow", review: "never", config: config() }),
    );
    let plans = 0;
    f.planner.run = async () => {
      plans++;
      return plan("Ordinary work");
    };
    let workers = 0;
    f.worker.run = async () => {
      workers++;
      if (workers === 1) {
        f.write("ordinary.txt", "partial\n");
        throw new AgentFailure("interrupted", "Stopped");
      }
      f.write("ordinary.txt", "done\n");
      return "Done";
    };

    const first = await workflow(run, f.store, f.all(), () => {}, AbortSignal.timeout(15_000));
    expect(first).toMatchObject({ status: "blocked", phase: "implement" });
    expect(first.autopilot).toBeUndefined();

    const store = f.reopen();
    const resumed = store.resume(run.id, await snapshot(f.cwd, AbortSignal.timeout(15_000)), false);
    const finished = await workflow(resumed, store, f.all(), () => {}, AbortSignal.timeout(15_000));
    expect(finished).toMatchObject({ status: "succeeded", phase: "done" });
    expect(finished.autopilot).toBeUndefined();
    expect({ plans, workers }).toEqual({ plans: 1, workers: 2 });
    expect(store.recent()).toHaveLength(1);

    await expect(
      resumeAutopilot({
        run: finished,
        adapters: f.all(),
        store,
        publish: () => {},
        signal: AbortSignal.timeout(15_000),
      }),
    ).rejects.toThrow(/not part of a resumable autopilot cruise/);
  });
});
