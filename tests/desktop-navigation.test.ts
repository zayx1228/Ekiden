import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { afterEach, expect, it, vi } from "vitest";

import { registered, type Unregistered } from "./helpers/agents.js";
import type { ChatHandoff } from "../src/chat-orchestration.js";
import { optionsSchema } from "../src/config.js";
import { DesktopController } from "../src/desktop/controller.js";
import {
  SIDEBAR_RECENT_LIMIT,
  buildSidebarView,
  sidebarDraftMarkers,
  sidebarStatus,
} from "../src/desktop/navigation-model.js";
import {
  ComposerFocusGate,
  PanelNavigation,
  historyAfterPanelRestore,
  panelRestoreTarget,
  type PanelControl,
} from "../src/desktop/panel-navigation.js";
import { approvalTime, currentTasks } from "../src/desktop/search-hub.js";
import { createGitProject } from "../src/desktop/project.js";
import * as runtime from "../src/runtime.js";
import { Store, type ChatHead, type Workspace } from "../src/store.js";
import type { DesktopSnapshot, ProjectChats } from "../src/desktop/contracts.js";

const base = realpathSync(tmpdir());
const fixtures: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const fixture of fixtures.splice(0))
    if (dirname(fixture) === base && basename(fixture).startsWith("ekiden-nav-"))
      rmSync(fixture, { recursive: true, force: true });
});

function chat(
  conversationId: string,
  conversationTitle: string,
  order: number,
  extra: Partial<ChatHead> = {},
): ChatHead {
  return {
    id: conversationId,
    conversationId,
    conversationTitle,
    status: "succeeded",
    locked: false,
    order,
    pinned: false,
    archived: false,
    ...extra,
  };
}

function project(
  root: string,
  cwd: string,
  current: boolean,
  runs: ChatHead[],
  drafts: ProjectChats["drafts"] = [],
): ProjectChats {
  return { root, cwd, current, runs, drafts };
}

function snapshotOf(projects: ProjectChats[]): DesktopSnapshot {
  const current = projects.find((item) => item.current);
  return {
    workspace: current ? { cwd: current.cwd, root: current.root, branch: "main" } : null,
    coordinator: "codex",
    agents: [],
    runs: current?.runs ?? [],
    projects,
  };
}

function seedChat(store: Store, cwd: string, root: string, title: string, history?: ChatHandoff[]) {
  const workspace: Workspace = {
    root,
    head: "a".repeat(40),
    fingerprint: "fixture",
    changes: [],
  };
  const options = optionsSchema.parse({
    mode: "agent",
    config: {},
  });
  const run = store.create(cwd, workspace, title, options);
  run.status = "succeeded";
  run.phase = "done";
  run.answer = "fixture answer";
  if (history) run.orchestration = { stage: "done", history };
  store.save(run);
  store.release(run);
  return run.id;
}

it("shows only the most important status and preserves draft markers after a handoff", () => {
  const pending = chat("wait", "Continue", 2, {
    status: "running",
    draft: "also keep the defaults",
  });
  const failed = chat("issue", "Follow-up", 1, { status: "failed" });
  const projects = [project("a", "work/a", true, [pending, failed])];
  const markers = sidebarDraftMarkers(projects, new Map());
  const rows = buildSidebarView(snapshotOf(projects), "wait", markers, "").projects[0]!.heads;
  const active = rows[0]!;
  expect(active.draft).toBe(true);
  expect(sidebarStatus(active)?.state).toBe("running");
  expect(sidebarStatus({ ...active, rounds: [...rows].reverse() })?.state).toBe("running");
  pending.awaitingApproval = true;
  expect(sidebarStatus(active)?.state).toBe("approval");
  delete pending.awaitingApproval;
  pending.status = "succeeded";
  pending.awaitingAcceptance = true;
  expect(sidebarStatus(active)?.state).toBe("review");
  delete pending.awaitingAcceptance;
  expect(sidebarStatus({ ...active, rounds: rows })?.state).toBe("failed");
  expect(sidebarStatus(active)?.state).toBe("draft");
  expect(markers.get("wait")).toBe(pending.draft);
});

it("prioritizes live approvals and uncertain stops across projects without replaying old failures", () => {
  const tasks = currentTasks([
    project("a", "a/repo", true, [
      chat("ended", "latest", 10, { status: "failed" }),
      chat("running", "live", 9, { status: "running" }),
      chat("fork", "inherited", 8, { status: "running", pendingFork: true }),
      chat("approval", "wait", 4, { status: "running", awaitingApproval: true }),
    ]),
    project("b", "b/repo", false, [
      chat("archived", "old", 7, { status: "blocked", locked: true, archived: true }),
      chat("removed", "cleaned", 6, { status: "blocked", locked: true, removed: true }),
      chat("lock", "stop?", 5, { status: "blocked", locked: true }),
      chat("delivered", "check", 6, { status: "succeeded", awaitingAcceptance: true }),
      chat("finished", "old", 3, { status: "blocked" }),
    ]),
  ]);
  expect(tasks.map(({ project, run, attention }) => [project.root, run.id, attention])).toEqual([
    ["a", "approval", true],
    ["b", "lock", true],
    ["b", "delivered", true],
    ["a", "running", false],
  ]);
  expect(approvalTime(123400, 4000)).toBe(" 2:00");
  expect(approvalTime(64000, 5000)).toBe(" 0:59");
  expect(approvalTime(64000, 64000)).toBe("");
  expect(approvalTime()).toBe("");
});

it("disambiguates colliding folder names before filtering, on both path formats", () => {
  const snapshot = snapshotOf([
    project("prod", "/dev/prod/ui/work", true, []),
    project("test", "C:\\archive\\test\\ui\\work\\", false, []),
    project("other", "/mnt/other/work", false, []),
    project("docs", "/mnt/other/docs", false, []),
  ]);
  const labels = (query = "") =>
    buildSidebarView(snapshot, "", new Map(), query).projects.map(({ name }) => name);
  expect(labels()).toEqual(["prod/ui/work", "test/ui/work", "other/work", "docs"]);
  expect(labels("test/")).toEqual(["test/ui/work"]);
});

it("groups pinned, project and recent rows by project root and keeps selection and drafts exact", () => {
  const projectA = project(
    "root-a",
    "C:/work/a/same",
    true,
    [
      chat("chat-a-pinned", "同名会话", 8, { pinned: true, draft: "置顶草稿" }),
      chat("chat-a-plain", "同名会话", 6),
      chat("chat-a-archived", "旧会话", 4, { archived: true, draft: "归档草稿" }),
    ],
    [{ id: "draft:a", draft: "甲项目草稿" }],
  );
  const projectB = project(
    "root-b",
    "C:/work/b/same",
    false,
    [
      chat("chat-b-pinned", "同名会话", 7, { pinned: true, draft: "乙置顶草稿" }),
      chat("chat-b-recent", "同名会话", 5),
    ],
    [{ id: "draft:same", draft: "乙项目草稿" }],
  );
  const snapshot = snapshotOf([projectB, projectA]);
  const localDrafts = new Map<string, { text: string }>([
    ["chat-a-plain", { text: "本地最新草稿" }],
    ["draft:a", { text: "甲项目草稿" }],
    ["draft:shared", { text: "现在的新会话草稿" }],
    ["draft:blank", { text: "  \n " }],
  ]);
  const markers = sidebarDraftMarkers(snapshot.projects, localDrafts);
  expect(markers.get("chat-a-plain")).toBe("本地最新草稿");
  expect(markers.get("chat-a-pinned")).toBe("置顶草稿");
  expect(markers.get("chat-b-pinned")).toBe("乙置顶草稿");
  expect(markers.has("draft:blank")).toBe(false);

  const view = buildSidebarView(snapshot, "chat-a-plain", markers, "");
  expect(view.projects.map((group) => group.project.root)).toEqual(["root-a", "root-b"]);
  expect(view.projects.map((group) => group.name)).toEqual(["a/same", "b/same"]);
  expect(view.pinned.map((row) => [row.project.root, row.key])).toEqual([
    ["root-a", "chat-a-pinned"],
    ["root-b", "chat-b-pinned"],
  ]);
  expect(view.recents.map((row) => [row.project.root, row.key])).toEqual([
    ["root-a", "chat-a-plain"],
    ["root-b", "chat-b-recent"],
  ]);
  expect(view.archives.map((row) => row.key)).toEqual(["chat-a-archived"]);
  expect(view.archives[0]?.draft).toBe(true);

  const groupA = view.projects.find((group) => group.project.root === "root-a")!;
  const selected = groupA.heads.find((row) => row.key === "chat-a-plain")!;
  expect(selected.selected).toBe(true);
  expect(selected.draft).toBe(true);
  expect(groupA.heads.find((row) => row.key === "chat-a-pinned")?.selected).toBe(false);
  const groupB = view.projects.find((group) => group.project.root === "root-b")!;
  expect(groupB.heads.every((row) => !row.selected)).toBe(true);
  expect(groupB.heads.find((row) => row.key === "chat-b-recent")?.draft).toBe(false);
  expect(groupA.scratch.map((row) => row.key)).toEqual(["draft:a", "draft:shared"]);

  const draftSelection = buildSidebarView(snapshot, "draft:shared", markers, "");
  const draftRow = draftSelection.projects
    .find((group) => group.project.root === "root-a")!
    .scratch.find((row) => row.key === "draft:shared")!;
  expect(draftRow.selected).toBe(true);
  expect(draftRow.draft).toBe(true);
  expect(draftSelection.projects.find((group) => group.project.root === "root-b")?.scratch).toEqual(
    [],
  );

  const filtered = buildSidebarView(snapshot, "chat-a-plain", markers, "旧会话");
  expect(filtered.projects).toEqual([]);
  expect(filtered.archives.map((row) => row.key)).toEqual(["chat-a-archived"]);
  expect(filtered.pinned).toEqual([]);
  expect(filtered.recents).toEqual([]);
});

it("caps the recent section after separating pinned chats from recent chats", () => {
  const runs = Array.from({ length: SIDEBAR_RECENT_LIMIT + 3 }, (_, index) =>
    chat("chat-" + index, "会话 " + index, index + 1, {
      pinned: index === 0 || index === 1,
    }),
  );
  const view = buildSidebarView(
    snapshotOf([project("root", "C:/work/project", true, runs)]),
    "chat-0",
    new Map(),
    "",
  );
  expect(view.pinned).toHaveLength(2);
  expect(view.recents).toHaveLength(SIDEBAR_RECENT_LIMIT);
  expect(view.recents.some((row) => row.chat?.pinned)).toBe(false);
  expect(view.recents[0]?.key).toBe("chat-" + (runs.length - 1));
});

it("syncs snapshots for same-named projects, pin and archive changes without model turns", async () => {
  const fixture = mkdtempSync(join(base, "ekiden-nav-controller-"));
  fixtures.push(fixture);
  const states = join(fixture, "state");
  const turns: string[] = [];
  const worker: Unregistered = {
    probe: async () => {
      throw new Error("Unexpected probe");
    },
    run: async () => {
      turns.push("run");
      throw new Error("Unexpected model turn");
    },
  };
  const createAdapters = vi.spyOn(runtime, "createAdapters").mockImplementation(() => {
    throw new Error("Unexpected runtime adapter creation");
  });
  const store = new Store(states);
  const controller = new DesktopController(
    store,
    registered({ codex: worker, opencode: worker, zcode: worker }),
  );
  try {
    mkdirSync(join(fixture, "a"));
    mkdirSync(join(fixture, "b"));
    const first = await createGitProject(join(fixture, "a"), "same", AbortSignal.timeout(15_000));
    const second = await createGitProject(join(fixture, "b"), "same", AbortSignal.timeout(15_000));
    await controller.select(first);
    let view = controller.view();
    const rootA = view.projects.find((item) => item.current)!.root;
    const idA1 = seedChat(store, first, rootA, "同名会话");
    const idA2 = seedChat(store, first, rootA, "同名会话", [
      { reason: "steer", steer: "先检查组件", progress: "执行记录" },
      { reason: "blocked", progress: "执行记录", steer: "冒充用户" },
      { reason: "steer", steer: "保留蓝色背景", progress: "执行记录" },
    ]);
    await controller.select(second);
    view = controller.view();
    const rootB = view.projects.find((item) => item.current)!.root;
    const idB1 = seedChat(store, second, rootB, "同名会话");
    controller.changeChat({ root: rootA, chat: idA1, change: { draft: "甲会话草稿" } });
    controller.changeChat({ root: rootA, chat: "draft:shared", change: { draft: "甲项目草稿" } });
    controller.changeChat({ root: rootB, chat: "draft:shared", change: { draft: "乙项目草稿" } });
    expect(() =>
      controller.changeChat({ root: rootB, chat: idA1, change: { pinned: true } }),
    ).toThrow();

    await controller.select(first);
    view = controller.view();
    expect(view.projects.find((item) => item.current)?.root).toBe(rootA);
    expect(view.projects.map((item) => basename(item.cwd))).toEqual(["same", "same"]);
    expect(new Set(view.projects.map((item) => item.root)).size).toBe(2);
    let model = buildSidebarView(view, idA1, sidebarDraftMarkers(view.projects, new Map()), "");
    const row = (root: string, key: string) =>
      model.projects
        .find((group) => group.project.root === root)
        ?.heads.find((item) => item.key === key);
    expect(row(rootA, idA1)?.selected).toBe(true);
    expect(row(rootA, idA1)?.draft).toBe(true);
    expect(row(rootA, idA2)?.selected).toBe(false);
    expect(row(rootB, idB1)?.selected).toBe(false);
    expect(row(rootB, idB1)?.draft).toBe(false);

    controller.changeChat({ root: rootA, chat: idA1, change: { pinned: true } });
    view = controller.view();
    model = buildSidebarView(view, idA1, sidebarDraftMarkers(view.projects, new Map()), "");
    expect(model.pinned.map((item) => [item.project.root, item.key])).toEqual([[rootA, idA1]]);
    expect(model.pinned[0]?.selected).toBe(true);
    expect(model.pinned[0]?.draft).toBe(true);
    expect(model.recents.some((item) => item.key === idA1)).toBe(false);
    expect(
      model.projects
        .find((group) => group.project.root === rootA)
        ?.heads.find((item) => item.key === idA1)?.chat?.pinned,
    ).toBe(true);

    controller.changeChat({ root: rootA, chat: idA1, change: { pinned: false } });
    view = controller.view();
    model = buildSidebarView(view, idA1, sidebarDraftMarkers(view.projects, new Map()), "");
    expect(model.pinned).toEqual([]);
    expect(model.recents.find((item) => item.key === idA1)).toMatchObject({
      selected: true,
      draft: true,
    });

    controller.changeChat({ root: rootA, chat: idA1, change: { archived: true } });
    view = controller.view();
    expect(controller.findMessages({ root: rootA, query: "fIXture ANSWER" })).toEqual([
      { turn: idA2, chat: idA2, field: "answer", excerpt: "fixture answer" },
    ]);
    expect(controller.findMessages({ root: rootA, query: "同名" })).toMatchObject([
      { turn: idA2, field: "question" },
    ]);
    expect(controller.findMessages({ root: rootA, query: "草稿" })).toEqual([]);
    expect(controller.findMessages({ root: rootA, query: "蓝色" })).toEqual([
      { turn: idA2, chat: idA2, field: "question", steerIndex: 1, excerpt: "保留蓝色背景" },
    ]);
    expect(controller.findMessages({ root: rootA, query: "执行记录" })).toEqual([]);
    expect(controller.findMessages({ root: rootA, query: "冒充用户" })).toEqual([]);
    const preview = JSON.stringify(controller.relayPreview({ from: idA2 }));
    expect(preview).toContain("先检查组件");
    expect(preview).toContain("保留蓝色背景");
    expect(preview).not.toMatch(/执行记录|冒充用户/);
    expect(controller.findMessages({ root: rootA, query: "%_" })).toEqual([]);
    expect(() => controller.findMessages({ root: rootB, query: "fixture" })).toThrow();
    expect(() => controller.findMessages({ root: rootA, query: "  " })).toThrow();
    expect(() => controller.findMessages({ root: rootA, query: "x".repeat(129) })).toThrow();
    const archivedMarkers = sidebarDraftMarkers(view.projects, new Map());
    const archivedSelected = buildSidebarView(view, idA1, archivedMarkers, "");
    expect(archivedSelected.archives.find((item) => item.key === idA1)).toMatchObject({
      project: { root: rootA },
      selected: true,
      draft: true,
    });
    expect(
      archivedSelected.projects.every((group) => group.heads.every((item) => !item.selected)),
    ).toBe(true);
    expect(archivedSelected.recents.every((item) => !item.selected)).toBe(true);
    model = buildSidebarView(view, "draft:after-archive", archivedMarkers, "");
    expect(model.projects.every((group) => group.heads.every((item) => item.key !== idA1))).toBe(
      true,
    );
    expect(model.recents.every((item) => item.key !== idA1)).toBe(true);
    expect(model.archives.find((item) => item.key === idA1)).toMatchObject({
      project: { root: rootA },
      selected: false,
      draft: true,
    });
    expect(row(rootB, idB1)?.selected).toBe(false);

    controller.changeChat({ root: rootA, chat: idA1, change: { archived: false } });
    view = controller.view();
    model = buildSidebarView(view, idA1, sidebarDraftMarkers(view.projects, new Map()), "");
    expect(model.recents.find((item) => item.key === idA1)).toMatchObject({
      selected: true,
      draft: true,
    });
    expect(model.archives.some((item) => item.key === idA1)).toBe(false);

    await controller.select(second);
    view = controller.view();
    expect(view.projects.find((item) => item.current)?.root).toBe(rootB);
    const localDrafts = new Map<string, { text: string }>([
      ["draft:shared", { text: "乙项目草稿" }],
    ]);
    model = buildSidebarView(
      view,
      "draft:shared",
      sidebarDraftMarkers(view.projects, localDrafts),
      "",
    );
    const currentGroups = model.projects.filter((group) => group.current);
    expect(currentGroups.map((group) => group.project.root)).toEqual([rootB]);
    expect(currentGroups[0]?.scratch.map((item) => item.key)).toEqual(["draft:shared"]);
    expect(currentGroups[0]?.scratch[0]?.selected).toBe(true);
    expect(model.projects.find((group) => group.project.root === rootA)?.scratch).toEqual([]);
    expect(createAdapters).not.toHaveBeenCalled();
    expect(turns).toEqual([]);
  } finally {
    await controller.close();
  }
}, 60_000);

it("restores panel trigger focus and conversation context when overlays close", () => {
  let focusCount = 0;
  const attributes = new Map<string, string>();
  const trigger: PanelControl & {
    focusCount(): number;
    attribute(name: string): string | undefined;
  } = {
    focus() {
      focusCount++;
    },
    setAttribute(name, value) {
      attributes.set(name, value);
    },
    focusCount: () => focusCount,
    attribute: (name) => attributes.get(name),
  };
  const panel = new PanelNavigation();
  expect(panel.context).toBeUndefined();
  panel.open(trigger, "root-a", "draft:保持会话");
  expect(panel.context).toMatchObject({
    projectRoot: "root-a",
    conversationId: "draft:保持会话",
  });
  expect(trigger.attribute("aria-expanded")).toBe("true");
  const closed = panel.close();
  expect(closed?.projectRoot).toBe("root-a");
  expect(closed?.conversationId).toBe("draft:保持会话");
  expect(closed?.trigger).toBe(trigger);
  expect(trigger.attribute("aria-expanded")).toBe("false");
  expect(trigger.focusCount()).toBe(1);
  expect(panel.context).toBeUndefined();
  expect(panel.close()).toBeUndefined();
  expect(trigger.focusCount()).toBe(1);

  const context = closed!;
  expect(
    panelRestoreTarget(context, {
      projectRoot: "root-b",
      selected: "draft:新项目草稿",
      hasConversation: () => true,
    }),
  ).toBeUndefined();
  expect(
    panelRestoreTarget(
      { ...context, conversationId: "chat-a" },
      { projectRoot: "root-b", selected: "chat-b", hasConversation: () => true },
    ),
  ).toBeUndefined();
  expect(
    panelRestoreTarget(context, {
      projectRoot: "root-a",
      selected: "draft:其他",
      hasConversation: (id) => id === "draft:保持会话",
    }),
  ).toBe("draft:保持会话");
  expect(
    panelRestoreTarget(
      { ...context, conversationId: "chat-a" },
      {
        projectRoot: "root-a",
        selected: "chat-b",
        hasConversation: (id) => id === "chat-a",
      },
    ),
  ).toBe("chat-a");
  expect(
    panelRestoreTarget(
      { ...context, conversationId: "chat-missing" },
      { projectRoot: "root-a", selected: "chat-b", hasConversation: () => false },
    ),
  ).toBeUndefined();
  // A first-send draft became a real conversation and was deleted. Closing the
  // panel must keep the formal conversation instead of selecting the dead draft.
  expect(
    panelRestoreTarget(context, {
      projectRoot: "root-a",
      selected: "chat-new",
      hasConversation: (id) => id === "chat-new",
    }),
  ).toBeUndefined();
  expect(
    panelRestoreTarget(
      { ...context, conversationId: "chat-new" },
      {
        projectRoot: "root-a",
        selected: "draft:another",
        hasConversation: (id) => id === "chat-new",
      },
    ),
  ).toBe("chat-new");
});

it("keeps history pointing at the restored conversation without duplicate entries", () => {
  expect(historyAfterPanelRestore(["chat-a", "chat-b"], 1, "chat-a")).toEqual({
    entries: ["chat-a", "chat-b"],
    index: 0,
  });
  expect(historyAfterPanelRestore(["chat-a", "chat-b", "chat-c"], 2, "chat-b")).toEqual({
    entries: ["chat-a", "chat-b", "chat-c"],
    index: 1,
  });
  expect(historyAfterPanelRestore(["chat-a", "chat-b"], 0, "chat-c")).toEqual({
    entries: ["chat-a", "chat-c"],
    index: 1,
  });
});

it("keeps panel trigger focus after async detail load and restores composer focus later", async () => {
  const gate = new ComposerFocusGate();
  let inputFocus = 0;
  let triggerFocus = 0;
  const trigger: PanelControl = {
    focus() {
      triggerFocus++;
    },
    setAttribute() {},
  };
  const panel = new PanelNavigation();
  panel.open(trigger, "root-a", "chat-a");
  const context = panel.close();
  expect(context?.projectRoot).toBe("root-a");
  const target = panelRestoreTarget(context, {
    projectRoot: "root-a",
    selected: "chat-b",
    hasConversation: (id) => id === "chat-a",
  });
  expect(target).toBe("chat-a");
  // The renderer suppresses composer focus before selecting, refocuses the
  // trigger, then resolves readDetail asynchronously.
  gate.setForSelection(false);
  trigger.focus();
  const detail = (async () => {
    await Promise.resolve();
    if (gate.consume()) inputFocus++;
  })();
  await detail;
  expect(inputFocus).toBe(0);
  expect(triggerFocus).toBe(2);

  gate.setForSelection(true);
  const normal = (async () => {
    await Promise.resolve();
    if (gate.consume()) inputFocus++;
  })();
  await normal;
  expect(inputFocus).toBe(1);
});

it("blocks a stale first-detail focus after closing a panel on the same conversation", async () => {
  const gate = new ComposerFocusGate();
  let inputFocus = 0;
  let triggerFocus = 0;
  const trigger: PanelControl = {
    focus() {
      triggerFocus++;
    },
    setAttribute() {},
  };
  const panel = new PanelNavigation();
  panel.open(trigger, "root-a", "chat-a");
  // Selecting chat-a allowed composer focus, and its first detail load is still pending.
  gate.setForSelection(true);
  const pending = (async () => {
    await Promise.resolve();
    await Promise.resolve();
    if (gate.consume()) inputFocus++;
  })();
  const context = panel.close();
  expect(triggerFocus).toBe(1);
  expect(
    panelRestoreTarget(context, {
      projectRoot: "root-a",
      selected: "chat-a",
      hasConversation: () => true,
    }),
  ).toBeUndefined();
  // restorePanelContext suppresses composer focus when it has no target.
  gate.setForSelection(false);
  await pending;
  expect(inputFocus).toBe(0);
  expect(triggerFocus).toBe(1);

  // A later normal selection can focus the composer again.
  gate.setForSelection(true);
  if (gate.consume()) inputFocus++;
  expect(inputFocus).toBe(1);
});

it("keeps a single navigation entry per panel and a scrollable history", () => {
  const html = readFileSync(new URL("../desktop/index.html", import.meta.url), "utf8");
  const css = readFileSync(new URL("../desktop/styles.css", import.meta.url), "utf8");

  const rail = html.slice(
    html.indexOf('<nav class="rail"'),
    html.indexOf("</nav>", html.indexOf('<nav class="rail"')),
  );
  const sidebarHtml = html.slice(
    html.indexOf('<aside class="sidebar"'),
    html.indexOf("</aside>", html.indexOf('<aside class="sidebar"')),
  );
  expect(rail.match(/id="view-cruises"/g)).toHaveLength(1);
  expect(rail.match(/id="toggle-quota"/g)).toHaveLength(1);
  expect(rail).toMatch(/id="view-cruises"[^>]*aria-expanded="false"/);
  expect(rail).toMatch(/id="toggle-quota"[^>]*aria-expanded="false"/);
  expect(rail).toContain('id="rail-new-chat"');
  expect(rail).toContain('id="rail-open-project"');
  expect(sidebarHtml.match(/id="new-task"/g)).toHaveLength(1);
  expect(sidebarHtml.match(/id="workspace"/g)).toHaveLength(1);
  expect(sidebarHtml).toMatch(/id="new-task"[^>]*>[\s\S]*?新建会话/);
  expect(sidebarHtml).toMatch(
    /class="nav-heading">\s*<h2>项目<\/h2>\s*<button[^>]*id="workspace"[^>]*aria-label="打开项目"/,
  );
  expect(sidebarHtml).toContain('id="new-project"');
  expect(sidebarHtml).toContain('id="pinned-section"');
  expect(sidebarHtml).toContain('id="pinned"');
  expect(sidebarHtml).toContain('id="recents"');
  expect(sidebarHtml).toContain('id="archive-list"');
  expect(html.match(/id="view-cruises"/g)).toHaveLength(1);
  expect(html.match(/id="toggle-quota"/g)).toHaveLength(1);

  expect(css).toContain(".rail .rail-collapsed-only");
  expect(css).toMatch(
    /\.sidebar-closed \.rail \.rail-collapsed-only\s*\{[^}]*display:\s*inline-grid/,
  );
  expect(css).toMatch(/\.sidebar-actions\s*\{[^}]*flex:\s*none/);
  expect(css).toMatch(/\.history-scroll\s*\{[^}]*flex:\s*1/);
  expect(css).toMatch(/\.history-scroll\s*\{[^}]*min-height:\s*0/);
  expect(css).toMatch(/\.history-scroll\s*\{[^}]*overflow:\s*auto/);
  expect(css).toMatch(/\.project-line \.icon\s*\{[^}]*flex:\s*none/);
  expect(css).toMatch(/\.nav-action \.nav-label\s*\{[^}]*text-overflow:\s*ellipsis/);
  expect(css).toMatch(/\.chat-row small\s*\{[^}]*flex:\s*none/);
});

it("collapses a cruise in the sidebar but preserves pins, archives, drafts and searchable round identities", () => {
  const cruiseId = "tour";
  const snapshots = snapshotOf([
    project("/here", "/here", true, [
      chat("pinned", "Part one", 1, { pinned: true, cruiseId }),
      chat("latest", "Part four", 4, { cruiseId }),
      chat("archived", "Part three", 3, { archived: true, cruiseId }),
      chat("prior", "Part two", 2, { cruiseId, draft: "edit" }),
    ]),
    project("/other", "/other", false, [chat("elsewhere", "Part five", 5, { cruiseId })]),
  ]);
  const markers = sidebarDraftMarkers(snapshots.projects, new Map());
  const view = buildSidebarView(snapshots, "prior", markers, "");
  expect(view.recents.map((r) => r.key)).toEqual(["elsewhere", "latest"]);
  expect(view.pinned.map((r) => r.key)).toEqual(["pinned"]);
  expect(view.archives.map((r) => r.key)).toEqual(["archived"]);
  expect(view.projects[0]?.heads[1]).toMatchObject({
    key: "latest",
    selected: true,
    draft: true,
    rounds: [{ key: "latest" }, { key: "prior", draft: true }],
  });
  expect(
    buildSidebarView(snapshots, "prior", markers, "Part two").projects[0]?.heads.map(
      (row) => row.key,
    ),
  ).toEqual(["prior"]);
});
