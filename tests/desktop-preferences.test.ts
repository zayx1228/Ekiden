import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { registered } from "./helpers/agents.js";
import { FakeDocument } from "./helpers/desktop-dom.js";
import type { AgentStatus } from "../src/adapters/types.js";
import { DesktopController } from "../src/desktop/controller.js";
import { shouldSendOnEnter } from "../src/desktop/composer-send.js";
import { trackFocusInput } from "../src/desktop/elements.js";
import { Store } from "../src/store.js";
import { workspaceKey } from "../src/workspace.js";

it("keeps one settings button in the sidebar and a separate chat skill picker", () => {
  const html = readFileSync("desktop/index.html", "utf8");
  const footer = html.match(/<footer class="sidebar-footer">([\s\S]*?)<\/footer>/)?.[1] ?? "";
  expect(footer.match(/<button\b/g)).toHaveLength(1);
  expect(footer).toContain('id="open-settings"');
  expect(html).toContain('data-section="skills"');
  expect(html).toContain('id="compose-skills"');
  expect(html).not.toContain('data-section="agents"');
  expect(html).not.toContain('id="nav-chat"');
  expect(html).not.toContain('id="context-project"');
  expect(html).toContain('<span id="workspace-name"');
  expect(html).toContain('<span id="git-branch"');
  expect(html).toContain('id="view-chat"');
});

it("keeps pointer focus quiet after Escape and typing, then restores keyboard navigation", () => {
  const doc = new FakeDocument();
  const root = doc.createElement("html");
  trackFocusInput(Object.assign(doc, { documentElement: root }) as unknown as Document);
  const pointer = () => root.getAttribute("data-pointer-focus") !== null;
  const trigger = Object.assign(doc.register("open-settings", "button"), { matches: () => false });
  trigger.focus();
  doc.dispatch("pointerdown");
  expect(doc.dispatch("keydown", { key: "Escape" }).prevented).toBe(false);
  expect(pointer()).toBe(true);
  expect(doc.activeElement).toBe(trigger);
  const search = Object.assign(doc.register("skill-search", "input"), { matches: () => true });
  search.focus();
  doc.dispatch("keydown", { key: "a" });
  doc.dispatch("keydown", { key: "ArrowLeft" });
  doc.dispatch("keydown", { key: "Tab", isComposing: true });
  expect(pointer()).toBe(true);
  expect(doc.dispatch("keydown", { key: "Tab", shiftKey: true }).prevented).toBe(false);
  expect(pointer()).toBe(false);
  expect(doc.activeElement).toBe(search);
  trigger.focus();
  doc.dispatch("pointerdown");
  expect(pointer()).toBe(true);
  doc.dispatch("keydown", { key: "ArrowDown" });
  expect(pointer()).toBe(false);
});

function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), "ekiden-preferences-"));
  const root = workspaceKey(cwd);
  return { cwd, root, cleanup: () => rmSync(cwd, { recursive: true, force: true }) };
}

it("migrates existing projects, archives the current one, and preserves files and drafts through removal", async () => {
  const { cwd, root, cleanup } = fixture();
  const db = new DatabaseSync(join(cwd, "runs.sqlite"));
  db.exec("CREATE TABLE desktop_projects (root TEXT PRIMARY KEY, cwd TEXT NOT NULL)");
  db.prepare("INSERT INTO desktop_projects VALUES (?,?)").run(root, cwd);
  db.close();
  const file = join(cwd, "important.txt");
  writeFileSync(file, "keep me");
  const store = new Store(cwd);
  const controller = new DesktopController(store, {});
  try {
    expect(store.savedProjects()).toEqual([{ cwd, root }]);
    controller.attach({ cwd, root: cwd });
    controller.changeChat({ root, chat: "draft:demo", change: { draft: "unsent" } });
    expect(controller.changeProject({ root, action: "archive" })).toMatchObject({
      workspace: null,
      projects: [],
      archivedProjects: [{ root, cwd }],
    });
    expect(store.savedProjects()).toEqual([]);
    expect(() => controller.changeProject({ root, action: "archive" })).toThrow();
    expect(
      controller.changeProject({ root, action: "restore" }).projects[0]?.drafts[0]?.draft,
    ).toBe("unsent");
    controller.changeProject({ root, action: "archive" });
    expect(controller.changeProject({ root, action: "remove" })).toMatchObject({
      projects: [],
      archivedProjects: [],
    });
    expect(() => controller.changeProject({ root, action: "restore" })).toThrow();
    expect(() => controller.changeProject({ root, action: "delete" })).toThrow();
    expect(readFileSync(file, "utf8")).toBe("keep me");
    controller.attach({ cwd, root: cwd });
    expect(controller.view().projects[0]?.drafts[0]?.draft).toBe("unsent");
    expect(controller.changeProject({ root, action: "remove" }).workspace).toBeNull();
  } finally {
    await controller.close();
    cleanup();
  }
});

it("allows project archival during a background quota refresh and ignores its stale completion", async () => {
  const { cwd, root, cleanup } = fixture();
  const store = new Store(cwd);
  const pending = Promise.withResolvers<AgentStatus>();
  const probe = vi.fn(() => pending.promise);
  const controller = new DesktopController(store, registered({ codex: { probe, run: vi.fn() } }), {
    cwd,
    root: cwd,
  });
  try {
    const refresh = controller.quotas();
    expect(probe).toHaveBeenCalledOnce();
    expect(controller.changeProject({ root, action: "archive" }).workspace).toBeNull();
    pending.resolve({
      version: "mock",
      authenticated: true,
      models: [],
      quota: { status: "ok", windows: [] },
    });
    await refresh;
    expect(controller.view().projects).toHaveLength(0);
    expect(controller.view().archivedProjects).toEqual([{ root, cwd }]);
  } finally {
    pending.reject(new Error("Finished"));
    await controller.close();
    cleanup();
  }
});

it("protects active edits and unsettled worktrees while changing unrelated project visibility", async () => {
  const { cwd, root, cleanup } = fixture();
  const store = new Store(cwd);
  try {
    store.rememberProject(root, cwd);
    store.rememberProject("other", "other");
    await store.editWorkspace(root, async () => {
      expect(() => store.changeProject({ root, action: "remove" })).toThrow();
      store.changeProject({ root: "other", action: "archive" });
    });
    const db = new DatabaseSync(join(cwd, "runs.sqlite"));
    db.prepare("INSERT INTO runs (id,root,project_root,data) VALUES ('a','tree',?,'{}')").run(root);
    db.exec("INSERT INTO attempts VALUES ('b','a','uncertain','{}')");
    db.close();
    expect(() => store.changeProject({ root, action: "archive" })).toThrow();
    expect(store.savedProjects()).toEqual([{ root, cwd }]);
  } finally {
    store.close();
    cleanup();
  }
});

it("merges validated per-user preferences between windows and preserves them on restart", () => {
  const { cwd, cleanup } = fixture();
  const a = new Store(cwd);
  const b = new Store(cwd);
  try {
    a.updatePreferences({ language: "en", reopen: false });
    b.updatePreferences({ theme: "dark", sendWith: "modifier" });
    expect(a.preferences()).toEqual({
      language: "en",
      reopen: false,
      theme: "dark",
      sendWith: "modifier",
      predictions: "inline",
    });
    b.updatePreferences({ predictions: "off" });
    expect(a.preferences().predictions).toBe("off");
    expect(() => b.updatePreferences({ predictions: "always" })).toThrow();
    expect(() => b.updatePreferences({ theme: "purple" })).toThrow();
    expect(() => a.updatePreferences({ env: "secret" })).toThrow();
    const reopened = new Store(cwd);
    try {
      expect(reopened.preferences()).toEqual(a.preferences());
    } finally {
      reopened.close();
    }
  } finally {
    a.close();
    b.close();
    cleanup();
  }
});

it("requires a modifier only when requested, leaving IME and newline shortcuts intact", () => {
  const enter = { key: "Enter", preventDefault: () => {} };
  expect(shouldSendOnEnter(enter, false, true)).toBe(false);
  expect(shouldSendOnEnter({ ...enter, metaKey: true }, false, true)).toBe(true);
  expect(shouldSendOnEnter({ ...enter, ctrlKey: true }, false, true)).toBe(true);
  expect(shouldSendOnEnter({ ...enter, ctrlKey: true }, true, true)).toBe(false);
  expect(shouldSendOnEnter({ ...enter, metaKey: true, shiftKey: true }, false, true)).toBe(false);
});
