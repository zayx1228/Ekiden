import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { expect, it, vi } from "vitest";

import { AgentFailure, type AgentId } from "../src/adapters/types.js";
import { registered, type Unregistered } from "./helpers/agents.js";
import { desktopChatProbe } from "./helpers/desktop-chat.js";
import { optionsSchema } from "../src/config.js";
import { DesktopController } from "../src/desktop/controller.js";
import { createGitProject } from "../src/desktop/project.js";
import { Store } from "../src/store.js";
import { snapshot, workspaceKey } from "../src/workspace.js";

const base = realpathSync.native(tmpdir());

it("applies a local team to a chat without changing project settings or retaining stale assignments", async () => {
  const fixture = mkdtempSync(join(base, "ekiden-team-"));
  const calls: { name: string; prompt: string; model?: string | undefined }[] = [];
  const fake = (name: string): Unregistered => ({
    probe: async () => ({
      version: "local",
      authenticated: true,
      models: ["sample"],
      quota: { status: "ok", windows: [] },
    }),
    run: async ({ cwd, prompt, model, readOnlyPlanning }) => {
      calls.push({ name, prompt, model });
      if (readOnlyPlanning)
        return prompt.includes("Review the changes")
          ? JSON.stringify({ kind: "answer", answer: "Reviewed" })
          : JSON.stringify({ kind: "quick", summary: "Implement the missing filter." });
      writeFileSync(
        join(cwd, "filter.ts"),
        "export const visible = (value: string) => value.trim();\n",
      );
      return JSON.stringify({ kind: "done", answer: "done" });
    },
  });
  const store = new Store(join(fixture, "state"));
  const controller = new DesktopController(
    store,
    registered({ codex: fake("codex"), opencode: fake("opencode") }),
  );
  try {
    const cwd = await createGitProject(fixture, "local", AbortSignal.timeout(12000));
    await controller.select(cwd);
    const { token, choices } = controller.prepareTeam();
    const implementation = choices.agents.findIndex((item) => item.label === "OpenCode");
    const review = choices.agents.findIndex((item) => item.label === "Codex");
    const ref = controller.editTeam({
      action: "save",
      name: "Project team",
      acceptance: "Use a short checklist",
      madRun: true,
      token,
      assignments: {
        plan: { agent: review },
        implement: { agent: implementation },
        review: { agent: review },
      },
      mounts: [],
    })!;
    const first = await controller.start({ team: ref, task: "Implement the missing filter" });
    await vi.waitFor(() => expect(controller.detail(first).status).toBe("succeeded"), {
      timeout: 5000,
    });
    const second = await controller.start({
      team: ref,
      task: "Review the changes",
      followUp: first,
    });
    await vi.waitFor(() => expect(controller.detail(second).status).toBe("succeeded"), {
      timeout: 5000,
    });
    expect(calls.map((item) => item.name)).toEqual(["codex", "opencode", "codex"]);
    expect(readFileSync(join(cwd, "filter.ts"), "utf8")).toContain("value.trim()");
    expect(calls.every((call) => call.prompt.includes("Use a short checklist"))).toBe(true);
    expect(store.modelDefaults(workspaceKey(cwd))).toBeUndefined();
    const selection = { ...ref, name: "Project team", planners: ["codex"] };
    expect(controller.listTeams()[0]).toMatchObject(selection);
    expect(controller.detail(second).team).toEqual(selection);
    controller.editTeam({ action: "remove", ref });
    expect(controller.detail(second).team).toEqual(selection);
    await expect(controller.start({ team: ref, task: "hello", followUp: second })).rejects.toThrow(
      "团队已更改",
    );
    expect(calls).toHaveLength(3);
  } finally {
    await controller.close();
    rmSync(fixture, { recursive: true, force: true, maxRetries: 4 });
  }
});

it("moves a local chat into one worktree without reusing its original session or accepting a duplicate turn", async () => {
  const fixture = mkdtempSync(join(base, "ekiden-move-chat-"));
  const requests: { cwd: string; prompt: string; sessionId?: string | undefined }[] = [];
  const worker: Unregistered = {
    probe: async () => {
      throw new Error("Unexpected probe");
    },
    run: async ({ cwd, prompt, sessionId }, emit) => {
      requests.push({ cwd, prompt, sessionId });
      emit({ type: "session", id: cwd });
      return "reply";
    },
  };
  const controller = new DesktopController(
    new Store(join(fixture, "state")),
    registered({ codex: worker, opencode: worker, zcode: worker }),
  );
  try {
    const cwd = await createGitProject(fixture, "empty", AbortSignal.timeout(15000));
    await controller.select(cwd);
    const draft = { task: "original request", primary: "codex", collaboration: "solo" };
    const first = await controller.start(draft);
    await vi.waitFor(() => expect(controller.detail(first).status).toBe("succeeded"));
    const follow = { ...draft, task: "new request", followUp: first, placement: "worktree" };
    const results = await Promise.allSettled([controller.start(follow), controller.start(follow)]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const failure = results.find((result) => result.status === "rejected");
    expect(String(failure?.reason)).toContain("最新");
    const heads = controller.view().runs;
    expect(heads).toHaveLength(1);
    const chat = heads[0]!;
    expect(chat.conversationId).toBe(first);
    expect(chat.worktree?.root).not.toBe(cwd);
    expect(requests).toHaveLength(2);
    expect(requests[1]?.cwd).toBe(chat.worktree?.root);
    expect(requests[1]?.sessionId).toBeUndefined();
    expect(requests[1]?.prompt).toContain("original request");
    expect(controller.detail(chat.id).conversation.map((turn) => turn.request)).toEqual([
      "original request",
      "new request",
    ]);
    const registered = execFileSync("git", ["worktree", "list", "--porcelain"], {
      cwd,
      encoding: "utf8",
    });
    expect(registered.match(/^worktree /gm)).toHaveLength(2);
  } finally {
    await controller.close();
    if (dirname(fixture) === base && basename(fixture).startsWith("ekiden-move-chat-"))
      rmSync(fixture, { recursive: true, force: true });
  }
}, 40000);

it("keeps a branch at its chosen reply across restarts, with a separate draft, head and worktree", async () => {
  const fixture = mkdtempSync(join(base, "ekiden-branch-"));
  const state = join(fixture, "state");
  const calls: { prompt: string; session?: string | undefined; cwd: string }[] = [];
  const worker: Unregistered = {
    probe: async () => ({
      version: "local",
      authenticated: true,
      models: [],
      quota: { status: "ok", windows: [] },
    }),
    run: async ({ prompt, sessionId, cwd, readOnlyPlanning }, emit) => {
      calls.push({ prompt, session: sessionId, cwd });
      if (readOnlyPlanning)
        return JSON.stringify({ kind: "answer", answer: "answer " + calls.length });
      emit({ type: "session", id: "native-" + calls.length });
      return "answer " + calls.length;
    },
  };
  const adapters = registered({ codex: worker, opencode: worker });
  let store = new Store(state);
  let controller = new DesktopController(store, adapters);
  const send = async (input: unknown) => {
    const id = await controller.start(input);
    await vi.waitFor(() => expect(controller.detail(id).status).toBe("succeeded"), {
      timeout: 8000,
    });
    return id;
  };
  try {
    const cwd = await createGitProject(fixture, "project", AbortSignal.timeout(15_000));
    const root = workspaceKey(cwd);
    await controller.select(cwd);
    const chat = await send({ task: "Keep the original objective", primary: "codex" });
    const from = await send({
      task: "Explore plan A",
      primary: "opencode",
      followUp: chat,
      collaboration: "solo",
      modelSettings: { models: {}, efforts: { codex: "medium" } },
    });
    const latest = await send({
      task: "Never mention the future correction",
      primary: "codex",
      followUp: from,
    });
    const update = (chat: string, change: unknown) => controller.changeChat({ root, chat, change });
    update(chat, { title: "Later title" });
    update(chat, { draft: "Later draft" });
    const { id, snapshot } = controller.forkChat({ root, chat, from });
    expect(id).not.toBe(chat);
    expect(snapshot.runs).toHaveLength(2);
    expect(snapshot.runs[0]).toMatchObject({
      id,
      conversationId: id,
      pendingFork: true,
      conversationTitle: expect.stringContaining("Explore plan A"),
    });
    expect(snapshot.runs[0]?.draft).toBeUndefined();
    expect(store.recent()).toHaveLength(3);
    const view = controller.detail(id);
    expect(view).toMatchObject({
      id,
      conversationId: id,
      selection: "opencode",
      collaboration: "solo",
      fork: { from, source: chat, pending: true },
      activity: [],
      attempts: [],
      modelSettings: { efforts: { codex: "medium" } },
    });
    expect(view.conversation.map((turn) => turn.id)).toEqual([chat, from]);
    expect(JSON.stringify(view)).not.toMatch(
      /future correction|answer 3|Later title|Later draft|native-/,
    );
    const relay = controller.relayPreview({ from: id, recipient: "codex" });
    expect(relay.goal).toContain("original objective");
    expect(JSON.stringify(relay)).not.toMatch(
      /future correction|answer 3|Later title|Later draft|native-/,
    );
    expect(() => controller.forkChat({ root, chat: id, from: latest })).toThrow(/已完成/);
    expect(() => controller.forkChat({ root: root + "-wrong", chat, from })).toThrow(/已切换/);
    expect(() => controller.cancel(id)).toThrow(/not found/i);
    update(id, { title: "Different route" });
    update(id, { pinned: true });
    update(id, { draft: "Take plan B" });
    update(id, { archived: true });
    update(chat, { archived: true });
    await controller.close();
    store = new Store(state);
    controller = new DesktopController(store, adapters);
    await controller.select(cwd);
    expect(controller.view().runs[0]).toMatchObject({
      id,
      conversationTitle: "Different route",
      pinned: true,
      draft: "Take plan B",
      archived: true,
    });
    const follow = { task: "Take plan B", followUp: id, primary: "codex", placement: "worktree" };
    await expect(controller.start(follow)).rejects.toThrow(/恢复/);
    update(id, { archived: false });
    expect(calls).toHaveLength(3);
    const child = await send(follow);
    expect(calls[3]?.cwd).not.toBe(cwd);
    expect(calls[3]?.session).toBeUndefined();
    expect(calls[3]?.prompt).toContain("answer 2");
    expect(calls[3]?.prompt).not.toMatch(
      /future correction|answer 3|Later title|Later draft|native-/,
    );
    const active = controller.detail(child);
    expect(active).toMatchObject({
      conversationId: id,
      conversationTitle: "Different route",
      fork: { from, source: chat, pending: false },
    });
    expect(active.conversation.map((turn) => turn.id)).toEqual([chat, from, child]);
    expect(controller.detail(latest).conversation.map((turn) => turn.id)).toEqual([
      chat,
      from,
      latest,
    ]);
    const heads = controller.view().runs;
    expect(heads).toHaveLength(2);
    expect(heads[0]).toMatchObject({
      id: child,
      conversationId: id,
      worktree: { root: calls[3]?.cwd },
    });
    expect(heads[0]?.draft).toBeUndefined();
    expect(heads[0]?.pendingFork).toBeUndefined();
    expect(heads[1]).toMatchObject({
      id: latest,
      conversationTitle: "Later title",
      archived: true,
      draft: "Later draft",
    });
    await expect(controller.start(follow)).rejects.toThrow(/最新/);
    const local = controller.forkChat({ root, chat: id, from: child }).id;
    expect(controller.detail(local).cwd).toBe(cwd);
    expect(controller.view().runs.find((run) => run.id === local)?.worktree).toBeUndefined();
    const forkOfPrefix = controller.forkChat({ root, chat: id, from: chat }).id;
    expect(controller.detail(forkOfPrefix).conversation.map((turn) => turn.id)).toEqual([chat]);
    expect(controller.detail(forkOfPrefix).fork).toEqual({ from: chat, source: id, pending: true });
    expect(calls).toHaveLength(4);
  } finally {
    await controller.close();
    rmSync(fixture, { recursive: true, force: true });
  }
}, 30_000);

it("persists chat settings independently of the prompt and protects archived chats", async () => {
  const fixture = mkdtempSync(join(base, "ekiden-chats-"));
  const state = join(fixture, "state");
  const worker: Unregistered = {
    probe: desktopChatProbe,
    run: async ({ prompt }) => JSON.stringify({ kind: "answer", answer: prompt }),
  };
  const adapters = registered({ codex: worker, opencode: worker, zcode: worker });
  let controller = new DesktopController(new Store(state), adapters);
  try {
    const cwd = await createGitProject(fixture, "project", AbortSignal.timeout(15000));
    const root = workspaceKey(cwd);
    await controller.select(cwd);
    const input = { task: "初始需求", primary: "codex" };
    const chat = await controller.start(input);
    await vi.waitFor(() => expect(controller.detail(chat).status).toBe("succeeded"));
    const second = await controller.start({ ...input, task: "另一会话" });
    await vi.waitFor(() => expect(controller.detail(second).status).toBe("succeeded"));
    const update = (change: unknown) => controller.changeChat({ root, chat, change });
    expect(() => update({ title: "   " })).toThrow();
    expect(() =>
      controller.changeChat({ root: "elsewhere", chat, change: { pinned: true } }),
    ).toThrow();
    update({ title: "  新标题  " });
    expect(update({ pinned: true }).runs[0]).toMatchObject({
      id: chat,
      pinned: true,
      conversationTitle: "新标题",
    });
    update({ archived: true });
    await controller.close();
    controller = new DesktopController(new Store(state), adapters);
    await controller.select(cwd);
    expect(controller.view().runs[0]).toMatchObject({
      archived: true,
      pinned: true,
      conversationTitle: "新标题",
    });
    const follow = { ...input, task: "继续", followUp: chat };
    await expect(controller.start(follow)).rejects.toThrow(/恢复/);
    update({ archived: false });
    update({ pinned: false });
    const next = await controller.start(follow);
    await vi.waitFor(() => expect(controller.detail(next).status).toBe("succeeded"));
    expect(controller.detail(next).conversationTitle).toBe("新标题");
    expect(controller.detail(next).conversation[0]?.request).toBe("初始需求");
    expect(controller.detail(next).conversation.at(-1)?.answer).toContain("初始需求");
    expect(controller.view().runs).toHaveLength(2);
  } finally {
    await controller.close();
    rmSync(fixture, { recursive: true, force: true });
  }
}, 30000);

it("isolates concurrent chats, cancellation, file tools and follow-ups across restarts", async () => {
  const fixture = mkdtempSync(join(base, "ekiden-parallel-"));
  const state = join(fixture, "state");
  const release = Promise.withResolvers<void>();
  const calls: string[] = [];
  const worker: Unregistered = {
    probe: async () => {
      throw new Error("Unexpected probe");
    },
    run: async ({ cwd, prompt, sessionId }, emit, signal) => {
      calls.push(cwd);
      emit({ type: "session", id: cwd });
      if (prompt === "继续") {
        expect(sessionId).toBe(cwd);
        return readFileSync(join(cwd, "file.txt"), "utf8");
      }
      expect(readFileSync(join(cwd, "file.txt"), "utf8")).toBe("base");
      writeFileSync(join(cwd, "file.txt"), prompt);
      await Promise.race([
        release.promise,
        new Promise<void>((_, reject) => {
          signal.addEventListener(
            "abort",
            () => reject(new AgentFailure("interrupted", "stopped", true)),
            { once: true },
          );
        }),
      ]);
      return prompt;
    },
  };
  const adapters = registered({ codex: worker, opencode: worker, zcode: worker });
  let controller = new DesktopController(new Store(state), adapters);
  try {
    const cwd = await createGitProject(fixture, "project", AbortSignal.timeout(15000));
    const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" });
    writeFileSync(join(cwd, "file.txt"), "base");
    git("add", "file.txt");
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-m",
      "base",
    );
    await controller.select(cwd);
    const draft = { primary: "codex", collaboration: "solo" };
    const a = await controller.start({ ...draft, task: "A" });
    const b = await controller.start({ ...draft, task: "B" });
    expect(controller.view().runs.filter((item) => item.status === "running")).toHaveLength(2);
    // A live run is in use, not waiting for anyone to confirm that it stopped.
    expect(controller.view().runs.map((item) => item.locked)).toEqual([false, false]);
    const root = controller.detail(b).cwd;
    expect(root).not.toBe(cwd);
    expect(calls).toEqual([cwd, root]);
    expect(await controller.preview("file.txt", root)).toMatchObject({ text: "B" });
    expect(await controller.preview("file.txt")).toMatchObject({ text: "A" });
    expect(() => controller.preview("file.txt", fixture)).toThrow();
    expect(controller.terminalDirectory(root)).toBe(root);
    expect(() =>
      controller.changeChat({ root: workspaceKey(cwd), chat: b, change: { archived: true } }),
    ).toThrow(/停止/);
    await expect(controller.start({ ...draft, task: "duplicate", followUp: b })).rejects.toThrow(
      /等待/,
    );
    controller.cancel(a);
    await vi.waitFor(() => expect(controller.detail(a).status).toBe("cancelled"), {
      timeout: 3000,
    });
    // A confirmed stop leaves nothing to acknowledge.
    expect(controller.detail(a).locked).toBe(false);
    expect(controller.detail(b).status).toBe("running");
    release.resolve();
    await vi.waitFor(() => expect(controller.detail(b).status).toBe("succeeded"));
    await controller.close();
    controller = new DesktopController(new Store(state), adapters);
    await controller.select(cwd);
    const follow = await controller.start({ ...draft, task: "继续", followUp: b });
    await vi.waitFor(() => expect(controller.detail(follow).status).toBe("succeeded"));
    expect(controller.detail(follow).conversation.at(-1)?.answer).toBe("B");
    expect(controller.view().runs).toHaveLength(2);
    expect(controller.view().runs[0]?.worktree?.root).toBe(root);
    expect(git("branch", "--show-current").toString().trim()).toBe("main");
    git("-C", root, "switch", "-c", "changed-branch");
    await expect(controller.start({ ...draft, task: "继续", followUp: follow })).rejects.toThrow(
      /工作树/,
    );
    expect(calls).toHaveLength(3);
  } finally {
    release.resolve();
    await controller.close();
    rmSync(fixture, { recursive: true, force: true });
  }
}, 40000);

it("acknowledges an unconfirmed workflow stop without replaying it or touching finished blocks", async () => {
  const fixture = mkdtempSync(join(base, "ekiden-desktop-ack-"));
  const cwd = await createGitProject(fixture, "project", AbortSignal.timeout(15000));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" });
  writeFileSync(join(cwd, "value.txt"), "base\n");
  git("add", ".");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-m",
    "base",
  );
  const calls: string[] = [];
  const worker: Unregistered = {
    probe: async () => {
      throw new Error("Unexpected probe");
    },
    run: async () => {
      calls.push("run");
      return "unexpected";
    },
  };
  const store = new Store(join(fixture, "state"));
  const controller = new DesktopController(
    store,
    registered({ codex: worker, opencode: worker, zcode: worker }),
  );
  try {
    await controller.select(cwd);
    const workspace = await snapshot(cwd, AbortSignal.timeout(15000));
    const options = optionsSchema.parse({
      mode: "direct",
      review: "never",
      config: { testCommands: [["must-not-run"]] },
    });
    const run = store.create(cwd, workspace, "workflow request", options);
    await expect(controller.acknowledge(run.id)).rejects.toThrow(/unconfirmed stop/);

    const attempt = store.begin(run, "codex", "fixture", undefined, undefined, "implement");
    attempt.state = "uncertain";
    attempt.reason = "Lost acknowledgement";
    store.saveAttempt(run.id, attempt);
    run.status = "blocked";
    run.message = "Could not confirm the current operation stopped.";
    store.save(run);
    store.release(run);

    expect(controller.detail(run.id)).toMatchObject({
      mode: "direct",
      status: "blocked",
      locked: true,
    });
    expect(() => store.create(cwd, workspace, "blocked while locked", options)).toThrow(
      /side effects/,
    );
    await controller.acknowledge(run.id);
    expect(controller.detail(run.id)).toMatchObject({
      mode: "direct",
      status: "blocked",
      locked: false,
      message: expect.stringMatching(/acknowledged/i),
    });
    expect(store.attempts(run.id).map((item) => item.state)).toEqual(["interrupted"]);
    expect(calls).toEqual([]);

    const finished = store.create(cwd, workspace, "finished workflow", options);
    finished.status = "blocked";
    finished.phase = "test";
    finished.message = "Review returned a blocking issue";
    store.save(finished);
    store.release(finished);
    expect(controller.detail(finished.id)).toMatchObject({ status: "blocked", locked: false });
    await expect(controller.acknowledge(finished.id)).rejects.toThrow(/unconfirmed stop/);
    expect(store.get(finished.id).status).toBe("blocked");

    const agentRun = store.create(
      cwd,
      workspace,
      "agent turn",
      optionsSchema.parse({ mode: "agent", config: {} }),
    );
    agentRun.status = "blocked";
    agentRun.message = "Cannot confirm the turn stopped.";
    store.save(agentRun);
    store.release(agentRun);
    await controller.acknowledge(agentRun.id);
    expect(controller.detail(agentRun.id)).toMatchObject({
      mode: "agent",
      status: "cancelled",
      phase: "done",
      locked: false,
    });
    expect(calls).toEqual([]);
  } finally {
    await controller.close();
    if (dirname(fixture) === base && basename(fixture).startsWith("ekiden-desktop-ack-"))
      rmSync(fixture, { recursive: true, force: true });
  }
}, 30000);

it("answers a greeting with a single read-only planner and hands only the requested change to the writer", async () => {
  const fixture = mkdtempSync(join(base, "ekiden-desktop-"));
  const cwd = join(fixture, "project");
  const store = new Store(join(fixture, "state"));
  const pending = Promise.withResolvers<void>();
  const calls: string[] = [];
  const mock = (id: AgentId): Unregistered => ({
    probe: async () => {
      calls.push("probe:" + id);
      return {
        version: "fixture",
        authenticated: true,
        models: ["opencode-go/deepseek-v4.1-flash"],
        quota: { status: "ok", windows: [] },
      };
    },
    run: async ({ role, prompt, readOnlyPlanning, sessionId, tools, confirmCommand }, emit) => {
      calls.push(id + "/" + role);
      if (id === "opencode") {
        expect(role).toBe("implement");
        expect(prompt).toContain("Update the value");
        expect(prompt).toContain("你好！");
        writeFileSync(join(cwd, "value.txt"), "updated");
        return JSON.stringify({ kind: "done", answer: "Updated the file" });
      }
      expect(id).toBe("codex");
      expect(role).toBe("plan");
      expect(readOnlyPlanning).toBe(true);
      expect(sessionId).toBeUndefined();
      expect(tools).toBeUndefined();
      expect(confirmCommand).toBeUndefined();
      if (prompt.startsWith("你好")) {
        emit({ type: "output", text: '{"kind":"answer"' });
        await pending.promise;
        return JSON.stringify({ kind: "answer", answer: "你好！" });
      }
      expect(prompt).toContain("你好！");
      expect(prompt).toContain("修改 value.txt");
      return JSON.stringify({ kind: "quick", summary: "Update the value in value.txt." });
    },
  });
  const events: string[] = [];
  const controller = new DesktopController(
    store,
    registered({
      codex: mock("codex"),
      opencode: mock("opencode"),
      zcode: mock("zcode"),
    }),
    null,
    (event) => events.push(event.event),
  );
  try {
    mkdirSync(cwd);
    writeFileSync(join(cwd, "value.txt"), "original");
    writeFileSync(join(cwd, "ekiden.json"), JSON.stringify({ testCommands: [["must-not-run"]] }));
    execFileSync("git", ["init", "--quiet"], { cwd, stdio: "pipe" });
    await controller.select(cwd);
    const before = await controller.preview("value.txt");
    if (before.kind !== "text" || !before.revision) throw new Error("Expected editable text");
    const id = await controller.start({ task: "你好", primary: "codex" });
    await vi.waitFor(() => expect(calls).toEqual(["probe:codex", "codex/plan"]));
    expect(events).not.toContain("output");
    expect(controller.detail(id).output?.text).toBe("");
    await expect(
      controller.saveFile({
        root: cwd,
        path: "value.txt",
        revision: before.revision,
        text: "manual",
      }),
    ).rejects.toThrow(/任务正在运行/);
    pending.resolve();
    await vi.waitFor(() => expect(controller.detail(id).status).toBe("succeeded"));
    expect(calls).toEqual(["probe:codex", "codex/plan"]);
    expect(events).toContain("output");
    expect(controller.detail(id).conversation[0]?.answer).toBe("你好！");
    expect(controller.detail(id).attempts.map((attempt) => attempt.phase)).toEqual(["plan"]);
    expect(readFileSync(join(cwd, "value.txt"), "utf8")).toBe("original");

    const follow = {
      task: "请修改 value.txt 的内容为 updated",
      primary: "auto",
      followUp: id,
    };
    const next = await controller.start(follow);
    await vi.waitFor(() => expect(controller.detail(next).status).toBe("succeeded"), {
      timeout: 5000,
    });
    expect(calls).toEqual([
      "probe:codex",
      "codex/plan",
      "probe:codex",
      "codex/plan",
      "probe:opencode",
      "opencode/implement",
    ]);
    expect(controller.detail(next).attempts.map((attempt) => attempt.phase)).toEqual([
      "plan",
      "implement",
    ]);
    expect(controller.detail(next).conversation.map((turn) => turn.answer)).toEqual([
      "你好！",
      "Updated the file",
    ]);
    expect(readFileSync(join(cwd, "value.txt"), "utf8")).toBe("updated");
    expect(controller.detail(next).verification).toBe("unverified");
    expect(controller.view().runs.map((run) => run.id)).toEqual([next]);
    expect(
      controller
        .detail(next)
        .conversation.at(-1)
        ?.workers.map((item) => item.agent),
    ).toEqual(["codex", "opencode"]);
    await expect(controller.start(follow)).rejects.toThrow(/最新回合/);
  } finally {
    pending.resolve();
    await controller.close();
    if (dirname(fixture) === base && basename(fixture).startsWith("ekiden-desktop-")) {
      rmSync(fixture, { recursive: true, force: true });
    }
  }
}, 20_000);

it("fails over only before dispatch and refuses to replay an admitted turn", async () => {
  const fixture = mkdtempSync(join(base, "ekiden-desktop-"));
  const cwd = join(fixture, "project");
  const store = new Store(join(fixture, "state"));
  const calls: AgentId[] = [];
  const controller = new DesktopController(
    store,
    registered({
      codex: {
        probe: desktopChatProbe,
        run: async ({ prompt }) => {
          calls.push("codex");
          throw new AgentFailure("unavailable", "Test failure", true, prompt.startsWith("before"));
        },
      },
      opencode: {
        probe: desktopChatProbe,
        run: async () => {
          calls.push("opencode");
          return JSON.stringify({ kind: "answer", answer: "Fallback answer" });
        },
      },
      zcode: {
        probe: async () => {
          throw new Error("Unexpected preflight");
        },
        run: async () => {
          throw new Error("Unexpected worker");
        },
      },
    }),
  );
  try {
    mkdirSync(cwd);
    execFileSync("git", ["init", "--quiet"], { cwd, stdio: "pipe" });
    await controller.select(cwd);
    const first = await controller.start({ task: "before", primary: "codex" });
    await vi.waitFor(() => expect(controller.detail(first).status).toBe("succeeded"));
    expect(controller.detail(first).conversation[0]?.answer).toBe("Fallback answer");
    expect(controller.detail(first).conversation[0]?.routing?.remainingPercent).toBe(80);
    const next = await controller.start({ task: "after", primary: "codex" });
    await vi.waitFor(() => expect(controller.detail(next).status).toBe("failed"));
    expect(calls).toEqual(["codex", "opencode", "codex"]);
    const solo = await controller.start({
      task: "before",
      primary: "codex",
      collaboration: "solo",
    });
    await vi.waitFor(() => expect(controller.detail(solo).status).toBe("failed"));
    expect(controller.detail(solo).collaboration).toBe("solo");
    expect(calls).toEqual(["codex", "opencode", "codex", "codex"]);
  } finally {
    await controller.close();
    if (dirname(fixture) === base && basename(fixture).startsWith("ekiden-desktop-")) {
      rmSync(fixture, { recursive: true, force: true });
    }
  }
}, 15_000);

it("creates new Git projects safely and lists distinct chats across projects and restarts", async () => {
  const fixture = mkdtempSync(join(base, "ekiden-projects-"));
  const signal = AbortSignal.timeout(20_000);
  const state = join(fixture, "state");
  const worker: Unregistered = {
    probe: async () => {
      throw new Error("Solo must not probe workers");
    },
    run: async ({ tools, effort }) => {
      expect(effort).toBe("medium");
      expect(tools).toBeUndefined();
      return "OK";
    },
  };
  const adapters = registered({ codex: worker, opencode: worker, zcode: worker });
  let controller = new DesktopController(new Store(state), adapters);
  try {
    for (const name of ["../unsafe", "..", "nested/project", "NUL", ".git", "C:\\temp"]) {
      await expect(createGitProject(fixture, name, signal)).rejects.toThrow();
    }
    const a = await createGitProject(fixture, "中文项目 A", signal);
    await expect(createGitProject(fixture, "中文项目 A", signal)).rejects.toThrow(/已存在/);
    const b = await createGitProject(fixture, "project-b", signal);
    await controller.select(a);
    const draft = {
      task: "第一条会话",
      primary: "codex",
      collaboration: "solo",
      modelSettings: { models: {}, efforts: { codex: "medium" } },
    };
    const one = await controller.start(draft);
    await vi.waitFor(() => expect(controller.detail(one).status).toBe("succeeded"));
    const two = await controller.start({ ...draft, task: "第二条会话" });
    await vi.waitFor(() => expect(controller.detail(two).status).toBe("succeeded"));
    await controller.close();
    controller = new DesktopController(new Store(state), adapters);
    await controller.select(b);
    const view = controller.view();
    expect(view.runs).toEqual([]);
    expect(view.projects.map((project) => project.cwd)).toEqual([b, a]);
    expect(view.projects[1]?.runs.map((run) => run.id)).toEqual([two, one]);
    expect(() => controller.detail(one)).toThrow(/当前工作区/);
  } finally {
    await controller.close();
    if (dirname(fixture) === base && basename(fixture).startsWith("ekiden-projects-")) {
      rmSync(fixture, { recursive: true, force: true });
    }
  }
}, 30_000);
