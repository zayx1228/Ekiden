import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { optionsSchema } from "../src/config.js";
import { cruiseConsole } from "../src/cruise-supervisor.js";
import { readFeatureMap } from "../src/cli-feature-map.js";
import { Store } from "../src/store.js";
import { snapshot } from "../src/workspace.js";
import { cruiseRepository } from "./helpers/cruise-repository.js";
import { compileTestCli } from "./helpers/compile-test-cli.js";

vi.setConfig({ testTimeout: 240_000 });

let cli: ReturnType<typeof compileTestCli>;
beforeAll(() => {
  cli = compileTestCli();
});
afterAll(() => cli?.dispose());

function cliArgs(directory: string, injectFault = false) {
  return [
    ...(injectFault
      ? ["--import", new URL("./fixtures/cruise-fault.mjs", import.meta.url).href]
      : []),
    cli.entry,
    "--state-dir",
    directory,
  ];
}

const fixture = fileURLToPath(new URL("./fixtures/cruise-acp.mjs", import.meta.url));
const roles = { plan: "planner", implement: "worker", review: "reviewer" };
const agentConfig = {
  roles,
  agents: Object.fromEntries(
    Object.values(roles).map((role) => [role, { command: [process.execPath, fixture, role] }]),
  ),
  fallback: [],
  testCommands: [[process.execPath, "--version"]],
};

function project() {
  const repo = cruiseRepository("Cruise fixture notes.");
  const store = new Store(join(repo.root, "state"));
  onTestFinished(() => store.close());
  return { ...repo, store };
}

describe("autopilot CLI supervision", () => {
  it("rejects commands, old results and cycles in a feature file without exposing its contents", () => {
    const f = project();
    const path = join(f.root, "invalid.json");
    const one = { id: "one", objective: "private sample", acceptanceCriteria: ["check"] };
    for (const value of [
      [{ ...one, command: "secret" }],
      [{ ...one, verified: true }],
      [{ ...one, dependencies: ["one"] }],
      { feature_map: [one], results: [] },
    ]) {
      writeFileSync(path, JSON.stringify(value));
      expect(() => readFeatureMap(path)).toThrow(/--feature-map/);
      expect(() => readFeatureMap(path)).not.toThrow(/private sample|secret/);
    }
    writeFileSync(path, " ".repeat(65536) + JSON.stringify([one]));
    expect(() => readFeatureMap(path)).toThrow(/--feature-map/);
    writeFileSync(path, JSON.stringify([one]));
    expect(readFeatureMap(path)).toEqual([{ ...one, dependencies: [] }]);
  });
  it("carries a declared graph through the real supervisor, tests and CLI status", () => {
    const f = project();
    const path = join(f.root, "features.json");
    const configPath = join(f.root, "roles.json");
    writeFileSync(
      path,
      JSON.stringify({
        feature_map: [
          {
            id: "append",
            objective: "Add the second record",
            dependencies: ["initial"],
            acceptanceCriteria: ["Two lines exist"],
          },
          {
            id: "initial",
            objective: "Create the first record",
            acceptanceCriteria: ["One line exists"],
          },
        ],
      }),
    );
    writeFileSync(
      configPath,
      JSON.stringify({
        ...agentConfig,
        agents: {
          ...agentConfig.agents,
          planner: { command: [process.execPath, fixture, "feature-planner"] },
          reviewer: { command: [process.execPath, fixture, "feature-reviewer"] },
        },
        testCommands: [
          [
            process.execPath,
            "-e",
            "require('node:assert').match(require('node:fs').readFileSync('n.txt','utf8'), /^(done\\n){1,2}$/)",
          ],
        ],
      }),
    );
    const cliRun = (...options: string[]) =>
      spawnSync(process.execPath, [...cliArgs(f.store.directory), "--lang", "en", ...options], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 45000,
      });
    const start = [
      "autopilot",
      "--cwd",
      f.cwd,
      "--config",
      configPath,
      "--for",
      "3m",
      "--feature-map",
      path,
      "--max-rounds",
      "3",
      "--unattended",
    ];
    expect(cliRun(...start).status).toBe(1);
    expect(f.store.recent()).toEqual([]);
    const result = cliRun(...start, "--task", "Deliver the two test records");
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(result.stdout).toContain("Features · 2/2 verified");
    const [last, first, ...rest] = f.store.recent();
    expect(rest).toHaveLength(0);
    expect(first?.autopilot?.featureId).toBe("initial");
    expect(last?.autopilot?.featureId).toBe("append");
    expect(f.git("show", "HEAD:n.txt")).toBe("done\ndone");
    expect(cliRun("status", first!.id).stdout).toContain("Next eligible feature · append");
    const receipt = cliRun("status", last!.id);
    expect(receipt.stdout).toContain("[verified] append");
    expect(receipt.stdout).toContain("Requires · initial");
    expect(JSON.parse(cliRun("status", last!.id, "--json").stdout).features).toMatchObject({
      total: 2,
      verified: 2,
      complete: true,
    });
  });
  it("condenses only the unattended console and preserves separate team receipts", () => {
    const events = [
      "stage",
      "progress",
      "progress",
      "delegate-output",
      "delegate-progress",
      "delegate-progress",
      "delegate-message",
      "delegate-message",
      "warning",
      "progress",
      "stage",
      "progress",
      "output",
      "test-output",
      "repair",
      "result",
    ].map((event) => ({ event, message: "checking" }));
    for (const unattended of [true, false]) {
      const display = vi.fn();
      const current = vi.fn();
      events.forEach(cruiseConsole(display, current, unattended));
      expect(current).not.toHaveBeenCalled();
      const expected = unattended ? events.filter((_, i) => ![2, 3, 5].includes(i)) : events;
      expect(display.mock.calls).toEqual(expected.map((entry) => [entry, current]));
    }
  });

  it("binds a CLI answer to the visible question and resumes only the interrupted review", () => {
    const f = project();
    const configPath = join(f.root, "question.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        ...agentConfig,
        agents: {
          ...agentConfig.agents,
          reviewer: { command: [process.execPath, fixture, "ask-reviewer"] },
        },
      }),
    );
    const command = (...args: string[]) =>
      spawnSync(process.execPath, [...cliArgs(f.store.directory), "--lang", "en", ...args], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 45_000,
      });
    const started = command(
      "autopilot",
      "--cwd",
      f.cwd,
      "--config",
      configPath,
      "--for",
      "1h",
      "--max-rounds",
      "1",
      "--mad-run",
      "--require-checks",
      "--task",
      "Fix the search results",
    );
    expect(started.status, started.stderr + started.stdout).toBe(1);
    const run = f.store.recent()[0]!;
    expect(run.autopilot?.needsInput).toBe(true);
    expect(started.stdout).toContain("resume " + run.id + ' --answer "1=');
    expect(started.stdout).not.toContain("Local commits\n");
    const status = command("status", run.id);
    expect(status.stdout).toContain("Should the keyboard shortcut stay?");
    expect(status.stdout).toContain("resume " + run.id + ' --answer "1=');
    for (const args of [
      [],
      ["--answer", "2=Keep the keyboard shortcut."],
      ["--answer", "1=/private/draft"],
      ["--answer", "1=Keep the keyboard shortcut.", "--acknowledge-unknown"],
    ]) {
      expect(command("resume", run.id, ...args).status).toBe(1);
      expect(f.store.get(run.id).autopilot?.decisions).toBeUndefined();
    }
    const answer = () => command("resume", run.id, "--answer", "1=Keep the keyboard shortcut.");
    const approved = answer();
    expect(approved.status, approved.stderr + approved.stdout).toBe(0);
    expect(approved.stdout).toContain("Round 1 · " + f.git("rev-parse", "HEAD").slice(0, 12));
    expect(approved.stdout).not.toContain("--answer");
    expect(f.store.get(run.id).autopilot).toMatchObject({
      commit: f.git("rev-parse", "HEAD"),
      decisions: ["Keep the keyboard shortcut."],
    });
    expect(answer().status).toBe(1);
    expect(f.git("show", "HEAD:n.txt")).toBe("done");
    expect(f.git("rev-list", "--count", "HEAD")).toBe("2");
    expect(f.store.recent()).toHaveLength(1);
  });
  it("supervises a confirmed transport stop without replaying implementation, tests or commit", () => {
    const f = project();
    const configPath = join(f.root, "reconnect.json");
    writeFileSync(configPath, JSON.stringify(agentConfig));
    const result = spawnSync(
      process.execPath,
      [
        ...cliArgs(f.store.directory),
        "--lang",
        "en",
        "autopilot",
        "--cwd",
        f.cwd,
        "--config",
        configPath,
        "--for",
        "5h",
        "--max-rounds",
        "1",
        "--mad-run",
        "--collaborate",
        "--unattended",
        "--task",
        "  保留搜索快捷键  ",
        "--acceptance",
        "Esc clears the field",
        "--require-checks",
      ],
      {
        encoding: "utf8",
        windowsHide: true,
        timeout: 100_000,
        env: { ...process.env, EKIDEN_TEST_RECONNECT: join(f.root, "first-review") },
      },
    );
    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stdout.match(/worker PID/g)).toHaveLength(2);
    expect(result.stdout).toContain("retry checkpoint");
    expect(result.stdout).not.toContain("local commits (reconnect)");
    expect(result.stdout.match(/^Local commits$/gm)).toHaveLength(1);
    expect(result.stdout).toContain("1 round · 1 local commit");
    expect(result.stdout).toContain("Round 1 · " + f.git("rev-parse", "HEAD").slice(0, 12));
    expect(result.stderr).not.toContain("Recovery 1/3");
    const runs = f.store.recent();
    expect(runs).toHaveLength(1);
    const run = runs[0]!;
    expect(result.stdout).toContain("Resuming round 1 · run " + run.id);
    expect(run.options).toMatchObject({
      collaboration: "auto",
      unattended: true,
      cruiseTask: "保留搜索快捷键",
      acceptance: "Esc clears the field",
      requireChecks: true,
    });
    expect(run.autopilot?.reconnect).toBeUndefined();
    expect(run.autopilot?.commit).toBe(f.git("rev-parse", "HEAD"));
    expect(f.git("rev-list", "--count", "HEAD")).toBe("2");
    expect(f.store.attempts(run.id).map((a) => a.phase)).toEqual([
      "plan",
      "implement",
      "test",
      "review",
      "review",
      "commit",
    ]);
  });

  it.each(["handoff", "isolation-faults"])(
    "continues a failed task in a real supervised CLI checkout (%s)",
    (mode) => {
      const f = project();
      const configPath = join(f.root, "isolation.json");
      const marker = join(f.root, "setup.log");
      const checkClean = [
        process.execPath,
        "-e",
        "if(require('node:fs').existsSync('n.txt'))process.exit(1)",
      ];
      const setup = [checkClean];
      if (mode === "isolation-faults") {
        // One setup step succeeds, then the next reports two transient failures.
        // The retry cursor must survive both a hard exit and a lost IPC reply.
        setup.push(
          [
            process.execPath,
            "-e",
            "require('node:fs').appendFileSync(process.argv[1],'a')",
            marker,
          ],
          [
            process.execPath,
            "-e",
            "const fs=require('node:fs'),path=process.argv[1];fs.appendFileSync(path,'b');" +
              "if(fs.readFileSync(path,'utf8')!=='abbb'){console.error('ETIMEDOUT');process.exit(1)}",
            marker,
          ],
        );
      }
      writeFileSync(
        configPath,
        JSON.stringify({
          ...agentConfig,
          testCommands: [checkClean],
          autopilotWorktreeSetup: setup,
        }),
      );
      const result = spawnSync(
        process.execPath,
        [
          ...cliArgs(f.store.directory, mode !== "handoff"),
          "--lang",
          "en",
          "autopilot",
          "--cwd",
          f.cwd,
          "--config",
          configPath,
          "--for",
          "5h",
          "--max-rounds",
          "2",
          "--mad-run",
        ],
        {
          encoding: "utf8",
          windowsHide: true,
          timeout: 100000,
          env: { ...process.env, EKIDEN_TEST_CRASH: mode, EKIDEN_TEST_ISOLATE: f.cwd },
        },
      );
      const output = result.stderr + result.stdout;
      expect(result.error).toBeUndefined();
      expect(result.status, output).toBe(0);
      const runs = f.store.recent();
      expect(runs).toHaveLength(2);
      const [next, failed] = runs;
      if (mode === "handoff") {
        expect(result.stdout.match(/worker PID/g)).toHaveLength(2);
        expect(result.stdout).toContain("Resuming in isolation");
        expect(result.stdout).not.toContain("local commits (isolate)");
        expect(result.stderr).not.toContain("Recovery");
      } else {
        expect(result.stdout.match(/worker PID/g), output).toHaveLength(4);
        expect(result.stderr.match(/Recovery \d\/3/g), output).toEqual([
          "Recovery 1/3",
          "Recovery 2/3",
          "Recovery 3/3",
        ]);
        expect(result.stderr).toContain("Lost the retry notification");
        const checkpoint = (fault: string) =>
          JSON.parse(readFileSync(join(f.store.directory, "crashed-" + fault), "utf8"));
        expect(checkpoint("exhausted")).toMatchObject({
          runId: failed!.id,
          round: 1,
          repairs: { exhausted: true },
        });
        for (const [index, fault] of ["setup", "setup-error"].entries()) {
          expect(checkpoint(fault)).toMatchObject({
            runId: next!.id,
            round: 2,
            setup: { next: 2, retries: index + 1, retryAt: expect.any(Number) },
          });
        }
        expect(readFileSync(marker, "utf8")).toBe("abbb");
      }
      expect(next?.autopilot?.setup).toBeUndefined();
      expect(failed?.status).toBe("failed");
      expect(failed?.autopilot?.repairs?.exhausted).toBe(true);
      expect(next?.autopilot).toMatchObject({
        id: failed!.autopilot!.id,
        deadline: failed!.autopilot!.deadline,
        round: 2,
        maxRounds: 2,
        failures: 1,
        commits: 0,
        skipped: [{ runId: failed!.id, objective: "Write n.txt" }],
      });
      expect(next?.autopilot?.commit).toBeTruthy();
      const ending = result.stdout.slice(result.stdout.lastIndexOf("[autopilot]"));
      expect(ending).toContain("Round 2 · " + next!.autopilot!.commit!.slice(0, 12));
      expect(ending).toContain("Not delivered");
      expect(ending).toContain("preserved worktree · " + failed!.cwd);
      expect(ending).toContain("status " + failed!.id);
      expect(result.stdout.match(/^Local commits$/gm)).toHaveLength(1);
      expect(next?.subtasks?.[0]?.objective).toBe("Write other.txt");
      expect(next?.review).toMatch(/^PASS/);
      expect(next?.cwd).not.toBe(f.cwd);
      expect(f.store.attempts(next!.id)[0]?.reason).toBe("prepare isolated worktree");
      expect(readFileSync(join(next!.cwd, "other.txt"), "utf8")).toBe("done\n");
      expect(f.git("status", "--porcelain")).toBe("?? n.txt");
      expect(readFileSync(f.path("n.txt"), "utf8")).toBe("done\n".repeat(3));
      expect(f.git("rev-parse", "HEAD")).toBe(failed!.initial.head);
      expect(f.git("diff", "--name-only", "HEAD", next!.autopilot!.commit!)).toBe("other.txt");
    },
  );

  it.each([
    "supervisor",
    "supervisor-live",
    // Login recovery scans all stale leases, including unsafe checkpoints.
    "login",
    "unsafe",
  ] as const)("recovers only a registered abandoned cruise (%s)", async (mode) => {
    const f = project();
    const db = new DatabaseSync(join(f.store.directory, "runs.sqlite"), { timeout: 5000 });
    const leases = () => db.prepare("SELECT * FROM cruise_supervisors").all();
    try {
      if (mode.startsWith("supervisor")) {
        const conf = join(f.root, "guard.json");
        writeFileSync(conf, JSON.stringify(agentConfig));
        const initial = spawnSync(
          process.execPath,
          [
            ...cliArgs(f.store.directory, true),
            "autopilot",
            "--cwd",
            f.cwd,
            "--config",
            conf,
            "--for",
            "30m",
            "--max-rounds",
            "1",
            "--mad-run",
          ],
          {
            encoding: "utf8",
            windowsHide: true,
            timeout: 60000,
            env: {
              ...process.env,
              EKIDEN_TEST_CRASH: mode,
              ...(mode === "supervisor-live" && {
                EKIDEN_TEST_RECONNECT: join(f.root, "review-failure"),
              }),
            },
          },
        );
        expect(initial.status, initial.stderr + initial.stdout).toBe(87);
        const marker = JSON.parse(readFileSync(join(f.store.directory, "crashed"), "utf8"));
        await vi.waitFor(() => expect(leases()).toHaveLength(0), {
          timeout: 45000,
          interval: 250,
        });
        const recovered = f.store.get(marker.runId);
        expect(recovered.autopilot).toMatchObject({
          id: marker.id,
          deadline: marker.deadline,
          commit: f.git("rev-parse", "HEAD"),
        });
        expect(recovered.status).toBe("succeeded");
        if (mode === "supervisor-live") {
          expect(f.store.attempts(marker.runId).map((a) => a.phase)).toEqual([
            "plan",
            "implement",
            "test",
            "review",
            "review",
            "commit",
          ]);
        }
        expect(f.git("show", "HEAD:n.txt")).toBe("done");
        expect(f.git("rev-list", "--count", "HEAD")).toBe("2");
        return;
      }
      const before = await snapshot(f.cwd, AbortSignal.timeout(5000));
      const branch = f.git("symbolic-ref", "HEAD");
      const options = optionsSchema.parse({
        mode: "workflow",
        review: "always",
        madRun: true,
        config: agentConfig,
      });
      // A login scans the entire registry. Register the uncertain attempt last
      // because it must keep the workspace locked against further writes.
      const scenarios =
        mode === "login" ? ["login"] : ["cancelled", "expired", "exhausted", "uncertain"];
      const register = db.prepare(
        "INSERT INTO cruise_supervisors(id,token,owner,restarts) VALUES (?,?,?,?)",
      );
      const records = scenarios.map((scenario) => {
        const id = "test-" + scenario;
        const deadline = Date.now() + (scenario === "expired" ? -1000 : 120000);
        const run = f.store.create(f.cwd, before, "write n.txt", options, undefined, undefined, {
          id,
          round: 1,
          deadline,
          maxRounds: 1,
          branch,
        });
        if (scenario === "uncertain") f.store.begin(run, "planner");
        f.store.release(run);
        if (scenario === "cancelled") f.store.requestCancel(run.id);
        register.run(id, "old", 2147483647, scenario === "exhausted" ? 3 : 0);
        return { id, deadline, runId: run.id, scenario };
      });
      const result = spawnSync(
        process.execPath,
        [...cliArgs(f.store.directory), "recovery", "run"],
        {
          encoding: "utf8",
          windowsHide: true,
          timeout: 60000,
        },
      );
      expect(result.status, result.stderr + result.stdout).toBe(mode === "login" ? 0 : 1);
      expect(leases()).toHaveLength(0);
      expect(f.store.recent()).toHaveLength(records.length);
      if (mode === "login") {
        const { id, deadline, runId } = records[0]!;
        expect(f.store.get(runId).autopilot).toMatchObject({
          id,
          deadline,
          commit: f.git("rev-parse", "HEAD"),
        });
        expect(f.git("show", "HEAD:n.txt")).toBe("done");
      } else {
        expect(f.git("rev-list", "--count", "HEAD")).toBe("1");
        expect(result.stdout).not.toContain("worker PID");
        for (const { id, scenario, runId } of records) {
          expect(result.stderr).toContain("No safe live checkpoint for " + id);
          expect(f.store.attempts(runId), scenario).toHaveLength(scenario === "uncertain" ? 1 : 0);
          if (scenario === "uncertain") expect(f.store.describe(runId).locked).toBe(true);
          if (scenario === "cancelled") expect(f.store.cancelRequested(runId)).toBe(true);
        }
      }
    } finally {
      db.close();
    }
  });

  it.each(["created", "between", "cancel", "unknown", "drift", "abort"])(
    "supervises a real CLI worker crash (%s)",
    (mode) => {
      const f = project();
      const configPath = join(f.root, "test.json");
      writeFileSync(configPath, JSON.stringify(agentConfig));
      const result = spawnSync(
        process.execPath,
        [
          ...cliArgs(f.store.directory, true),
          "autopilot",
          "--cwd",
          f.cwd,
          "--config",
          configPath,
          "--for",
          "5h",
          "--max-rounds",
          mode === "between" ? "2" : "1",
        ],
        {
          encoding: "utf8",
          windowsHide: true,
          timeout: 100000,
          env: { ...process.env, EKIDEN_TEST_CRASH: mode },
        },
      );
      const output = result.stderr + result.stdout;
      expect(result.error).toBeUndefined();
      if (mode === "abort") {
        expect(result.status, output).toBe(130);
        expect(result.stdout.match(/worker PID/g)).toHaveLength(1);
        expect(result.stderr).not.toContain("Recovery");
        expect(result.stdout.match(/^Stop reason: Stop unconfirmed/gm)).toHaveLength(1);
        expect(result.stdout).toContain("stop any remaining processes");
        expect(result.stdout).not.toContain("start a new cruise");
        expect(result.stdout).not.toContain(`resume ${f.store.recent()[0]!.id}`);
        expect(f.store.recent()[0]).toMatchObject({ cancelRequested: true, locked: true });
        const db = new DatabaseSync(join(f.store.directory, "runs.sqlite"), { readOnly: true });
        try {
          expect(db.prepare("SELECT owner, cruise_worker FROM runs").get()).toMatchObject({
            owner: null,
            cruise_worker: null,
          });
        } finally {
          db.close();
        }
        return;
      }
      expect(result.status, output).toBe(
        mode === "cancel" ? 130 : mode === "unknown" || mode === "drift" ? 1 : 0,
      );
      expect(result.stderr, output).toContain("Recovery 1/3");
      expect(result.stdout.match(/worker PID/g)).toHaveLength(2);
      const marker = JSON.parse(readFileSync(join(f.store.directory, "crashed"), "utf8"));
      const runs = f.store.recent();
      expect(runs.at(-1)?.id).toBe(marker.runId);
      expect(runs).toHaveLength(mode === "between" ? 2 : 1);
      for (const run of runs)
        expect(run.autopilot).toMatchObject({
          id: marker.id,
          deadline: marker.deadline,
          maxRounds: marker.maxRounds,
        });
      if (mode === "drift") {
        expect(f.git("rev-list", "--count", "HEAD")).toBe("1");
        expect(readFileSync(f.path("external.txt"), "utf8")).toBe("user edit");
        expect(result.stdout).toContain("Workspace changed");
      } else if (mode === "cancel" || mode === "unknown") {
        expect(f.git("rev-list", "--count", "HEAD")).toBe("1");
        expect(runs[0]).toMatchObject(
          mode === "cancel" ? { cancelRequested: true } : { locked: true },
        );
        expect(result.stdout).toContain(mode === "cancel" ? "cancelled" : "stop unconfirmed");
        if (mode === "unknown") {
          expect(result.stdout).not.toContain("Stopped after");
          expect(result.stdout).toContain("stop any remaining processes");
          expect(result.stdout).toContain("--acknowledge-unknown");
          expect(result.stdout).not.toContain(`resume ${marker.runId}`);
          expect(result.stdout).not.toContain("start a new cruise");
        }
        if (mode === "cancel") {
          const resumed = spawnSync(
            process.execPath,
            [...cliArgs(f.store.directory), "resume", marker.runId],
            { encoding: "utf8", windowsHide: true, timeout: 100000 },
          );
          expect(resumed.status, resumed.stderr + resumed.stdout).toBe(0);
          expect(resumed.stdout).toContain("worker PID");
          expect(resumed.stderr).not.toContain("Recovery");
          expect(f.git("rev-list", "--count", "HEAD")).toBe("2");
          expect(f.store.cancelRequested(marker.runId)).toBe(false);
        }
      } else {
        expect(f.git("rev-list", "--count", "HEAD")).toBe(String(1 + runs.length));
        expect(readFileSync(f.path("n.txt"), "utf8")).toBe("done\n".repeat(runs.length));
        expect(runs.every((run) => run.autopilot?.commit && run.review?.startsWith("PASS"))).toBe(
          true,
        );
      }
    },
  );

  it.each([true, false])(
    "shows the localized empty-plan ending and exit code (explicit goal %s)",
    (goal) => {
      const f = project();
      const configPath = join(f.root, "done.json");
      writeFileSync(
        configPath,
        JSON.stringify({
          ...agentConfig,
          agents: {
            ...agentConfig.agents,
            planner: { command: [process.execPath, fixture, "done"] },
          },
        }),
      );
      const result = spawnSync(
        process.execPath,
        [
          ...cliArgs(f.store.directory),
          "--lang",
          "zh-CN",
          "autopilot",
          "--cwd",
          f.cwd,
          "--config",
          configPath,
          "--for",
          "1h",
          "--max-rounds",
          "1",
          ...(goal ? ["--task", "Verify that the search input clears"] : []),
        ],
        { encoding: "utf8", windowsHide: true, timeout: 45_000 },
      );
      const output = result.stderr + result.stdout;
      expect(result.error).toBeUndefined();
      expect(result.status, output).toBe(goal ? 1 : 0);
      const run = f.store.recent()[0]!;
      expect(run.autopilot).toMatchObject({ noWork: true, round: 1 });
      expect(run.message).toBe("No independently verifiable improvement was found.");
      expect(run.verification).toBe(goal ? "unverified" : "pending");
      expect(run.status).toBe(goal ? "unverified" : "succeeded");
      expect(f.store.logs(run.id)).toContain(
        run.status + ": No independently verifiable improvement",
      );
      const label = goal ? "目标尚未验证" : "无新任务";
      expect(result.stdout).toContain("停止原因 · 空计划");
      expect(result.stdout).toContain("本轮未找到可独立验证的改进，未执行验证。");
      expect(result.stdout).toContain("巡航已提前停止，无需等待。");
      expect(result.stdout).toContain("重新运行 autopilot");
      expect(result.stdout).toContain(label + ": 未找到可独立验证的改进。");
      expect(result.stdout).toContain(
        (goal ? "巡航" : "已停止") + " · 1 轮 · 0 次本地提交（" + label + "）",
      );
      expect(result.stdout).not.toContain("No independently verifiable improvement was found.");
      expect(result.stdout).not.toContain("Stopped after");

      const status = spawnSync(
        process.execPath,
        [...cliArgs(f.store.directory), "--lang", "zh-CN", "status", run.id],
        { encoding: "utf8", windowsHide: true, timeout: 45_000 },
      );
      const detail = status.stderr + status.stdout;
      expect(status.error).toBeUndefined();
      expect(status.status, detail).toBe(0);
      expect(detail).toContain("状态 · " + label);
      expect(detail).not.toContain("状态 · 已完成");
      expect(detail.match(/未找到可独立验证的改进/g)).toHaveLength(1);
      expect(detail).not.toContain("No independently verifiable improvement was found.");
      expect(detail).toContain("验证 · 未执行 · 本轮未选中任务");
      expect(detail).not.toContain("验证 · 待处理");
      expect(detail).not.toContain("验证 · 通过");
      expect(detail).toContain("停止原因 · 空计划");
      expect(detail).toContain("巡航已提前停止，无需等待。");
      expect(detail).toContain("重新运行 autopilot");
    },
  );
});
