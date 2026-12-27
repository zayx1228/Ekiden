import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { expect } from "vitest";

import { configSchema, optionsSchema } from "../../src/config.js";
import type {
  AutopilotRunSeed,
  CruiseRoundListing,
  Run,
  Store,
  Workspace,
} from "../../src/store.js";
import { registered, type Unregistered } from "./agents.js";

export const deadline = Date.UTC(2027, 0, 2, 3, 4, 5);

export function workspace(root: string, worktree?: Workspace["worktree"]): Workspace {
  return {
    root,
    fingerprint: "initial",
    head: "a".repeat(40),
    changes: [],
    ...(worktree && { worktree }),
  };
}

export function options() {
  return optionsSchema.parse({
    config: configSchema.parse({}),
    mode: "workflow",
    review: "always",
  });
}

/** Use the same persisted round for desktop and CLI reads. The default history
 * has one commit for each prior round. Tests can override any checkpoint fact. */
export function add(
  store: Store,
  cwd: string,
  cruiseId: string,
  round: number,
  extra: Partial<AutopilotRunSeed> = {},
  status: Run["status"] = "succeeded",
  release = true,
  initial: Workspace = workspace(cwd),
  prepare?: (run: Run) => void,
) {
  const run = store.create(
    cwd,
    initial,
    "Autopilot: evaluate the next improvement",
    options(),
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
      branch: "refs/heads/main",
      limitedPools: [],
      ...extra,
    },
  );
  prepare?.(run);
  run.status = status;
  store.save(run);
  if (release) store.release(run);
  return run;
}

export function adapters(calls: string[]) {
  const worker: Unregistered = {
    probe: async () => {
      calls.push("probe");
      throw new Error("Unexpected probe");
    },
    run: async () => {
      calls.push("run");
      throw new Error("Unexpected model turn");
    },
  };
  return registered({ codex: worker, opencode: worker, zcode: worker });
}

/** Capture the rows a read-only status or history request must leave intact. */
export function rawState(directory: string) {
  const db = new DatabaseSync(join(directory, "runs.sqlite"));
  try {
    return {
      runs: db
        .prepare(
          "SELECT id, root, owner, cancel_requested, cancel_version, cruise_worker, data FROM runs ORDER BY id",
        )
        .all(),
      attempts: db.prepare("SELECT id, run_id, state, data FROM attempts ORDER BY id").all(),
      workspace_edits: db.prepare("SELECT root, owner FROM workspace_edits ORDER BY root").all(),
    };
  } finally {
    db.close();
  }
}

export function mutateRawData(
  directory: string,
  id: string,
  change: (data: Record<string, unknown>) => void,
) {
  const db = new DatabaseSync(join(directory, "runs.sqlite"));
  try {
    const row = db.prepare("SELECT data FROM runs WHERE id = ?").get(id) as
      { data: string } | undefined;
    if (!row) throw new Error("Missing fixture run: " + id);
    const data = JSON.parse(row.data) as Record<string, unknown>;
    change(data);
    db.prepare("UPDATE runs SET data = ? WHERE id = ?").run(JSON.stringify(data), id);
  } finally {
    db.close();
  }
}

export function humanCruiseIds(output: string): string[] {
  if (output === "No cruises.") return [];
  return output
    .split("\n")
    .slice(2)
    .map((line) => line.trim().split(/\s+/)[0] ?? "");
}

export function expectHumanMatchesJson(human: string, rows: CruiseRoundListing[]) {
  const lines = human.split("\n");
  expect(lines).toHaveLength(rows.length + 2);
  expect(lines[0]).toMatch(/CRUISE\s+ROUND\s+RUN\s+STATUS\s+WORKSPACE\s+BRANCH\s+COMMIT/);
  const body = lines.slice(2);
  rows.forEach((row, index) => {
    const line = body[index] ?? "";
    expect(line).toContain(row.cruiseId);
    expect(line).toContain(row.round === undefined ? "-" : String(row.round));
    expect(line).toContain(row.runId);
    expect(line).toContain(row.status);
    expect(line).toContain(row.cwd);
    expect(line).toContain(row.branch ?? "-");
    expect(line).toContain(row.commit ?? "-");
  });
}
