import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { optionsSchema } from "../src/config.js";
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
  it("supervises a confirmed transport stop without replaying implementation, tests or commit", () => {
    const f = project();
    const configPath = join(f.root, "reconnect.json");
    writeFileSync(configPath, JSON.stringify(agentConfig));
    const result = spawnSync(
      process.execPath,
      [
        ...cliArgs(f.store.directory),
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
    expect(result.stderr).not.toContain("Recovery 1/3");
    const runs = f.store.recent();
    expect(runs).toHaveLength(1);
    const run = runs[0]!;
    expect(result.stdout).toContain("Resuming round 1 · run " + run.id);
    expect(run.options.collaboration).toBe("auto");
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
});
