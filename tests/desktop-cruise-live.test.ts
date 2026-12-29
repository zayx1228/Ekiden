import { afterEach, it, expect, vi } from "vitest";
import { mountCruiseLive } from "../src/desktop/cruise-live-view.js";
import { cruiseScene } from "../src/desktop/cruise-scene.js";
import { cruiseDeadlineHint } from "../src/desktop/cruise-deadline.js";
import type { DesktopApi, DesktopCruise, CruiseLive } from "../src/desktop/contracts.js";
import { FakeDocument } from "./helpers/desktop-dom.js";

afterEach(() => vi.unstubAllGlobals());

function setup() {
  const doc = new FakeDocument();
  const host = doc.register("cruise-live", "section");
  vi.stubGlobal("document", doc);
  const interveneCruise = vi.fn<DesktopApi["interveneCruise"]>().mockResolvedValue(undefined);
  const refresh = vi.fn();
  const copy = vi.fn<DesktopApi["copy"]>().mockResolvedValue(undefined);
  const view = mountCruiseLive(
    host as unknown as HTMLElement,
    { interveneCruise, copy },
    refresh,
    () => 100,
  );
  const lead = {
    role: "lead",
    attemptId: "head",
    label: "Coordinator",
    mark: "codex",
    canSteer: true,
  } as const;
  const worker = {
    role: "implement",
    attemptId: "worker",
    label: "My agent",
    canSteer: true,
  } as const;
  const history = (members: CruiseLive["members"]): DesktopCruise => ({
    cruiseId: "c1",
    runId: "r1",
    status: "running",
    commits: 0,
    cancelRequested: false,
    live: {
      members,
      messages: [
        { label: worker.label, direction: "up", text: "Keep <api>?" },
        { label: worker.label, direction: "down", text: "Keep it." },
      ],
    },
  });
  const approval = {
    id: "nonce",
    cwd: "/Project",
    command: "git status\n# <safe>",
    expiresAt: 1300,
  };
  return { host, view, interveneCruise, copy, refresh, lead, worker, history, approval };
}

it("renders both directions and keeps guidance scoped to one active recipient across refreshes", async () => {
  const { host, view, interveneCruise, lead, worker, history } = setup();
  const current = history([lead, worker]);
  view.update(current);
  expect(host.querySelector("use")?.getAttribute("href")).toBe("agent-marks.svg#codex");
  expect(host.querySelector('[data-initial="M"]')).not.toBeNull();
  expect(host.querySelector("ol")?.textContent).toBe(
    "My agent → 协调者Keep <api>?协调者 → My agentKeep it.",
  );
  const field = host.querySelector("textarea")!;
  const form = host.querySelector("form")!;
  expect(field.disabled).toBe(true);
  host.querySelector(".live-members")!.children[1]!.click();
  expect(field.disabled).toBe(false);
  field.value = "Preserve compatibility.";
  field.dispatch("input");
  view.update(history([lead, worker]));
  expect(field.value).toBe("Preserve compatibility.");
  form.dispatch("submit");
  form.dispatch("submit");
  await Promise.resolve();
  expect(interveneCruise).toHaveBeenCalledExactlyOnceWith({
    cruiseId: "c1",
    runId: "r1",
    attemptId: "worker",
    action: "steer",
    text: "Preserve compatibility.",
  });
  view.update(history([lead, { ...worker, canSteer: false, pending: true }]));
  expect(field.disabled).toBe(true);
  expect(form.querySelector("button")?.textContent).toBe("发送中");
  view.update(current);
  field.value = "Another direction";
  view.update(history([lead, { ...worker, attemptId: "new" }]));
  expect(field.value).toBe("");
  expect(field.disabled).toBe(true);
  view.clear();
  expect(host.textContent).not.toContain("Keep <api>");
});

it("keeps oversized pastes intact and ignores late replies after reopening the same assignment", async () => {
  const { host, view, interveneCruise, worker, history } = setup();
  const current = history([worker]);
  view.update(current);
  const field = host.querySelector("textarea")!;
  const form = host.querySelector("form")!;
  field.value = "x".repeat(1501);
  form.dispatch("submit");
  expect(field.value).toHaveLength(1501);
  expect(interveneCruise).not.toHaveBeenCalled();
  field.value = "First";
  form.dispatch("submit");
  expect(interveneCruise).toHaveBeenCalledOnce();
  view.clear();
  view.update(current);
  field.value = "Next";
  await Promise.resolve();
  expect(field.value).toBe("Next");
});

it("does not present a disconnected member as working or able to receive messages", () => {
  const { host, view, lead, worker, history } = setup();
  view.update(history([{ ...worker, canSteer: false }, lead]));
  const people = host.querySelector(".live-members")!;
  expect(people.children[0]!.textContent).toContain("未连接");
  expect(people.children[0]!.textContent).not.toContain("执行中");
  expect(people.children[1]!.textContent).toContain("协调中");
  expect(host.querySelector("form")!.hidden).toBe(false);

  const offline: DesktopCruise = {
    ...history([{ ...worker, canSteer: false }]),
    stage: { phase: "implement", teamActivity: "offline" },
  };
  expect(cruiseScene(offline, cruiseDeadlineHint(offline, 100), 100).title).toBe("协作连接已断开");
  const coordinator: DesktopCruise = {
    ...history([lead]),
    stage: { phase: "implement", teamActivity: { readOnly: lead.label } },
  };
  const scene = cruiseScene(coordinator, cruiseDeadlineHint(coordinator, 100), 100);
  expect(scene.title).toContain("仍在工作（只读）");
  expect(scene.story).toContain("暂时无法确认执行者");
  expect(scene.title).not.toContain("正在准备下一棒");
});

it("shows a running writer without live input and never offers it as a recipient", () => {
  const { host, view, worker, history, interveneCruise } = setup();
  const current: DesktopCruise = {
    ...history([{ ...worker, canSteer: false, inputLimit: "unsupported" }]),
    stage: { phase: "implement", agent: { label: worker.label } },
  };
  view.update(current);
  const button = host.querySelector(".live-members")!.children[0]!;
  expect(button.textContent).toContain("不支持即时消息");
  expect(button.disabled).toBe(true);
  expect(host.querySelector("form")!.hidden).toBe(true);
  expect(cruiseScene(current, cruiseDeadlineHint(current, 100), 100).title).toContain("在执行任务");
  expect(interveneCruise).not.toHaveBeenCalled();
});

it("requires the exact request, displays raw command text and prevents stale or duplicate approval", async () => {
  const { host, view, interveneCruise, worker, history, approval } = setup();
  const current = history([{ ...worker, approval }]);
  expect(cruiseScene(current, cruiseDeadlineHint(current, 100), 100).pace).toBe("alert");
  view.update(current);
  const box = host.querySelector(".live-command")!;
  const permit = box.querySelector(".primary")!;
  expect(box.querySelector("pre")?.textContent).toBe(approval.command);
  expect(box.querySelector("code")?.textContent).toBe(approval.cwd);
  view.update(current);
  expect(box.querySelector(".primary")).toBe(permit);
  view.update(history([{ ...worker, approval: { ...approval, id: "replacement" } }]));
  permit.click();
  expect(interveneCruise).not.toHaveBeenCalled();
  const next = box.querySelector(".primary")!;
  next.click();
  next.click();
  await Promise.resolve();
  expect(interveneCruise).toHaveBeenCalledExactlyOnceWith({
    cruiseId: "c1",
    runId: "r1",
    attemptId: "worker",
    action: "decide",
    id: "replacement",
    accept: true,
  });
  view.update({ ...current, cancelRequested: true });
  expect(box.textContent).toBe("");
  expect(host.hidden).toBe(true);
});

it("allows approval without live steering and expires on the existing local countdown", () => {
  const { host, view, interveneCruise, worker, history, approval } = setup();
  const current = history([{ ...worker, approval, canSteer: false }]);
  const [clock] = view.update(current);
  expect(host.querySelector("form")?.hidden).toBe(true);
  clock!.update(cruiseDeadlineHint(current, 1300), 1300);
  const box = host.querySelector(".live-command")!;
  expect(box.querySelector(".primary")?.disabled).toBe(true);
  view.update(history([{ ...worker, approval: { ...approval, id: "next" } }]));
  box.querySelector(".button")!.click();
  expect(interveneCruise).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ action: "decide", accept: false, id: "next" }),
  );
});

it("pauses delivery for the selected writer without redirecting a draft or granting approval", async () => {
  const { host, view, interveneCruise, lead, worker, history, approval } = setup();
  view.update(history([worker]));
  const field = host.querySelector("textarea")!;
  const form = host.querySelector("form")!;
  const send = form.querySelector("button")!;
  field.value = "Use amber.";
  field.dispatch("input");
  view.update(history([{ ...worker, approval, canSteer: false }, lead]));
  expect(field.value).toBe("Use amber.");
  expect(field.disabled).toBe(true);
  expect(send.disabled).toBe(true);
  form.dispatch("submit");
  expect(interveneCruise).not.toHaveBeenCalled();
  view.update(history([worker, lead]));
  expect(field.value).toBe("Use amber.");
  expect(send.disabled).toBe(false);
  form.dispatch("submit");
  expect(interveneCruise).toHaveBeenCalledExactlyOnceWith({
    cruiseId: "c1",
    runId: "r1",
    attemptId: "worker",
    action: "steer",
    text: "Use amber.",
  });
});

it("only attaches a writer message to review with fresh consent for that recipient", async () => {
  const { host, view, interveneCruise, lead, worker, history } = setup();
  view.update(history([worker, lead]));
  const people = host.querySelector(".live-members")!;
  const field = host.querySelector("textarea")!;
  const form = host.querySelector("form")!;
  const option = form.querySelector(".live-review")!;
  const share = option.querySelector("input")!;
  expect(option.hidden).toBe(true);
  people.children[0]!.click();
  expect(option.hidden).toBe(false);
  expect(share.checked).toBe(false);
  share.checked = true;
  field.value = "Private draft";
  people.children[1]!.click();
  expect(option.hidden).toBe(true);
  expect(share.checked).toBe(false);
  expect(field.value).toBe("");
  people.children[0]!.click();
  expect(field.value).toBe("Private draft");
  expect(share.checked).toBe(false);
  field.value = "Use mint.";
  share.checked = true;
  form.dispatch("submit");
  expect(interveneCruise).toHaveBeenCalledExactlyOnceWith({
    cruiseId: "c1",
    runId: "r1",
    attemptId: "worker",
    action: "steer",
    text: "Use mint.",
    shareWithReview: true,
  });
  await Promise.resolve();
  expect(share.checked).toBe(false);
  share.checked = true;
  view.clear();
  view.update(history([worker]));
  expect(share.checked).toBe(false);
});

it("keeps unsent text available to copy after a relay and completion, isolated by cruise", async () => {
  const { host, view, copy, interveneCruise, worker, history } = setup();
  const current = history([worker]);
  view.update(current);
  const field = host.querySelector("textarea")!;
  const share = host.querySelector("input")!;
  field.value = "  Keep <b> as text.\n";
  share.checked = true;
  view.update(history([{ ...worker, attemptId: "replacement" }]));
  expect(field.value).toBe("");
  expect(share.checked).toBe(false);
  expect(host.querySelector(".live-drafts")!.textContent).toContain("Keep <b> as text.");
  field.value = "Second message";
  view.update({ ...current, runId: "r2" });
  expect(field.value).toBe("");
  expect(host.querySelector(".live-drafts")!.textContent).toContain("Second message");
  view.update({ ...current, cruiseId: "other" });
  expect(host.textContent).not.toContain("Second message");
  expect(field.value).toBe("");
  view.update({ ...current, status: "succeeded" });
  const saved = host.querySelector(".live-drafts")!;
  expect(host.hidden).toBe(false);
  expect(host.querySelector("form")!.hidden).toBe(true);
  expect(saved.textContent).toContain("未发送的消息 · 2");
  expect(copy).not.toHaveBeenCalled();
  saved.querySelector(".button")!.click();
  await Promise.resolve();
  expect(copy).toHaveBeenCalledExactlyOnceWith("  Keep <b> as text.\n");
  saved.querySelector(".icon")!.click();
  expect(saved.textContent).not.toContain("Keep <b> as text.");
  saved.querySelector(".icon")!.click();
  expect(host.hidden).toBe(true);
  expect(interveneCruise).not.toHaveBeenCalled();
});

it("recovers a late delivery failure without overwriting the next message or sharing it", async () => {
  const { host, view, interveneCruise, worker, history } = setup();
  const current = history([worker]);
  const delayed = Promise.withResolvers<void>();
  interveneCruise.mockReturnValueOnce(delayed.promise);
  view.update(current);
  const field = host.querySelector("textarea")!;
  field.value = "Late failure";
  host.querySelector("form")!.dispatch("submit");
  view.update({ ...current, runId: "r2" });
  field.value = "New draft";
  delayed.reject(new Error("Disconnected"));
  await Promise.resolve();
  await Promise.resolve();
  expect(field.value).toBe("New draft");
  expect(host.querySelector(".live-drafts")!.textContent).toContain("Late failure");
  expect(interveneCruise).toHaveBeenCalledTimes(1);
});

it("shows a stopped task's draft only in the same conversation", () => {
  const { host, view, worker, history } = setup();
  const task = { runId: "task", conversationId: "chat", cancelRequested: false };
  view.update({ ...task, status: "running", live: history([worker]).live });
  const field = host.querySelector("textarea")!;
  field.value = "Save this";
  view.update({ ...task, status: "cancelled" });
  expect(field.value).toBe("");
  expect(host.querySelector(".live-drafts")!.textContent).toContain("Save this");
  view.update({ ...task, conversationId: "different", status: "cancelled" });
  expect(host.hidden).toBe(true);
  expect(host.textContent).not.toContain("Save this");
});
