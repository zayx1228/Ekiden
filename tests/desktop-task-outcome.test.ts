import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { optionsSchema } from "../src/config.js";
import { DesktopController } from "../src/desktop/controller.js";
import { mountPendingTask, taskOutcome } from "../src/desktop/task-outcome.js";
import { projectReminders } from "../src/desktop/task-actions.js";
import { mountDelivery } from "../src/desktop/delivery-view.js";
import type { DesktopApi, DesktopCruise } from "../src/desktop/contracts.js";
import { Store } from "../src/store.js";
import { snapshot } from "../src/workspace.js";
import { workflow } from "../src/workflow.js";
import { registered } from "./helpers/agents.js";
import { testRepository } from "./helpers/cruise-repository.js";
import { installFakeDom } from "./helpers/desktop-dom.js";

async function fixture(checks: boolean, review = "PASS") {
  const f = testRepository({ "sample.md": "before" });
  const store = new Store(join(f.root, "state"));
  const probe = async () => ({
    version: "fixture",
    authenticated: true,
    models: [],
    quota: { status: "ok" as const, windows: [] },
  });
  const adapters = registered({
    planner: { probe, run: async () => "Update sample.md" },
    writer: {
      probe,
      run: async () => {
        f.write("sample.md", "after");
        return "Updated";
      },
    },
    judge: { probe, run: async () => review },
  });
  const controller = new DesktopController(store, adapters);
  onTestFinished(() => controller.close());
  await controller.select(f.cwd);
  f.write("private.md", "existing edits");
  const signal = AbortSignal.timeout(12000);
  const initial = await snapshot(f.cwd, signal);
  const run = store.create(
    f.cwd,
    initial,
    "Rewrite the example",
    optionsSchema.parse({
      mode: "workflow",
      review: "always",
      config: {
        roles: { plan: "planner", implement: "writer", review: "judge" },
        testCommands: checks ? [[process.execPath, "-e", "process.exitCode = 0"]] : [],
      },
    }),
  );
  await workflow(run, store, adapters, () => {}, signal);
  const detail = () => controller.detail(run.id);
  const pending = () =>
    store.chatHeads(initial.root).find((head) => head.conversationId === run.id)
      ?.awaitingAcceptance;
  return { ...f, controller, detail, pending, run, initial, store };
}

it("accepts only the reviewed working copy and never commits it", async () => {
  const f = await fixture(true);
  const detail = f.detail();
  const approval = { id: f.run.id, vote: "accepted", checkpoint: f.run.checkpoint.fingerprint };
  expect(detail.outcome).toMatchObject({
    previews: ["sample.md"],
    changed: true,
    hadChanges: true,
    changes: 2,
    verdict: "PASS",
  });
  expect(f.pending()).toBe(true);
  expect(() =>
    f.controller.resultFeedback({ ...approval, checkpoint: f.initial.fingerprint }),
  ).toThrow();
  f.write("sample.md", "later");
  await expect(f.controller.resultFeedback(approval)).rejects.toThrow();
  expect(f.detail().outcome?.receipt?.feedback).toBeUndefined();
  f.write("sample.md", "after");
  await expect(f.controller.resultFeedback(approval)).resolves.toBe("accepted");
  expect(f.pending()).toBeUndefined();
  expect(f.detail().outcome?.receipt?.feedback).toBe("accepted");
  expect(f.git("rev-parse", "HEAD")).toBe(f.initial.head);
  expect(f.git("status", "--porcelain")).toContain("sample.md");
  await f.controller.resultFeedback({ ...approval, vote: null });
  expect(f.pending()).toBe(true);
});

it("keeps one original receipt reachable after follow-ups, outside the page and out of forks", async () => {
  const f = await fixture(true);
  const { store, run, controller } = f;
  const options = optionsSchema.parse({ ...run.options, mode: "agent" });
  let parent = run.id;
  for (let i = 0; i < 31; i++) {
    const turn = store.create(
      f.cwd,
      run.checkpoint,
      "Question " + i,
      options,
      { id: run.id, title: "Example", parent },
      parent,
    );
    if (i === 0) {
      expect(turn.conversation?.deliveryId).toBe(run.id);
      // Simulate a follow-up saved before references were introduced.
      delete turn.conversation!.deliveryId;
    }
    turn.status = "succeeded";
    turn.phase = "done";
    store.save(turn);
    store.release(turn);
    parent = turn.id;
  }
  const page = controller.detail(parent);
  expect(page.hasEarlier).toBe(true);
  expect(page.conversation.some((turn) => turn.id === run.id)).toBe(false);
  expect(page.outcome).toBeUndefined();
  const { id: fork, snapshot } = controller.forkChat({
    root: run.root,
    chat: run.id,
    from: parent,
  });
  expect(snapshot.runs.find((h) => h.id === fork)?.awaitingAcceptance).toBeUndefined();
  const latest = snapshot.runs.find((h) => h.id === parent)!;
  expect(latest).toMatchObject({ awaitingAcceptance: true, pendingTask: run.id });
  expect(projectReminders(snapshot)[0]).toMatchObject({ head: latest, label: "待验收" });

  const { doc } = installFakeDom();
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const trigger = doc.register("pending-task", "button");
  const body = doc.createElement("body");
  Object.assign(doc, { body });
  const actions = {
    api: {
      task: vi.fn(async (id: string) => controller.detail(id)),
      resultFeedback: vi.fn(async (input: unknown) => controller.resultFeedback(input)),
      preview: vi.fn(),
    },
    review: vi.fn(),
    revise: vi.fn(),
  };
  const update = mountPendingTask(actions);
  update(latest, snapshot);
  const open = async (action?: string) => {
    trigger.click();
    await vi.waitFor(() => expect(body.textContent).toContain("确认验收"));
    const dialog = body.querySelector("dialog")!;
    expect(dialog.textContent).toContain(run.request);
    if (action) {
      dialog
        .querySelectorAll("button")
        .find((b) => b.textContent === action)!
        .click();
      expect(dialog.open).toBe(false);
    }
    return dialog;
  };
  await open("需要调整");
  expect(actions.api.task).toHaveBeenCalledWith(run.id);
  expect(actions.revise).toHaveBeenCalledWith(run.request);
  await open("查看当前改动");
  expect(actions.review).toHaveBeenCalledOnce();
  const card = await open();
  f.write("sample.md", "changed later");
  card.querySelector(".primary")!.click();
  await vi.waitFor(() => expect(card.textContent).toContain("工作区已变化"));
  expect(actions.api.resultFeedback).toHaveBeenCalledWith({
    id: run.id,
    vote: "accepted",
    checkpoint: run.checkpoint.fingerprint,
  });
  expect(f.pending()).toBe(true);
  f.write("sample.md", "after");
  card.querySelector(".primary")!.click();
  await vi.waitFor(() => expect(card.textContent).toContain("已验收"));
  expect(f.pending()).toBeUndefined();
  expect(store.feedback(parent)).toBeUndefined();
  update(
    controller.view().runs.find((h) => h.id === parent),
    snapshot,
  );
  expect(trigger.hidden).toBe(true);
  await controller.resultFeedback({ id: run.id, vote: null });
  expect(f.pending()).toBe(true);
  const newer = store.create(
    f.cwd,
    run.checkpoint,
    "Newer request",
    run.options,
    { id: run.id, title: "Example", parent },
    parent,
  );
  newer.status = "blocked";
  store.save(newer);
  store.release(newer);
  expect(f.pending()).toBeUndefined();
});

it("keeps manual acceptance separate from successful project checks", async () => {
  const f = await fixture(false);
  const view = f.detail();
  expect(view.status).toBe("unverified");
  expect(f.pending()).toBe(true);
  installFakeDom();
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const api = {
    resultFeedback: async (input: unknown) => f.controller.resultFeedback(input),
    preview: vi.fn(),
  };
  const revise = vi.fn();
  const actions = { api, review: vi.fn(), revise, changed: vi.fn() };
  const card = taskOutcome(view, (id) => id, actions, f.cwd)!;
  expect(card.textContent).toContain("writer");
  expect(card.textContent).toContain("judge");
  const accept = card.querySelector<HTMLButtonElement>(".primary")!;
  expect(accept.textContent).toContain("仅人工验收");
  accept.click();
  await vi.waitFor(() => expect(f.pending()).toBeUndefined());
  expect(f.detail().verification).toBe("unverified");
  expect(card.dataset.state).toBe("accepted");
  expect(actions.changed).toHaveBeenCalledOnce();
  const reopened = taskOutcome(f.detail(), (id) => id, actions, f.cwd)!;
  expect(reopened.dataset.state).toBe("accepted");
  const button = (label: string) =>
    Array.from(reopened.querySelectorAll("button")).find((b) => b.textContent === label)!;
  button("查看当前改动").click();
  button("需要调整").click();
  expect(actions.review).toHaveBeenCalledOnce();
  expect(revise).toHaveBeenCalledWith(view.request);
  button("已验收").click();
  await vi.waitFor(() => expect(f.pending()).toBe(true));
  expect(actions.changed).toHaveBeenCalledTimes(2);
});

it("does not turn a review block into an accept action", async () => {
  const f = await fixture(true, "BLOCK\nWrong content.");
  expect(f.detail().outcome?.verdict).toBe("BLOCK");
  expect(f.detail().outcome?.receipt).toBeUndefined();
  expect(f.pending()).toBeUndefined();
  expect(() => f.controller.resultFeedback({ id: f.run.id, vote: "accepted" })).toThrow();
});

it("keeps an empty delivery out of the way, but flags commits without a confirmed version", async () => {
  installFakeDom();
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const host = document.createElement("div");
  const api = { deliveryWindow: async () => ({}) } as unknown as DesktopApi;
  const display = mountDelivery(host, api);
  const running = {
    cruiseId: "c",
    status: "running",
    canCancel: true,
    commits: 0,
  } as DesktopCruise;
  display.update(running, "/workspace");
  await Promise.resolve();
  expect(host.hidden).toBe(true);
  expect(host.textContent).toBe("");
  display.update({ ...running, commits: 1 }, "/workspace");
  await vi.waitFor(() => expect(host.textContent).toContain("未确认可取出"));
  expect(host.hidden).toBe(false);
  expect(host.querySelector("button")).toBeNull();
});

it("opens the precise late delivery without an unrelated missing-version warning", async () => {
  installFakeDom();
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const host = document.createElement("div");
  const api = {
    deliveryWindow: async () => ({
      after: {
        runId: "late",
        late: true,
        round: 2,
        at: 1000,
        commit: "a".repeat(40),
        checks: "passed",
      },
    }),
  } as unknown as DesktopApi;
  const play = vi.fn(() => true);
  const display = mountDelivery(host, api, play);
  const current = { cruiseId: "c", status: "blocked", commits: 1 } as DesktopCruise;
  display.update({ ...current, stage: { phase: "plan", waiting: true } }, "/workspace");
  await vi.waitFor(() => expect(host.textContent).toContain("截止后版本"));
  expect(host.textContent).not.toContain("未确认可取出");
  expect(host.textContent).not.toContain("回放本轮");
  display.update(current, "/workspace");
  await vi.waitFor(() => expect(host.textContent).toContain("回放本轮"));
  host.querySelector("button")!.click();
  expect(play).toHaveBeenCalledWith("late");
});
