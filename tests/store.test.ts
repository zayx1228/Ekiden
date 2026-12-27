import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { expect, it } from "vitest";

import { selectImprovement } from "../src/autopilot-round.js";
import { optionsSchema } from "../src/config.js";
import { DesktopController } from "../src/desktop/controller.js";
import { Store, type Run } from "../src/store.js";
import { applyPlan } from "../src/workflow-state.js";
import { workspaceKey } from "../src/workspace.js";

function fixture({ bulk = false } = {}) {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "ekiden-store-"));
  const store = new Store(join(directory, "state"));
  // Keep real WAL transactions for bulk fixtures. Hundreds of forced disk
  // flushes would measure the runner's storage speed instead of query counts.
  if (bulk) testDatabase(store).exec("PRAGMA synchronous = NORMAL");
  const workspace = {
    root: workspaceKey(join(directory, "project")),
    fingerprint: "fingerprint",
    head: "head",
    changes: [],
  };
  const options = optionsSchema.parse({ mode: "agent", config: {} });
  const turn = (request: string) => {
    const run = store.create(workspace.root, workspace, request, options);
    store.saveAttempt(run.id, { ...store.begin(run, "codex"), state: "succeeded" });
    store.release(run);
    return run;
  };
  return {
    store,
    workspace,
    options,
    turn,
    close: () => {
      store.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

function testDatabase(store: Store) {
  return (store as unknown as { db: DatabaseSync }).db;
}

/** Count statements rather than time them, so the bound holds on a slow machine. */
function counted(store: Store) {
  const db = testDatabase(store);
  const prepare = db.prepare.bind(db);
  let statements = 0;
  db.prepare = (sql: string) => {
    statements++;
    return prepare(sql);
  };
  return () => statements;
}

it("reserves a workspace and reads its history with a fixed number of statements", () => {
  const f = fixture({ bulk: true });
  const statements = counted(f.store);
  try {
    const measure = () => {
      const start = statements();
      const history = f.store.recent(f.workspace.root);
      const read = statements() - start;
      const chat = statements();
      f.store.conversation(f.workspace.root, history[0]!.id, 30);
      const turns = statements() - chat;
      const records = statements();
      f.store.attemptsFor(history.map((run) => run.id));
      const attempts = statements() - records;
      const created = statements();
      f.store.release(f.store.create(f.workspace.root, f.workspace, "Next", f.options));
      return { read, turns, attempts, created: statements() - created };
    };
    for (let index = 0; index < 3; index++) f.turn("Request " + index);
    const few = measure();
    for (let index = 0; index < 150; index++) f.turn("Later " + index);

    expect(measure()).toEqual(few);
    expect([few.read, few.turns, few.attempts]).toEqual([1, 1, 1]);
  } finally {
    f.close();
  }
});

it("reads one sidebar snapshot across projects without mixing drafts or chat order", () => {
  const f = fixture();
  const { root } = f.workspace;
  const controller = new DesktopController(f.store, {}, { root, cwd: root });
  const count = counted(f.store);
  try {
    const pinned = f.turn("Pinned");
    f.store.changeChat(root, pinned.id, { pinned: true });
    const newer = f.turn("Newer");
    f.store.saveNewChatDraft(root, "draft:shared", "local");
    const start = count();
    const first = controller.view();
    const single = count() - start;
    expect(first.runs.map((run) => run.id)).toEqual([pinned.id, newer.id]);

    for (let i = 1; i <= 11; i++) {
      const project = join(root, String(i));
      f.store.rememberProject(project, project);
      f.store.saveNewChatDraft(project, "draft:shared", "project " + i);
      const run = f.store.create(project, { ...f.workspace, root: project }, String(i), f.options);
      f.store.release(run);
    }
    // Runs which were only opened in the CLI must stay out of the sidebar.
    const hidden = join(root, "hidden");
    f.store.release(f.store.create(hidden, { ...f.workspace, root: hidden }, "CLI", f.options));

    const before = count();
    const next = controller.view();
    expect(next.runs).toEqual(first.runs);
    expect(next.projects.at(-1)).toEqual(first.projects[0]);
    expect(next.projects).toHaveLength(12);
    for (let i = 1; i <= 11; i++) {
      const project = next.projects[11 - i]!;
      expect(project.root).toBe(join(root, String(i)));
      expect(project.runs.map((run) => run.conversationTitle)).toEqual([String(i)]);
      expect(project.drafts).toEqual([{ id: "draft:shared", draft: "project " + i }]);
    }
    expect(count() - before).toBe(single);
  } finally {
    f.close();
  }
});

it("pages through long forked chats without admitting a cursor or parent outside their lineage", () => {
  const f = fixture({ bulk: true });
  const root = f.workspace.root;
  const controller = new DesktopController(f.store, {}, { root, cwd: root });
  try {
    f.store.rememberProject(root, root);
    const complete = (task: string, chat?: string, parent?: string) => {
      const run = f.store.create(
        root,
        f.workspace,
        task,
        f.options,
        chat && parent ? { id: chat, parent, title: "thread" } : undefined,
        parent,
      );
      expect(() => f.store.forkChat(root, chat ?? run.id, run.id)).toThrow(/已完成/);
      run.status = "succeeded";
      run.answer = "answer " + task;
      f.store.save(run);
      f.store.release(run);
      return run.id;
    };
    const chat = complete("0");
    const ids = [chat];
    for (let i = 1; i < 65; i++) ids.push(complete(String(i), chat, ids.at(-1)!));
    const sibling = complete("unrelated");
    const from = ids[62]!;
    const count = counted(f.store);
    const head = controller.detail(ids.at(-1)!);
    expect(head.conversation).toHaveLength(30);
    expect(head.hasEarlier).toBe(true);
    const firstPage = controller.earlierTurns({ root, chat, before: head.conversation[0]!.id });
    expect(firstPage.conversation.map((row) => row.id)).toEqual(ids.slice(5, 35));
    const fork = controller.forkChat({ root, chat, from }).id;
    const pending = controller.detail(fork);
    expect(pending.conversation.map((row) => row.id)).toEqual(ids.slice(33, 63));
    const before = count();
    const page = controller.earlierTurns({ root, chat: fork, before: ids[33] });
    expect(count() - before).toBeLessThanOrEqual(4);
    expect(page.conversation.map((row) => row.id)).toEqual(ids.slice(3, 33));
    expect(page.hasEarlier).toBe(true);
    const oldest = controller.earlierTurns({ root, chat: fork, before: ids[3] });
    expect(oldest.conversation.map((row) => row.id)).toEqual(ids.slice(0, 3));
    expect(oldest.hasEarlier).toBeFalsy();
    for (const outside of [sibling, ids[63]!]) {
      expect(controller.earlierTurns({ root, chat: fork, before: outside }).conversation).toEqual(
        [],
      );
      expect(() => controller.forkChat({ root, chat: fork, from: outside })).toThrow(/已完成/);
      expect(() =>
        f.store.create(
          root,
          f.workspace,
          "forged",
          f.options,
          { id: fork, parent: outside, title: "bad" },
          fork,
        ),
      ).toThrow(/最新/);
    }
    expect(() => controller.earlierTurns({ root: root + "x", chat: fork, before: from })).toThrow(
      /已切换/,
    );
    expect(() => f.store.forkChat(root + "x", chat, from)).toThrow(/已完成/);
    const early = controller.forkChat({ root, chat: fork, from: ids[1] }).id;
    expect(controller.detail(early).conversation.map((row) => row.id)).toEqual(ids.slice(0, 2));
  } finally {
    f.close();
  }
});

it("keeps desktop history queries bounded while each turn keeps its own log", () => {
  const f = fixture();
  const controller = new DesktopController(
    f.store,
    {},
    { root: f.workspace.root, cwd: f.workspace.root },
  );
  const count = counted(f.store);
  try {
    const first = f.turn("First");
    f.store.log(first.id, { event: "progress", message: "first" });
    const start = count();
    expect(controller.detail(first.id).activity[0]?.message).toBe("first");
    const single = count() - start;
    let last = first;
    for (let index = 1; index < 30; index++) {
      last = f.store.create(
        f.workspace.root,
        f.workspace,
        String(index),
        f.options,
        { id: first.id, parent: last.id, title: "First" },
        last.id,
      );
      last.status = "succeeded";
      f.store.save(last);
      f.store.log(last.id, { event: "progress", message: String(index) });
      f.store.release(last);
    }
    const before = count();
    const view = controller.detail(last.id);
    expect(view.conversation.map((turn) => turn.activity?.[0]?.message)).toEqual([
      "first",
      ...Array.from({ length: 29 }, (_, i) => String(i + 1)),
    ]);
    expect(view.activity).toEqual(view.conversation.at(-1)?.activity);
    expect(single).toBeLessThanOrEqual(5);
    expect(count() - before).toBe(single);
  } finally {
    f.close();
  }
});

it("reads only valid activity fields from old or interrupted logs for stored runs", () => {
  const f = fixture();
  try {
    const first = f.turn("With logs");
    const second = f.turn("No log");
    const long = { event: "tool", message: "值".repeat(24_000), at: "2026-01-01T00:00:00Z" };
    const last = { event: "progress", message: "done" };
    writeFileSync(
      join(f.store.directory, "logs", first.id + ".jsonl"),
      [
        "null",
        JSON.stringify({ ...long, nativeSession: "private" }),
        JSON.stringify({ ...last, at: 123 }),
        JSON.stringify({ ...last, event: {} }),
        JSON.stringify({ message: "no event" }),
        '{"event":"partial"',
        JSON.stringify(last),
      ].join("\r\n"),
    );
    const activities = f.store.activitiesFor([first.id, second.id]);
    expect(activities.get(first.id)).toEqual([long, last]);
    expect(activities.get(second.id)).toEqual([]);
    expect(() => f.store.activitiesFor(["missing"])).toThrow("Run not found");
    expect(() => f.store.activitiesFor(["../other"])).toThrow("Run not found");
  } finally {
    f.close();
  }
});

it("groups the attempts of many turns in one read and keeps missing turns empty", () => {
  const f = fixture();
  try {
    const run = f.turn("Request");
    const groups = f.store.attemptsFor([run.id, "missing"]);

    expect(groups.get(run.id)).toEqual(f.store.attempts(run.id));
    expect(groups.get("missing")).toEqual([]);
    expect(f.store.attemptsFor([]).size).toBe(0);
  } finally {
    f.close();
  }
});

it("rolls back the run when writing the other half of a checkpoint fails", () => {
  const f = fixture();
  const db = new DatabaseSync(join(f.store.directory, "runs.sqlite"));
  const reader = Store.openReadOnly(f.store.directory)!;
  try {
    const run = f.store.create(f.workspace.root, f.workspace, "Request", f.options);
    const attempt = f.store.begin(run, "worker");
    db.exec(`CREATE TRIGGER fail_attempt BEFORE UPDATE ON attempts
      BEGIN SELECT RAISE(ABORT, 'failed attempt'); END`);
    run.tokenSum = 8;
    attempt.usage = { total: 8 };
    attempt.state = "succeeded";
    expect(() => f.store.checkpoint(run, attempt)).toThrow("failed attempt");
    expect(reader.get(run.id).tokenSum).toBe(0);
    expect(reader.attempts(run.id)[0]?.state).toBe("running");
    expect(reader.workspaceBusy(run.root)).toBe(true);

    db.exec("DROP TRIGGER fail_attempt");
    f.store.checkpoint(run, attempt);
    expect(reader.get(run.id).tokenSum).toBe(8);
    expect(reader.attempts(run.id)).toEqual([attempt]);
  } finally {
    reader.close();
    db.close();
    f.close();
  }
});

it("derives locks and cancellation from current rows after a legacy chat acknowledgement", () => {
  const f = fixture();
  try {
    const run = f.store.create(f.workspace.root, f.workspace, "Old acknowledgement", f.options);
    run.status = "cancelled";
    const legacy = { ...run, locked: true, cancelRequested: true };
    f.store.save(legacy);
    f.store.release(run);
    expect(f.store.describe(run.id)).toEqual(run);
    expect(f.store.conversation(run.root, run.id, 1)).toEqual([run]);
  } finally {
    f.close();
  }
});

it("keeps the stop and cancellation intact if reclaiming the workspace fails mid-resume", () => {
  const f = fixture();
  const db = new DatabaseSync(join(f.store.directory, "runs.sqlite"));
  try {
    const options = optionsSchema.parse({ mode: "workflow", config: {} });
    const run = f.store.create(
      f.workspace.root,
      f.workspace,
      "Plan",
      options,
      undefined,
      undefined,
      {
        id: "cruise",
        round: 1,
        deadline: Date.now() + 60_000,
        branch: "refs/heads/main",
      },
    );
    const attempt = f.store.begin(run, "planner");
    f.store.saveAttempt(run.id, { ...attempt, usage: { total: 7 } });
    f.store.requestCancel(run.id);
    f.store.release(run);
    // The attempt has been acknowledged inside reserve(), but the claim is not durable yet.
    db.exec(`CREATE TRIGGER fail_claim BEFORE UPDATE OF owner ON runs WHEN NEW.owner IS NOT NULL
      BEGIN SELECT RAISE(ABORT, 'failed claim'); END`);
    expect(() => f.store.resume(run.id, f.workspace, true, 1)).toThrow("failed claim");
    expect(f.store.describe(run.id)).toMatchObject({
      locked: true,
      cancelRequested: true,
      cancelVersion: 1,
      tokenSum: 0,
    });
    expect(f.store.attempts(run.id)[0]?.state).toBe("running");
    expect(f.store.workspaceBusy(run.root)).toBe(false);

    db.exec("DROP TRIGGER fail_claim");
    const resumed = f.store.resume(run.id, f.workspace, true, 1);
    expect(resumed.tokenSum).toBe(7);
    expect(f.store.cancelRequested(run.id)).toBe(false);
    expect(f.store.attempts(run.id)[0]?.state).toBe("interrupted");
    f.store.release(resumed);
    expect(f.store.resume(run.id, f.workspace, true, 1).tokenSum).toBe(7);
  } finally {
    db.close();
    f.close();
  }
});

it("keeps a single owner and does not restart a terminal review, even on explicit resume", () => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "ekiden-store-"));
  const store = new Store(join(directory, "state"));
  try {
    const workspace = {
      root: join(directory, "project"),
      fingerprint: "checkpoint",
      head: "head",
      changes: [],
    };
    const options = optionsSchema.parse({ mode: "workflow", config: {} });
    const run = store.create(workspace.root, workspace, "Round", options, undefined, undefined, {
      id: "cruise-1",
      round: 1,
      deadline: Date.now() + 3_600_000,
      branch: "refs/heads/main",
    });
    expect(() => store.resume(run.id, workspace, true)).toThrow(/already in use/);
    run.phase = "done";
    run.status = "blocked";
    run.message = "Review reported a blocking issue";
    run.review = "BLOCK\nPlease correct note.txt";
    store.save(run);
    store.release(run);
    expect(() => store.resume(run.id, workspace, true)).toThrow(/already finished/);
    store.requestCancel(run.id);
    expect(() => store.resume(run.id, workspace, false)).toThrow(/cancelled/);
    expect(store.cancelRequested(run.id)).toBe(true);
    expect(store.get(run.id)).toMatchObject({
      phase: "done",
      status: "blocked",
      review: run.review,
    });
    expect(store.workspaceBusy(workspace.root)).toBe(false);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("projects completed cruise objectives in order and ignores malformed criteria", () => {
  const f = fixture();
  const workflow = optionsSchema.parse({ mode: "workflow", config: {} });
  const otherRoot = join(f.workspace.root, "worktree");
  const add = (input: {
    cruiseId?: string;
    round: number;
    root?: string;
    verification?: Run["verification"];
    commit?: unknown;
    objective?: unknown;
    acceptanceCriteria?: unknown;
  }) => {
    const root = input.root ?? f.workspace.root;
    const workspace = { ...f.workspace, root };
    const run = f.store.create(
      root,
      workspace,
      "Round " + input.round,
      workflow,
      undefined,
      undefined,
      {
        id: input.cruiseId ?? "cruise",
        round: input.round,
        deadline: Date.now() + 3_600_000,
        branch: "refs/heads/main",
      },
    );
    run.verification = input.verification ?? "passed";
    if (input.commit !== undefined) (run.autopilot as { commit?: unknown }).commit = input.commit;
    run.review = "review ".repeat(6000);
    run.tests = "verification output ".repeat(6000);
    if ("objective" in input) {
      const task: Record<string, unknown> = {
        id: "one",
        objective: input.objective,
        dependencies: [],
        status: "succeeded",
      };
      if ("acceptanceCriteria" in input) task.acceptanceCriteria = input.acceptanceCriteria;
      run.subtasks = [task] as unknown as NonNullable<Run["subtasks"]>;
    }
    f.store.save(run);
    f.store.release(run);
    return run;
  };
  try {
    const first = add({
      round: 1,
      commit: "1111111111111111111111111111111111111111",
      objective: "First goal",
      acceptanceCriteria: ["first criterion"],
    });
    add({
      round: 2,
      verification: "failed",
      commit: "2222222222222222222222222222222222222222",
      objective: "Failed goal",
      acceptanceCriteria: ["x"],
    });
    add({ round: 3, commit: "", objective: "Blank commit", acceptanceCriteria: ["x"] });
    add({ round: 4, objective: "Missing commit", acceptanceCriteria: ["x"] });
    add({
      round: 5,
      commit: "5555555555555555555555555555555555555555",
      objective: "Mixed criteria",
      acceptanceCriteria: ["ok", 7],
    });
    add({
      round: 6,
      commit: "6666666666666666666666666666666666666666",
      objective: "String criteria",
      acceptanceCriteria: "not a list",
    });
    add({
      round: 7,
      commit: "7777777777777777777777777777777777777777",
      objective: "Null criteria item",
      acceptanceCriteria: [null],
    });
    add({
      round: 8,
      root: otherRoot,
      commit: "8888888888888888888888888888888888888888",
      objective: "Second goal",
      acceptanceCriteria: ["second criterion"],
    });
    add({
      round: 9,
      commit: "9999999999999999999999999999999999999999",
      objective: "Legacy goal",
    });
    add({
      round: 10,
      commit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      objective: "   ",
      acceptanceCriteria: [],
    });
    add({
      round: 11,
      commit: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      objective: "Last goal",
      acceptanceCriteria: ["last criterion"],
    });
    add({
      round: 12,
      commit: { hash: "dddddddddddddddddddddddddddddddddddddddd" },
      objective: "Object commit",
      acceptanceCriteria: ["x"],
    });
    add({
      round: 13,
      commit: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
      objective: { text: "Object objective" },
      acceptanceCriteria: ["x"],
    });
    add({
      round: 14,
      commit: "ffffffffffffffffffffffffffffffffffffffff",
      objective: ["Array objective"],
      acceptanceCriteria: ["x"],
    });
    add({
      round: 15,
      verification: "failed",
      commit: "abababababababababababababababababababab",
      objective: "Huge failed criterion",
      acceptanceCriteria: 9007199254740992,
    });
    add({
      round: 16,
      commit: "acacacacacacacacacacacacacacacacacacacac",
      objective: "Huge criteria",
      acceptanceCriteria: 9007199254740992,
    });
    add({
      round: 17,
      commit: "adadadadadadadadadadadadadadadadadadadad",
      objective: 9007199254740992,
      acceptanceCriteria: ["x"],
    });
    add({
      round: 18,
      commit: "aeaeaeaeaeaeaeaeaeaeaeaeaeaeaeaeaeaeaeae",
      objective: "Final goal",
      acceptanceCriteria: ["final criterion"],
    });
    add({
      round: 19,
      commit: "afafafafafafafafafafafafafafafafafafafaf",
      objective: "Explicit null goal",
      acceptanceCriteria: null,
    });
    add({
      cruiseId: "other",
      round: 1,
      commit: "cccccccccccccccccccccccccccccccccccccccc",
      objective: "Other cruise goal",
      acceptanceCriteria: ["other criterion"],
    });

    const statements = counted(f.store);
    const before = statements();
    const completed = f.store.completedObjectives("cruise");
    expect(statements() - before).toBe(1);
    expect(completed).toEqual([
      { objective: "First goal", acceptanceCriteria: ["first criterion"] },
      { objective: "Second goal", acceptanceCriteria: ["second criterion"] },
      { objective: "Legacy goal", acceptanceCriteria: [] },
      { objective: "Last goal", acceptanceCriteria: ["last criterion"] },
      { objective: "Final goal", acceptanceCriteria: ["final criterion"] },
    ]);

    const reopened = Store.openReadOnly(f.store.directory)!;
    try {
      expect(reopened.completedObjectives("cruise")).toEqual(completed);
    } finally {
      reopened.close();
    }

    const run = f.store.get(first.id);
    const plan = (objective: string, acceptanceCriteria: string[]) =>
      JSON.stringify({
        subtasks: [{ id: "one", objective, dependencies: [], acceptanceCriteria }],
      });
    expect(selectImprovement(run, plan("First goal", ["first criterion"]), completed)).toBe(false);
    expect(selectImprovement(run, plan("Mixed criteria", ["ok"]), completed)).toBe(true);
    expect(run.request).toBe("Mixed criteria");
    expect(selectImprovement(run, plan("Object commit", ["x"]), completed)).toBe(true);
    expect(run.request).toBe("Object commit");

    applyPlan(run, plan("Explicit null goal", []), () => {}, completed);
    expect(run.phase).toBe("implement");
    expect(run.activeSubtask).toBe("one");
    expect(run.autopilot?.noWork).toBeUndefined();
    expect(run.request).toBe("Explicit null goal");
  } finally {
    f.close();
  }
});

it("applies JavaScript trim and lossless JSON decoding to completed cruise dedupe", () => {
  const f = fixture();
  const workflow = optionsSchema.parse({ mode: "workflow", config: {} });
  let round = 0;
  const add = (input: {
    commit?: unknown;
    objective?: unknown;
    acceptanceCriteria?: unknown;
    missingCriteria?: boolean;
  }) => {
    round++;
    const run = f.store.create(
      f.workspace.root,
      f.workspace,
      "Round " + round,
      workflow,
      undefined,
      undefined,
      {
        id: "cruise",
        round,
        deadline: Date.now() + 3_600_000,
        branch: "refs/heads/main",
      },
    );
    run.verification = "passed";
    if (input.commit !== undefined) (run.autopilot as { commit?: unknown }).commit = input.commit;
    const task: Record<string, unknown> = {
      id: "one",
      objective: input.objective,
      dependencies: [],
      status: "succeeded",
    };
    if (!input.missingCriteria) task.acceptanceCriteria = input.acceptanceCriteria;
    run.subtasks = [task] as unknown as NonNullable<Run["subtasks"]>;
    f.store.save(run);
    f.store.release(run);
    return run;
  };
  try {
    const validCommit = "1".repeat(40);
    const blankChars = Array.from(
      "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff",
    );
    for (const blank of [...blankChars, " \t\r\n\u3000 "]) {
      add({ commit: blank, objective: "Blank commit goal", acceptanceCriteria: ["criterion"] });
      add({ commit: validCommit, objective: blank, acceptanceCriteria: ["criterion"] });
    }
    add({ commit: validCommit, objective: "Explicit null criteria", acceptanceCriteria: null });
    add({ commit: validCommit, objective: "String criteria", acceptanceCriteria: "not a list" });
    add({ commit: validCommit, objective: "Mixed criteria", acceptanceCriteria: ["ok", 7] });
    add({ commit: validCommit, objective: 9007199254740992, acceptanceCriteria: ["criterion"] });
    add({
      commit: validCommit,
      objective: "Huge criteria",
      acceptanceCriteria: 9007199254740992,
    });
    add({ commit: { hash: validCommit }, objective: "Object commit", acceptanceCriteria: ["c"] });
    const reference = add({
      commit: validCommit,
      objective: "  padded goal\t\n",
      acceptanceCriteria: ["  padded criterion\t"],
    });
    add({ commit: validCommit, objective: "x\uD800", acceptanceCriteria: ["x\uD800"] });
    add({
      commit: validCommit,
      objective: "x\uFFFD\uFFFD\uFFFD",
      acceptanceCriteria: ["x\uFFFD\uFFFD\uFFFD"],
    });
    add({ commit: validCommit, objective: "nul\0tail", acceptanceCriteria: ["criterion\0tail"] });
    add({ commit: validCommit, objective: "nul", acceptanceCriteria: ["criterion"] });
    add({ commit: validCommit, objective: "legacy goal", missingCriteria: true });

    const completed = f.store.completedObjectives("cruise");
    expect(completed).toEqual([
      { objective: "  padded goal\t\n", acceptanceCriteria: ["  padded criterion\t"] },
      { objective: "x\uD800", acceptanceCriteria: ["x\uD800"] },
      { objective: "x\uFFFD\uFFFD\uFFFD", acceptanceCriteria: ["x\uFFFD\uFFFD\uFFFD"] },
      { objective: "nul\0tail", acceptanceCriteria: ["criterion\0tail"] },
      { objective: "nul", acceptanceCriteria: ["criterion"] },
      { objective: "legacy goal", acceptanceCriteria: [] },
    ]);

    const run = f.store.get(reference.id);
    const plan = (objective: string, acceptanceCriteria: string[]) =>
      JSON.stringify({
        subtasks: [{ id: "one", objective, dependencies: [], acceptanceCriteria }],
      });
    expect(selectImprovement(run, plan("x\uD800", ["x\uD800"]), completed)).toBe(false);
    expect(
      selectImprovement(run, plan("x\uFFFD\uFFFD\uFFFD", ["x\uFFFD\uFFFD\uFFFD"]), completed),
    ).toBe(false);
    expect(selectImprovement(run, plan("x\uFFFD\uFFFD", ["x\uFFFD\uFFFD\uFFFD"]), completed)).toBe(
      true,
    );
    expect(selectImprovement(run, plan("nul\0tail", ["criterion\0tail"]), completed)).toBe(false);
    expect(selectImprovement(run, plan("nul\0other", ["criterion\0tail"]), completed)).toBe(true);
    expect(selectImprovement(run, plan("legacy goal", []), completed)).toBe(false);
  } finally {
    f.close();
  }
});

it("lets only a stored run own a log file", () => {
  const f = fixture();
  try {
    expect(() => f.store.logs("../../outside")).toThrow(/not found/i);
    expect(() => f.store.log("../../outside", { event: "stage", message: "x" })).toThrow(
      /not found/i,
    );
    const run = f.turn("Request");
    f.store.log(run.id, { event: "stage", message: "hello" });

    expect(f.store.logs(run.id)).toContain("hello");
  } finally {
    f.close();
  }
});
