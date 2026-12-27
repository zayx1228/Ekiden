import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { AgentFailure, type AgentAdapter, type AgentStatus } from "../src/adapters/types.js";
import { registered, type Unregistered } from "./helpers/agents.js";
import { optionsSchema } from "../src/config.js";
import { Store } from "../src/store.js";
import { workflow } from "../src/workflow.js";
import { snapshot } from "../src/workspace.js";

vi.setConfig({ testTimeout: 30_000 });

const base = realpathSync(tmpdir());
const dirs: string[] = [];
const deadline = () => AbortSignal.timeout(15_000);
const mockStatus: AgentStatus = {
  version: "mock",
  authenticated: true,
  models: ["opencode-go/deepseek-v4.1-flash"],
  quota: { status: "ok", windows: [] },
};

afterEach(() => {
  for (const path of dirs.splice(0)) {
    if (dirname(path) === base && basename(path).startsWith("ekiden-subtasks-")) {
      rmSync(path, { force: true, recursive: true });
    }
  }
});

function agent(run: AgentAdapter["run"]): Unregistered {
  return { probe: () => Promise.resolve(mockStatus), run };
}

const planReply = [
  "Plan:",
  "```json",
  JSON.stringify({
    subtasks: [
      {
        id: "a",
        objective: "Set value to right",
        dependencies: [],
        acceptanceCriteria: ["value.txt contains right"],
      },
      {
        id: "b",
        objective: "Write extra output",
        dependencies: ["a"],
        acceptanceCriteria: ["extra.txt contains done"],
      },
    ],
  }),
  "```",
].join("\n");

async function fixture(settings: { testCommand?: string[] | null } = {}) {
  const root = mkdtempSync(join(base, "ekiden-subtasks-"));
  dirs.push(root);
  const cwd = join(root, "project");
  mkdirSync(cwd);
  mkdirSync(join(root, "hooks"));
  const value = join(cwd, "value.txt");
  const extra = join(cwd, "extra.txt");
  writeFileSync(value, "wrong\n");
  writeFileSync(extra, "original\n");
  const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" });
  git("init", "--quiet");
  git("add", "--", "value.txt", "extra.txt");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "-c",
    "core.hooksPath=" + join(root, "hooks"),
    "-c",
    "commit.gpgsign=false",
    "commit",
    "--quiet",
    "-m",
    "Fixture",
  );
  const counter = join(root, "counter.txt");
  const defaultCommand = [
    process.execPath,
    "-e",
    'require("node:fs").appendFileSync(process.argv[1], "x"); const value = require("node:fs").readFileSync("value.txt", "utf8").trim(); if (value !== "right") process.exitCode = 1;',
    counter,
  ];
  const command = settings.testCommand === undefined ? defaultCommand : settings.testCommand;
  const config: Record<string, unknown> = {};
  if (command !== null) config.testCommands = [command];
  const store = new Store(join(root, "state"));
  const workspace = await snapshot(cwd, deadline());
  const run = store.create(
    cwd,
    workspace,
    "Complete the fixture",
    optionsSchema.parse({
      difficulty: "complex",
      review: "never",
      config,
    }),
  );
  return { cwd, value, extra, counter, store, run };
}

describe("serial subtasks", () => {
  it("runs dependent subtasks in order and verifies after each", async () => {
    const f = await fixture();
    try {
      let plans = 0;
      const implementations: string[] = [];
      const codex = agent(async (request) => {
        expect(request.role).toBe("plan");
        plans += 1;
        return planReply;
      });
      const opencode = agent(async (request, emit) => {
        emit({ type: "session", id: "shared-session" });
        implementations.push(request.sessionId ?? "new");
        if (implementations.length === 1) {
          writeFileSync(f.value, "right\n");
          return "Set value to right";
        }
        expect(request.sessionId).toBe("shared-session");
        expect(request.prompt).toContain("Set value to right");
        writeFileSync(f.extra, "done\n");
        return "Wrote extra output";
      });

      const result = await workflow(
        f.run,
        f.store,
        registered({ codex, opencode }),
        () => {},
        deadline(),
      );

      expect(result.status).toBe("succeeded");
      expect(result.verification).toBe("passed");
      expect(
        result.subtasks?.map(({ id, status, verification }) => ({ id, status, verification })),
      ).toEqual([
        { id: "a", status: "succeeded", verification: "passed" },
        { id: "b", status: "succeeded", verification: "passed" },
      ]);
      expect(plans).toBe(1);
      expect(implementations).toEqual(["new", "shared-session"]);
      expect(readFileSync(f.value, "utf8")).toBe("right\n");
      expect(readFileSync(f.extra, "utf8")).toBe("done\n");
      expect(readFileSync(f.counter, "utf8")).toHaveLength(2);
      expect(f.store.attempts(f.run.id).map(({ phase, subtaskId }) => [phase, subtaskId])).toEqual([
        ["plan", undefined],
        ["implement", "a"],
        ["test", "a"],
        ["implement", "b"],
        ["test", "b"],
      ]);
    } finally {
      f.store.close();
    }
  });

  it("blocks dependent subtasks when verification fails after repair", async () => {
    const f = await fixture();
    try {
      let plans = 0;
      let implementations = 0;
      const codex = agent(async () => {
        plans += 1;
        return planReply;
      });
      const opencode = agent(async (_request, emit) => {
        implementations += 1;
        emit({ type: "session", id: "shared-session" });
        writeFileSync(f.value, "still wrong " + String(implementations) + "\n");
        return "Attempted the change";
      });

      const result = await workflow(
        f.run,
        f.store,
        registered({ codex, opencode }),
        () => {},
        deadline(),
      );

      expect(result.status).toBe("failed");
      expect(result.message).toContain("subtask a");
      expect(result.subtasks).toEqual([
        expect.objectContaining({ id: "a", status: "failed", verification: "failed" }),
        expect.objectContaining({ id: "b", status: "blocked" }),
      ]);
      expect(plans).toBe(1);
      expect(implementations).toBe(2);
      expect(readFileSync(f.counter, "utf8")).toHaveLength(2);
      expect(f.store.attempts(f.run.id).map((attempt) => attempt.phase)).toEqual([
        "plan",
        "implement",
        "test",
        "repair",
        "retest",
      ]);
    } finally {
      f.store.close();
    }
  });

  it("resumes the active subtask without rerunning completed ones", async () => {
    const f = await fixture();
    const stop = new AbortController();
    let plans = 0;
    let aCalls = 0;
    let bCalls = 0;
    const codex = agent(async () => {
      plans += 1;
      return planReply;
    });
    const opencode = agent(async (request, emit) => {
      emit({ type: "session", id: "shared-session" });
      if (aCalls === 0) {
        aCalls += 1;
        expect(request.sessionId).toBeUndefined();
        writeFileSync(f.value, "right\n");
        return "Set value to right";
      }
      bCalls += 1;
      expect(request.sessionId).toBe("shared-session");
      if (bCalls === 1) {
        stop.abort(new Error("Cancelled by user"));
        throw new AgentFailure("interrupted", "Confirmed stopped");
      }
      writeFileSync(f.extra, "done\n");
      return "Wrote extra output";
    });

    try {
      const cancelled = await workflow(
        f.run,
        f.store,
        registered({ codex, opencode }),
        () => {},
        stop.signal,
      );
      expect(cancelled).toMatchObject({
        status: "cancelled",
        phase: "implement",
        activeSubtask: "b",
        verification: "pending",
      });
      expect(cancelled.tests).toBeUndefined();
      expect(cancelled.verifiedFingerprint).toBeUndefined();
      expect(cancelled.subtasks).toEqual([
        expect.objectContaining({ id: "a", status: "succeeded", verification: "passed" }),
        expect.objectContaining({ id: "b", status: "running" }),
      ]);
    } finally {
      f.store.close();
    }

    const reopened = new Store(f.store.directory);
    try {
      const ready = reopened.resume(f.run.id, await snapshot(f.cwd, deadline()), false);
      const result = await workflow(
        ready,
        reopened,
        registered({ codex, opencode }),
        () => {},
        deadline(),
      );

      expect(result.status).toBe("succeeded");
      expect(plans).toBe(1);
      expect(aCalls).toBe(1);
      expect(bCalls).toBe(2);
      expect(readFileSync(f.counter, "utf8")).toHaveLength(2);
      expect(result.subtasks?.find((task) => task.id === "a")?.status).toBe("succeeded");
      expect(result.subtasks?.find((task) => task.id === "b")?.status).toBe("succeeded");
      expect(
        reopened
          .attempts(f.run.id)
          .filter((attempt) => attempt.subtaskId === "b")
          .map(({ phase, state }) => ({ phase, state })),
      ).toEqual([
        { phase: "implement", state: "interrupted" },
        { phase: "implement", state: "succeeded" },
        { phase: "test", state: "succeeded" },
      ]);
    } finally {
      reopened.close();
    }
  });

  it("restores a completed subtask at an interrupted edit boundary without replaying it", async () => {
    const f = await fixture();
    try {
      writeFileSync(f.value, "right\n");
      f.run.checkpoint = await snapshot(f.cwd, deadline());
      f.run.phase = "repair";
      f.run.activeSubtask = "a";
      f.run.subtasks = [
        {
          id: "a",
          status: "succeeded",
          objective: "Change value",
          dependencies: [],
          acceptanceCriteria: [],
          implemented: f.run.checkpoint.fingerprint,
          baseline: f.run.initial.fingerprint,
        },
      ];
      f.store.save(f.run);
      f.store.release(f.run);
      const resumed = f.store.resume(f.run.id, f.run.checkpoint, false);
      const result = await workflow(resumed, f.store, registered({}), () => {}, deadline());
      expect(result).toMatchObject({ status: "succeeded", phase: "done", verification: "passed" });
      expect(f.store.attempts(result.id).map(({ phase }) => phase)).toEqual(["retest"]);
      expect(readFileSync(f.counter, "utf8")).toBe("x");
    } finally {
      f.store.close();
    }
  });

  it("does not release dependent subtasks when nothing changed", async () => {
    const f = await fixture({ testCommand: [process.execPath, "-e", "process.exit(0)"] });
    try {
      let implementations = 0;
      const codex = agent(async () => planReply);
      const opencode = agent(async (_request, emit) => {
        implementations += 1;
        emit({ type: "session", id: "shared-session" });
        return "No changes made";
      });

      const result = await workflow(
        f.run,
        f.store,
        registered({ codex, opencode }),
        () => {},
        deadline(),
      );

      expect(result.status).toBe("blocked");
      expect(result.message).toContain("no workspace changes");
      expect(result.subtasks).toEqual([
        expect.objectContaining({ id: "a", status: "blocked", verification: "passed" }),
        expect.objectContaining({ id: "b", status: "blocked" }),
      ]);
      expect(implementations).toBe(1);
    } finally {
      f.store.close();
    }
  });

  it("does not release dependent subtasks when only tests generated files", async () => {
    const f = await fixture({
      testCommand: [
        process.execPath,
        "-e",
        'require("node:fs").writeFileSync("generated.txt", "test artifact\\n")',
      ],
    });
    try {
      let implementations = 0;
      const codex = agent(async () => planReply);
      const opencode = agent(async (_request, emit) => {
        implementations += 1;
        emit({ type: "session", id: "shared-session" });
        return "No changes made";
      });

      const result = await workflow(
        f.run,
        f.store,
        registered({ codex, opencode }),
        () => {},
        deadline(),
      );

      expect(result.status).toBe("blocked");
      expect(result.message).toContain("no workspace changes");
      expect(result.subtasks).toEqual([
        expect.objectContaining({ id: "a", status: "blocked", verification: "passed" }),
        expect.objectContaining({ id: "b", status: "blocked" }),
      ]);
      expect(implementations).toBe(1);
      expect(readFileSync(join(f.cwd, "generated.txt"), "utf8")).toBe("test artifact\n");
    } finally {
      f.store.close();
    }
  });

  it.each([false, true])(
    "requires a real edit across test artifacts and a retry, repair writes code=%s",
    async (edit) => {
      const f = await fixture({
        testCommand: [
          process.execPath,
          "-e",
          'const fs=require("node:fs"); if (!fs.existsSync("generated.txt")) { fs.writeFileSync("generated.txt","cache"); process.exitCode = 1; }',
        ],
      });
      try {
        const codex = agent(async () => planReply);
        let calls = 0;
        const opencode = agent(async () => {
          if (++calls === 2 && edit) writeFileSync(f.value, "right\n");
          return "done";
        });
        const result = await workflow(
          f.run,
          f.store,
          registered({ codex, opencode }),
          () => {},
          deadline(),
        );
        expect(result.status).toBe(edit ? "succeeded" : "blocked");
        expect(calls).toBe(edit ? 3 : 2);
        if (!edit) expect(result.message).toContain("no workspace changes");
      } finally {
        f.store.close();
      }
    },
  );

  it("stops if a passing test removes the entire delivery before the next subtask", async () => {
    const f = await fixture({
      testCommand: [
        process.execPath,
        "-e",
        'require("node:fs").writeFileSync("value.txt", "wrong\\n")',
      ],
    });
    try {
      const codex = agent(async () => planReply);
      const opencode = agent(async () => {
        writeFileSync(f.value, "right\n");
        return "done";
      });
      const result = await workflow(
        f.run,
        f.store,
        registered({ codex, opencode }),
        () => {},
        deadline(),
      );
      expect(result.status).toBe("blocked");
      expect(result.subtasks?.[1]?.status).toBe("blocked");
    } finally {
      f.store.close();
    }
  });

  it("does not release dependent subtasks without verification commands", async () => {
    const f = await fixture({ testCommand: null });
    try {
      let implementations = 0;
      const codex = agent(async () => planReply);
      const opencode = agent(async (_request, emit) => {
        implementations += 1;
        emit({ type: "session", id: "shared-session" });
        writeFileSync(f.value, "right\n");
        return "Set value to right";
      });

      const result = await workflow(
        f.run,
        f.store,
        registered({ codex, opencode }),
        () => {},
        deadline(),
      );

      expect(result.status).toBe("blocked");
      expect(result.message).toContain("no verification command");
      expect(result.verification).toBe("unverified");
      expect(result.subtasks).toEqual([
        expect.objectContaining({ id: "a", status: "blocked", verification: "unverified" }),
        expect.objectContaining({ id: "b", status: "blocked" }),
      ]);
      expect(implementations).toBe(1);
    } finally {
      f.store.close();
    }
  });

  it("parses a valid plan longer than the stored plan limit", async () => {
    const f = await fixture();
    try {
      const criteria = Array.from(
        { length: 20 },
        (_, index) => "criterion " + String(index) + " " + "x".repeat(980),
      );
      const longPlan = JSON.stringify({
        subtasks: [
          {
            id: "1",
            objective: "Set value to right",
            dependencies: [],
            acceptanceCriteria: criteria,
          },
        ],
      });
      expect(longPlan.length).toBeGreaterThan(16_000);
      const codex = agent(async () => longPlan);
      const opencode = agent(async (_request, emit) => {
        emit({ type: "session", id: "shared-session" });
        writeFileSync(f.value, "right\n");
        return "Set value to right";
      });

      const result = await workflow(
        f.run,
        f.store,
        registered({ codex, opencode }),
        () => {},
        deadline(),
      );

      expect(result.status).toBe("succeeded");
      expect(result.subtasks).toHaveLength(1);
      expect(result.plan).toHaveLength(16_000);
    } finally {
      f.store.close();
    }
  });
});
