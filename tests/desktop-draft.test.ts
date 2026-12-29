import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { expect, it, vi } from "vitest";

import { registered, type Unregistered } from "./helpers/agents.js";
import { desktopChatProbe } from "./helpers/desktop-chat.js";
import { optionsSchema } from "../src/config.js";
import { DesktopController } from "../src/desktop/controller.js";
import { DraftWriteQueue, settleSubmittedDraft } from "../src/desktop/draft-lifecycle.js";
import { createGitProject } from "../src/desktop/project.js";
import { Store, type ChatWorktree } from "../src/store.js";
import { workspaceKey } from "../src/workspace.js";

function fakeWorker(turns: string[]): Unregistered {
  return {
    probe: desktopChatProbe,
    run: async ({ prompt, readOnlyPlanning }) => {
      expect(readOnlyPlanning).toBe(true);
      turns.push(prompt.split("\n\nEkiden turn state.")[0]!);
      return JSON.stringify({ kind: "answer", answer: "收到" });
    },
  };
}

it("saves each chat's unsent draft and restores it after the window reopens", async () => {
  const base = realpathSync(tmpdir());
  const fixture = mkdtempSync(join(base, "ekiden-draft-"));
  const state = join(fixture, "state");
  const turns: string[] = [];
  const adapters = registered({
    codex: fakeWorker(turns),
    opencode: fakeWorker(turns),
    zcode: fakeWorker(turns),
  });
  let controller = new DesktopController(new Store(state), adapters);
  try {
    const cwd = await createGitProject(fixture, "project", AbortSignal.timeout(15_000));
    const root = workspaceKey(cwd);
    await controller.select(cwd);
    const chat = await controller.start({ task: "第一轮", primary: "codex" });
    await vi.waitFor(() => expect(controller.detail(chat).status).toBe("succeeded"));
    const draft = "写了一半的需求\n第二行";
    const updated = controller.changeChat({ root, chat, change: { draft } });
    expect(updated.runs[0]).toMatchObject({ conversationId: chat, draft });
    expect(turns).toEqual(["第一轮"]);
    await controller.close();
    // A new window and store must read the same metadata without replaying a turn.
    controller = new DesktopController(new Store(state), adapters);
    await controller.select(cwd);
    expect(controller.view().runs[0]).toMatchObject({ conversationId: chat, draft });
    expect(controller.detail(chat).conversation).toHaveLength(1);
    expect(turns).toEqual(["第一轮"]);
  } finally {
    await controller.close();
    if (dirname(fixture) === base && basename(fixture).startsWith("ekiden-draft-"))
      rmSync(fixture, { recursive: true, force: true });
  }
}, 40_000);

it("isolates drafts by project, chat and worktree and drops blank drafts", async () => {
  const base = realpathSync(tmpdir());
  const fixture = mkdtempSync(join(base, "ekiden-draft-isolation-"));
  const state = join(fixture, "state");
  const turns: string[] = [];
  const adapters = registered({
    codex: fakeWorker(turns),
    opencode: fakeWorker(turns),
    zcode: fakeWorker(turns),
  });
  const controller = new DesktopController(new Store(state), adapters);
  try {
    const first = await createGitProject(fixture, "project-a", AbortSignal.timeout(15_000));
    const second = await createGitProject(fixture, "project-b", AbortSignal.timeout(15_000));
    const firstRoot = workspaceKey(first);
    const secondRoot = workspaceKey(second);
    const draft = { primary: "codex" as const };
    await controller.select(first);
    const one = await controller.start({ ...draft, task: "本地会话一" });
    await vi.waitFor(() => expect(controller.detail(one).status).toBe("succeeded"));
    const two = await controller.start({ ...draft, task: "本地会话二" });
    await vi.waitFor(() => expect(controller.detail(two).status).toBe("succeeded"));
    const tree = await controller.start({ ...draft, task: "工作树会话", placement: "worktree" });
    await vi.waitFor(() => expect(controller.detail(tree).status).toBe("succeeded"));
    expect(
      controller.view().runs.find((chat) => chat.conversationId === tree)?.worktree,
    ).toBeTruthy();
    controller.changeChat({ root: firstRoot, chat: one, change: { draft: "会话一的草稿" } });
    controller.changeChat({ root: firstRoot, chat: tree, change: { draft: "工作树的草稿" } });
    controller.changeChat({ root: firstRoot, chat: two, change: { draft: "会话二的草稿" } });
    controller.changeChat({ root: firstRoot, chat: two, change: { draft: " \n\t " } });
    const firstHeads = controller.view().runs;
    expect(firstHeads.find((chat) => chat.conversationId === one)?.draft).toBe("会话一的草稿");
    expect(firstHeads.find((chat) => chat.conversationId === tree)?.draft).toBe("工作树的草稿");
    expect(firstHeads.find((chat) => chat.conversationId === two)?.draft).toBeUndefined();

    await controller.select(second);
    const other = await controller.start({ ...draft, task: "另一个项目的会话" });
    await vi.waitFor(() => expect(controller.detail(other).status).toBe("succeeded"));
    controller.changeChat({ root: secondRoot, chat: other, change: { draft: "乙项目的草稿" } });
    const view = controller.view();
    expect(view.runs[0]).toMatchObject({ conversationId: other, draft: "乙项目的草稿" });
    const projectA = view.projects.find((project) => project.root === firstRoot);
    expect(projectA?.runs.find((chat) => chat.conversationId === one)?.draft).toBe("会话一的草稿");
    expect(projectA?.runs.find((chat) => chat.conversationId === two)?.draft).toBeUndefined();
    const projectB = view.projects.find((project) => project.root === secondRoot);
    expect(projectB?.runs.map((chat) => chat.draft)).toEqual(["乙项目的草稿"]);
    expect(turns).toEqual(["本地会话一", "本地会话二", "工作树会话", "另一个项目的会话"]);
  } finally {
    await controller.close();
    if (dirname(fixture) === base && basename(fixture).startsWith("ekiden-draft-isolation-"))
      rmSync(fixture, { recursive: true, force: true });
  }
}, 60_000);

it("clears the draft only after a follow-up is accepted and preserves chat settings", async () => {
  const base = realpathSync(tmpdir());
  const fixture = mkdtempSync(join(base, "ekiden-draft-send-"));
  const state = join(fixture, "state");
  const turns: string[] = [];
  const adapters = registered({
    codex: fakeWorker(turns),
    opencode: fakeWorker(turns),
    zcode: fakeWorker(turns),
  });
  const controller = new DesktopController(new Store(state), adapters);
  try {
    const cwd = await createGitProject(fixture, "project", AbortSignal.timeout(15_000));
    const root = workspaceKey(cwd);
    await controller.select(cwd);
    const first = await controller.start({ task: "原始需求", primary: "codex" });
    await vi.waitFor(() => expect(controller.detail(first).status).toBe("succeeded"));
    controller.changeChat({ root, chat: first, change: { title: "标题" } });
    controller.changeChat({ root, chat: first, change: { pinned: true } });
    controller.changeChat({ root, chat: first, change: { draft: "待发送的继续" } });
    controller.changeChat({ root, chat: first, change: { archived: true } });
    await expect(
      controller.start({ task: "继续", primary: "codex", followUp: first }),
    ).rejects.toThrow(/恢复/);
    const blocked = controller.view().runs[0]!;
    expect(blocked).toMatchObject({ archived: true, pinned: true, draft: "待发送的继续" });
    expect(turns).toEqual(["原始需求"]);

    controller.changeChat({ root, chat: first, change: { archived: false } });
    const next = await controller.start({
      task: "继续",
      primary: "codex",
      followUp: first,
    });
    await vi.waitFor(() => expect(controller.detail(next).status).toBe("succeeded"));
    const head = controller.view().runs[0]!;
    expect(head).toMatchObject({
      conversationId: first,
      conversationTitle: "标题",
      pinned: true,
      archived: false,
    });
    expect(head.draft).toBeUndefined();
    expect(controller.detail(next).conversation.map((turn) => turn.request)).toEqual([
      "原始需求",
      "继续",
    ]);
    // A follow-up is wrapped with prior conversation history, so assert the
    // round count and the current user message instead of the raw prompt.
    expect(turns).toHaveLength(2);
    expect(turns[0]).toBe("原始需求");
    expect(turns[1]).toContain("继续");
  } finally {
    await controller.close();
    if (dirname(fixture) === base && basename(fixture).startsWith("ekiden-draft-send-"))
      rmSync(fixture, { recursive: true, force: true });
  }
}, 40_000);

it("restores multiple new-chat drafts after restart and isolates them by project and worktree", async () => {
  const base = realpathSync(tmpdir());
  const fixture = mkdtempSync(join(base, "ekiden-new-draft-restore-"));
  const state = join(fixture, "state");
  const turns: string[] = [];
  const adapters = registered({
    codex: fakeWorker(turns),
    opencode: fakeWorker(turns),
    zcode: fakeWorker(turns),
  });
  let controller = new DesktopController(new Store(state), adapters);
  try {
    const first = await createGitProject(fixture, "project-a", AbortSignal.timeout(15_000));
    const second = await createGitProject(fixture, "project-b", AbortSignal.timeout(15_000));
    const firstRoot = workspaceKey(first);
    const secondRoot = workspaceKey(second);
    await controller.select(first);
    const tree = await controller.start({
      task: "工作树会话",
      primary: "codex",
      placement: "worktree",
    });
    await vi.waitFor(() => expect(controller.detail(tree).status).toBe("succeeded"));
    controller.changeChat({ root: firstRoot, chat: tree, change: { draft: "工作树草稿" } });
    controller.changeChat({ root: firstRoot, chat: "draft:one", change: { draft: "第一份草稿" } });
    controller.changeChat({
      root: firstRoot,
      chat: "draft:one",
      change: { draft: "第一份草稿（更新）" },
    });
    controller.changeChat({
      root: firstRoot,
      chat: "draft:two",
      change: { draft: "第二份草稿\n续行" },
    });
    controller.changeChat({ root: firstRoot, chat: "draft:blank", change: { draft: " \n\t " } });
    await controller.select(second);
    controller.changeChat({
      root: secondRoot,
      chat: "draft:one",
      change: { draft: "另一个项目的草稿" },
    });

    const view = controller.view();
    expect(view.projects.find((project) => project.root === firstRoot)?.drafts).toEqual([
      { id: "draft:one", draft: "第一份草稿（更新）" },
      { id: "draft:two", draft: "第二份草稿\n续行" },
    ]);
    expect(view.projects.find((project) => project.root === secondRoot)?.drafts).toEqual([
      { id: "draft:one", draft: "另一个项目的草稿" },
    ]);
    const firstProject = view.projects.find((project) => project.root === firstRoot);
    expect(firstProject?.runs.map((run) => run.conversationId)).not.toContain("draft:one");
    expect(firstProject?.runs.find((run) => run.conversationId === tree)?.draft).toBe("工作树草稿");
    expect(turns).toEqual(["工作树会话"]);

    await controller.close();
    const legacy = new DatabaseSync(join(state, "runs.sqlite"));
    const blanks = legacy.prepare("SELECT id FROM desktop_drafts WHERE id = ?").all("draft:blank");
    legacy.close();
    expect(blanks).toHaveLength(0);

    controller = new DesktopController(new Store(state), adapters);
    await controller.select(first);
    const restored = controller.view();
    expect(restored.projects.find((project) => project.root === firstRoot)?.drafts).toEqual([
      { id: "draft:one", draft: "第一份草稿（更新）" },
      { id: "draft:two", draft: "第二份草稿\n续行" },
    ]);
    expect(restored.projects.find((project) => project.root === firstRoot)?.runs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ conversationId: tree, draft: "工作树草稿" }),
      ]),
    );
    await controller.select(second);
    expect(
      controller.view().projects.find((project) => project.root === secondRoot)?.drafts,
    ).toEqual([{ id: "draft:one", draft: "另一个项目的草稿" }]);
    expect(turns).toEqual(["工作树会话"]);
  } finally {
    await controller.close();
    if (dirname(fixture) === base && basename(fixture).startsWith("ekiden-new-draft-restore-"))
      rmSync(fixture, { recursive: true, force: true });
  }
}, 60_000);

it("sends a new-chat draft once, keeps it when sending fails and clears it after success", async () => {
  const base = realpathSync(tmpdir());
  const fixture = mkdtempSync(join(base, "ekiden-new-draft-send-"));
  const state = join(fixture, "state");
  const turns: string[] = [];
  const adapters = registered({
    codex: fakeWorker(turns),
    opencode: fakeWorker(turns),
    zcode: fakeWorker(turns),
  });
  let controller = new DesktopController(new Store(state), adapters);
  try {
    const cwd = await createGitProject(fixture, "project", AbortSignal.timeout(15_000));
    const root = workspaceKey(cwd);
    await controller.select(cwd);
    const existing = await controller.start({
      task: "原始需求",
      primary: "codex",
    });
    await vi.waitFor(() => expect(controller.detail(existing).status).toBe("succeeded"));
    controller.changeChat({ root, chat: existing, change: { title: "旧会话" } });
    controller.changeChat({ root, chat: existing, change: { pinned: true } });
    controller.changeChat({ root, chat: existing, change: { draft: "旧会话的草稿" } });
    controller.changeChat({ root, chat: "draft:sending", change: { draft: "新会话正文" } });

    await expect(
      controller.start({
        task: "新会话正文",
        primary: "antigravity",
        newDraft: "draft:sending",
      }),
    ).rejects.toThrow(/未安装|按需下载/);
    expect(controller.view().projects.find((project) => project.current)?.drafts).toEqual([
      { id: "draft:sending", draft: "新会话正文" },
    ]);
    expect(turns).toEqual(["原始需求"]);

    const sent = await controller.start({
      task: "新会话正文",
      primary: "codex",
      newDraft: "draft:sending",
      placement: "local",
    });
    await vi.waitFor(() => expect(controller.detail(sent).status).toBe("succeeded"));
    let view = controller.view();
    expect(view.projects.find((project) => project.current)?.drafts).toEqual([]);
    expect(view.runs.filter((run) => run.conversationId === sent)).toHaveLength(1);
    expect(view.runs.find((run) => run.conversationId === existing)).toMatchObject({
      conversationId: existing,
      conversationTitle: "旧会话",
      pinned: true,
      archived: false,
      draft: "旧会话的草稿",
    });
    expect(controller.detail(sent)).toMatchObject({
      request: "新会话正文",
      conversationId: sent,
    });
    expect(controller.detail(sent).conversation.map((turn) => turn.request)).toEqual([
      "新会话正文",
    ]);
    expect(controller.detail(existing).conversation.map((turn) => turn.request)).toEqual([
      "原始需求",
    ]);
    expect(turns).toEqual(["原始需求", "新会话正文"]);

    await controller.close();
    controller = new DesktopController(new Store(state), adapters);
    await controller.select(cwd);
    view = controller.view();
    expect(view.projects.find((project) => project.current)?.drafts).toEqual([]);
    expect(view.runs.find((run) => run.conversationId === existing)?.draft).toBe("旧会话的草稿");
    expect(view.runs.filter((run) => run.conversationId === sent)).toHaveLength(1);
    expect(controller.detail(sent).conversation).toHaveLength(1);
    expect(turns).toEqual(["原始需求", "新会话正文"]);
  } finally {
    await controller.close();
    if (dirname(fixture) === base && basename(fixture).startsWith("ekiden-new-draft-send-"))
      rmSync(fixture, { recursive: true, force: true });
  }
}, 60_000);

it("keeps a follow-up draft saved during send, clears an unchanged one, and keeps the latest on failure", async () => {
  const base = realpathSync(tmpdir());
  const fixture = mkdtempSync(join(base, "ekiden-draft-race-"));
  const state = join(fixture, "state");
  const turns: string[] = [];
  const adapters = registered({
    codex: fakeWorker(turns),
    opencode: fakeWorker(turns),
    zcode: fakeWorker(turns),
  });
  let controller = new DesktopController(new Store(state), adapters);
  const other = new DesktopController(new Store(state), adapters);
  try {
    const cwd = await createGitProject(fixture, "project", AbortSignal.timeout(15_000));
    const root = workspaceKey(cwd);
    await controller.select(cwd);
    await other.select(cwd);
    const first = await controller.start({
      task: "原始需求",
      primary: "codex",
    });
    await vi.waitFor(() => expect(controller.detail(first).status).toBe("succeeded"));
    controller.changeChat({ root, chat: first, change: { draft: "待发送" } });
    const pending = controller.start({
      task: "待发送",
      draft: "待发送",
      followUp: first,
      primary: "codex",
      placement: "worktree",
    });
    other.changeChat({ root, chat: first, change: { draft: "发送期间的新草稿" } });
    const next = await pending;
    await vi.waitFor(() => expect(controller.detail(next).status).toBe("succeeded"));
    expect(controller.view().runs.find((run) => run.conversationId === first)?.draft).toBe(
      "发送期间的新草稿",
    );

    await controller.close();
    controller = new DesktopController(new Store(state), adapters);
    await controller.select(cwd);
    expect(controller.view().runs.find((run) => run.conversationId === first)?.draft).toBe(
      "发送期间的新草稿",
    );

    controller.changeChat({ root, chat: first, change: { draft: "无后续编辑" } });
    const cleared = await controller.start({
      task: "无后续编辑",
      draft: "无后续编辑",
      followUp: next,
      primary: "codex",
    });
    await vi.waitFor(() => expect(controller.detail(cleared).status).toBe("succeeded"));
    expect(
      controller.view().runs.find((run) => run.conversationId === first)?.draft,
    ).toBeUndefined();

    controller.changeChat({ root, chat: first, change: { draft: "失败前最新草稿" } });
    controller.changeChat({ root, chat: first, change: { archived: true } });
    await expect(
      controller.start({
        task: "失败",
        draft: "失败前最新草稿",
        followUp: cleared,
        primary: "codex",
      }),
    ).rejects.toThrow(/恢复/);
    expect(controller.view().runs.find((run) => run.conversationId === first)?.draft).toBe(
      "失败前最新草稿",
    );
  } finally {
    await controller.close();
    await other.close();
    if (dirname(fixture) === base && basename(fixture).startsWith("ekiden-draft-race-"))
      rmSync(fixture, { recursive: true, force: true });
  }
}, 60_000);

it("moves a new-chat draft edited during send onto the real conversation without duplicates", async () => {
  const base = realpathSync(tmpdir());
  const fixture = mkdtempSync(join(base, "ekiden-new-draft-race-"));
  const state = join(fixture, "state");
  const turns: string[] = [];
  const adapters = registered({
    codex: fakeWorker(turns),
    opencode: fakeWorker(turns),
    zcode: fakeWorker(turns),
  });
  let controller = new DesktopController(new Store(state), adapters);
  const other = new DesktopController(new Store(state), adapters);
  try {
    const firstProject = await createGitProject(fixture, "project-a", AbortSignal.timeout(15_000));
    const secondProject = await createGitProject(fixture, "project-b", AbortSignal.timeout(15_000));
    const rootA = workspaceKey(firstProject);
    const rootB = workspaceKey(secondProject);
    await controller.select(firstProject);
    await other.select(secondProject);
    other.changeChat({ root: rootB, chat: "draft:shared", change: { draft: "乙项目草稿" } });
    await other.select(firstProject);
    controller.changeChat({ root: rootA, chat: "draft:shared", change: { draft: "首发正文" } });
    controller.changeChat({ root: rootA, chat: "draft:other", change: { draft: "保留的草稿" } });
    const pending = controller.start({
      task: "首发正文",
      draft: "首发正文",
      newDraft: "draft:shared",
      primary: "codex",
      placement: "worktree",
    });
    other.changeChat({
      root: rootA,
      chat: "draft:shared",
      change: { draft: "发送期间的新正文" },
    });
    const sent = await pending;
    await vi.waitFor(() => expect(controller.detail(sent).status).toBe("succeeded"));
    let view = controller.view();
    expect(view.projects.find((project) => project.root === rootA)?.drafts).toEqual([
      { id: "draft:other", draft: "保留的草稿" },
    ]);
    expect(view.projects.find((project) => project.root === rootB)?.drafts).toEqual([
      { id: "draft:shared", draft: "乙项目草稿" },
    ]);
    expect(view.runs.find((run) => run.conversationId === sent)?.draft).toBe("发送期间的新正文");
    expect(view.runs.filter((run) => run.conversationId === sent)).toHaveLength(1);

    await controller.close();
    controller = new DesktopController(new Store(state), adapters);
    await controller.select(firstProject);
    view = controller.view();
    expect(view.projects.find((project) => project.root === rootA)?.drafts).toEqual([
      { id: "draft:other", draft: "保留的草稿" },
    ]);
    expect(view.runs.find((run) => run.conversationId === sent)?.draft).toBe("发送期间的新正文");
    controller.changeChat({ root: rootA, chat: sent, change: { draft: "编辑后的新正文" } });
    expect(controller.view().runs.find((run) => run.conversationId === sent)?.draft).toBe(
      "编辑后的新正文",
    );
    expect(controller.view().projects.find((project) => project.root === rootB)?.drafts).toEqual([
      { id: "draft:shared", draft: "乙项目草稿" },
    ]);
    expect(turns).toEqual(["首发正文"]);
  } finally {
    await controller.close();
    await other.close();
    if (dirname(fixture) === base && basename(fixture).startsWith("ekiden-new-draft-race-"))
      rmSync(fixture, { recursive: true, force: true });
  }
}, 60_000);

it("clears drafts conditionally across two SQLite connections and isolates project, chat and worktree", () => {
  const base = realpathSync(tmpdir());
  const fixture = mkdtempSync(join(base, "ekiden-draft-connections-"));
  const state = join(fixture, "state");
  const first = new Store(state);
  const second = new Store(state);
  try {
    const rootA = join(fixture, "project-a");
    const rootB = join(fixture, "project-b");
    const treeRoot = join(fixture, "worktree");
    first.rememberProject(rootA, rootA);
    first.rememberProject(rootB, rootB);
    const options = optionsSchema.parse({ mode: "agent", config: {} });
    const workspace = (root: string) => ({
      root,
      fingerprint: "fingerprint",
      head: "head",
      changes: [] as string[],
    });
    const create = (root: string, request: string, worktree?: ChatWorktree) => {
      const base = workspace(root);
      const run = first.create(root, worktree ? { ...base, worktree } : base, request, options);
      first.release(run);
      return run;
    };
    const chatOne = create(rootA, "会话一");
    const chatTwo = create(rootA, "会话二");
    const chatTree = create(treeRoot, "工作树会话", {
      project: rootA,
      root: treeRoot,
      branch: "codex/test",
      base: "head",
    });
    const chatOther = create(rootB, "乙项目会话");
    const chatBlank = create(rootA, "空白会话");
    const chatWithDraft = create(rootA, "已有草稿会话");

    first.changeChat(rootA, chatOne.id, { draft: "会话一提交中" });
    first.changeChat(rootA, chatTwo.id, { draft: "会话二草稿" });
    first.changeChat(rootA, chatTree.id, { draft: "工作树草稿" });
    first.changeChat(rootB, chatOther.id, { draft: "乙项目草稿" });
    first.changeChat(rootA, "draft:shared", { draft: "甲项目新草稿" });
    second.changeChat(rootB, "draft:shared", { draft: "乙项目新草稿" });

    // Another connection saves a newer draft before the old send tries to clear.
    second.changeChat(rootA, chatOne.id, { draft: "会话一更新" });
    expect(first.clearChatDraft(rootA, chatOne.id, "会话一提交中")).toBe(false);
    expect(second.chatSettings(chatOne.id)?.draft).toBe("会话一更新");
    // The same chat id from another project context must not be touched.
    expect(second.clearChatDraft(rootB, chatOne.id, "会话一更新")).toBe(false);
    expect(first.chatSettings(chatOne.id)?.draft).toBe("会话一更新");
    expect(first.clearChatDraft(rootA, chatOne.id, "会话一更新")).toBe(true);
    expect(second.chatSettings(chatOne.id)?.draft).toBeNull();

    expect(first.clearChatDraft(rootA, chatTwo.id, "会话二草稿")).toBe(true);
    first.changeChat(rootA, chatTwo.id, { draft: "迟到的同内容写入" });
    second.changeChat(rootA, chatTwo.id, { draft: "迟到的同内容写入" });
    expect(first.clearChatDraft(rootA, chatTwo.id, "迟到的同内容写入")).toBe(true);
    expect(second.chatSettings(chatTwo.id)?.draft).toBeNull();
    expect(first.clearChatDraft(rootA, chatTree.id, "工作树草稿")).toBe(true);
    expect(second.chatSettings(chatTwo.id)?.draft).toBeNull();
    expect(second.chatSettings(chatTree.id)?.draft).toBeNull();
    expect(second.chatSettings(chatOther.id)?.draft).toBe("乙项目草稿");
    expect(second.newChatDrafts(rootA)).toEqual([{ id: "draft:shared", draft: "甲项目新草稿" }]);
    expect(second.newChatDrafts(rootB)).toEqual([{ id: "draft:shared", draft: "乙项目新草稿" }]);

    // A draft edited during the first send moves to the real conversation.
    first.saveNewChatDraft(rootA, "draft:race", "首发正文");
    second.changeChat(rootA, "draft:race", { draft: "发送期间的新正文" });
    first.settleNewChatDraft(rootA, "draft:race", chatTwo.id, "首发正文");
    expect(second.chatSettings(chatTwo.id)?.draft).toBe("发送期间的新正文");
    expect(second.newChatDrafts(rootA).find((draft) => draft.id === "draft:race")).toBeUndefined();
    expect(second.newChatDrafts(rootB)).toEqual([{ id: "draft:shared", draft: "乙项目新草稿" }]);

    // Existing draft content on the real conversation is never overwritten by
    // a first-send migration from another connection's draft row.
    first.changeChat(rootA, chatWithDraft.id, { draft: "真实会话已有草稿" });
    first.saveNewChatDraft(rootA, "draft:collide", "发送期间的新正文");
    first.settleNewChatDraft(rootA, "draft:collide", chatWithDraft.id, "首发正文");
    expect(second.chatSettings(chatWithDraft.id)?.draft).toBe("真实会话已有草稿");
    expect(second.newChatDraft(rootA, "draft:collide")).toBe("发送期间的新正文");
    second.removeNewChatDraft(rootA, "draft:collide");

    // A late debounce write of the submitted text is still cleared on success.
    first.saveNewChatDraft(rootA, "draft:late", "迟到的草稿");
    second.changeChat(rootA, "draft:late", { draft: "迟到的草稿" });
    first.settleNewChatDraft(rootA, "draft:late", chatBlank.id, "迟到的草稿");
    expect(second.newChatDrafts(rootA).find((draft) => draft.id === "draft:late")).toBeUndefined();
    expect(second.chatSettings(chatBlank.id)).toBeUndefined();

    // An unchanged first-send draft clears without creating an empty chat row.
    first.saveNewChatDraft(rootA, "draft:sent", "已发送");
    first.settleNewChatDraft(rootA, "draft:sent", chatBlank.id, "已发送");
    expect(second.newChatDrafts(rootA).find((draft) => draft.id === "draft:sent")).toBeUndefined();
    expect(second.chatSettings(chatBlank.id)).toBeUndefined();

    // A first-send source recreated in another window after migration must survive.
    second.saveNewChatDraft(rootA, "draft:sent", "另一个窗口");
    first.changeChat(rootA, chatBlank.id, {
      draft: "发送中编辑",
      afterSend: { origin: "draft:sent", expected: "发送中编辑" },
    });
    expect(second.newChatDraft(rootA, "draft:sent")).toBe("另一个窗口");
    expect(second.chatSettings(chatBlank.id)).toBeUndefined();
    second.removeNewChatDraft(rootA, "draft:sent");

    // Blank drafts leave no new-chat row or empty chat metadata.
    first.changeChat(rootA, "draft:blank", { draft: " \n\t " });
    expect(second.newChatDrafts(rootA).find((draft) => draft.id === "draft:blank")).toBeUndefined();
    first.changeChat(rootA, chatBlank.id, { draft: " \n\t " });
    expect(second.chatSettings(chatBlank.id)).toBeUndefined();
    expect(second.newChatDrafts(rootA)).toEqual([{ id: "draft:shared", draft: "甲项目新草稿" }]);
  } finally {
    first.close();
    second.close();
    if (dirname(fixture) === base && basename(fixture).startsWith("ekiden-draft-connections-"))
      rmSync(fixture, { recursive: true, force: true });
  }
});

it("waits for in-flight draft writes before send can clear the submitted draft", async () => {
  const base = realpathSync(tmpdir());
  const fixture = mkdtempSync(join(base, "ekiden-draft-queue-"));
  const state = join(fixture, "state");
  const store = new Store(state);
  try {
    const root = join(fixture, "project");
    store.rememberProject(root, root);
    const options = optionsSchema.parse({ mode: "agent", config: {} });
    const chat = store.create(
      root,
      { root, fingerprint: "fingerprint", head: "head", changes: [] },
      "会话",
      options,
    );
    store.release(chat);
    const target = { root, id: chat.id };
    const queue = new DraftWriteQueue();
    const gate = Promise.withResolvers<void>();
    let saves = 0;
    const save = async () => {
      saves++;
      await gate.promise;
      store.changeChat(root, chat.id, { draft: "待发送" });
    };
    const needed = () => (store.chatSettings(chat.id)?.draft ?? "") !== "待发送";
    const first = queue.write(target, needed, save);
    const second = queue.write(target, needed, save);
    let secondDone = false;
    void second.then(() => {
      secondDone = true;
    });
    await Promise.resolve();
    expect(saves).toBe(1);
    expect(secondDone).toBe(false);
    expect(store.chatSettings(chat.id)).toBeUndefined();
    gate.resolve();
    await Promise.all([first, second]);
    expect(saves).toBe(1);
    expect(store.chatSettings(chat.id)?.draft).toBe("待发送");

    // Clear only runs after the awaited flush, so no old write remains pending.
    expect(store.clearChatDraft(root, chat.id, "待发送")).toBe(true);
    expect(store.chatSettings(chat.id)?.draft).toBeNull();
    await queue.wait(root, chat.id);
    expect(store.chatSettings(chat.id)?.draft).toBeNull();
  } finally {
    store.close();
    if (dirname(fixture) === base && basename(fixture).startsWith("ekiden-draft-queue-"))
      rmSync(fixture, { recursive: true, force: true });
  }
});

it("keeps edits typed during a send after clear and delayed debounce writes finish", async () => {
  const base = realpathSync(tmpdir());
  const fixture = mkdtempSync(join(base, "ekiden-draft-edit-send-"));
  const state = join(fixture, "state");
  const store = new Store(state);
  try {
    const root = join(fixture, "project");
    store.rememberProject(root, root);
    const options = optionsSchema.parse({ mode: "agent", config: {} });
    const chat = store.create(
      root,
      { root, fingerprint: "fingerprint", head: "head", changes: [] },
      "会话",
      options,
    );
    store.release(chat);
    store.changeChat(root, chat.id, { draft: "已发送" });
    const queue = new DraftWriteQueue();
    const gate = Promise.withResolvers<void>();
    const late = queue.write(
      { root, id: chat.id },
      () => true,
      async () => {
        await gate.promise;
        store.changeChat(root, chat.id, { draft: "发送期间输入" });
      },
    );
    // Backend clears the submitted draft before the in-flight write completes.
    expect(store.clearChatDraft(root, chat.id, "已发送")).toBe(true);
    expect(store.chatSettings(chat.id)?.draft).toBeNull();
    let settled = false;
    const settle = settleSubmittedDraft({
      projectRoot: root,
      origin: chat.id,
      key: chat.id,
      persisted: () => "发送期间输入",
      submitted: "已发送",
      local: "发送期间输入",
      wait: (project, id) => queue.wait(project, id),
      save: async (project, id, draft, afterSend) =>
        store.changeChat(project, id, { draft, afterSend }),
    }).then((result) => {
      settled = true;
      return result;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    gate.resolve();
    await Promise.all([late, settle]);
    expect(settled).toBe(true);
    expect(store.chatSettings(chat.id)?.draft).toBe("发送期间输入");
  } finally {
    store.close();
    if (dirname(fixture) === base && basename(fixture).startsWith("ekiden-draft-edit-send-"))
      rmSync(fixture, { recursive: true, force: true });
  }
});

it("migrates an edit typed during first send after delayed old-draft writes", async () => {
  const base = realpathSync(tmpdir());
  const fixture = mkdtempSync(join(base, "ekiden-draft-new-edit-send-"));
  const state = join(fixture, "state");
  const store = new Store(state);
  try {
    const root = join(fixture, "project");
    store.rememberProject(root, root);
    const options = optionsSchema.parse({ mode: "agent", config: {} });
    const destination = store.create(
      root,
      { root, fingerprint: "fingerprint", head: "head", changes: [] },
      "新会话正文",
      options,
    );
    store.release(destination);
    store.saveNewChatDraft(root, "draft:new", "首发");
    const queue = new DraftWriteQueue();
    const gate = Promise.withResolvers<void>();
    const late = queue.write(
      { root, id: "draft:new" },
      () => true,
      async () => {
        await gate.promise;
        store.changeChat(root, "draft:new", { draft: "发送期间输入" });
      },
    );
    // Backend settles first; the delayed write recreates the old draft id.
    store.settleNewChatDraft(root, "draft:new", destination.id, "首发");
    expect(store.newChatDrafts(root)).toEqual([]);
    let settled = false;
    let result: { edited: boolean } | undefined;
    const settle = settleSubmittedDraft({
      projectRoot: root,
      origin: "draft:new",
      key: destination.id,
      persisted: () => "发送期间输入",
      submitted: "首发",
      local: "发送期间输入",
      wait: (project, id) => queue.wait(project, id),
      save: async (project, id, draft, afterSend) =>
        store.changeChat(project, id, { draft, afterSend }),
    }).then((value) => {
      settled = true;
      result = value;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    gate.resolve();
    await Promise.all([late, settle]);
    expect(settled).toBe(true);
    expect(result).toEqual({ edited: true });
    expect(store.newChatDrafts(root)).toEqual([]);
    expect(store.chatSettings(destination.id)?.draft).toBe("发送期间输入");
  } finally {
    store.close();
    if (dirname(fixture) === base && basename(fixture).startsWith("ekiden-draft-new-edit-send-"))
      rmSync(fixture, { recursive: true, force: true });
  }
});

it.each([false, true])(
  "keeps a later save from another window during renderer settlement (new %s)",
  async (fresh) => {
    const base = realpathSync(tmpdir());
    const fixture = mkdtempSync(join(base, "ekiden-draft-settle-"));
    const writer = new Store(fixture);
    const other = new Store(fixture);
    try {
      const root = join(fixture, "project");
      writer.rememberProject(root, root);
      const run = writer.create(
        root,
        { root, head: "head", fingerprint: "fp", changes: [] },
        "chat",
        optionsSchema.parse({ mode: "agent", config: {} }),
      );
      writer.release(run);
      const origin = fresh ? "draft:send" : run.id;
      writer.changeChat(root, origin, { draft: "B" });
      if (fresh) writer.settleNewChatDraft(root, origin, run.id, "A");
      else writer.clearChatDraft(root, run.id, "A");
      const finish = () =>
        settleSubmittedDraft({
          projectRoot: root,
          origin,
          key: run.id,
          submitted: "A",
          local: "B",
          persisted: () => "B",
          wait: async () => {},
          save: async (project, id, draft, afterSend) =>
            writer.changeChat(project, id, { draft, afterSend }),
        });
      other.changeChat(root, run.id, { draft: "D" });
      if (fresh) other.saveNewChatDraft(root, origin, "E");
      await finish();
      expect(other.chatSettings(run.id)?.draft).toBe("D");
      if (fresh) expect(other.newChatDraft(root, origin)).toBe("E");
    } finally {
      writer.close();
      other.close();
      if (dirname(fixture) === base && basename(fixture).startsWith("ekiden-draft-settle-"))
        rmSync(fixture, { recursive: true, force: true });
    }
  },
);

it.each([false, true])(
  "migrates saved chats with a foreign key and a pre-existing draft column of %s",
  (draft) => {
    const base = realpathSync(tmpdir());
    const fixture = mkdtempSync(join(base, "ekiden-draft-migrate-"));
    const state = join(fixture, "state");
    mkdirSync(state, { recursive: true });
    const legacy = new DatabaseSync(join(state, "runs.sqlite"));
    legacy.exec(
      [
        "CREATE TABLE runs (id TEXT PRIMARY KEY, root TEXT NOT NULL, owner INTEGER, data TEXT NOT NULL)",
        "CREATE TABLE desktop_chats (id TEXT PRIMARY KEY REFERENCES runs(id), title TEXT, pinned INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0)",
      ].join(";\n"),
    );
    legacy.exec(`
    INSERT INTO runs(id, root, data) VALUES ('old', 'root', '{}');
    INSERT INTO desktop_chats(id,title,pinned,archived) VALUES('old','Old title',1,1);
  `);
    if (draft)
      legacy.exec(
        "ALTER TABLE desktop_chats ADD COLUMN draft TEXT; UPDATE desktop_chats SET draft='keep this draft'",
      );
    legacy.close();
    const store = new Store(state);
    const saved = store.chatSettings("old");
    store.close();
    const check = new DatabaseSync(join(state, "runs.sqlite"));
    const columns = check.prepare("PRAGMA table_info(desktop_chats)").all();
    const broken = check.prepare("PRAGMA foreign_key_check").all();
    check.close();
    try {
      expect(saved).toMatchObject({
        title: "Old title",
        pinned: 1,
        archived: 1,
        draft: draft ? "keep this draft" : null,
        forkAt: null,
      });
      expect(broken).toEqual([]);
      expect(columns.map((column) => column.name)).toEqual(
        expect.arrayContaining(["draft", "fork_at"]),
      );
    } finally {
      if (dirname(fixture) === base && basename(fixture).startsWith("ekiden-draft-migrate-"))
        rmSync(fixture, { recursive: true, force: true });
    }
  },
);
