import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";

import { DesktopController } from "../src/desktop/controller.js";
import { cruiseDeadlineHint } from "../src/desktop/cruise-deadline.js";
import { cruiseScene } from "../src/desktop/cruise-scene.js";
import { Store } from "../src/store.js";
import { workspaceKey } from "../src/workspace.js";
import { add, workspace } from "./helpers/cruise-history.js";

function setup() {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "ekiden-live-"));
  const cwd = join(root, "project");
  mkdirSync(cwd);
  const worker = new Store(join(root, "state"));
  // The desktop opens its own connection before the detached worker starts.
  const ui = new DesktopController(new Store(worker.directory), {}, { cwd, root: cwd });
  const cruiseId = randomUUID();
  const run = add(worker, cwd, cruiseId, 1, {}, "running", false, workspace(workspaceKey(cwd)));
  run.options.collaboration = "auto";
  run.phase = "implement";
  run.activeAgent = "opencode";
  const attemptId = worker.begin(run, "opencode").id;
  const abort = new AbortController();
  const writer = worker.openLive(run, attemptId, "opencode", "implement", abort.signal);
  const target = { runId: run.id, cruiseId, attemptId };
  const current = () => ui.cruiseHistory({ cruiseId, page: 0 }).current;
  const member = () => current()?.live?.members.find((m) => m.attemptId === attemptId);
  onTestFinished(async () => {
    abort.abort();
    worker.close();
    await ui.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  return { worker, ui, run, writer, target, current, member, abort, root, cwd };
}

it("addresses only a connected attempt, keeps the writer visible, and never replays a lost steer", async () => {
  const { worker, run, ui, writer, target, abort, current, member } = setup();
  const leadAttempt = worker.begin(run, "codex", undefined, undefined, undefined, "agent");
  const lead = worker.openLive(run, leadAttempt.id, "codex", "lead", abort.signal);
  const action = { ...target, action: "steer", text: "Keep the old export." };
  expect(() => ui.interveneCruise(action)).toThrow();
  const first = Promise.withResolvers<void>();
  const send = vi.fn(async () => first.promise);
  const disconnect = writer.connect(send);
  const other = vi.fn(async () => {});
  lead.connect(other);
  expect(current()?.stage?.agent?.label).toBe("OpenCode");
  expect(current()?.live?.members.map((m) => m.role)).toEqual(["implement", "lead"]);
  expect(() =>
    ui.interveneCruise({ ...action, attemptId: leadAttempt.id, shareWithReview: true }),
  ).toThrow();
  expect(() => ui.interveneCruise({ ...action, runId: randomUUID() })).toThrow();
  expect(() => ui.interveneCruise({ ...action, text: "x".repeat(1501) })).toThrow();
  ui.interveneCruise(action);
  expect(member()?.pending).toBe(true);
  expect(() => ui.interveneCruise(action)).toThrow();
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  disconnect();
  expect(member()?.canSteer).toBe(false);
  expect(current()?.stage?.agent).toBeUndefined();
  expect(() => ui.interveneCruise(action)).toThrow();
  const next = vi.fn(async () => {});
  writer.connect(next);
  expect(member()?.canSteer).toBe(true);
  expect(current()?.stage?.agent?.label).toBe("OpenCode");
  first.resolve();
  ui.interveneCruise({ ...action, text: "New guidance." });
  await vi.waitFor(() =>
    expect(current()?.live?.messages.map((m) => m.direction)).toEqual(["missed", "user"]),
  );
  expect(next).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("New guidance."));
  expect(other).not.toHaveBeenCalled();
  writer.report("up", "token=secret-value");
  expect(current()?.live?.messages.at(-1)?.text).not.toContain("secret-value");
  writer.close();
  expect(() => ui.interveneCruise(action)).toThrow();
  expect(current()?.live?.members.map((m) => m.role)).toEqual(["lead"]);
  lead.report("up", "Private coordination note");
  const listed = ui.cruises({ page: 0 }).cruises[0]!;
  const detail = current()!;
  expect(detail.live?.messages.at(-1)?.text).toBe("Private coordination note");
  expect(listed.live).toBeUndefined();
  expect(JSON.stringify(listed)).not.toContain("Private coordination note");
  expect(JSON.stringify(listed)).not.toContain(leadAttempt.id);
  const now = Date.now();
  const scene = cruiseScene(listed, cruiseDeadlineHint(listed, now), now);
  expect(scene.title).toContain("Codex 仍在工作（只读）");
  expect(scene).toEqual(cruiseScene(detail, cruiseDeadlineHint(detail, now), now));
  expect(current()?.stage?.agent).toBeUndefined();
  expect(
    current()?.stage?.lineup?.find((item) => item.phase === "implement")?.active,
  ).toBeUndefined();
  lead.close();
  expect(current()?.live).toBeUndefined();
  expect(current()?.stage?.agent).toBeUndefined();
  expect(worker.describe(run.id).activeAgent).toBe("opencode");
});

it("expires both channels on a phase change even if it switches back before polling", () => {
  const { worker, run, writer, current, abort, ui, target } = setup();
  const attempt = worker.begin(run, "codex", undefined, undefined, undefined, "agent");
  const lead = worker.openLive(run, attempt.id, "codex", "lead", abort.signal);
  lead.connect(async () => {});
  const disconnect = writer.connect(async () => {});
  const steer = (attemptId: string) =>
    ui.interveneCruise({ ...target, attemptId, action: "steer", text: "For this turn only" });
  expect(current()?.stage?.agent?.label).toBe("OpenCode");
  expect(current()?.live?.members.map((m) => m.role)).toEqual(["implement", "lead"]);
  steer(target.attemptId);
  run.phase = "review";
  worker.save(run);
  expect(worker.liveLeases([run.id]).get(run.id)).toEqual([]);
  expect(worker.cruiseLive(run, (label) => ({ label }))).toBeUndefined();
  expect(current()?.live).toBeUndefined();
  expect(current()?.stage?.agent).toBeUndefined();
  expect(() => steer(attempt.id)).toThrow();
  expect(() =>
    worker.openLive(run, target.attemptId, "opencode", "implement", abort.signal),
  ).toThrow("Inactive attempt");
  run.phase = "implement";
  worker.save(run);
  expect(current()?.live).toBeUndefined();
  expect(() => steer(attempt.id)).toThrow();
  disconnect();
  writer.connect(async () => {});
  expect(worker.liveLeases([run.id]).get(run.id)).toEqual([]);
  expect(current()?.live).toBeUndefined();
  expect(current()?.stage?.agent).toBeUndefined();
  expect(() => steer(target.attemptId)).toThrow();
  expect(() => steer(attempt.id)).toThrow();

  writer.close();
  lead.close();
  for (const old of worker.attempts(run.id))
    worker.checkpoint(run, { ...old, state: "interrupted" });
  const next = worker.begin(run, "opencode");
  const fresh = worker.openLive(run, next.id, "opencode", "implement", abort.signal);
  expect(current()?.stage?.agent).toBeUndefined();
  expect(() => steer(next.id)).toThrow();
  const offline = ui.cruises({ page: 0 }).cruises[0]!;
  expect(offline.stage?.teamActivity).toBe("offline");
  expect(current()?.stage).toEqual(offline.stage);
  fresh.connect(async () => {});
  expect(current()?.stage?.agent?.label).toBe("OpenCode");
  expect(current()?.live?.members).toEqual([
    expect.objectContaining({ attemptId: next.id, canSteer: true }),
  ]);
  expect(current()?.live?.messages).toEqual([]);
  steer(next.id);
  expect(() => steer(target.attemptId)).toThrow();
});

it("never silently drops a shared condition, and keeps private steering available when full", async () => {
  const { writer, target, ui, member } = setup();
  const send = vi.fn(async () => {});
  writer.connect(send);
  const share = (text: string, shareWithReview = true) =>
    ui.interveneCruise({
      ...target,
      action: "steer",
      text,
      ...(shareWithReview && { shareWithReview: true }),
    });
  const conditions = ["Keep shortcuts", "Keep locales", "Keep themes", "Preserve old exports"];
  for (const text of conditions) {
    share(text);
    await vi.waitFor(() => expect(member()?.pending).toBeFalsy());
  }
  expect(member()?.sharingFull).toBe(true);
  expect(() => share("Keep the rest")).toThrow(/4/);
  share("Private note", false);
  await vi.waitFor(() => expect(member()?.pending).toBeFalsy());
  expect(send).toHaveBeenCalledTimes(5);
  expect(writer.sharedGuidance).toEqual(conditions);
});

it("binds the single decision to the current project, exact command and active worker", async () => {
  const { worker, ui, run, writer, target, cwd, root, current, member } = setup();
  const signal = AbortSignal.timeout(5000);
  const command = "node --test local-approval-check.test.cjs";
  const waiting = writer.confirm({ command, cwd }, signal, "codex");
  const request = member()?.approval;
  expect(member()?.label).toBe("OpenCode");
  expect(request).toMatchObject({ command, cwd });
  const list = JSON.stringify(ui.cruises({ page: 0 }));
  expect(list).not.toContain(command);
  expect(list).not.toContain(request!.id);
  expect(ui.view().cruiseApproval).toBe(target.cruiseId);
  const filtered = ui.cruiseHistory({
    cruiseId: target.cruiseId,
    status: "succeeded",
    page: 1,
    onlyWithCommit: true,
  });
  expect(filtered.rounds).toEqual([]);
  expect(filtered.current).toMatchObject({
    canCancel: true,
    runId: run.id,
    live: { members: [{ approval: request }] },
  });
  expect(filtered.current?.resumeVersion).toBeUndefined();
  const decision = { ...target, action: "decide", id: request!.id, accept: true };
  ui.attach({ cwd: root, root });
  expect(current()?.live).toBeUndefined();
  expect(ui.view().cruiseApproval).toBeUndefined();
  const { projects } = ui.view();
  const pending = projects.flatMap((project) => project.runs).find((head) => head.id === run.id);
  expect(pending).toMatchObject({ awaitingApproval: true, approvalExpiresAt: request!.expiresAt });
  expect(JSON.stringify(projects)).not.toContain(command);
  expect(JSON.stringify(projects)).not.toContain(request!.id);
  expect(() => ui.interveneCruise(decision)).toThrow();
  ui.attach({ cwd, root: cwd });
  for (const change of [
    { id: randomUUID() },
    { command: "echo hijack" },
    { attemptId: randomUUID() },
  ])
    expect(() => ui.interveneCruise({ ...decision, ...change })).toThrow();
  ui.interveneCruise(decision);
  expect(() => ui.interveneCruise(decision)).toThrow();
  expect(ui.view().cruiseApproval).toBeUndefined();
  expect(
    ui
      .view()
      .projects.flatMap((project) => project.runs)
      .some((head) => head.awaitingApproval),
  ).toBe(false);
  expect(await waiting).toBe(true);
  const next = writer.confirm({ command, cwd }, signal);
  expect(() => ui.interveneCruise(decision)).toThrow();
  ui.interveneCruise({ ...decision, id: member()!.approval!.id, accept: false });
  expect(await next).toBe(false);
  expect(
    JSON.stringify([worker.get(run.id), worker.attempts(run.id), worker.logs(run.id)]),
  ).not.toContain(command);
});

it("fails closed for unsafe commands, expired decisions and cancellation after an approval", async () => {
  const { worker, ui, run, writer, target, cwd, root, member, current } = setup();
  const signal = AbortSignal.timeout(5000);
  const valid = { command: "git status", cwd };
  for (const request of [
    { ...valid, cwd: root },
    { command: "x".repeat(8193), cwd },
    { command: "token=example", cwd },
    { command: "echo x\u202efile", cwd },
  ])
    expect(await writer.confirm(request, signal)).toBe(false);
  const abort = new AbortController();
  const expired = writer.confirm(valid, abort.signal);
  const id = member()!.approval!.id;
  abort.abort();
  expect(await expired).toBe(false);
  expect(() => ui.interveneCruise({ ...target, action: "decide", id, accept: true })).toThrow();
  const waiting = writer.confirm(valid, signal);
  ui.interveneCruise({ ...target, action: "decide", id: member()!.approval!.id, accept: true });
  worker.requestCancel(run.id);
  expect(await waiting).toBe(false);
  expect(current()?.live).toBeUndefined();
});

it("pauses new input without losing a pending delivery receipt during approval", async () => {
  const { writer, target, ui, member, current } = setup();
  const receipt = Promise.withResolvers<void>();
  const send = vi.fn(() => receipt.promise);
  writer.connect(send);
  const action = { ...target, action: "steer", text: "use mint", shareWithReview: true };
  ui.interveneCruise(action);
  await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
  writer.setPaused(true);
  expect(member()?.canSteer).toBe(false);
  expect(current()?.stage?.agent?.label).toBe("OpenCode");
  receipt.resolve();
  await vi.waitFor(() => expect(member()?.pending).toBeFalsy());
  expect(current()?.live?.messages.at(-1)?.direction).toBe("user");
  expect(writer.sharedGuidance).toEqual(["use mint"]);
  expect(() => ui.interveneCruise(action)).toThrow();
  writer.setPaused(false);
  expect(member()?.canSteer).toBe(true);
  expect(send).toHaveBeenCalledOnce();
});
