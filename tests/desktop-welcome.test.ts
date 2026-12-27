import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { expect, it, vi } from "vitest";

import { registered, type Unregistered } from "./helpers/agents.js";
import { DesktopController } from "../src/desktop/controller.js";
import type { DesktopApi, DesktopSnapshot, ProjectChats } from "../src/desktop/contracts.js";
import { chatPanelLayout } from "../src/desktop/new-chat-layout.js";
import { createGitProject } from "../src/desktop/project.js";
import {
  WelcomeController,
  navigationIntent,
  recentProjects,
  setupSummary,
  type WelcomeApi,
  welcomeErrorMessage,
} from "../src/desktop/welcome.js";
import { folderName } from "../src/desktop/ui-text.js";
import { Store } from "../src/store.js";
import { workspaceKey } from "../src/workspace.js";
import { setLanguage } from "../src/i18n.js";
import { mountWelcome } from "../src/desktop/welcome-view.js";
import { FakeDocument } from "./helpers/desktop-dom.js";

it("distinguishes local discovery from sign-in in both languages", () => {
  const agents = [{ id: "relay", label: "Relay" }];
  expect(setupSummary({ git: false, agents: [] }).title).toContain("Git 和一个 Agent");
  expect(setupSummary({ git: false, agents }).title).toBe("未找到 Git");
  expect(setupSummary({ git: true, agents: [] }).missing).toBe(true);
  expect(setupSummary({ git: true, agents })).toMatchObject({
    missing: false,
    title: "已检测到 Git 和 Relay",
  });
  expect(welcomeErrorMessage(new Error("spawn git ENOENT"), "无法打开")).toContain("安装");
  setLanguage("en", "en-US");
  try {
    expect(setupSummary({ git: true, agents: [] }).title).toContain("Connect");
    expect(setupSummary({ git: true, agents }).detail).toContain("providers");
    expect(
      setupSummary({ git: true, agents: [...agents, { id: "other", label: "Other" }] }).title,
    ).toBe("Found Git and 2 agents");
  } finally {
    setLanguage("zh-CN", "zh-CN");
  }
});

function project(root: string, cwd: string): ProjectChats {
  return { root, cwd, current: false, runs: [], drafts: [] };
}

function snapshot(
  workspace: DesktopSnapshot["workspace"],
  projects: ProjectChats[] = [],
): DesktopSnapshot {
  return {
    workspace,
    coordinator: null,
    agents: [],
    runs: [],
    projects,
  };
}

function api(overrides: Partial<WelcomeApi> = {}): WelcomeApi {
  return {
    chooseWorkspace: overrides.chooseWorkspace ?? (async () => snapshot(null)),
    createProject: overrides.createProject ?? (async () => snapshot(null)),
    navigate: overrides.navigate ?? (async () => {}),
  };
}

it("derives recent projects from real records and keeps same-name projects distinct", () => {
  expect(recentProjects([])).toEqual([]);
  expect(folderName("C:\\work\\团队\\项目\\")).toBe("项目");
  expect(folderName("/home/dev/app")).toBe("app");
  const records = [
    { root: "C:\\work\\a\\app", cwd: "C:\\work\\a\\app" },
    { root: "C:\\work\\b\\app", cwd: "C:\\work\\b\\app" },
    { root: "", cwd: "C:\\invalid" },
    { root: "C:\\work\\a\\app", cwd: "C:\\duplicate" },
  ];
  expect(recentProjects(records)).toEqual([
    { root: "C:\\work\\a\\app", cwd: "C:\\work\\a\\app", name: "app", path: "C:\\work\\a\\app" },
    { root: "C:\\work\\b\\app", cwd: "C:\\work\\b\\app", name: "app", path: "C:\\work\\b\\app" },
  ]);
});

it("turns workspace failures into clear Chinese reasons", () => {
  expect(welcomeErrorMessage(new Error("ENOENT: no such file or directory"), "无法打开项目")).toBe(
    "项目路径不存在或无法访问。",
  );
  expect(
    welcomeErrorMessage(Object.assign(new Error("raw"), { code: "EACCES" }), "无法打开项目"),
  ).toBe("没有权限访问该项目目录。");
  expect(welcomeErrorMessage(new Error("boom"), "无法创建项目")).toBe("无法创建项目：boom");
  expect(welcomeErrorMessage(new Error("此目录已存在，请换一个项目名称。"), "无法创建项目")).toBe(
    "此目录已存在，请换一个项目名称。",
  );
});

it("opens workspaces through the real flow, blocks duplicates, and cancels without applying", async () => {
  const pending = Promise.withResolvers<DesktopSnapshot>();
  let current = snapshot(null);
  const applied: DesktopSnapshot[] = [];
  const chooseApi = api({ chooseWorkspace: vi.fn(() => pending.promise) });
  const controller = new WelcomeController(chooseApi, {
    current: () => current,
    apply: (next) => {
      current = next;
      applied.push(next);
    },
  });
  const first = controller.chooseWorkspace();
  await expect(controller.chooseWorkspace()).resolves.toEqual({ status: "busy" });
  expect(chooseApi.chooseWorkspace).toHaveBeenCalledTimes(1);
  expect(controller.view().busy).toBe(true);
  const opened = snapshot({ cwd: "C:\\work\\project", root: "C:\\work\\project" }, [
    project("C:\\work\\project", "C:\\work\\project"),
  ]);
  pending.resolve(opened);
  await expect(first).resolves.toEqual({ status: "success", snapshot: opened });
  expect(current).toBe(opened);
  expect(applied).toEqual([opened]);
  expect(controller.view()).toEqual({ busy: false, error: undefined, failed: undefined });

  const cancelledSnapshot = snapshot(null);
  const cancelledApi = api({ chooseWorkspace: vi.fn(async () => cancelledSnapshot) });
  const cancelled = new WelcomeController(cancelledApi, {
    current: () => cancelledSnapshot,
    apply: () => {
      throw new Error("cancelled selection must not apply a snapshot");
    },
  });
  await expect(cancelled.chooseWorkspace()).resolves.toEqual({ status: "cancelled" });
  expect(cancelled.view()).toEqual({ busy: false, error: undefined, failed: undefined });
});

it("shows an open failure reason and retries the same workspace action", async () => {
  const opened = snapshot({ cwd: "C:\\work\\project", root: "C:\\work\\project" });
  let current = snapshot(null);
  let attempts = 0;
  const choose = vi.fn(async () => {
    attempts++;
    if (attempts === 1) throw new Error("boom");
    return opened;
  });
  const chooseApi = api({ chooseWorkspace: choose });
  const controller = new WelcomeController(chooseApi, {
    current: () => current,
    apply: (next) => {
      current = next;
    },
  });
  const failed = await controller.chooseWorkspace();
  expect(failed).toMatchObject({ status: "failed", message: "无法打开项目：boom" });
  expect(controller.view()).toMatchObject({
    busy: false,
    error: "无法打开项目：boom",
    failed: { kind: "choose" },
  });
  expect(current.workspace).toBeNull();
  await expect(controller.retry()).resolves.toEqual({ status: "success", snapshot: opened });
  expect(choose).toHaveBeenCalledTimes(2);
  expect(controller.view()).toEqual({ busy: false, error: undefined, failed: undefined });
});

it("clears a failed welcome action when its retry is cancelled", async () => {
  const current = snapshot(null);
  let attempts = 0;
  const choose = vi.fn(async () => {
    attempts++;
    if (attempts === 1) throw new Error("boom");
    return current;
  });
  const controller = new WelcomeController(api({ chooseWorkspace: choose }), {
    current: () => current,
    apply: () => {
      throw new Error("cancelled retry must not apply");
    },
  });
  await expect(controller.chooseWorkspace()).resolves.toMatchObject({ status: "failed" });
  expect(controller.view().failed).toEqual({ kind: "choose" });
  await expect(controller.retry()).resolves.toEqual({ status: "cancelled" });
  expect(controller.view()).toEqual({ busy: false, error: undefined, failed: undefined });
  await expect(controller.chooseWorkspace()).resolves.toEqual({ status: "cancelled" });
  expect(choose).toHaveBeenCalledTimes(3);
});

it("opens recent projects by exact root, retries invalid paths, and never opens another project", async () => {
  const first = project("C:\\teams\\one\\app", "C:\\teams\\one\\app");
  const second = project("C:\\teams\\two\\app", "C:\\teams\\two\\app");
  const current = snapshot(null, [first, second]);
  const navigated: { root: string }[] = [];
  let failFirst = true;
  const navigate = vi.fn(async (input: { root: string }) => {
    navigated.push(input);
    if (failFirst && input.root === first.root) {
      failFirst = false;
      throw Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" });
    }
  });
  const recentApi = api({ navigate });
  const controller = new WelcomeController(recentApi, {
    current: () => current,
    apply: () => {
      throw new Error("navigate opens through the main process");
    },
  });
  const failed = await controller.openRecent(first.root);
  expect(failed).toEqual({ status: "failed", message: "项目路径不存在或无法访问。" });
  expect(navigated).toEqual([{ root: first.root }]);
  expect(controller.view().failed).toEqual({
    kind: "recent",
    root: first.root,
    cwd: first.cwd,
  });
  await expect(controller.retry()).resolves.toEqual({ status: "opened" });
  expect(navigated).toEqual([{ root: first.root }, { root: first.root }]);
  expect(controller.view()).toEqual({ busy: false, error: undefined, failed: undefined });
  await expect(controller.openRecent(second.root)).resolves.toEqual({ status: "opened" });
  expect(navigated.at(-1)).toEqual({ root: second.root });
  const missing = await controller.openRecent("C:\\teams\\missing");
  expect(missing).toEqual({ status: "failed", message: "未找到该项目记录，请刷新后重试。" });
  expect(navigate).toHaveBeenCalledTimes(3);
});

it("prevents duplicate recent activations while a project is opening", async () => {
  const first = project("C:\\teams\\one\\app", "C:\\teams\\one\\app");
  const second = project("C:\\teams\\two\\app", "C:\\teams\\two\\app");
  const current = snapshot(null, [first, second]);
  const pending = Promise.withResolvers<void>();
  const navigate = vi.fn(() => pending.promise);
  const recentApi = api({ navigate });
  const controller = new WelcomeController(recentApi, {
    current: () => current,
    apply: () => {},
  });
  const opening = controller.openRecent(first.root);
  await expect(controller.openRecent(second.root)).resolves.toEqual({ status: "busy" });
  expect(navigate).toHaveBeenCalledTimes(1);
  expect(navigate).toHaveBeenCalledWith({ root: first.root });
  pending.resolve();
  await expect(opening).resolves.toEqual({ status: "opened" });
});

it("creates projects through the real flow with cancel, failure retry, and duplicate protection", async () => {
  const created = snapshot({ cwd: "C:\\work\\new", root: "C:\\work\\new" }, [
    project("C:\\work\\new", "C:\\work\\new"),
  ]);
  const pending = Promise.withResolvers<DesktopSnapshot>();
  let current = snapshot(null);
  const applied: DesktopSnapshot[] = [];
  const create = vi.fn(() => pending.promise);
  const createApi = api({ createProject: create });
  let controller: WelcomeController = new WelcomeController(createApi, {
    current: () => current,
    apply: (next) => {
      current = next;
      applied.push(next);
    },
  });
  const first = controller.createProject("fresh");
  await expect(controller.createProject("fresh")).resolves.toEqual({ status: "busy" });
  expect(create).toHaveBeenCalledTimes(1);
  expect(create).toHaveBeenCalledWith("fresh");
  pending.resolve(created);
  await expect(first).resolves.toEqual({ status: "success", snapshot: created });
  expect(applied).toEqual([created]);

  const cancelledSnapshot = snapshot(null);
  const cancelledApi = api({ createProject: vi.fn(async () => cancelledSnapshot) });
  controller = new WelcomeController(cancelledApi, {
    current: () => cancelledSnapshot,
    apply: () => {
      throw new Error("cancelled creation must not apply a snapshot");
    },
  });
  await expect(controller.createProject("cancelled")).resolves.toEqual({ status: "cancelled" });
  expect(controller.view()).toEqual({ busy: false, error: undefined, failed: undefined });

  let tries = 0;
  const retryApi = api({
    createProject: vi.fn(async (name: string) => {
      tries++;
      if (tries === 1) throw new Error("此目录已存在，请换一个项目名称。");
      expect(name).toBe("renamed");
      return created;
    }),
  });
  let retryCurrent = snapshot(null);
  controller = new WelcomeController(retryApi, {
    current: () => retryCurrent,
    apply: (next) => {
      retryCurrent = next;
    },
  });
  await expect(controller.createProject("fresh")).resolves.toEqual({
    status: "failed",
    message: "此目录已存在，请换一个项目名称。",
  });
  expect(controller.view()).toMatchObject({
    error: "此目录已存在，请换一个项目名称。",
    failed: undefined,
  });
  await expect(controller.createProject("renamed")).resolves.toEqual({
    status: "success",
    snapshot: created,
  });
  expect(retryApi.createProject).toHaveBeenCalledTimes(2);
  await expect(controller.createProject("   ")).resolves.toEqual({
    status: "failed",
    message: "请输入项目名称。",
  });
});

it("detects once, retries a failed check and shares Quick task discovery without opening accounts", async () => {
  const doc = new FakeDocument();
  const html = readFileSync(new URL("../desktop/index.html", import.meta.url), "utf8");
  for (const [, id] of html.matchAll(/\bid="([^"]+)"/g)) doc.register(id!);
  const get = (id: string) => doc.getElementById(id)!;
  const openAccounts = vi.fn();
  get("quota").hidden = true;
  get("toggle-quota").onclick = openAccounts;
  let state = snapshot(null);
  const agent = { id: "relay", label: "Relay", quotaTitle: "Relay", models: "catalog" } as const;
  const lightSetup = vi
    .fn<DesktopApi["lightSetup"]>()
    .mockRejectedValueOnce(new Error("private path"))
    .mockResolvedValue({ git: false, agents: [agent], destination: "" });
  const openResource = vi.fn<DesktopApi["openResource"]>().mockResolvedValue(undefined);
  vi.stubGlobal("document", doc);
  try {
    const welcome = mountWelcome(
      {
        ...api(),
        lightSetup,
        openResource,
        snapshot: async () => ({ ...state, agents: [agent] }),
      },
      {
        current: () => state,
        apply: (next) => {
          state = next;
        },
        pending: () => false,
        notice: vi.fn(),
      },
    );
    welcome.updateWelcome();
    welcome.updateWelcome();
    await vi.waitFor(() => expect(get("setup-title").textContent).toContain("重试"));
    expect(lightSetup).toHaveBeenCalledExactlyOnceWith(false);
    expect(get("setup-accounts").hidden).toBe(true);
    get("setup-guide").click();
    expect(openResource).toHaveBeenCalledWith("setup");
    get("setup-refresh").click();
    get("setup-refresh").click();
    await vi.waitFor(() => expect(get("setup-title").textContent).toBe("未找到 Git"));
    expect(lightSetup.mock.calls).toEqual([[false], [true]]);
    welcome.observeGit(true);
    expect(get("setup-title").textContent).toContain("Relay");
    expect(get("setup-refresh").hidden).toBe(true);
    expect(get("setup-accounts").hidden).toBe(false);
    expect(openAccounts).not.toHaveBeenCalled();
    get("setup-accounts").click();
    expect(openAccounts).toHaveBeenCalledOnce();
    get("quota").hidden = false;
    const refresh = vi.fn();
    get("refresh-quota").onclick = refresh;
    get("setup-accounts").click();
    expect(refresh).toHaveBeenCalledOnce();
    expect(openAccounts).toHaveBeenCalledOnce();
    expect(doc.activeElement).toBe(get("close-quota"));
    state.projects.push(project("root", "path"));
    welcome.updateWelcome();
    expect(get("welcome-setup").hidden).toBe(true);
    expect(get("welcome-recents").hidden).toBe(false);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("exposes project actions, recent projects and retry feedback on welcome", () => {
  const html = readFileSync(new URL("../desktop/index.html", import.meta.url), "utf8");
  const css = readFileSync(new URL("../desktop/styles.css", import.meta.url), "utf8");
  expect(html).toMatch(/id="compose"[^>]*class="welcome"/);
  expect(html).toContain("Ekiden");
  expect(html).toMatch(/id="pick-workspace"[^>]*>[\s\S]*?打开已有项目/);
  expect(html).toMatch(/id="new-project-welcome"[^>]*>[\s\S]*?新建项目/);
  expect(html).toContain('id="recent-projects"');
  expect(html).toContain('id="welcome-setup"');
  expect(html).toContain('id="setup-accounts"');
  expect(html).toContain('id="setup-guide"');
  expect(html).toContain('id="setup-refresh"');
  expect(html).toContain('id="welcome-error"');
  expect(html).toContain('id="welcome-retry"');
  expect(css).toMatch(
    /#chat-panel\[data-layout="welcome"\] \.compose-dock\s*\{[^}]*display:\s*none/,
  );
  expect(css).toMatch(/\.recent-projects\s*\{[^}]*max-height:[^}]*overflow-y:\s*auto/);
  expect(css).toMatch(/\.recent-project-path\s*\{[^}]*overflow-wrap:\s*anywhere/);
  expect(css).toMatch(/\.recent-project\s*\{[^}]*min-width:\s*0/);
  expect(css).toContain("@media (max-height: 640px)");
  expect(html).toContain('id="welcome-error" class="welcome-error" role="alert"');
  expect(css).toContain("button:focus-visible");
  expect(css).toContain('#chat-panel[data-layout="start"] .compose-dock');
  expect(chatPanelLayout({ workspace: false, selected: "draft:any", detail: false })).toBe(
    "welcome",
  );
  expect(chatPanelLayout({ workspace: true, selected: "draft:any", detail: false })).toBe("start");
  expect(navigationIntent(null, true)).toEqual({ chat: null, newChat: false });
  expect(navigationIntent(null, false)).toEqual({ chat: null, newChat: true });
  expect(navigationIntent("existing-chat", true)).toEqual({
    chat: "existing-chat",
    newChat: false,
  });
});

it("keeps the welcome origin intent even when a snapshot shows the opened project first", () => {
  const raced = snapshot({ cwd: "C:\\work\\project", root: "C:\\work\\project" });
  expect(raced.workspace).not.toBeNull();
  // Main captured the intent while the requesting window was still welcome,
  // before attaching the project and before the target renderer could sync.
  expect(navigationIntent(null, true)).toEqual({ chat: null, newChat: false });
  expect(navigationIntent("existing-chat", true)).toEqual({
    chat: "existing-chat",
    newChat: false,
  });
  // Explicit project navigation from an existing project still starts a new chat.
  expect(navigationIntent(null, false)).toEqual({ chat: null, newChat: true });
});

it("keeps a restored new-chat draft when a recent project is opened", async () => {
  const base = realpathSync(tmpdir());
  const fixture = mkdtempSync(join(base, "ekiden-welcome-draft-"));
  const state = join(fixture, "state");
  const calls: string[] = [];
  const worker: Unregistered = {
    probe: async () => {
      calls.push("probe");
      throw new Error("Unexpected probe");
    },
    run: async () => {
      calls.push("run");
      throw new Error("Unexpected model turn");
    },
  };
  const adapters = registered({ codex: worker, opencode: worker, zcode: worker });
  let controller = new DesktopController(new Store(state), adapters);
  try {
    const cwd = await createGitProject(fixture, "project", AbortSignal.timeout(15_000));
    await controller.select(cwd);
    controller.changeChat({
      root: workspaceKey(cwd),
      chat: "draft:restored",
      change: { draft: "恢复的草稿内容" },
    });
    await controller.close();

    controller = new DesktopController(new Store(state), adapters);
    const welcomeView = controller.view();
    expect(welcomeView.workspace).toBeNull();
    expect(recentProjects(welcomeView.projects).map((entry) => entry.name)).toEqual(["project"]);
    const root = welcomeView.projects[0]?.root ?? "";
    const recent = new WelcomeController(
      api({
        navigate: async (input) => {
          const target = controller.view().projects.find((item) => item.root === input.root);
          if (!target) throw new Error("未找到项目");
          await controller.select(target.cwd);
        },
      }),
      {
        current: () => controller.view(),
        apply: () => {
          throw new Error("navigate attaches through the main process");
        },
      },
    );
    await expect(recent.openRecent(root)).resolves.toEqual({ status: "opened" });
    const opened = controller.view();
    expect(workspaceKey(opened.workspace?.root ?? "")).toBe(workspaceKey(cwd));
    expect(opened.projects.find((entry) => entry.current)?.drafts).toEqual([
      { id: "draft:restored", draft: "恢复的草稿内容" },
    ]);
    expect(navigationIntent(null, true)).toEqual({ chat: null, newChat: false });
    expect(calls).toEqual([]);
  } finally {
    await controller.close();
    if (dirname(fixture) === base && basename(fixture).startsWith("ekiden-welcome-draft-"))
      rmSync(fixture, { recursive: true, force: true });
  }
}, 30_000);

it("lists real local project records with same-name paths while preserving existing project layout", async () => {
  const base = realpathSync(tmpdir());
  const fixture = mkdtempSync(join(base, "ekiden-welcome-"));
  const state = join(fixture, "state");
  const calls: string[] = [];
  const worker: Unregistered = {
    probe: async () => {
      calls.push("probe");
      throw new Error("Unexpected probe");
    },
    run: async () => {
      calls.push("run");
      throw new Error("Unexpected model turn");
    },
  };
  const adapters = registered({ codex: worker, opencode: worker, zcode: worker });
  let controller = new DesktopController(new Store(state), adapters);
  try {
    const teamA = join(fixture, "team-a");
    const teamB = join(fixture, "team-b");
    mkdirSync(teamA);
    mkdirSync(teamB);
    const signal = AbortSignal.timeout(15_000);
    const first = await createGitProject(teamA, "shared", signal);
    const second = await createGitProject(teamB, "shared", signal);
    await expect(createGitProject(teamA, "shared", signal)).rejects.toThrow(/已存在/);

    const empty = controller.view();
    expect(empty.workspace).toBeNull();
    expect(empty.projects).toEqual([]);
    expect(recentProjects(empty.projects)).toEqual([]);

    await controller.select(first);
    controller.changeChat({
      root: workspaceKey(first),
      chat: "draft:welcome-regression",
      change: { draft: "保留的草稿" },
    });
    await controller.close();
    controller = new DesktopController(new Store(state), adapters);
    await controller.select(second);
    const view = controller.view();
    expect(workspaceKey(view.workspace?.root ?? "")).toBe(workspaceKey(second));
    const recents = recentProjects(view.projects);
    expect(recents.map((entry) => entry.name)).toEqual(["shared", "shared"]);
    expect(recents.map((entry) => entry.path)).toEqual(expect.arrayContaining([first, second]));
    expect(new Set(recents.map((entry) => entry.path)).size).toBe(2);
    expect(recents.find((entry) => entry.path === second)?.root).not.toBe(
      recents.find((entry) => entry.path === first)?.root,
    );
    expect(
      chatPanelLayout({
        workspace: !!view.workspace,
        selected: "draft:welcome-regression",
        detail: false,
      }),
    ).toBe("start");
    expect(
      chatPanelLayout({ workspace: !!view.workspace, selected: "existing", detail: false }),
    ).toBe("loading");
    expect(
      chatPanelLayout({ workspace: !!view.workspace, selected: "existing", detail: true }),
    ).toBe("thread");
    expect(calls).toEqual([]);

    const cancelController = new DesktopController(
      new Store(join(fixture, "cancel-state")),
      adapters,
    );
    try {
      const cancelledView = () => cancelController.view();
      const cancelledController = new WelcomeController(
        api({
          chooseWorkspace: vi.fn(async () => cancelledView()),
          createProject: vi.fn(async () => cancelledView()),
        }),
        {
          current: cancelledView,
          apply: () => {
            throw new Error("cancel must not apply");
          },
        },
      );
      await expect(cancelledController.chooseWorkspace()).resolves.toEqual({ status: "cancelled" });
      await expect(cancelledController.createProject("not-created")).resolves.toEqual({
        status: "cancelled",
      });
      expect(cancelController.view().projects).toEqual([]);
    } finally {
      await cancelController.close();
    }
    expect(controller.view().projects).toHaveLength(2);
  } finally {
    await controller.close();
    if (dirname(fixture) === base && basename(fixture).startsWith("ekiden-welcome-"))
      rmSync(fixture, { recursive: true, force: true });
  }
}, 30_000);
