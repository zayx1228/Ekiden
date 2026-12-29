import { readFileSync } from "node:fs";

import { expect, it, vi } from "vitest";

import type { ModelSettings } from "../src/config.js";
import {
  ComposerSendController,
  SENDING_LABEL,
  SENDING_TEXT,
  SEND_FAILED_UNKNOWN,
  SEND_IDLE_LABEL,
  applySendFeedback,
  sendContextStatus,
  sendFailureMessage,
  shouldSendOnEnter,
  submittedSessionKey,
} from "../src/desktop/composer-send.js";
import type { DesktopApi, DesktopSnapshot } from "../src/desktop/contracts.js";
import { switchProjectDrafts } from "../src/desktop/composer-toolbar.js";
import { DraftWriteQueue } from "../src/desktop/draft-lifecycle.js";
import { flushComposerDraft, type DraftFlushOptions } from "../src/desktop/draft-flush.js";
import {
  performSend,
  sendWorkspaceKey,
  type SendDraft,
  type SendFlowRuntime,
} from "../src/desktop/send-flow.js";

type StartInput = Parameters<DesktopApi["start"]>[0];
type ChangeChatInput = Parameters<DesktopApi["changeChat"]>[0];

interface FakeEvent {
  key: string;
  shiftKey: boolean;
  isComposing: boolean;
  keyCode: number;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  repeat: boolean;
  defaultPrevented: boolean;
  prevented: boolean;
  stopped: boolean;
  preventDefault(): void;
  stopPropagation(): void;
}

type Listener = (event: FakeEvent) => void;

class FakeEventTarget {
  private readonly listeners = new Map<string, Listener[]>();

  addEventListener(type: string, listener: Listener) {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  dispatch(
    type: string,
    init: Partial<
      Pick<
        FakeEvent,
        | "key"
        | "shiftKey"
        | "isComposing"
        | "keyCode"
        | "ctrlKey"
        | "metaKey"
        | "altKey"
        | "repeat"
        | "defaultPrevented"
      >
    > = {},
  ): FakeEvent {
    const event: FakeEvent = {
      key: init.key ?? "",
      shiftKey: init.shiftKey ?? false,
      isComposing: init.isComposing ?? false,
      keyCode: init.keyCode ?? 0,
      ctrlKey: init.ctrlKey ?? false,
      metaKey: init.metaKey ?? false,
      altKey: init.altKey ?? false,
      repeat: init.repeat ?? false,
      defaultPrevented: init.defaultPrevented ?? false,
      prevented: false,
      stopped: false,
      preventDefault() {
        event.prevented = true;
      },
      stopPropagation() {
        event.stopped = true;
      },
    };
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
    return event;
  }
}

class FakeInput extends FakeEventTarget {
  value = "";
  disabled = false;
  selectionStart = 0;
  focusCount = 0;

  focus() {
    this.focusCount++;
  }
}

class FakeForm extends FakeEventTarget {}

class FakeButton extends FakeEventTarget {
  disabled = false;
  hidden = false;
  title = "";
  textContent = "";
  readonly dataset: Record<string, string | undefined> = {};
  readonly attributes = new Map<string, string>();

  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }

  removeAttribute(name: string) {
    this.attributes.delete(name);
  }

  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }
}

class FakeStatus {
  hidden = true;
  textContent = "";
  readonly dataset: Record<string, string | undefined> = {};
}

class FakeSendAdapter {
  readonly calls: StartInput[] = [];
  private readonly pending: PromiseWithResolvers<string>[] = [];

  start(input: StartInput): Promise<string> {
    this.calls.push({ ...input });
    const response = Promise.withResolvers<string>();
    this.pending.push(response);
    return response.promise;
  }

  resolve(index: number, id: string) {
    this.pending[index]!.resolve(id);
  }

  reject(index: number, error: unknown) {
    this.pending[index]!.reject(error);
  }
}

class FakeDesktopApi {
  constructor(private readonly adapter: FakeSendAdapter) {}

  start(input: StartInput) {
    return this.adapter.start(input);
  }
}

interface SessionModel {
  conversationId?: string | undefined;
  runId?: string | undefined;
  pendingRunId?: string | undefined;
  running: boolean;
  completed: string[];
}

async function flush() {
  for (let index = 0; index < 20; index++) await Promise.resolve();
}

/** Uses the real performSend and flushComposerDraft production logic with a
 * controllable fake desktop API and fake send adapter. */
class SendHarness {
  readonly adapter = new FakeSendAdapter();
  readonly desktop = new FakeDesktopApi(this.adapter);
  readonly form = new FakeForm();
  readonly input = new FakeInput();
  readonly send = new FakeButton();
  readonly stop = new FakeButton();
  readonly status = new FakeStatus();
  drafts = new Map<string, SendDraft>();
  private readonly projectDrafts = new Map<string, Map<string, SendDraft>>();
  readonly savedDrafts = new Map<string, string>();
  readonly finalizing = new Set<string>();
  readonly draftWrites = new DraftWriteQueue();
  readonly sessions = new Map<string, SessionModel>();
  readonly changeChatCalls: ChangeChatInput[] = [];
  readonly runtime: SendFlowRuntime;
  readonly controller: ComposerSendController;
  preview = () => false;
  selected: string;
  workspace: string;
  selectionVersion = 0;
  banner = "";
  focusCount = 0;
  changeChatHandler: (input: ChangeChatInput) => Promise<DesktopSnapshot>;
  private history: string[];
  private readonly startedIds: string[] = [];

  constructor(
    initial: { session?: string; workspace?: string; draft?: string; runId?: string } = {},
  ) {
    this.selected = initial.session ?? "draft:one";
    this.workspace = initial.workspace ?? "ws-a";
    const draft = initial.draft ?? "第一条消息";
    this.drafts.set(this.selected, this.blankDraft(draft));
    this.sessions.set(this.selected, {
      ...(this.selected.startsWith("draft:")
        ? {}
        : {
            conversationId: this.selected,
            runId: initial.runId ?? "run-" + this.selected,
          }),
      running: false,
      completed: [],
    });
    this.history = [this.selected];
    this.input.value = draft;
    this.changeChatHandler = async () => this.snapshotModel();
    this.runtime = {
      settings: () => {},
      saveDraft: () => this.saveDraft(),
      draftTarget: () => this.draftTarget(),
      drafts: this.drafts,
      savedDrafts: this.savedDrafts,
      remapHistory: (origin, key) => {
        this.history = this.history.map((entry) => (entry === origin ? key : entry));
      },
      currentModels: (): ModelSettings => ({ models: {}, efforts: {} }),
      parentId: () => this.current.runId,
      localBusy: () => false,
      notice: (message) => {
        this.banner = message ?? "";
      },
      updateComposer: () => this.render(),
      selected: () => this.selected,
      selectionVersion: () => this.selectionVersion,
      workspaceKey: () => sendWorkspaceKey(this.workspaceLocation()),
      flushDraft: (options) => this.flushDraft(options),
      start: (input) => this.start(input),
      changeChat: (input) => this.changeChat(input),
      snapshot: async () => this.snapshotModel(),
      clearDraftTimer: () => {},
      waitDraft: (root, chat) => this.draftWrites.wait(root, chat),
      finalizing: this.finalizing,
      enterConversation: (key, finalText, sameTurn) => {
        if (sameTurn) this.input.value = finalText;
        else this.enterConversation(key, finalText);
      },
      showSnapshot: (next, options) => this.showSnapshot(next, options),
      readDetail: async () => this.readDetail(),
      errorText: (error) => this.errorText(error),
    };
    this.controller = new ComposerSendController({
      elements: {
        form: this.form as unknown as HTMLFormElement,
        input: this.input as unknown as HTMLTextAreaElement,
        send: this.send as unknown as HTMLButtonElement,
        status: this.status as unknown as HTMLElement,
      },
      getSession: () => this.selected,
      getWorkspace: () => sendWorkspaceKey(this.workspaceLocation()),
      getSelectionVersion: () => this.selectionVersion,
      canSubmit: () => !this.send.disabled && !!this.input.value.trim(),
      preview: () => this.preview(),
      onChange: () => this.render(),
      perform: (ticket) => performSend(ticket, this.runtime),
      onFailure: (ticket, error, current) => {
        if (!current) return;
        this.banner = ticket.accepted
          ? "消息已发送，但刷新会话失败：" + this.errorText(error)
          : sendFailureMessage(this.errorText(error));
      },
      onSettled: (ticket) => this.settled(ticket),
    });
    this.render();
  }

  get current(): SessionModel {
    return this.sessions.get(this.selected)!;
  }

  private blankDraft(text: string): SendDraft {
    return {
      text,
      isolated: false,
      primary: "auto",
      solo: false,
    };
  }

  private ensureSession(key: string): SessionModel {
    let session = this.sessions.get(key);
    if (!session) {
      session = { running: false, completed: [] };
      this.sessions.set(key, session);
    }
    return session;
  }

  private workspaceLocation() {
    return { cwd: this.workspace, root: this.workspace, branch: "main" };
  }

  private errorText(error: unknown) {
    return (error instanceof Error ? error.message : String(error)).replace(
      /^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/,
      "",
    );
  }

  saveDraft() {
    const current = this.drafts.get(this.selected);
    this.drafts.set(this.selected, {
      ...current,
      text: this.input.value,
      isolated: current?.isolated ?? false,
      primary: current?.primary ?? "auto",
      solo: current?.solo ?? false,
      ...(current?.modelSettings ? { modelSettings: current.modelSettings } : {}),
    });
  }

  draftTarget() {
    return this.workspace ? { id: this.selected, root: this.workspace } : undefined;
  }

  knownDraft(id: string) {
    return this.savedDrafts.get(id) ?? "";
  }

  draftText() {
    return this.input.value.trim() ? this.input.value : "";
  }

  changeChat(input: ChangeChatInput): Promise<DesktopSnapshot> {
    this.changeChatCalls.push(input);
    return this.changeChatHandler(input);
  }

  async flushDraft(options: DraftFlushOptions = {}) {
    await flushComposerDraft(
      {
        clearTimer: () => {},
        draftTarget: () => this.draftTarget(),
        draftText: () => this.draftText(),
        knownDraft: (id) => this.knownDraft(id),
        savedDrafts: this.savedDrafts,
        write: (target, needed, save) => this.draftWrites.write(target, needed, save),
        changeChat: (input) => this.changeChat(input),
        contextKey: () =>
          JSON.stringify([this.selectionVersion, sendWorkspaceKey(this.workspaceLocation())]),
        showError: (error) => {
          this.banner = this.errorText(error);
        },
      },
      options,
    );
  }

  private start(input: StartInput) {
    return this.desktop.start(input).then((id) => {
      this.startedIds.push(id);
      return id;
    });
  }

  private snapshotModel(): DesktopSnapshot {
    const runs = [...this.sessions.entries()]
      .filter(([key]) => !key.startsWith("draft:"))
      .map(([key, session]) => ({
        id: key,
        conversationId: key,
        conversationTitle: key,
        request: "",
        status: session.running ? "running" : "succeeded",
        phase: "agent",
        mode: "agent",
        draft: undefined,
      })) as unknown as DesktopSnapshot["runs"];
    return {
      workspace: this.workspaceLocation(),
      coordinator: "codex",
      agents: [],
      runs,
      projects: [{ root: this.workspace, cwd: this.workspace, current: true, runs, drafts: [] }],
    };
  }

  private enterConversation(key: string, finalText: string) {
    const previous = this.selected;
    this.selected = key;
    this.selectionVersion++;
    this.input.value = finalText;
    this.banner = "";
    if (previous !== key) this.sessions.delete(previous);
    const session = this.ensureSession(key);
    session.conversationId = key;
    session.running = false;
    session.pendingRunId = this.startedIds.at(-1);
    this.render();
  }

  private showSnapshot(next: DesktopSnapshot, options?: { preserveNotice?: boolean | undefined }) {
    if (next.issue && !options?.preserveNotice) this.banner = next.issue;
  }

  private readDetail() {
    const session = this.current;
    if (session.pendingRunId !== undefined) {
      session.completed.push(session.pendingRunId);
      session.runId = session.pendingRunId;
      session.pendingRunId = undefined;
    }
    session.running = true;
    this.render();
  }

  render() {
    const current = this.current;
    const sending =
      (this.controller.isSending(this.selected) || this.finalizing.has(this.selected)) &&
      !current.running;
    this.send.disabled = !this.input.value.trim() || sending || current.running || !this.workspace;
    this.stop.hidden = !current.running;
    applySendFeedback({ send: this.send, status: this.status }, sending, "发送 · Enter");
  }

  type(text: string) {
    this.input.value = text;
    this.saveDraft();
    this.render();
  }

  finishRun() {
    this.current.running = false;
    this.render();
  }

  switchTo(session: string, workspace = this.workspace, draft = "") {
    if (workspace !== this.workspace) {
      this.drafts = switchProjectDrafts(this.projectDrafts, this.workspace, workspace, this.drafts);
      this.runtime.drafts = this.drafts;
      this.workspace = workspace;
      this.savedDrafts.clear();
      this.sessions.clear();
      this.selected = session;
      this.selectionVersion++;
      if (!this.drafts.has(session)) this.drafts.set(session, this.blankDraft(draft));
      this.sessions.set(session, { running: false, completed: [] });
      this.input.value = this.drafts.get(session)!.text;
      this.history = [session];
    } else if (this.selected !== session) {
      this.saveDraft();
      this.selected = session;
      if (!this.drafts.has(session)) this.drafts.set(session, this.blankDraft(draft));
      if (!this.sessions.has(session))
        this.sessions.set(session, { running: false, completed: [] });
      this.input.value = this.drafts.get(session)!.text;
      this.selectionVersion++;
      this.history.push(session);
    }
    this.render();
  }

  private settled(ticket: {
    session: string;
    workspace: string;
    selectionVersion: number;
    accepted?: boolean | undefined;
    destination?: string | undefined;
  }) {
    if (sendWorkspaceKey(this.workspaceLocation()) !== ticket.workspace) return;
    if (this.selected !== (ticket.destination ?? ticket.session)) return;
    if (ticket.accepted) {
      if (this.selectionVersion !== ticket.selectionVersion + 1) return;
    } else if (this.selectionVersion !== ticket.selectionVersion) {
      return;
    }
    this.focusCount++;
  }
}

function steering() {
  const harness = new SendHarness({
    session: "chat",
    runId: "run",
    draft: "  Only fix the parser  ",
  });
  harness.current.running = true;
  const submit = vi.fn<DesktopApi["steerTask"]>().mockResolvedValue(undefined);
  const ticket = { ...harness.controller.context(), token: 1 };
  const send = () =>
    performSend(ticket, harness.runtime, { steer: { runId: "run", attemptId: "one", submit } });
  return { harness, submit, send };
}

it("steers the exact live attempt and clears only the submitted draft in the same conversation", async () => {
  const { harness, submit, send } = steering();
  await send();
  expect(submit).toHaveBeenCalledExactlyOnceWith({
    action: "steer",
    runId: "run",
    attemptId: "one",
    text: "Only fix the parser",
  });
  expect(harness.adapter.calls).toEqual([]);
  expect(harness.changeChatCalls.at(-1)).toMatchObject({
    chat: "chat",
    change: { draft: "", afterSend: { origin: "chat", expected: "  Only fix the parser  " } },
  });
  expect(harness.current).toMatchObject({ runId: "run", running: true });
  expect(harness.selectionVersion).toBe(0);
  expect(harness.input.value).toBe("");
});

it("keeps edits typed while a steer is being accepted and never sends them to a replacement", async () => {
  const { harness, submit, send } = steering();
  const accepted = Promise.withResolvers<void>();
  submit.mockReturnValue(accepted.promise);
  const pending = send();
  await flush();
  harness.type("A later note");
  accepted.resolve();
  await pending;
  expect(harness.input.value).toBe("A later note");
  expect(harness.changeChatCalls.at(-1)?.change).toEqual({
    draft: "A later note",
    afterSend: { origin: "chat", expected: "  Only fix the parser  " },
  });
  expect(submit).toHaveBeenCalledOnce();
  expect(harness.adapter.calls).toEqual([]);
});

it("preserves guidance after a missed attempt and refuses to reinterpret it as a new message", async () => {
  const { harness, submit, send } = steering();
  submit.mockRejectedValue(new Error("missed"));
  await expect(send()).rejects.toThrow("missed");
  expect(harness.input.value).toBe("  Only fix the parser  ");
  expect(harness.changeChatCalls).toHaveLength(1);
  harness.current.runId = "replacement";
  await expect(send()).rejects.toThrow(/已结束/);
  expect(submit).toHaveBeenCalledOnce();
  expect(harness.adapter.calls).toEqual([]);
});

it("does not deliver a steer after leaving the chat while the draft is being saved", async () => {
  const { harness, submit, send } = steering();
  const pending = send();
  harness.switchTo("other", "ws-a", "Some other work");
  await expect(pending).rejects.toThrow(/已结束/);
  expect(harness.input.value).toBe("Some other work");
  expect(harness.drafts.get("chat")?.text).toBe("  Only fix the parser  ");
  expect(submit).not.toHaveBeenCalled();
  expect(harness.adapter.calls).toEqual([]);
});

it("keeps plain Enter for send, Shift+Enter for newline and ignores IME composition", () => {
  const key = { preventDefault() {} };
  expect(shouldSendOnEnter({ ...key, key: "Enter" })).toBe(true);
  expect(shouldSendOnEnter({ ...key, key: "Enter", shiftKey: true })).toBe(false);
  expect(shouldSendOnEnter({ ...key, key: "Enter", isComposing: true })).toBe(false);
  expect(shouldSendOnEnter({ ...key, key: "Enter", keyCode: 229 })).toBe(false);
  expect(shouldSendOnEnter({ ...key, key: "Enter" }, true)).toBe(false);
  expect(shouldSendOnEnter({ ...key, key: "a" })).toBe(false);

  expect(
    sendContextStatus(
      { session: "draft:a", workspace: "ws-a", selectionVersion: 0 },
      { session: "draft:a", workspace: "ws-a", selectionVersion: 0 },
    ),
  ).toBe("current");
  expect(
    sendContextStatus(
      { session: "draft:a", workspace: "ws-a", selectionVersion: 0 },
      { session: "draft:b", workspace: "ws-a", selectionVersion: 1 },
    ),
  ).toBe("moved");
  expect(
    sendContextStatus(
      { session: "draft:a", workspace: "ws-a", selectionVersion: 0 },
      { session: "draft:b", workspace: "ws-b", selectionVersion: 1 },
    ),
  ).toBe("left-workspace");

  expect(submittedSessionKey("draft:one", undefined, "conv-real")).toBe("conv-real");
  expect(submittedSessionKey("conv-one", "conv-one", "new-run")).toBe("conv-one");
  expect(sendFailureMessage(" 会话已归档 ")).toBe("发送失败：会话已归档");
  expect(sendFailureMessage("   ")).toBe(SEND_FAILED_UNKNOWN);
});

it("previews a cruise goal without creating a chat turn or consuming the draft", async () => {
  const harness = new SendHarness({ draft: "保留快捷键" });
  const seen: string[] = [];
  harness.preview = () => !!seen.push(harness.input.value);
  harness.input.dispatch("keydown", { key: "Enter", isComposing: true });
  harness.input.dispatch("keydown", { key: "Enter", repeat: true });
  expect(seen).toEqual([]);
  harness.input.dispatch("keydown", { key: "Enter" });
  harness.form.dispatch("submit");
  await flush();
  expect(seen).toEqual(["保留快捷键", "保留快捷键"]);
  expect(harness.controller.isSending()).toBe(false);
  expect(harness.adapter.calls).toHaveLength(0);
  harness.preview = () => false;
  harness.input.dispatch("keydown", { key: "Enter" });
  await flush();
  expect(harness.adapter.calls[0]).toMatchObject({ task: "保留快捷键" });
});

it("shows Chinese sending feedback immediately and blocks repeated click, submit and Enter", async () => {
  const harness = new SendHarness({ draft: "第一条消息" });
  const click = harness.send.dispatch("click");
  expect(click.prevented).toBe(true);
  expect(harness.status.hidden).toBe(false);
  expect(harness.status.textContent).toBe(SENDING_TEXT);
  expect(harness.status.textContent).toContain("发送中");
  expect(harness.send.disabled).toBe(true);
  expect(harness.send.getAttribute("aria-busy")).toBe("true");
  expect(harness.send.getAttribute("aria-label")).toBe(SENDING_LABEL);
  await flush();
  expect(harness.adapter.calls).toHaveLength(1);
  expect(harness.adapter.calls[0]).toMatchObject({ task: "第一条消息", newDraft: "draft:one" });

  const enter = harness.input.dispatch("keydown", { key: "Enter" });
  expect(enter.prevented).toBe(true);
  const submit = harness.form.dispatch("submit");
  expect(submit.prevented).toBe(true);
  harness.send.dispatch("click");
  expect(harness.adapter.calls).toHaveLength(1);
  expect(harness.status.textContent).toBe(SENDING_TEXT);

  harness.adapter.resolve(0, "conv-real");
  await flush();
  expect(harness.selected).toBe("conv-real");
  expect(harness.input.value).toBe("");
  expect(harness.status.hidden).toBe(true);
  expect(harness.status.textContent).toBe("");
  expect(harness.stop.hidden).toBe(false);
  expect(harness.adapter.calls).toHaveLength(1);
  expect(harness.drafts.has("draft:one")).toBe(false);
  expect(harness.drafts.get("conv-real")?.text).toBe("");
  expect(harness.sessions.get("conv-real")?.completed).toEqual(["conv-real"]);

  harness.finishRun();
  harness.type("继续追问");
  harness.input.dispatch("keydown", { key: "Enter" });
  await flush();
  expect(harness.adapter.calls).toHaveLength(2);
  expect(harness.adapter.calls[1]).toMatchObject({
    task: "继续追问",
    followUp: "conv-real",
  });
  expect(harness.adapter.calls[1]?.newDraft).toBeUndefined();
  expect(harness.status.textContent).toBe(SENDING_TEXT);
  harness.adapter.resolve(1, "conv-real-run-2");
  await flush();
  expect(harness.selected).toBe("conv-real");
  expect(harness.stop.hidden).toBe(false);
  expect(harness.adapter.calls).toHaveLength(2);
  expect(harness.sessions.get("conv-real")?.completed).toEqual(["conv-real", "conv-real-run-2"]);
  expect(harness.sessions.get("conv-real")?.runId).toBe("conv-real-run-2");
});

it.each([undefined, "writer"])(
  "keeps the discussion lead separate from the one-task implementer %s",
  async (implementer) => {
    const harness = new SendHarness({ session: "chat", draft: "Apply this plan", runId: "first" });
    Object.assign(harness.drafts.get("chat")!, {
      intent: "deliver",
      primary: "lead",
      implementer,
      reference: { kind: "plan", body: "Apply this plan" },
    });
    harness.send.dispatch("click");
    await flush();
    expect(harness.adapter.calls[0]).toMatchObject({
      intent: "deliver",
      primary: implementer ?? "auto",
    });
    harness.adapter.resolve(0, "second");
    await flush();
    const next = harness.drafts.get("chat");
    expect(next?.primary).toBe("lead");
    expect(next).not.toHaveProperty("implementer");
    expect(next).not.toHaveProperty("reference");
    expect(next).not.toHaveProperty("intent");
  },
);

it("pauses the team for a curated handoff and restores it only after successful delivery", async () => {
  const harness = new SendHarness({ session: "chat", draft: "new question", runId: "first" });
  const team = {
    id: "team",
    name: "Studio",
    revision: 5,
    members: { plan: "a", review: "a", implement: "b" },
    skills: [],
    acceptance: "",
    madRun: true,
  };
  const handoff = {
    from: "first",
    recipient: "codex",
    body: "chosen",
    mounts: [],
    readOnly: false,
  };
  Object.assign(harness.drafts.get("chat")!, { team, handoff, primary: "codex" });
  harness.send.dispatch("click");
  await flush();
  expect(harness.adapter.calls[0]).toMatchObject({
    primary: "codex",
    collaboration: "solo",
    handoff,
  });
  expect(harness.adapter.calls[0]).not.toHaveProperty("team");
  harness.adapter.resolve(0, "second");
  await flush();
  expect(harness.drafts.get("chat")).toMatchObject({ team, primary: "auto" });
  expect(harness.drafts.get("chat")).not.toHaveProperty("handoff");
});

it("passes the real follow-up id for an existing conversation and keeps its id", async () => {
  const harness = new SendHarness({
    session: "conv-existing",
    draft: "继续已有会话",
    runId: "run-existing",
  });
  harness.send.dispatch("click");
  await flush();
  expect(harness.adapter.calls).toHaveLength(1);
  expect(harness.adapter.calls[0]).toMatchObject({
    task: "继续已有会话",
    followUp: "run-existing",
  });
  expect(harness.adapter.calls[0]?.newDraft).toBeUndefined();
  harness.adapter.resolve(0, "run-next");
  await flush();
  expect(harness.selected).toBe("conv-existing");
  expect(harness.stop.hidden).toBe(false);
  expect(harness.drafts.get("conv-existing")?.text).toBe("");
  expect(harness.sessions.get("conv-existing")?.completed).toEqual(["run-next"]);
});

it("clears sending state, shows the failure reason and keeps an editable draft for manual retry", async () => {
  const harness = new SendHarness({ draft: "待发送草稿" });
  harness.form.dispatch("submit");
  await flush();
  expect(harness.adapter.calls).toHaveLength(1);
  harness.adapter.reject(0, new Error("请先恢复已归档的会话。"));
  await flush();

  expect(harness.banner).toBe("发送失败：请先恢复已归档的会话。");
  expect(harness.status.hidden).toBe(true);
  expect(harness.status.textContent).toBe("");
  expect(harness.input.value).toBe("待发送草稿");
  expect(harness.input.disabled).toBe(false);
  expect(harness.drafts.get("draft:one")?.text).toBe("待发送草稿");
  expect(harness.send.disabled).toBe(false);
  expect(harness.adapter.calls).toHaveLength(1);

  // No automatic retry or replay occurs while idle.
  await flush();
  expect(harness.adapter.calls).toHaveLength(1);

  harness.send.dispatch("click");
  await flush();
  expect(harness.adapter.calls).toHaveLength(2);
  expect(harness.adapter.calls[1]).toMatchObject({ task: "待发送草稿" });
  expect(harness.status.textContent).toBe(SENDING_TEXT);
  harness.adapter.resolve(1, "conv-after-retry");
  await flush();
  expect(harness.banner).toBe("");
  expect(harness.selected).toBe("conv-after-retry");
  expect(harness.stop.hidden).toBe(false);
  expect(harness.status.hidden).toBe(true);
});

it("blocks sending after a draft-save failure, then allows manual retry", async () => {
  const harness = new SendHarness({ draft: "保存失败草稿" });
  let writes = 0;
  harness.changeChatHandler = async () => {
    writes++;
    if (writes === 1) throw new Error("草稿写入失败");
    return harness.runtime.snapshot();
  };
  harness.send.dispatch("click");
  await flush();
  expect(harness.banner).toBe("发送失败：草稿写入失败");
  expect(harness.adapter.calls).toHaveLength(0);
  expect(harness.status.hidden).toBe(true);
  expect(harness.input.value).toBe("保存失败草稿");
  expect(harness.input.disabled).toBe(false);
  expect(harness.send.disabled).toBe(false);
  expect(harness.drafts.get("draft:one")?.text).toBe("保存失败草稿");

  harness.send.dispatch("click");
  await flush();
  expect(harness.adapter.calls).toHaveLength(1);
  harness.adapter.resolve(0, "conv-after-save-retry");
  await flush();
  expect(harness.selected).toBe("conv-after-save-retry");
  expect(harness.stop.hidden).toBe(false);
  expect(harness.status.hidden).toBe(true);
});

it("keeps the selected agent and role preferences while the draft is being saved", async () => {
  const harness = new SendHarness();
  const settings = {
    models: { codex: "chosen-model" },
    efforts: {},
    roles: { plan: "codex", implement: "opencode", review: "zcode" },
  };
  harness.runtime.currentModels = () => settings;
  const pending = Promise.withResolvers<DesktopSnapshot>();
  harness.changeChatHandler = () => pending.promise;
  Object.assign(harness.drafts.get(harness.selected)!, { primary: "codex", solo: true });
  harness.send.dispatch("click");
  expect(harness.changeChatCalls).toHaveLength(1);
  settings.models.codex = "later-model";
  settings.roles.review = "codex";
  pending.resolve(await harness.runtime.snapshot());
  await flush();
  expect(harness.adapter.calls[0]).toMatchObject({
    primary: "codex",
    collaboration: "solo",
    modelSettings: { models: { codex: "chosen-model" }, roles: { review: "zcode" } },
  });
  harness.adapter.resolve(0, "chat");
  await flush();
});

it("does not start in a new project when the project changes during draft saving", async () => {
  const harness = new SendHarness({
    session: "draft:old",
    workspace: "ws-old",
    draft: "旧项目消息",
  });
  const pending = Promise.withResolvers<DesktopSnapshot>();
  harness.changeChatHandler = () => pending.promise;
  harness.send.dispatch("click");
  expect(harness.changeChatCalls).toHaveLength(1);
  expect(harness.adapter.calls).toHaveLength(0);
  expect(harness.status.textContent).toBe(SENDING_TEXT);

  harness.switchTo("draft:new", "ws-new", "新项目草稿");
  harness.banner = "新项目已有错误";
  harness.type("新项目草稿继续编辑");
  pending.resolve(await harness.runtime.snapshot());
  await flush();

  expect(harness.workspace).toBe("ws-new");
  expect(harness.selected).toBe("draft:new");
  expect(harness.input.value).toBe("新项目草稿继续编辑");
  expect(harness.banner).toBe("新项目已有错误");
  expect(harness.adapter.calls).toHaveLength(0);
  expect(harness.status.hidden).toBe(true);
  expect(harness.send.disabled).toBe(false);
});

it("isolates a late draft-save failure after switching session or project", async () => {
  const sessionSwitch = new SendHarness({ session: "draft:a", draft: "A 草稿" });
  const sessionSave = Promise.withResolvers<DesktopSnapshot>();
  sessionSwitch.changeChatHandler = () => sessionSave.promise;
  sessionSwitch.send.dispatch("click");
  sessionSwitch.switchTo("draft:b", "ws-a", "B 草稿");
  sessionSwitch.banner = "B 当前错误提示";
  sessionSwitch.type("B 草稿已修改");
  sessionSave.reject(new Error("A 保存失败"));
  await flush();
  expect(sessionSwitch.selected).toBe("draft:b");
  expect(sessionSwitch.input.value).toBe("B 草稿已修改");
  expect(sessionSwitch.banner).toBe("B 当前错误提示");
  expect(sessionSwitch.adapter.calls).toHaveLength(0);
  expect(sessionSwitch.status.hidden).toBe(true);
  expect(sessionSwitch.send.disabled).toBe(false);

  const projectSwitch = new SendHarness({
    session: "draft:old",
    workspace: "ws-old",
    draft: "旧项目草稿",
  });
  const projectSave = Promise.withResolvers<DesktopSnapshot>();
  projectSwitch.changeChatHandler = () => projectSave.promise;
  projectSwitch.send.dispatch("click");
  projectSwitch.switchTo("draft:new", "ws-new", "新项目草稿");
  projectSwitch.banner = "新项目错误提示";
  projectSwitch.type("新项目草稿已修改");
  projectSave.reject(new Error("旧项目保存失败"));
  await flush();
  expect(projectSwitch.workspace).toBe("ws-new");
  expect(projectSwitch.selected).toBe("draft:new");
  expect(projectSwitch.input.value).toBe("新项目草稿已修改");
  expect(projectSwitch.banner).toBe("新项目错误提示");
  expect(projectSwitch.adapter.calls).toHaveLength(0);
  expect(projectSwitch.status.hidden).toBe(true);
  expect(projectSwitch.send.disabled).toBe(false);
});

it("does not show a late non-send draft save failure on the current session", async () => {
  const harness = new SendHarness({ session: "draft:a", draft: "A 草稿" });
  const pending = Promise.withResolvers<DesktopSnapshot>();
  harness.changeChatHandler = () => pending.promise;
  const flushing = harness.flushDraft();
  expect(harness.changeChatCalls).toHaveLength(1);
  harness.switchTo("draft:b", "ws-a", "B 草稿");
  harness.banner = "B 当前提示";
  pending.reject(new Error("旧草稿保存失败"));
  await flushing;
  expect(harness.selected).toBe("draft:b");
  expect(harness.banner).toBe("B 当前提示");
  expect(harness.input.value).toBe("B 草稿");
});

it("ignores late failure from a previous session without touching the current input or error", async () => {
  const harness = new SendHarness({ session: "draft:a", draft: "A 草稿" });
  harness.send.dispatch("click");
  await flush();
  expect(harness.adapter.calls).toHaveLength(1);
  harness.switchTo("draft:b", "ws-a", "B 草稿");
  harness.banner = "B 当前错误提示";
  harness.type("B 草稿已修改");

  harness.adapter.reject(0, new Error("A 失败"));
  await flush();
  expect(harness.selected).toBe("draft:b");
  expect(harness.input.value).toBe("B 草稿已修改");
  expect(harness.banner).toBe("B 当前错误提示");
  expect(harness.status.hidden).toBe(true);
  expect(harness.send.disabled).toBe(false);
  expect(harness.adapter.calls).toHaveLength(1);
  expect(harness.focusCount).toBe(0);
});

it("keeps another session's in-flight send state when a previous session fails late", async () => {
  const harness = new SendHarness({ session: "draft:a", draft: "A 草稿" });
  harness.send.dispatch("click");
  await flush();
  expect(harness.adapter.calls).toHaveLength(1);
  harness.switchTo("draft:b", "ws-a", "B 草稿");
  harness.banner = "B 发送前的旧提示";
  harness.send.dispatch("click");
  expect(harness.banner).toBe("");
  await flush();
  expect(harness.adapter.calls).toHaveLength(2);
  expect(harness.status.textContent).toBe(SENDING_TEXT);

  harness.banner = "B 当前错误提示";
  harness.adapter.reject(0, new Error("A 失败"));
  await flush();
  expect(harness.selected).toBe("draft:b");
  expect(harness.input.value).toBe("B 草稿");
  expect(harness.banner).toBe("B 当前错误提示");
  expect(harness.status.hidden).toBe(false);
  expect(harness.status.textContent).toBe(SENDING_TEXT);
  expect(harness.send.disabled).toBe(true);
  expect(harness.adapter.calls).toHaveLength(2);

  harness.adapter.resolve(1, "conv-b");
  await flush();
  expect(harness.selected).toBe("conv-b");
  expect(harness.stop.hidden).toBe(false);
  expect(harness.status.hidden).toBe(true);
});

it("ignores late success from a previous draft while preserving current draft and notice", async () => {
  const harness = new SendHarness({ session: "draft:a", draft: "A 首发" });
  harness.send.dispatch("click");
  await flush();
  expect(harness.adapter.calls).toHaveLength(1);
  harness.switchTo("draft:b", "ws-a", "B 草稿");
  harness.banner = "B 当前错误提示";
  harness.type("B 草稿继续编辑");

  harness.adapter.resolve(0, "conv-a-real");
  await flush();
  expect(harness.selected).toBe("draft:b");
  expect(harness.input.value).toBe("B 草稿继续编辑");
  expect(harness.banner).toBe("B 当前错误提示");
  expect(harness.status.hidden).toBe(true);
  expect(harness.send.disabled).toBe(false);
  expect(harness.drafts.has("conv-a-real")).toBe(true);
  expect(harness.drafts.has("draft:a")).toBe(false);
  expect(harness.sessions.has("conv-a-real")).toBe(false);
});

it("moves a draft back to its new conversation when returning to it before success", async () => {
  const harness = new SendHarness({ session: "draft:a", draft: "首发原文" });
  harness.send.dispatch("click");
  await flush();
  expect(harness.adapter.calls).toHaveLength(1);

  harness.switchTo("draft:b", "ws-a", "B 草稿");
  harness.type("B 草稿修改");
  harness.switchTo("draft:a");
  harness.type("发送期间新增编辑");
  harness.adapter.resolve(0, "conv-a-real");
  await flush();

  expect(harness.selected).toBe("conv-a-real");
  expect(harness.input.value).toBe("发送期间新增编辑");
  expect(harness.drafts.has("draft:a")).toBe(false);
  expect(harness.drafts.get("conv-a-real")?.text).toBe("发送期间新增编辑");
  expect(harness.drafts.get("draft:b")?.text).toBe("B 草稿修改");
  expect(harness.savedDrafts.has("draft:a")).toBe(false);
  expect(harness.adapter.calls).toHaveLength(1);
  expect(harness.finalizing.size).toBe(0);

  const unchanged = new SendHarness({ session: "draft:a", draft: "原文" });
  unchanged.send.dispatch("click");
  await flush();
  unchanged.switchTo("draft:b", "ws-a", "B 草稿");
  unchanged.switchTo("draft:a");
  unchanged.adapter.resolve(0, "conv-a-real");
  await flush();
  expect(unchanged.selected).toBe("conv-a-real");
  expect(unchanged.input.value).toBe("");
  expect(unchanged.drafts.has("draft:a")).toBe(false);
  expect(unchanged.drafts.get("conv-a-real")?.text).toBe("");
  expect(unchanged.drafts.get("draft:b")?.text).toBe("B 草稿");
});

it("does not leak a failed queued save to navigation or allow the send to start", async () => {
  const harness = new SendHarness({ session: "draft:a", draft: "待发送草稿" });
  const first = Promise.withResolvers<DesktopSnapshot>();
  let calls = 0;
  harness.changeChatHandler = () => {
    calls++;
    if (calls === 1) return first.promise;
    return Promise.reject(new Error("草稿写入失败"));
  };
  harness.send.dispatch("click");
  expect(harness.changeChatCalls).toHaveLength(1);
  const navigation = harness.flushDraft();
  harness.switchTo("draft:b", "ws-a", "B 草稿");
  harness.banner = "B 当前提示";
  first.reject(new Error("草稿写入失败"));
  await expect(navigation).resolves.toBeUndefined();
  await flush();

  expect(harness.adapter.calls).toHaveLength(0);
  expect(harness.selected).toBe("draft:b");
  expect(harness.input.value).toBe("B 草稿");
  expect(harness.banner).toBe("B 当前提示");
  expect(harness.status.hidden).toBe(true);
});

it("does not let a late navigation save repopulate saved drafts in another project", async () => {
  const harness = new SendHarness({
    session: "draft:shared",
    workspace: "ws-old",
    draft: "甲项目草稿",
  });
  const gate = Promise.withResolvers<DesktopSnapshot>();
  harness.changeChatHandler = () => gate.promise;
  const flushing = harness.flushDraft();
  expect(harness.changeChatCalls).toHaveLength(1);
  harness.switchTo("draft:shared", "ws-new", "乙项目草稿");
  gate.resolve(await harness.runtime.snapshot());
  await flushing;

  expect(harness.workspace).toBe("ws-new");
  expect(harness.selected).toBe("draft:shared");
  expect(harness.input.value).toBe("乙项目草稿");
  expect(harness.savedDrafts.has("draft:shared")).toBe(false);
});

it("ignores late old-project responses after switching projects", async () => {
  const failed = new SendHarness({ session: "draft:old", workspace: "ws-old", draft: "旧项目" });
  failed.send.dispatch("click");
  await flush();
  expect(failed.adapter.calls).toHaveLength(1);
  failed.switchTo("draft:new", "ws-new", "新项目草稿");
  failed.banner = "新项目错误";
  failed.adapter.reject(0, new Error("旧项目失败"));
  await flush();
  expect(failed.workspace).toBe("ws-new");
  expect(failed.selected).toBe("draft:new");
  expect(failed.input.value).toBe("新项目草稿");
  expect(failed.banner).toBe("新项目错误");
  expect(failed.status.hidden).toBe(true);
  expect(failed.adapter.calls).toHaveLength(1);

  const succeeded = new SendHarness({
    session: "draft:old",
    workspace: "ws-old",
    draft: "旧项目",
  });
  succeeded.send.dispatch("click");
  await flush();
  expect(succeeded.adapter.calls).toHaveLength(1);
  succeeded.switchTo("draft:new", "ws-new", "新项目草稿");
  succeeded.banner = "新项目错误";
  succeeded.adapter.resolve(0, "conv-old");
  await flush();
  expect(succeeded.workspace).toBe("ws-new");
  expect(succeeded.selected).toBe("draft:new");
  expect(succeeded.input.value).toBe("新项目草稿");
  expect(succeeded.banner).toBe("新项目错误");
  expect(succeeded.status.hidden).toBe(true);
  expect(succeeded.drafts.has("draft:new")).toBe(true);
  expect(succeeded.drafts.has("conv-old")).toBe(false);
});

it("retires the sent message, clips and handoff even when returning to a parked project", async () => {
  const h = new SendHarness({ session: "chat-a", draft: "给下一位", runId: "first" });
  Object.assign(h.drafts.get("chat-a")!, {
    clips: [{ id: "img", src: "preview", label: "Screenshot", share: true }],
    handoff: { from: "first", recipient: "codex", body: "chosen", mounts: [], readOnly: false },
  });
  h.send.dispatch("click");
  await flush();
  h.switchTo("draft:b", "ws-b", "另一个项目");
  h.adapter.resolve(0, "second");
  await flush();
  expect(h.input.value).toBe("另一个项目");
  expect(h.savedDrafts.size).toBe(0);
  h.switchTo("chat-a", "ws-a");
  expect(h.input.value).toBe("");
  expect(h.drafts.get("chat-a")).not.toHaveProperty("clips");
  expect(h.drafts.get("chat-a")).not.toHaveProperty("handoff");
});

it("clears an accepted draft on return even if the snapshot still describes the other project", async () => {
  const h = new SendHarness({ session: "draft:a", draft: "已提交" });
  h.send.dispatch("click");
  await flush();
  h.switchTo("draft:b", "ws-b", "另一个项目");
  const stale = await h.runtime.snapshot();
  const gate = Promise.withResolvers<DesktopSnapshot>();
  h.runtime.snapshot = () => gate.promise;
  h.adapter.resolve(0, "chat-a");
  await flush();
  h.switchTo("draft:a", "ws-a");
  gate.resolve({ ...stale, issue: "错误项目" });
  await flush();
  expect(h.workspace).toBe("ws-a");
  expect(h.selected).toBe("chat-a");
  expect(h.input.value).toBe("");
  expect(h.banner).toBe("");
  h.switchTo("draft:b", "ws-b");
  expect(h.input.value).toBe("另一个项目");
});

it("moves edits typed during startup to the real chat in their original project only", async () => {
  const h = new SendHarness({ session: "draft:a", draft: "第一条" });
  h.send.dispatch("click");
  await flush();
  h.type("第二条");
  h.switchTo("draft:b", "ws-b", "另一个项目");
  h.adapter.resolve(0, "chat-a");
  await flush();
  expect(h.changeChatCalls.at(-1)).toMatchObject({
    root: "ws-a",
    chat: "chat-a",
    change: { draft: "第二条", afterSend: { origin: "draft:a", expected: "第一条" } },
  });
  expect(h.input.value).toBe("另一个项目");
  h.switchTo("chat-a", "ws-a");
  expect(h.drafts.has("draft:a")).toBe(false);
  expect(h.input.value).toBe("第二条");
});

it("never resubmits on held Enter or an Enter already handled by the composer", async () => {
  const h = new SendHarness();
  h.input.dispatch("keydown", { key: "Enter", defaultPrevented: true });
  h.input.dispatch("keydown", { key: "Enter", altKey: true });
  const repeat = h.input.dispatch("keydown", { key: "Enter", repeat: true });
  await flush();
  expect(repeat.prevented).toBe(true);
  expect(h.adapter.calls).toHaveLength(0);
  h.input.dispatch("keydown", { key: "Enter" });
  await flush();
  expect(h.adapter.calls).toHaveLength(1);
});

it("does not send during Chinese IME composition while keeping Shift+Enter newline", async () => {
  const harness = new SendHarness({ draft: "中文草稿" });
  harness.input.dispatch("compositionstart");
  expect(harness.controller.isComposing).toBe(true);
  const duringComposition = harness.input.dispatch("keydown", { key: "Enter" });
  expect(duringComposition.prevented).toBe(false);
  expect(harness.adapter.calls).toHaveLength(0);
  expect(harness.status.hidden).toBe(true);

  harness.input.dispatch("compositionend");
  expect(harness.controller.isComposing).toBe(false);
  const flagged = harness.input.dispatch("keydown", { key: "Enter", isComposing: true });
  expect(flagged.prevented).toBe(false);
  const legacy = harness.input.dispatch("keydown", { key: "Enter", keyCode: 229 });
  expect(legacy.prevented).toBe(false);
  const shift = harness.input.dispatch("keydown", { key: "Enter", shiftKey: true });
  expect(shift.prevented).toBe(false);
  expect(harness.adapter.calls).toHaveLength(0);

  const enter = harness.input.dispatch("keydown", { key: "Enter" });
  expect(enter.prevented).toBe(true);
  await flush();
  expect(harness.adapter.calls).toHaveLength(1);
  expect(harness.status.textContent).toBe(SENDING_TEXT);
});

it("announces sending status and restores idle controls without covering input", () => {
  const send = new FakeButton();
  const status = new FakeStatus();
  applySendFeedback({ send, status }, false);
  expect(status.hidden).toBe(true);
  expect(status.textContent).toBe("");
  expect(send.getAttribute("aria-label")).toBe(SEND_IDLE_LABEL);
  expect(send.title).toBe("发送 · Enter");

  applySendFeedback({ send, status }, true);
  expect(status.hidden).toBe(false);
  expect(status.textContent).toBe(SENDING_TEXT);
  expect(status.dataset.state).toBe("sending");
  expect(send.dataset.state).toBe("sending");
  expect(send.getAttribute("aria-busy")).toBe("true");
  expect(send.getAttribute("aria-label")).toBe(SENDING_LABEL);
  expect(send.title).toContain("发送中");

  applySendFeedback({ send, status }, false, "请切回会话的工作目录");
  expect(status.hidden).toBe(true);
  expect(send.getAttribute("aria-busy")).toBeNull();
  expect(send.getAttribute("aria-label")).toBe(SEND_IDLE_LABEL);
  expect(send.title).toBe("请切回会话的工作目录");

  const html = readFileSync(new URL("../desktop/index.html", import.meta.url), "utf8");
  const css = readFileSync(new URL("../desktop/styles.css", import.meta.url), "utf8");
  expect(html.match(/id="send-status"/g)).toHaveLength(1);
  expect(html).toMatch(/id="send-status"[^>]*role="status"[^>]*hidden/);
  expect(html).toContain("发送中");
  expect(css).toMatch(/\.send-status\s*\{[^}]*overflow-wrap:\s*anywhere/);
  expect(css).not.toMatch(/\.send-status\s*\{[^}]*position:\s*(absolute|fixed)/);
  expect(css).toMatch(/\.send\s*\{[^}]*flex:\s*(?:none|0 0 auto);/);
});
