import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { expect, it, vi } from "vitest";

import { registered, type Unregistered } from "./helpers/agents.js";
import { desktopChatProbe } from "./helpers/desktop-chat.js";
import { DesktopController } from "../src/desktop/controller.js";
import {
  UNAVAILABLE_BRANCH,
  branchLabel,
  chatPanelLayout,
  isNewChatDraftKey,
  isGoalDraft,
  newDraftId,
  sessionBranch,
} from "../src/desktop/new-chat-layout.js";
import { createGitProject } from "../src/desktop/project.js";
import { projectReminders } from "../src/desktop/task-actions.js";
import type { ChatHead } from "../src/run-history.js";
import { Store } from "../src/store.js";
import { workspaceKey } from "../src/workspace.js";

it("keeps the centered starter only for an unsent draft in an open project", () => {
  expect(chatPanelLayout({ workspace: false, selected: "draft:one", detail: false })).toBe(
    "welcome",
  );
  expect(chatPanelLayout({ workspace: false, selected: "chat-id", detail: false })).toBe("welcome");
  expect(chatPanelLayout({ workspace: true, selected: "draft:one", detail: false })).toBe("start");
  expect(chatPanelLayout({ workspace: true, selected: "draft:one", detail: true })).toBe("thread");
  expect(chatPanelLayout({ workspace: true, selected: "chat-id", detail: false })).toBe("loading");
  expect(chatPanelLayout({ workspace: true, selected: "chat-id", detail: true })).toBe("thread");
  expect(isNewChatDraftKey("draft:one")).toBe(true);
  expect(isNewChatDraftKey("chat-id")).toBe(false);
});

it("shows the real branch and reports unavailable branches without inventing a name", () => {
  expect(branchLabel("feature/长分支名称")).toEqual({
    text: "feature/长分支名称",
    available: true,
  });
  expect(branchLabel(" detached HEAD ")).toEqual({ text: "detached HEAD", available: true });
  expect(branchLabel(undefined)).toEqual({ text: UNAVAILABLE_BRANCH, available: false });
  expect(branchLabel(null)).toEqual({ text: UNAVAILABLE_BRANCH, available: false });
  expect(branchLabel("")).toEqual({ text: UNAVAILABLE_BRANCH, available: false });
  expect(branchLabel(" \t ")).toEqual({ text: UNAVAILABLE_BRANCH, available: false });
  expect(sessionBranch("main", undefined)).toEqual({ text: "main", available: true });
  expect(sessionBranch("main", { branch: "codex/worktree-1" })).toEqual({
    text: "codex/worktree-1",
    available: true,
  });
  expect(sessionBranch("main", { branch: "" })).toEqual({
    text: UNAVAILABLE_BRANCH,
    available: false,
  });
  expect(sessionBranch("feature/新会话", undefined)).toEqual({
    text: "feature/新会话",
    available: true,
  });
});

it("keeps the starter hidden on welcome and within split pane bounds", () => {
  const html = readFileSync(new URL("../desktop/index.html", import.meta.url), "utf8");
  const css = readFileSync(new URL("../desktop/styles.css", import.meta.url), "utf8");
  expect(html).toMatch(/id="chat-panel"[^>]*data-layout="welcome"/);
  expect(html).toMatch(/id="start-header"[^>]*hidden/);
  expect(html).toMatch(/id="start-title">自主巡航<\/h2>/);
  expect(html).toMatch(/id="workspace-branch"/);
  expect(css).toContain('#chat-panel[data-layout="start"]');
  expect(css).toContain('#chat-panel[data-layout="start"] #chat-scroll');
  expect(css).toContain('#chat-panel[data-layout="start"] #jump-end');
  expect(css).toContain('#chat-panel[data-layout="start"] .compose-dock');
  expect(css).toMatch(/#chat-panel\[data-layout="start"\] \.compose-dock\s*\{[^}]*margin:\s*auto;/);
  expect(css).not.toMatch(/#chat-panel\[data-layout="start"\]\s*\{[^}]*vh/);
  expect(css).toContain('#editor-area.split #chat-panel[data-layout="start"]');
  expect(css).toMatch(/\.context-line button[\s\S]*?text-overflow:\s*ellipsis/);
});

it("restores a non-empty new-chat draft as the centered starter without starting a turn", async () => {
  const base = realpathSync(tmpdir());
  const fixture = mkdtempSync(join(base, "ekiden-starter-draft-"));
  const state = join(fixture, "state");
  const turns: string[] = [];
  const worker: Unregistered = {
    probe: async () => {
      throw new Error("Unexpected probe");
    },
    run: async () => {
      turns.push("run");
      throw new Error("Unexpected turn");
    },
  };
  const adapters = registered({ codex: worker, opencode: worker, zcode: worker });
  let controller = new DesktopController(new Store(state), adapters);
  try {
    const cwd = await createGitProject(fixture, "project", AbortSignal.timeout(15_000));
    const root = workspaceKey(cwd);
    await controller.select(cwd);
    const draft = "第一行\n第二行 with spaces\n中文输入";
    const goalId = newDraftId(true);
    expect(isGoalDraft(newDraftId())).toBe(false);
    expect(isGoalDraft("draft:restored")).toBe(false);
    controller.changeChat({ root, chat: goalId, change: { draft: "Preserve every constraint" } });
    controller.changeChat({ root, chat: "draft:restored", change: { draft } });
    const view = controller.view();
    const restored = view.projects.find((item) => item.current)?.drafts.at(-1);
    expect(restored).toEqual({ id: "draft:restored", draft });
    expect(
      chatPanelLayout({ workspace: !!view.workspace, selected: restored!.id, detail: false }),
    ).toBe("start");
    expect(view.workspace?.branch).toBe("main");
    expect(sessionBranch(view.workspace?.branch, undefined)).toEqual({
      text: "main",
      available: true,
    });
    await controller.close();

    controller = new DesktopController(new Store(state), adapters);
    await controller.select(cwd);
    const reopened = controller.view();
    const saved = reopened.projects.find((item) => item.current)?.drafts;
    expect(isGoalDraft(saved![0]!.id)).toBe(true);
    expect(isGoalDraft(saved![1]!.id)).toBe(false);
    expect(saved).toEqual([
      { id: goalId, draft: "Preserve every constraint" },
      { id: "draft:restored", draft },
    ]);
    expect(
      chatPanelLayout({
        workspace: !!reopened.workspace,
        selected: "draft:restored",
        detail: false,
      }),
    ).toBe("start");
    expect(turns).toEqual([]);
  } finally {
    await controller.close();
    if (dirname(fixture) === base && basename(fixture).startsWith("ekiden-starter-draft-"))
      rmSync(fixture, { recursive: true, force: true });
  }
}, 60_000);

it("keeps the draft and starter after a rejected first send, then exits once a real chat exists", async () => {
  const base = realpathSync(tmpdir());
  const fixture = mkdtempSync(join(base, "ekiden-starter-send-"));
  const state = join(fixture, "state");
  const turns: string[] = [];
  const worker: Unregistered = {
    probe: desktopChatProbe,
    run: async ({ prompt }) => {
      turns.push(prompt);
      return JSON.stringify({ kind: "answer", answer: "收到" });
    },
  };
  const adapters = registered({ codex: worker, opencode: worker, zcode: worker });
  const controller = new DesktopController(new Store(state), adapters);
  try {
    const cwd = await createGitProject(fixture, "project", AbortSignal.timeout(15_000));
    const root = workspaceKey(cwd);
    await controller.select(cwd);
    const draftId = "draft:first-send";
    const text = "第一行\n第二行";
    controller.changeChat({ root, chat: draftId, change: { draft: text } });
    let view = controller.view();
    const current = () => view.projects.find((item) => item.current);
    expect(current()?.drafts).toEqual([{ id: draftId, draft: text }]);
    expect(chatPanelLayout({ workspace: !!view.workspace, selected: draftId, detail: false })).toBe(
      "start",
    );

    await expect(
      controller.start({
        task: text,
        draft: text,
        newDraft: draftId,
        primary: "antigravity",
        placement: "local",
      }),
    ).rejects.toThrow(/未安装|按需下载/);
    view = controller.view();
    expect(view.runs).toEqual([]);
    expect(current()?.drafts).toEqual([{ id: draftId, draft: text }]);
    expect(chatPanelLayout({ workspace: !!view.workspace, selected: draftId, detail: false })).toBe(
      "start",
    );
    expect(turns).toEqual([]);

    const conversation = await controller.start({
      task: text,
      draft: text,
      newDraft: draftId,
      primary: "codex",
      placement: "local",
    });
    // A real conversation id leaves the starter immediately, even before history arrives.
    expect(
      chatPanelLayout({ workspace: !!view.workspace, selected: conversation, detail: false }),
    ).toBe("loading");
    await vi.waitFor(() => expect(controller.detail(conversation).status).toBe("succeeded"));
    view = controller.view();
    expect(current()?.drafts).toEqual([]);
    expect(view.runs.map((run) => run.conversationId)).toContain(conversation);
    expect(controller.detail(conversation).conversation[0]?.request).toBe(text);
    expect(
      chatPanelLayout({ workspace: !!view.workspace, selected: conversation, detail: true }),
    ).toBe("thread");
    expect(turns).toEqual([expect.stringContaining(text)]);
    expect(controller.detail(conversation).attempts.map((attempt) => attempt.phase)).toEqual([
      "plan",
    ]);
  } finally {
    await controller.close();
    if (dirname(fixture) === base && basename(fixture).startsWith("ekiden-starter-send-"))
      rmSync(fixture, { recursive: true, force: true });
  }
}, 60_000);

it("keeps real conversations out of the starter while history loads or a draft is non-empty", async () => {
  const base = realpathSync(tmpdir());
  const fixture = mkdtempSync(join(base, "ekiden-starter-existing-"));
  const state = join(fixture, "state");
  const turns: string[] = [];
  const worker: Unregistered = {
    probe: desktopChatProbe,
    run: async ({ prompt }) => {
      turns.push(prompt);
      return JSON.stringify({ kind: "answer", answer: "收到" });
    },
  };
  const adapters = registered({ codex: worker, opencode: worker, zcode: worker });
  const controller = new DesktopController(new Store(state), adapters);
  try {
    const cwd = await createGitProject(fixture, "project", AbortSignal.timeout(15_000));
    const root = workspaceKey(cwd);
    await controller.select(cwd);
    const existing = await controller.start({
      task: "已有会话",
      primary: "codex",
      placement: "local",
    });
    await vi.waitFor(() => expect(controller.detail(existing).status).toBe("succeeded"));
    controller.changeChat({ root, chat: existing, change: { draft: "已有会话草稿" } });
    let view = controller.view();
    expect(view.runs.find((run) => run.conversationId === existing)?.draft).toBe("已有会话草稿");
    expect(
      chatPanelLayout({ workspace: !!view.workspace, selected: existing, detail: false }),
    ).toBe("loading");
    expect(chatPanelLayout({ workspace: !!view.workspace, selected: existing, detail: true })).toBe(
      "thread",
    );
    expect(controller.detail(existing).conversation).toHaveLength(1);

    controller.changeChat({ root, chat: existing, change: { draft: "  \n " } });
    view = controller.view();
    expect(view.runs.find((run) => run.conversationId === existing)?.draft).toBeUndefined();
    expect(
      chatPanelLayout({ workspace: !!view.workspace, selected: existing, detail: false }),
    ).toBe("loading");

    const worktreeId = await controller.start({
      task: "工作树任务",
      primary: "codex",
      placement: "worktree",
    });
    await vi.waitFor(() => expect(controller.detail(worktreeId).status).toBe("succeeded"));
    view = controller.view();
    const worktree = view.runs.find((run) => run.conversationId === worktreeId)?.worktree;
    expect(worktree?.branch).toMatch(/^ekiden\/chat-/);
    expect(worktree?.branch).not.toBe(view.workspace?.branch);
    expect(sessionBranch(view.workspace?.branch, worktree)).toEqual({
      text: worktree?.branch,
      available: true,
    });
    expect(
      chatPanelLayout({ workspace: !!view.workspace, selected: worktreeId, detail: false }),
    ).toBe("loading");
    expect(
      chatPanelLayout({ workspace: !!view.workspace, selected: worktreeId, detail: true }),
    ).toBe("thread");
    expect(
      chatPanelLayout({ workspace: !!view.workspace, selected: "draft:new", detail: false }),
    ).toBe("start");
    expect(sessionBranch(view.workspace?.branch, undefined)).toEqual({
      text: view.workspace?.branch,
      available: true,
    });
  } finally {
    await controller.close();
    if (dirname(fixture) === base && basename(fixture).startsWith("ekiden-starter-existing-"))
      rmSync(fixture, { recursive: true, force: true });
  }
}, 60_000);

it("restores the starter and project context when switching projects and drafts", async () => {
  const base = realpathSync(tmpdir());
  const fixture = mkdtempSync(join(base, "ekiden-starter-projects-"));
  const state = join(fixture, "state");
  const calls: string[] = [];
  const idle: Unregistered = {
    probe: async () => {
      throw new Error("Unexpected probe");
    },
    run: async () => {
      calls.push("run");
      throw new Error("Unexpected turn");
    },
  };
  const adapters = registered({ codex: idle, opencode: idle, zcode: idle });
  const controller = new DesktopController(new Store(state), adapters);
  try {
    const first = await createGitProject(fixture, "中文项目 A", AbortSignal.timeout(15_000));
    const second = await createGitProject(fixture, "project-b", AbortSignal.timeout(15_000));
    execFileSync("git", ["symbolic-ref", "HEAD", "refs/heads/feature-b"], {
      cwd: second,
      stdio: "pipe",
    });
    await controller.select(first);
    controller.changeChat({
      root: workspaceKey(first),
      chat: "draft:first",
      change: { draft: "甲项目草稿" },
    });
    let view = controller.view();
    expect(view.workspace?.cwd).toBe(first);
    expect(view.workspace?.branch).toBe("main");
    expect(view.projects.find((project) => project.current)?.drafts).toEqual([
      { id: "draft:first", draft: "甲项目草稿" },
    ]);
    expect(basename(view.workspace!.cwd)).toBe("中文项目 A");
    expect(sessionBranch(view.workspace?.branch, undefined)).toEqual({
      text: "main",
      available: true,
    });
    expect(
      chatPanelLayout({ workspace: !!view.workspace, selected: "draft:first", detail: false }),
    ).toBe("start");

    await controller.select(second);
    view = controller.view();
    expect(view.workspace?.cwd).toBe(second);
    expect(view.workspace?.branch).toBe("feature-b");
    expect(view.projects.find((project) => project.current)?.drafts).toEqual([]);
    expect(view.projects.find((project) => project.cwd === first)?.drafts).toEqual([
      { id: "draft:first", draft: "甲项目草稿" },
    ]);
    expect(
      chatPanelLayout({ workspace: !!view.workspace, selected: "draft:second", detail: false }),
    ).toBe("start");
    expect(sessionBranch(view.workspace?.branch, undefined)).toEqual({
      text: "feature-b",
      available: true,
    });
    controller.changeChat({
      root: workspaceKey(second),
      chat: "draft:second",
      change: { draft: "乙项目草稿" },
    });
    view = controller.view();
    expect(view.projects.find((project) => project.current)?.drafts).toEqual([
      { id: "draft:second", draft: "乙项目草稿" },
    ]);
    expect(view.projects.find((project) => project.cwd === first)?.drafts).toEqual([
      { id: "draft:first", draft: "甲项目草稿" },
    ]);

    await controller.select(first);
    view = controller.view();
    expect(view.workspace?.cwd).toBe(first);
    expect(view.workspace?.branch).toBe("main");
    expect(view.projects.find((project) => project.current)?.drafts).toEqual([
      { id: "draft:first", draft: "甲项目草稿" },
    ]);
    expect(
      chatPanelLayout({ workspace: !!view.workspace, selected: "draft:first", detail: false }),
    ).toBe("start");

    controller.attach({ cwd: second, root: second });
    view = controller.view();
    expect(view.workspace?.branch).toBeUndefined();
    expect(sessionBranch(view.workspace?.branch, undefined)).toEqual({
      text: UNAVAILABLE_BRANCH,
      available: false,
    });
    expect(calls).toEqual([]);
  } finally {
    await controller.close();
    if (dirname(fixture) === base && basename(fixture).startsWith("ekiden-starter-projects-"))
      rmSync(fixture, { recursive: true, force: true });
  }
}, 60_000);

it("prioritizes decisions over recency and groups a cruise under its latest round", () => {
  function run(order: number, values: Partial<ChatHead> = {}): ChatHead {
    const id = String(order);
    return {
      id,
      conversationId: id,
      conversationTitle: id,
      order,
      status: "succeeded",
      locked: false,
      archived: false,
      pinned: false,
      ...values,
    };
  }
  const runs = [
    run(1, { cruiseId: "trip" }),
    run(2, { awaitingAcceptance: true }),
    run(3, { cruiseId: "trip", status: "running" }),
    run(4, { locked: true }),
    run(5, { archived: true, awaitingApproval: true }),
    run(6),
    run(7),
  ];
  const top = projectReminders({ runs, cruiseApproval: "trip" });
  expect(top.map((r) => r.head.id)).toEqual(["3", "4", "2"]);
  expect(top[0]?.label).toBe("等待授权");
  expect(projectReminders({ runs: runs.slice(-2) }).map((r) => r.head.id)).toEqual(["7"]);
});
