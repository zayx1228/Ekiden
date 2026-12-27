import { describe, expect, it } from "vitest";

import type { Attempt, RunView } from "../src/run.js";
import type { Store } from "../src/store.js";
import { canRetrySetup } from "../src/worktree-setup.js";

function validRun() {
  const now = Date.now();
  return {
    id: "run-1",
    phase: "plan",
    status: "blocked",
    failureKind: "configuration",
    locked: false,
    cancelRequested: false,
    initial: { fingerprint: "same", worktree: { project: "C:\\project" } },
    checkpoint: { fingerprint: "same" },
    options: {
      madRun: true,
      config: {
        autopilotWorktreeSetup: [
          ["pnpm", "install"],
          ["pnpm", "test"],
        ],
      },
    },
    autopilot: {
      id: "cruise-1",
      round: 1,
      branch: "refs/heads/main",
      deadline: now + 60_000,
      prepareWorktree: true,
      setup: { next: 0, retries: 1, expires: now + 60_000, retryAt: now + 1000 },
    },
  } as unknown as RunView;
}

function validAttempt(): Attempt {
  return {
    id: "attempt-1",
    phase: "test",
    state: "interrupted",
    failureKind: "configuration",
  };
}

function storeWith(attempts: Attempt[]) {
  return { attempts: () => attempts } as unknown as Store;
}

function retry(run: RunView, attempts = [validAttempt()]) {
  return canRetrySetup(run, storeWith(attempts));
}

describe("worktree setup retry safety boundary", () => {
  it("allows a retry from a confirmed transient setup stop", () => {
    expect(retry(validRun())).toBe(true);
  });

  const rejections: [string, (run: RunView) => void][] = [
    ["cancelled", (run) => (run.cancelRequested = true)],
    ["locked by an unconfirmed stop", (run) => (run.locked = true)],
    ["stale checkpoint", (run) => (run.checkpoint.fingerprint = "older")],
    ["drifted workspace", (run) => (run.checkpoint.fingerprint = "changed")],
    ["wrong setup step", (run) => (run.autopilot!.setup!.next = 2)],
    ["original cruise deadline reached", (run) => (run.autopilot!.deadline = Date.now())],
    ["setup retry window expired", (run) => (run.autopilot!.setup!.expires = Date.now())],
  ];

  it.each(rejections)("rejects retry when %s", (_, change) => {
    const run = validRun();
    change(run);
    expect(retry(run)).toBe(false);
  });

  const unconfirmed: [string, Attempt[]][] = [
    ["missing", []],
    ["preceded by an unresolved exit", [{ ...validAttempt(), state: "uncertain" }, validAttempt()]],
    ["preceded by a running command", [{ ...validAttempt(), state: "running" }, validAttempt()]],
    ["uncertain", [{ ...validAttempt(), state: "uncertain" }]],
    ["claimed by an agent", [{ ...validAttempt(), agent: "worker" }]],
  ];

  it.each(unconfirmed)("rejects retry when the setup attempt exit is %s", (_, attempts) => {
    expect(retry(validRun(), attempts)).toBe(false);
  });
});
