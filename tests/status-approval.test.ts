import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { Command } from "commander";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";

import { configureCliLanguage } from "../src/cli-language.js";
import { registerHistory } from "../src/cli-history.js";
import { Store } from "../src/store.js";
import { workspaceKey } from "../src/workspace.js";
import { add, rawState, workspace } from "./helpers/cruise-history.js";

function setup() {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "ekiden-status-approval-"));
  const directory = join(root, "state");
  const worker = new Store(directory);
  const stops: AbortController[] = [];
  const print = vi.spyOn(console, "log").mockImplementation(() => {});
  onTestFinished(() => {
    for (const stop of stops) stop.abort();
    worker.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const status = async (...args: string[]) => {
    print.mockClear();
    const cli = new Command().version("0.0.0");
    registerHistory(cli, () => directory);
    await cli.parseAsync(["status", ...args], { from: "user" });
    return String(print.mock.calls.at(-1)?.[0]);
  };
  const start = (label: string) => {
    const cwd = join(root, label);
    mkdirSync(cwd);
    const cruiseId = randomUUID();
    const run = add(worker, cwd, cruiseId, 1, {}, "running", false, workspace(workspaceKey(cwd)));
    run.options.collaboration = "auto";
    run.phase = "implement";
    run.activeAgent = "opencode";
    const attempt = worker.begin(run, "opencode");
    const abort = new AbortController();
    stops.push(abort);
    const writer = worker.openLive(run, attempt.id, "opencode", "implement", abort.signal);
    return { label, cwd, cruiseId, run, attempt, abort, writer };
  };
  const pending = async (label: string) => {
    const live = start(label);
    const command = `node --test ${label}-approval-check.cjs`;
    const reason = `private-${label}-reason`;
    const waiting = live.writer.confirm(
      { command, cwd: live.cwd, reason },
      AbortSignal.timeout(5000),
      "opencode",
    );
    const request = () =>
      worker
        .cruiseLive(live.run, () => ({ label: "OpenCode" }))
        ?.members.find((member) => member.attemptId === live.attempt.id)?.approval;
    await vi.waitFor(() => expect(request()).toBeDefined());
    const approval = request();
    expect(approval).toBeDefined();
    return { ...live, command, reason, approval: approval!, request, waiting };
  };
  const snapshot = () => {
    const raw = new DatabaseSync(join(directory, "runs.sqlite"));
    try {
      return {
        ...rawState(directory),
        live: raw.prepare("SELECT * FROM cruise_live ORDER BY attempt").all(),
      };
    } finally {
      raw.close();
    }
  };
  const decide = (
    live: { cwd: string; cruiseId: string; run: { id: string }; attempt: { id: string } },
    id: string,
    accept: boolean,
  ) =>
    worker.interveneCruise(workspaceKey(live.cwd), {
      cruiseId: live.cruiseId,
      runId: live.run.id,
      attemptId: live.attempt.id,
      action: "decide",
      id,
      accept,
    });
  return { root, directory, worker, status, start, pending, snapshot, decide };
}

afterEach(() => vi.restoreAllMocks());

it("shows a valid approval only for its run and decides via the controlled entry", async () => {
  const f = setup();
  const a = await f.pending("alpha");
  const b = f.start("beta");
  const before = f.snapshot();
  const first = await f.status(a.run.id);
  const second = await f.status(a.run.id);
  const other = await f.status(b.run.id);
  expect(f.snapshot()).toEqual(before);

  for (const text of [first, second]) {
    expect(text).toContain("State: running");
    expect(text).toContain("Command approval: waiting for you");
    expect(text).toContain("expires " + new Date(a.approval.expiresAt).toISOString());
    expect(text).toContain("Allow or deny in the Ekiden desktop app under Live team");
    expect(text).not.toContain(a.command);
    expect(text).not.toContain(a.reason);
    expect(text).not.toContain(a.approval.id);
  }
  expect(other).toContain("State: running");
  expect(other).not.toContain("Command approval:");
  expect(other).not.toContain(new Date(a.approval.expiresAt).toISOString());
  expect(other).not.toContain(a.command);
  expect(other).not.toContain(a.approval.id);

  const raw = await f.status(a.run.id, "--json");
  expect(JSON.parse(raw)).not.toHaveProperty("approval");
  expect(raw).not.toContain(a.approval.id);
  expect(raw).not.toContain(a.command);
  expect(a.request()).toEqual(a.approval);

  f.decide(a, a.approval.id, true);
  expect(await a.waiting).toBe(true);
  const after = await f.status(a.run.id);
  expect(after).toContain("State: running");
  expect(after).not.toContain("Command approval:");
});

it("separates the previous executor and failed check from an in-flight repair", async () => {
  const f = setup();
  const { run, attempt, writer, abort } = f.start("repair");
  writer.close();
  attempt.state = "succeeded";
  run.executor = "opencode";
  run.verification = "failed";
  run.phase = "repair";
  run.activeAgent = "codex";
  run.autopilot!.journey = {
    startedAt: 1,
    events: [
      { kind: "reply", phase: "implement", agent: "opencode", at: 2 },
      { kind: "escalate", phase: "repair", agent: "codex", at: 3 },
    ],
  };
  f.worker.checkpoint(run, attempt);
  const repair = f.worker.begin(run, "codex");
  const replacement = f.worker.openLive(run, repair.id, "codex", "implement", abort.signal);
  const disconnect = replacement.connect(async () => {});
  const before = await f.status(run.id, "--json");
  expect(JSON.parse(before).run).toMatchObject({
    activeAgent: "codex",
    executor: "opencode",
    verification: "failed",
  });
  try {
    configureCliLanguage(["--lang=en"]);
    const english = await f.status(run.id);
    expect(english).toContain("Live team: codex (repair, can receive messages)");
    expect(english).toContain("Previous executor: opencode");
    expect(english).toContain("Previous verification: failed");
    expect(english).not.toMatch(/^Executor:|^Verification:|Confirmed handoff/m);
    configureCliLanguage(["--lang=zh-CN"]);
    const chinese = await f.status(run.id);
    expect(chinese).toContain("本轮协作 · codex（修复，");
    expect(chinese).toContain("上次执行者 · opencode");
    expect(chinese).toContain("上次验证 · 失败");
    expect(chinese).not.toMatch(/^执行者 ·|^验证 ·|已确认交接/m);
    expect(await f.status(run.id, "--json")).toBe(before);
  } finally {
    configureCliLanguage(["--lang=en"]);
    disconnect();
    replacement.close();
  }
});

it("reports verified live leases without changing JSON or trusting stale active identity", async () => {
  const f = setup();
  const alpha = f.start("live-status");
  const leadAttempt = f.worker.begin(alpha.run, "codex", undefined, undefined, undefined, "agent");
  const lead = f.worker.openLive(alpha.run, leadAttempt.id, "codex", "lead", alpha.abort.signal);
  const send = vi.fn(async () => {});
  const disconnectWriter = alpha.writer.connect(send);
  const leadDisconnect = lead.connect(async () => {});
  const before = JSON.stringify(f.worker.describe(alpha.run.id));
  const rawBefore = await f.status(alpha.run.id, "--json");
  expect(JSON.parse(rawBefore)).toEqual({
    run: JSON.parse(before),
    attempts: f.worker.attempts(alpha.run.id),
  });
  expect((JSON.parse(rawBefore) as { run: Record<string, unknown> }).run.activeAgent).toBe(
    "opencode",
  );
  expect(await f.status(alpha.run.id, "--json")).toBe(rawBefore);

  const both = await f.status(alpha.run.id);
  expect(both).toContain("Live team: opencode (implement, can receive messages)");
  expect(both).toContain("codex (lead, can receive messages)");
  expect(both).toContain("implement  opencode  running");

  alpha.writer.setPaused(true);
  const paused = await f.status(alpha.run.id);
  expect(paused).toContain("opencode (implement, input paused)");
  expect(paused).toContain("implement  opencode  running");
  expect(await f.status(alpha.run.id, "--json")).toBe(rawBefore);
  alpha.writer.setPaused(false);

  disconnectWriter();
  const offline = await f.status(alpha.run.id);
  expect(offline).toContain("opencode (implement, not connected)");
  expect(offline).toContain("codex (lead, can receive messages)");
  expect(offline).toContain("implement  opencode  activity unconfirmed");
  expect(() =>
    f.worker.interveneCruise(workspaceKey(alpha.cwd), {
      cruiseId: alpha.cruiseId,
      runId: alpha.run.id,
      attemptId: alpha.attempt.id,
      action: "steer",
      text: "Do not deliver while offline",
    }),
  ).toThrow();

  alpha.writer.close();
  const leadOnly = await f.status(alpha.run.id);
  expect(leadOnly).toContain("Live team: codex (lead, can receive messages)");
  expect(leadOnly).not.toContain("opencode (");
  expect(leadOnly).not.toContain("opencode  running");
  expect(leadOnly).toContain("agent  codex  running");
  const unchanged = JSON.parse(await f.status(alpha.run.id, "--json")) as {
    run: Record<string, unknown>;
  };
  expect(unchanged.run.activeAgent).toBe("opencode");

  leadDisconnect();
  const disconnected = await f.status(alpha.run.id);
  expect(disconnected).toContain("codex (lead, not connected)");
  expect(disconnected).toContain("agent  codex  activity unconfirmed");

  f.worker.requestCancel(alpha.run.id);
  const cancelled = await f.status(alpha.run.id);
  expect(cancelled).not.toContain("Live team:");
  expect(cancelled).toContain("Cancellation: requested");
  expect(cancelled).toContain("implement  opencode  activity unconfirmed");
  expect(f.worker.liveLeases([alpha.run.id]).get(alpha.run.id)).toEqual([]);
});

it("hides expired, declined, cancelled, stopped and uncertain approvals", async () => {
  const f = setup();

  const expired = await f.pending("expired");
  const raw = new DatabaseSync(join(f.directory, "runs.sqlite"));
  try {
    raw
      .prepare(
        "UPDATE cruise_live SET approval = json_set(approval, '$.expiresAt', ?) WHERE attempt = ?",
      )
      .run(Date.now() - 1, expired.attempt.id);
  } finally {
    raw.close();
  }
  const expiredText = await f.status(expired.run.id);
  expect(expiredText).toContain("State: running");
  expect(expiredText).not.toContain("Command approval:");
  expect(() => f.decide(expired, expired.approval.id, true)).toThrow();
  expired.abort.abort();
  expect(await expired.waiting).toBe(false);

  const declined = await f.pending("declined");
  f.decide(declined, declined.approval.id, false);
  expect(await declined.waiting).toBe(false);
  const declinedText = await f.status(declined.run.id);
  expect(declinedText).toContain("State: running");
  expect(declinedText).not.toContain("Command approval:");

  const cancelled = await f.pending("cancelled");
  f.worker.requestCancel(cancelled.run.id);
  expect(await cancelled.waiting).toBe(false);
  const cancelledText = await f.status(cancelled.run.id);
  expect(cancelledText).toContain("Cancellation: requested");
  expect(cancelledText).not.toContain("Command approval:");

  const stopped = await f.pending("stopped");
  stopped.run.status = "blocked";
  stopped.attempt.state = "interrupted";
  f.worker.checkpoint(stopped.run, stopped.attempt);
  const stoppedText = await f.status(stopped.run.id);
  expect(stoppedText).toContain("State: blocked");
  expect(stoppedText).not.toContain("Stop unconfirmed");
  expect(stoppedText).not.toContain("Command approval:");
  stopped.abort.abort();
  expect(await stopped.waiting).toBe(false);

  const uncertain = await f.pending("uncertain");
  const exited = spawnSync(process.execPath, ["-e", ""]);
  expect(exited.pid).toBeTypeOf("number");
  const owner = new DatabaseSync(join(f.directory, "runs.sqlite"));
  try {
    owner.prepare("UPDATE runs SET owner = ? WHERE id = ?").run(exited.pid!, uncertain.run.id);
  } finally {
    owner.close();
  }
  const uncertainText = await f.status(uncertain.run.id);
  expect(uncertainText).toContain("State: blocked");
  expect(uncertainText).toContain("Stop unconfirmed");
  expect(uncertainText).not.toContain("Command approval:");
  expect(uncertainText).not.toContain("Live team:");
  expect(f.worker.liveLeases([uncertain.run.id]).get(uncertain.run.id)).toEqual([]);
  uncertain.abort.abort();
  expect(await uncertain.waiting).toBe(false);
});
