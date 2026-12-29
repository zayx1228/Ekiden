/// <reference lib="dom" />

import { readFileSync } from "node:fs";

import { afterEach, expect, it, vi } from "vitest";

import type { ProjectChats } from "../src/desktop/contracts.js";
import { sidebarDraftMarkers } from "../src/desktop/navigation-model.js";
import {
  captureSidebarViewState,
  restoreSidebarViewState,
  showSidebarView,
  type SidebarViewControls,
} from "../src/desktop/panel-navigation.js";
import {
  SEARCH_SELECTED_ATTRIBUTE,
  collectSearchResults,
  defaultSearchResult,
  mountSearch,
  searchResultKey,
  type SearchController,
} from "../src/desktop/search.js";
import { createSidebar, mountRailTooltips } from "../src/desktop/sidebar.js";
import type { ChatHead } from "../src/store.js";

type Listener = (event: unknown) => void;

function matchesSimple(element: FakeElement, selector: string) {
  let rest = selector.trim();
  const tag = rest.match(/^[a-zA-Z][\w-]*/)?.[0];
  if (tag) {
    if (element.tagName.toLowerCase() !== tag.toLowerCase()) return false;
    rest = rest.slice(tag.length);
  }
  const classes = [...rest.matchAll(/\.([\w-]+)/g)].map((match) => match[1]!);
  if (rest.replace(/\.[\w-]+/g, "") !== "") return false;
  return classes.every((name) => element.className.split(/\s+/).includes(name));
}

class FakeElement {
  readonly tagName: string;
  id = "";
  className = "";
  type = "";
  title = "";
  hidden = false;
  open = false;
  disabled = false;
  textContent: string | null = "";
  value = "";
  scrollTop = 0;
  inDocument = false;
  parentElement: FakeElement | null = null;
  readonly children: FakeElement[] = [];
  readonly dataset: Record<string, string | undefined> = {};
  readonly attributes = new Map<string, string>();
  readonly listeners = new Map<string, Listener[]>();
  private readonly scrollCalls: Array<ScrollIntoViewOptions | undefined> = [];
  focusCalls = 0;
  selectCalls = 0;
  onclick: ((event?: unknown) => void) | null = null;
  oncontextmenu: ((event: unknown) => void) | null = null;

  constructor(
    readonly owner: FakeDocument,
    tag: string,
  ) {
    this.tagName = tag;
  }

  get childElementCount() {
    return this.children.length;
  }

  get classList() {
    const tokens = () => this.className.split(/\s+/).filter(Boolean);
    const write = (names: string[]) => {
      this.className = [...new Set(names)].join(" ");
    };
    return {
      add(...names: string[]) {
        write([...tokens(), ...names]);
      },
      remove(...names: string[]) {
        write(tokens().filter((name) => !names.includes(name)));
      },
      contains(name: string) {
        return tokens().includes(name);
      },
      toggle(name: string, force?: boolean) {
        const present = tokens().includes(name);
        const next = force ?? !present;
        if (next) write([...tokens(), name]);
        else write(tokens().filter((item) => item !== name));
        return next;
      },
    };
  }

  hasChildNodes() {
    return this.children.length > 0;
  }

  get isConnected() {
    if (this.inDocument) return true;
    let current = this.parentElement;
    while (current) {
      if (current.inDocument) return true;
      current = current.parentElement;
    }
    return false;
  }

  append(...nodes: FakeElement[]) {
    for (const child of nodes) this.appendChild(child);
  }

  appendChild(child: FakeElement) {
    if (child.parentElement) child.parentElement.removeChild(child);
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  removeChild(child: FakeElement) {
    const index = this.children.indexOf(child);
    if (index >= 0) this.children.splice(index, 1);
    if (child.parentElement === this) child.parentElement = null;
    return child;
  }

  replaceChildren(...nodes: FakeElement[]) {
    for (const child of [...this.children]) {
      child.parentElement = null;
    }
    this.children.length = 0;
    this.append(...nodes);
  }

  querySelectorAll(selector: string): FakeElement[] {
    const selectors = selector
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean);
    const found: FakeElement[] = [];
    const visit = (node: FakeElement) => {
      for (const child of node.children) {
        if (selectors.some((part) => matchesSimple(child, part))) found.push(child);
        visit(child);
      }
    };
    visit(this);
    return found;
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }

  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }

  removeAttribute(name: string) {
    this.attributes.delete(name);
  }

  addEventListener(type: string, listener: Listener) {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  dispatch(type: string, event: unknown) {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }

  click() {
    const event = { preventDefault() {}, stopPropagation() {} };
    this.dispatch("click", event);
    this.onclick?.(event);
  }

  focus() {
    this.focusCalls++;
    this.owner.activeElement = this;
  }

  blur() {
    if (this.owner.activeElement === this) this.owner.activeElement = this.owner.body;
  }

  select() {
    this.selectCalls++;
  }

  getClientRects() {
    return this.hidden ? [] : [{ width: 1, height: 1 }];
  }

  scrollIntoView(options?: ScrollIntoViewOptions) {
    this.scrollCalls.push(options);
  }

  scrollCallsCount() {
    return this.scrollCalls.length;
  }

  lastScrollCall() {
    return this.scrollCalls.at(-1);
  }
}

class FakeDocument {
  readonly body = new FakeElement(this, "body");
  readonly documentElement = this.body;
  activeElement: FakeElement;
  private readonly ids = new Map<string, FakeElement>();

  constructor() {
    this.body.inDocument = true;
    this.activeElement = this.body;
  }

  add(id: string, tag: string) {
    const element = new FakeElement(this, tag);
    element.id = id;
    element.inDocument = true;
    this.ids.set(id, element);
    return element;
  }

  createElement(tag: string) {
    return new FakeElement(this, tag);
  }

  createElementNS(_namespace: string, tag: string) {
    return new FakeElement(this, tag);
  }

  getElementById(id: string) {
    return this.ids.get(id) ?? null;
  }
}

function installDocument() {
  const doc = new FakeDocument();
  vi.stubGlobal("document", doc);
  return doc;
}

type KeyOptions = Partial<{
  isComposing: boolean;
  keyCode: number;
  repeat: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
}>;

function keyEvent(key: string, options: KeyOptions = {}) {
  return {
    key,
    isComposing: options.isComposing ?? false,
    keyCode: options.keyCode ?? 0,
    repeat: options.repeat ?? false,
    ctrlKey: options.ctrlKey ?? false,
    metaKey: options.metaKey ?? false,
    altKey: options.altKey ?? false,
    defaultPrevented: false,
    propagationStopped: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {
      this.propagationStopped = true;
    },
  };
}

function addResult(
  doc: FakeDocument,
  container: FakeElement,
  kind: "project" | "chat",
  root: string,
  chat: string | undefined,
  onClick: () => void,
) {
  const button = doc.createElement("button");
  button.className = kind === "project" ? "project-title" : "chat-row";
  button.dataset.root = root;
  if (chat !== undefined) button.dataset.chat = chat;
  button.onclick = onClick;
  container.append(button);
  return button;
}

function selectedButtons(container: FakeElement) {
  return container
    .querySelectorAll(".project-title, .chat-row")
    .filter((button) => button.getAttribute(SEARCH_SELECTED_ATTRIBUTE) === "true");
}

function setupSearch(
  options: {
    query?: string;
    results?: Array<{ kind: "project" | "chat"; root: string; chat?: string; id?: string }>;
    render?: (
      doc: FakeDocument,
      projects: FakeElement,
      archives: FakeElement,
      onClick: (id: string) => void,
    ) => void;
  } = {},
) {
  const doc = installDocument();
  const projects = doc.add("projects", "nav");
  const archives = doc.add("archives", "nav");
  const filter = doc.add("chat-filter", "input");
  filter.hidden = true;
  const toggle = doc.add("search-toggle", "button");
  toggle.setAttribute("aria-expanded", "false");
  const task = doc.add("task", "textarea");
  const opened: string[] = [];
  const onClick = (id: string) => opened.push(id);
  const results = options.results ?? [];
  const render =
    options.render ??
    ((
      targetDoc: FakeDocument,
      projectRoot: FakeElement,
      archiveRoot: FakeElement,
      open: (id: string) => void,
    ) => {
      projectRoot.replaceChildren();
      archiveRoot.replaceChildren();
      for (const result of results) {
        addResult(targetDoc, projectRoot, result.kind, result.root, result.chat, () =>
          open(result.id ?? result.chat ?? result.root),
        );
      }
    });
  const onQueryChange = vi.fn(() => render(doc, projects, archives, onClick));
  const search = mountSearch({
    filter: filter as unknown as HTMLInputElement,
    projects: projects as unknown as HTMLElement,
    archives: archives as unknown as HTMLElement,
    toggle: toggle as unknown as HTMLButtonElement,
    onQueryChange,
    fallbackFocus: () => task as unknown as HTMLElement,
  });
  if (options.query !== undefined) filter.value = options.query;
  render(doc, projects, archives, onClick);
  return { doc, projects, archives, filter, toggle, task, opened, onQueryChange, search };
}

function makeChat(
  id: string,
  title: string,
  order: number,
  extra: Partial<ChatHead> = {},
): ChatHead {
  return {
    id,
    conversationId: id,
    conversationTitle: title,
    status: "succeeded",
    locked: false,
    order,
    pinned: false,
    archived: false,
    ...extra,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("shows one rail hint on deliberate hover or keyboard focus and cancels stale hints", () => {
  vi.useFakeTimers();
  const doc = installDocument();
  const events = new EventTarget();
  const button = Object.assign(doc.add("view-git", "button"), {
    title: "源代码管理 · ⇧⌘G",
    ariaDescription: "查看 Git 差异",
    matches: (selector: string) => selector === ":focus-visible",
    getBoundingClientRect: () => ({ left: 680, bottom: 43, width: 32 }),
  });
  const tip = Object.assign(doc.add("rail-tooltip", "div"), {
    offsetWidth: 210,
    style: { left: "", top: "" },
    matches: () => tip.open,
    showPopover: () => (tip.open = true),
    hidePopover: () => (tip.open = false),
  });
  Object.assign(doc, {
    querySelectorAll: () => [button],
    addEventListener: events.addEventListener.bind(events),
  });
  vi.stubGlobal("window", Object.assign(events, { innerWidth: 720, setTimeout, clearTimeout }));
  mountRailTooltips();
  button.dispatch("pointerenter", { pointerType: "mouse" });
  expect(tip.open).toBe(false);
  button.dispatch("pointerleave", {});
  vi.runAllTimers();
  expect(tip.open).toBe(false);
  button.dispatch("pointerenter", { pointerType: "mouse" });
  vi.runAllTimers();
  expect(tip.open).toBe(true);
  expect(button.getAttribute("aria-describedby")).toBe(tip.id);
  expect(tip.children.map((item) => item.textContent)).toEqual([
    "源代码管理",
    "查看 Git 差异",
    "⇧⌘G",
  ]);
  expect(parseInt(tip.style.left) + tip.offsetWidth).toBeLessThan(720);
  events.dispatchEvent(Object.assign(new Event("keydown"), { key: "Escape" }));
  expect(tip.open).toBe(false);
  expect(button.getAttribute("aria-describedby")).toBeNull();
  button.dispatch("focus", {});
  expect(tip.open).toBe(true);
  button.click();
  expect(tip.open).toBe(false);
});

it("moves selection with arrow keys, keeps it visible, and opens once on Enter", () => {
  const { doc, projects, filter, toggle, task, opened, search } = setupSearch({
    query: "同名",
    results: [
      { kind: "project", root: "C:\\team-a\\app" },
      { kind: "chat", root: "C:\\team-a\\app", chat: "chat-a" },
      { kind: "project", root: "C:\\team-b\\app" },
      { kind: "chat", root: "C:\\team-b\\app", chat: "chat-b" },
    ],
  });
  const rows = collectSearchResults(
    projects as unknown as HTMLElement,
    doc.add("empty-archives", "nav") as unknown as HTMLElement,
  );
  expect(rows).toHaveLength(4);
  expect(rows.map((row) => searchResultKey(row))).toEqual([
    "project:C:\\team-a\\app",
    "chat:C:\\team-a\\app:chat-a",
    "project:C:\\team-b\\app",
    "chat:C:\\team-b\\app:chat-b",
  ]);
  expect(defaultSearchResult(rows)?.dataset.chat).toBe("chat-a");

  task.focus();
  search.open();
  expect(search.isOpen()).toBe(true);
  expect(filter.hidden).toBe(false);
  expect(doc.activeElement).toBe(filter);
  expect(filter.selectCalls).toBe(1);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(selectedButtons(projects).map((button) => button.dataset.chat)).toEqual(["chat-a"]);
  const firstChatRow = rows[1]! as unknown as FakeElement;
  expect(firstChatRow.lastScrollCall()).toEqual({ block: "nearest" });

  const down = keyEvent("ArrowDown");
  filter.dispatch("keydown", down);
  expect(down.defaultPrevented).toBe(true);
  expect(
    selectedButtons(projects).map((button) => searchResultKey(button as unknown as HTMLElement)),
  ).toEqual(["project:C:\\team-b\\app"]);
  expect(firstChatRow.getAttribute(SEARCH_SELECTED_ATTRIBUTE)).toBeNull();
  expect((rows[2]! as unknown as FakeElement).scrollCallsCount()).toBe(1);

  filter.dispatch("keydown", keyEvent("ArrowDown"));
  expect(selectedButtons(projects).map((button) => button.dataset.chat)).toEqual(["chat-b"]);
  filter.dispatch("keydown", keyEvent("ArrowDown"));
  expect(selectedButtons(projects).map((button) => button.dataset.chat)).toEqual(["chat-b"]);
  filter.dispatch("keydown", keyEvent("ArrowUp"));
  expect(
    selectedButtons(projects).map((button) => searchResultKey(button as unknown as HTMLElement)),
  ).toEqual(["project:C:\\team-b\\app"]);

  filter.dispatch("keydown", keyEvent("ArrowDown"));
  expect(opened).toEqual([]);
  const repeat = keyEvent("Enter", { repeat: true });
  filter.dispatch("keydown", repeat);
  expect(repeat.defaultPrevented).toBe(true);
  expect(opened).toEqual([]);
  filter.dispatch("keydown", keyEvent("Enter"));
  expect(opened).toEqual(["chat-b"]);
  filter.dispatch("keydown", keyEvent("Enter", { repeat: true }));
  expect(opened).toEqual(["chat-b"]);

  const selected = (rows[3]! as unknown as FakeElement).lastScrollCall();
  expect(selected).toEqual({ block: "nearest" });
});

it("keeps selection valid across query changes, refreshes, and empty results", () => {
  const doc = installDocument();
  const projects = doc.add("projects", "nav");
  const archives = doc.add("archives", "nav");
  const filter = doc.add("chat-filter", "input");
  filter.hidden = true;
  const toggle = doc.add("search-toggle", "button");
  const task = doc.add("task", "textarea");
  let current: Array<{ root: string; chat: string; title: number }> = [];
  const opened: string[] = [];
  const render = () => {
    projects.replaceChildren();
    archives.replaceChildren();
    current.forEach((item, index) => {
      const button = addResult(doc, projects, "chat", item.root, item.chat, () => {
        opened.push(item.chat);
        search.close(false);
      });
      button.title = String(item.title);
      button.textContent = String(index);
    });
  };
  const search = mountSearch({
    filter: filter as unknown as HTMLInputElement,
    projects: projects as unknown as HTMLElement,
    archives: archives as unknown as HTMLElement,
    toggle: toggle as unknown as HTMLButtonElement,
    onQueryChange: render,
    fallbackFocus: () => task as unknown as HTMLElement,
  });
  current = [
    { root: "root-a", chat: "chat-1", title: 1 },
    { root: "root-a", chat: "chat-2", title: 1 },
  ];
  render();
  search.open();
  filter.value = "初始";
  filter.dispatch("input", {});
  expect(selectedButtons(projects).map((button) => button.dataset.chat)).toEqual(["chat-1"]);

  filter.dispatch("keydown", keyEvent("ArrowDown"));
  expect(selectedButtons(projects).map((button) => button.dataset.chat)).toEqual(["chat-2"]);
  const oldSecond = projects.querySelectorAll(".chat-row")[1]!;
  const oldClick = vi.fn();
  oldSecond.onclick = oldClick;

  current = [
    { root: "root-a", chat: "chat-1", title: 2 },
    { root: "root-b", chat: "chat-3", title: 2 },
  ];
  filter.value = "变化";
  filter.dispatch("input", {});
  expect(oldSecond.isConnected).toBe(false);
  expect(selectedButtons(projects).map((button) => button.dataset.chat)).toEqual(["chat-1"]);
  expect(oldClick).not.toHaveBeenCalled();

  filter.dispatch("keydown", keyEvent("ArrowDown"));
  expect(selectedButtons(projects).map((button) => button.dataset.chat)).toEqual(["chat-3"]);
  const selectedBeforeRefresh = projects.querySelectorAll(".chat-row")[1]!;
  expect(selectedBeforeRefresh.dataset.chat).toBe("chat-3");

  // Refreshing the same results keeps the selected identity on the new row.
  current = [
    { root: "root-a", chat: "chat-1", title: 3 },
    { root: "root-b", chat: "chat-3", title: 3 },
  ];
  render();
  search.sync();
  expect(selectedBeforeRefresh.isConnected).toBe(false);
  const refreshed = projects.querySelectorAll(".chat-row")[1]!;
  expect(selectedButtons(projects)).toEqual([refreshed]);
  expect(refreshed.dataset.chat).toBe("chat-3");
  filter.dispatch("keydown", keyEvent("Enter"));
  expect(opened).toEqual(["chat-3"]);

  // Empty results clear the selection and never activate a stale old row.
  const stale = refreshed;
  current = [];
  search.open();
  filter.value = "空";
  filter.dispatch("input", {});
  expect(selectedButtons(projects)).toEqual([]);
  expect(projects.childElementCount).toBe(0);
  filter.dispatch("keydown", keyEvent("ArrowDown"));
  filter.dispatch("keydown", keyEvent("Enter"));
  expect(opened).toEqual(["chat-3"]);
  expect(stale.isConnected).toBe(false);
  expect(oldClick).not.toHaveBeenCalled();

  // Escape still closes and clears the query when no result matches.
  const escape = keyEvent("Escape");
  filter.dispatch("keydown", escape);
  expect(escape.defaultPrevented).toBe(true);
  expect(escape.propagationStopped).toBe(true);
  expect(search.isOpen()).toBe(false);
  expect(filter.value).toBe("");
  expect(filter.hidden).toBe(true);
  expect(doc.activeElement).toBe(task);
});

it("preserves selection identity when results refresh with the same identity", () => {
  const { doc, projects, filter, search, opened } = setupSearch({
    query: "会话",
    results: [
      { kind: "chat", root: "root-a", chat: "chat-1", id: "chat-1" },
      { kind: "chat", root: "root-a", chat: "chat-2", id: "chat-2" },
    ],
  });
  search.open();
  filter.dispatch("keydown", keyEvent("ArrowDown"));
  expect(selectedButtons(projects).map((button) => button.dataset.chat)).toEqual(["chat-2"]);

  projects.replaceChildren();
  const fresh = addResult(doc, projects, "chat", "root-a", "chat-2", () => opened.push("fresh"));
  const first = addResult(doc, projects, "chat", "root-a", "chat-1", () => opened.push("first"));
  expect(first).toBeTruthy();
  search.sync();
  expect(selectedButtons(projects)).toEqual([fresh]);
  expect(fresh.lastScrollCall()).toEqual({ block: "nearest" });
  filter.dispatch("keydown", keyEvent("Enter"));
  expect(opened).toEqual(["fresh"]);
});

it("ignores navigation, Enter, and Escape while a Chinese IME is composing", () => {
  const { projects, filter, task, opened, search } = setupSearch({
    query: "中文",
    results: [
      { kind: "chat", root: "root-a", chat: "chat-1", id: "chat-1" },
      { kind: "chat", root: "root-a", chat: "chat-2", id: "chat-2" },
    ],
  });
  task.focus();
  filter.focus();
  search.open();
  expect(selectedButtons(projects).map((button) => button.dataset.chat)).toEqual(["chat-1"]);

  filter.dispatch("compositionstart", {});
  const composingEscape = keyEvent("Escape", { isComposing: true, keyCode: 229 });
  filter.dispatch("keydown", composingEscape);
  expect(composingEscape.defaultPrevented).toBe(false);
  expect(search.isOpen()).toBe(true);
  expect(filter.hidden).toBe(false);

  const composingDown = keyEvent("ArrowDown", { isComposing: true, keyCode: 229 });
  filter.dispatch("keydown", composingDown);
  expect(composingDown.defaultPrevented).toBe(false);
  expect(selectedButtons(projects).map((button) => button.dataset.chat)).toEqual(["chat-1"]);

  const composingEnter = keyEvent("Enter", { isComposing: true, keyCode: 229 });
  filter.dispatch("keydown", composingEnter);
  expect(composingEnter.defaultPrevented).toBe(false);
  expect(opened).toEqual([]);

  filter.dispatch("compositionend", {});
  filter.dispatch("keydown", keyEvent("ArrowDown"));
  expect(selectedButtons(projects).map((button) => button.dataset.chat)).toEqual(["chat-2"]);
  filter.dispatch("keydown", keyEvent("Enter"));
  expect(opened).toEqual(["chat-2"]);

  filter.dispatch("compositionstart", {});
  filter.dispatch("keydown", keyEvent("Escape", { isComposing: true }));
  expect(search.isOpen()).toBe(true);
  filter.dispatch("compositionend", {});
  const keyCodeOnly = keyEvent("Enter", { keyCode: 229 });
  filter.dispatch("keydown", keyCodeOnly);
  expect(opened).toEqual(["chat-2"]);
  filter.dispatch("keydown", keyEvent("Escape"));
  expect(search.isOpen()).toBe(false);
});

it("restores focus to the original trigger on Escape without changing draft text", () => {
  const doc = installDocument();
  const projects = doc.add("projects", "nav");
  const archives = doc.add("archives", "nav");
  const filesPanel = doc.add("files-panel", "section");
  const historyPanel = doc.add("history-panel", "section");
  filesPanel.hidden = false;
  historyPanel.hidden = true;
  const filter = doc.add("chat-filter", "input");
  filter.hidden = true;
  const toggle = doc.add("search-toggle", "button");
  toggle.setAttribute("aria-expanded", "false");
  const task = doc.add("task", "textarea");
  const editor = doc.add("editor", "div");
  const terminal = doc.add("terminal", "textarea");
  const onQueryChange = vi.fn();
  const onOpen = vi.fn(() => {
    // Mirrors workbench.history(): show the history sidebar without hiding the editor.
    filesPanel.hidden = true;
    historyPanel.hidden = false;
  });
  const search = mountSearch({
    filter: filter as unknown as HTMLInputElement,
    projects: projects as unknown as HTMLElement,
    archives: archives as unknown as HTMLElement,
    toggle: toggle as unknown as HTMLButtonElement,
    onQueryChange,
    onOpen,
    fallbackFocus: () => task as unknown as HTMLElement,
  });
  task.value = "未发送草稿\n第二行";
  const triggers: Array<{ trigger: FakeElement; value?: string }> = [
    { trigger: task, value: "未发送草稿\n第二行" },
    { trigger: editor },
    { trigger: terminal },
  ];
  for (const [index, { trigger, value }] of triggers.entries()) {
    trigger.focus();
    search.open();
    expect(onOpen).toHaveBeenCalledTimes(index + 1);
    expect(filter.hidden).toBe(false);
    expect(historyPanel.hidden).toBe(false);
    expect(filesPanel.hidden).toBe(true);
    expect(editor.hidden).toBe(false);
    expect(editor.getClientRects().length).toBeGreaterThan(0);
    expect(doc.activeElement).toBe(filter);
    filter.value = "临时搜索";
    const escape = keyEvent("Escape");
    filter.dispatch("keydown", escape);
    expect(escape.defaultPrevented).toBe(true);
    expect(search.isOpen()).toBe(false);
    expect(filter.hidden).toBe(true);
    expect(filter.value).toBe("");
    expect(doc.activeElement).toBe(trigger);
    expect(trigger.focusCalls).toBeGreaterThan(1);
    if (value !== undefined) expect(trigger.value).toBe(value);
    expect(task.value).toBe("未发送草稿\n第二行");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(onQueryChange).toHaveBeenCalledTimes(index + 1);
    // Once closed, navigation keys on the original control are untouched.
    const untouched = keyEvent("ArrowDown");
    trigger.dispatch("keydown", untouched);
    expect(untouched.defaultPrevented).toBe(false);
    expect(doc.activeElement).toBe(trigger);
  }

  // Opening from the search button returns focus to that button.
  doc.activeElement = doc.body;
  toggle.click();
  expect(search.isOpen()).toBe(true);
  expect(filter.hidden).toBe(false);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  filter.dispatch("keydown", keyEvent("Escape"));
  expect(doc.activeElement).toBe(toggle);

  // A disconnected original trigger falls back to the composer.
  const removed = doc.createElement("textarea");
  removed.inDocument = true;
  removed.focus();
  search.open();
  removed.inDocument = false;
  filter.dispatch("keydown", keyEvent("Escape"));
  expect(doc.activeElement).toBe(task);
  expect(task.value).toBe("未发送草稿\n第二行");
});

it("renders real sidebar rows and opens same-name projects and sessions by identity", () => {
  const doc = installDocument();
  const historyPanel = doc.add("history-panel", "section");
  const historyScroll = doc.createElement("div");
  historyScroll.className = "history-scroll";
  historyPanel.append(historyScroll);
  const pinnedSection = doc.add("pinned-section", "section");
  const pinned = doc.add("pinned", "nav");
  pinnedSection.append(pinned);
  const projects = doc.add("projects", "nav");
  const recents = doc.add("recents", "section");
  const runs = doc.add("runs", "nav");
  recents.append(runs);
  const archiveList = doc.add("archive-list", "details");
  const archives = doc.add("archives", "nav");
  archiveList.append(archives);
  const archiveCount = doc.add("archive-count", "span");
  historyScroll.append(pinnedSection, projects, recents, archiveList, archiveCount);
  const filter = doc.add("chat-filter", "input");
  filter.hidden = true;
  const toggle = doc.add("search-toggle", "button");
  const task = doc.add("task", "textarea");

  const projectA: ProjectChats = {
    root: "C:\\team-a\\app",
    cwd: "C:\\team-a\\app",
    current: true,
    runs: [makeChat("chat-a", "同名会话", 3)],
    drafts: [],
  };
  const projectB: ProjectChats = {
    root: "C:\\team-b\\app",
    cwd: "C:\\team-b\\app",
    current: false,
    runs: [makeChat("chat-b1", "同名会话", 2), makeChat("chat-b2", "同名会话", 1)],
    drafts: [],
  };
  const snapshot = {
    workspace: null,
    coordinator: null,
    agents: [],
    runs: [],
    projects: [projectA, projectB],
  };
  const opened: Array<{ root: string; chat?: string }> = [];
  function redraw() {
    render(snapshot, "draft:active", new Map<string, string>());
  }
  const search: SearchController = mountSearch({
    filter: filter as unknown as HTMLInputElement,
    projects: projects as unknown as HTMLElement,
    archives: archives as unknown as HTMLElement,
    toggle: toggle as unknown as HTMLButtonElement,
    onQueryChange: redraw,
    fallbackFocus: () => task as unknown as HTMLElement,
  });
  const render = createSidebar(
    (project, chat) => {
      if (search.isOpen()) search.close(false);
      opened.push({ root: project.root, ...(chat && { chat }) });
    },
    () => {},
    () => {},
  );
  redraw();

  const currentRow = () =>
    projects.querySelectorAll(".chat-row").find((row) => row.dataset.chat === "chat-a")!;
  const before = currentRow();
  before.focus();
  render(snapshot, "chat-a", new Map([["chat-a", "未发送"]]));
  expect(currentRow()).not.toBe(before);
  expect(doc.activeElement).toBe(currentRow());
  task.focus();
  redraw();
  expect(doc.activeElement).toBe(task);

  toggle.click();
  filter.value = "同名";
  filter.dispatch("input", {});
  expect(projects.querySelectorAll(".chat-row")).toHaveLength(3);
  const selected = () =>
    selectedButtons(projects)
      .concat(selectedButtons(archives))
      .map((button) => ({ root: button.dataset.root, chat: button.dataset.chat }));
  expect(selected()).toEqual([{ root: projectA.root, chat: "chat-a" }]);

  filter.dispatch("keydown", keyEvent("Enter"));
  expect(opened).toEqual([{ root: projectA.root, chat: "chat-a" }]);
  expect(search.isOpen()).toBe(false);

  toggle.click();
  filter.value = "同名";
  filter.dispatch("input", {});
  filter.dispatch("keydown", keyEvent("ArrowDown"));
  expect(selected()).toEqual([{ root: projectB.root, chat: undefined }]);
  filter.dispatch("keydown", keyEvent("Enter"));
  expect(opened.at(-1)).toEqual({ root: projectB.root, chat: "chat-b1" });

  toggle.click();
  filter.value = "同名";
  filter.dispatch("input", {});
  filter.dispatch("keydown", keyEvent("ArrowDown"));
  filter.dispatch("keydown", keyEvent("ArrowDown"));
  expect(selected()).toEqual([{ root: projectB.root, chat: "chat-b1" }]);
  filter.dispatch("keydown", keyEvent("ArrowDown"));
  expect(selected()).toEqual([{ root: projectB.root, chat: "chat-b2" }]);
  filter.dispatch("keydown", keyEvent("Enter"));
  expect(opened.at(-1)).toEqual({ root: projectB.root, chat: "chat-b2" });

  // Mouse clicks still use the real row handlers and the exact project/chat.
  toggle.click();
  filter.value = "同名";
  filter.dispatch("input", {});
  const rowB2 = projects
    .querySelectorAll(".chat-row")
    .find((button) => button.dataset.chat === "chat-b2");
  expect(rowB2).toBeDefined();
  rowB2!.click();
  expect(opened.at(-1)).toEqual({ root: projectB.root, chat: "chat-b2" });
  expect(opened).toHaveLength(4);
});

it("restores the file sidebar mode, filter, expansion, and focus after cancelling project search", () => {
  const doc = installDocument();
  const shell = doc.add("shell", "div");
  shell.className = "shell";
  const sidebarToggle = doc.add("sidebar-toggle", "button");
  sidebarToggle.setAttribute("aria-expanded", "true");
  const historyPanel = doc.add("history-panel", "section");
  const filesPanel = doc.add("files-panel", "section");
  const navFiles = doc.add("nav-files", "button");
  const tree = doc.add("file-tree", "div");
  const fileFilter = doc.add("file-filter", "input");
  const projects = doc.add("projects", "nav");
  const archives = doc.add("archives", "nav");
  const chatFilter = doc.add("chat-filter", "input");
  chatFilter.hidden = true;
  const searchToggle = doc.add("search-toggle", "button");
  searchToggle.setAttribute("aria-expanded", "false");
  const task = doc.add("task", "textarea");
  const editor = doc.add("editor", "main");
  let refreshCalls = 0;
  const controls = {
    shell,
    toggle: sidebarToggle,
    historyPanel,
    filesPanel,
    navFiles,
    filter: fileFilter,
    tree,
  } as unknown as SidebarViewControls;
  const switchSidebar = (show: boolean) => {
    shell.classList.toggle("sidebar-closed", !show);
    sidebarToggle.setAttribute("aria-expanded", String(show));
  };
  const showFiles = () => {
    showSidebarView(controls, true, () => refreshCalls++);
    fileFilter.focus();
    fileFilter.select();
  };
  historyPanel.hidden = false;
  navFiles.setAttribute("aria-pressed", "false");
  switchSidebar(true);
  fileFilter.value = "readme";
  showFiles();
  expect(filesPanel.hidden).toBe(false);
  expect(historyPanel.hidden).toBe(true);
  expect(doc.activeElement).toBe(fileFilter);

  const opened: string[] = [];
  const onQueryChange = vi.fn();
  const search: SearchController = mountSearch({
    filter: chatFilter as unknown as HTMLInputElement,
    projects: projects as unknown as HTMLElement,
    archives: archives as unknown as HTMLElement,
    toggle: searchToggle as unknown as HTMLButtonElement,
    beforeOpen: () => {
      const state = captureSidebarViewState(controls, !filesPanel.hidden);
      return () => restoreSidebarViewState(controls, state, () => refreshCalls++);
    },
    onOpen: () => {
      switchSidebar(true);
      showSidebarView(controls, false, () => refreshCalls++);
    },
    onQueryChange,
    fallbackFocus: () => task as unknown as HTMLElement,
  });
  const result = addResult(doc, projects, "chat", "C:\\team\\app", "chat-1", () => {
    opened.push("chat-1");
    search.close(false);
  });
  expect(result.dataset.chat).toBe("chat-1");

  // Ctrl+K from the focused file filter opens history search, then Escape restores files.
  search.open();
  expect(search.isOpen()).toBe(true);
  expect(doc.activeElement).toBe(chatFilter);
  expect(historyPanel.hidden).toBe(false);
  expect(filesPanel.hidden).toBe(true);
  fileFilter.value = "changed while searching";
  const escape = keyEvent("Escape");
  chatFilter.dispatch("keydown", escape);
  expect(escape.defaultPrevented).toBe(true);
  expect(escape.propagationStopped).toBe(true);
  expect(search.isOpen()).toBe(false);
  expect(chatFilter.hidden).toBe(true);
  expect(chatFilter.value).toBe("");
  expect(historyPanel.hidden).toBe(true);
  expect(filesPanel.hidden).toBe(false);
  expect(sidebarToggle.getAttribute("aria-expanded")).toBe("true");
  expect(shell.classList.contains("sidebar-closed")).toBe(false);
  expect(navFiles.getAttribute("aria-pressed")).toBe("true");
  expect(fileFilter.value).toBe("readme");
  expect(doc.activeElement).toBe(fileFilter);
  expect(fileFilter.focusCalls).toBeGreaterThan(1);
  expect(onQueryChange).toHaveBeenCalledTimes(1);

  // A sidebar that was collapsed before search opens is collapsed again afterwards.
  switchSidebar(false);
  editor.focus();
  search.open();
  expect(search.isOpen()).toBe(true);
  expect(historyPanel.hidden).toBe(false);
  expect(filesPanel.hidden).toBe(true);
  expect(sidebarToggle.getAttribute("aria-expanded")).toBe("true");
  expect(shell.classList.contains("sidebar-closed")).toBe(false);
  chatFilter.dispatch("keydown", keyEvent("Escape"));
  expect(search.isOpen()).toBe(false);
  expect(historyPanel.hidden).toBe(true);
  expect(filesPanel.hidden).toBe(false);
  expect(sidebarToggle.getAttribute("aria-expanded")).toBe("false");
  expect(shell.classList.contains("sidebar-closed")).toBe(true);
  expect(doc.activeElement).toBe(editor);

  // Choosing a search result opens it without restoring the previous file sidebar.
  showFiles();
  search.open();
  chatFilter.value = "会话";
  chatFilter.dispatch("input", {});
  chatFilter.dispatch("keydown", keyEvent("Enter"));
  expect(opened).toEqual(["chat-1"]);
  expect(search.isOpen()).toBe(false);
  expect(filesPanel.hidden).toBe(true);
  expect(historyPanel.hidden).toBe(false);
  expect(fileFilter.value).toBe("readme");
});

it("collects only visible unique result rows", () => {
  const doc = installDocument();
  const projects = doc.add("projects", "nav");
  const archiveList = doc.add("archive-list", "details");
  archiveList.open = false;
  const archives = doc.add("archives", "nav");
  archiveList.append(archives);
  const hidden = addResult(doc, projects, "chat", "root-a", "hidden", () => {});
  hidden.hidden = true;
  const visible = addResult(doc, projects, "chat", "root-a", "chat-1", () => {});
  addResult(doc, projects, "chat", "root-a", "chat-1", () => {});
  const projectRow = addResult(doc, projects, "project", "root-b", undefined, () => {});
  const archived = addResult(doc, archives, "chat", "root-a", "archived", () => {});
  expect(
    collectSearchResults(projects as unknown as HTMLElement, archives as unknown as HTMLElement),
  ).toEqual([visible, projectRow]);
  archiveList.open = true;
  expect(
    collectSearchResults(projects as unknown as HTMLElement, archives as unknown as HTMLElement),
  ).toEqual([visible, projectRow, archived]);
});

it("searches real new-sidebar groups, drafts, archives, and same-name projects without duplicates", () => {
  const doc = installDocument();
  const historyPanel = doc.add("history-panel", "section");
  const historyScroll = doc.createElement("div");
  historyScroll.className = "history-scroll";
  historyPanel.append(historyScroll);
  const pinnedSection = doc.add("pinned-section", "section");
  const pinned = doc.add("pinned", "nav");
  pinnedSection.append(pinned);
  const projects = doc.add("projects", "nav");
  const recents = doc.add("recents", "section");
  const recentRuns = doc.add("runs", "nav");
  recents.append(recentRuns);
  const archiveList = doc.add("archive-list", "details");
  const archives = doc.add("archives", "nav");
  archiveList.append(archives);
  const archiveCount = doc.add("archive-count", "span");
  historyScroll.append(pinnedSection, projects, recents, archiveList, archiveCount);
  const filter = doc.add("chat-filter", "input");
  filter.hidden = true;
  const toggle = doc.add("search-toggle", "button");
  toggle.setAttribute("aria-expanded", "false");
  const task = doc.add("task", "textarea");

  const projectA: ProjectChats = {
    root: "C:\\team-a\\app",
    cwd: "C:\\team-a\\app",
    current: true,
    runs: [
      makeChat("chat-a-pinned", "同名置顶", 6, { pinned: true }),
      makeChat("chat-a-plain", "同名普通", 5),
      makeChat("chat-a-archived", "同名归档", 4, { archived: true }),
    ],
    drafts: [{ id: "draft:a", draft: "甲项目草稿" }],
  };
  const projectB: ProjectChats = {
    root: "C:\\team-b\\app",
    cwd: "C:\\team-b\\app",
    current: false,
    runs: [
      makeChat("chat-b-pinned", "同名置顶", 3, { pinned: true }),
      makeChat("chat-b-plain", "同名普通", 2),
    ],
    drafts: [{ id: "draft:b", draft: "乙项目草稿" }],
  };
  const snapshot = {
    workspace: null,
    coordinator: null,
    agents: [],
    runs: [],
    projects: [projectB, projectA],
  };
  const localDrafts = new Map<string, { text: string }>([
    ["draft:local", { text: "本地新会话草稿" }],
    ["chat-b-plain", { text: "乙会话本地草稿" }],
  ]);
  const opened: Array<{ root: string; chat?: string }> = [];
  const search: SearchController = mountSearch({
    filter: filter as unknown as HTMLInputElement,
    projects: projects as unknown as HTMLElement,
    archives: archives as unknown as HTMLElement,
    toggle: toggle as unknown as HTMLButtonElement,
    onQueryChange: () => {
      redraw();
      search.sync();
    },
    fallbackFocus: () => task as unknown as HTMLElement,
  });
  const render = createSidebar(
    (project, chat) => {
      if (search.isOpen()) search.close(false);
      opened.push({ root: project.root, ...(chat && { chat }) });
    },
    () => {},
    () => {},
  );
  function redraw() {
    render(snapshot, "chat-a-plain", sidebarDraftMarkers(snapshot.projects, localDrafts));
  }
  redraw();

  expect(pinned.querySelectorAll(".chat-row")).toHaveLength(2);
  expect(
    projects.querySelectorAll(".chat-row").some((row) => row.dataset.chat?.endsWith("-pinned")),
  ).toBe(false);
  expect(recents.hidden).toBe(false);

  // Collapse project B, then verify search temporarily reveals its matches.
  const sectionB = projects
    .querySelectorAll("section")
    .find(
      (section) => section.querySelector(".project-line")?.dataset.projectRoot === projectB.root,
    );
  expect(sectionB).toBeDefined();
  sectionB!.querySelector(".project-line")!.querySelectorAll(".icon")[0]!.click();
  expect(
    projects.querySelectorAll(".chat-row").some((row) => row.dataset.chat === "chat-b-plain"),
  ).toBe(false);

  task.focus();
  search.open();
  filter.value = "同名";
  filter.dispatch("input", {});
  expect(search.isOpen()).toBe(true);
  expect(pinnedSection.hidden).toBe(true);
  expect(recents.hidden).toBe(true);
  expect(archiveList.open).toBe(true);
  expect(pinned.querySelectorAll(".chat-row")).toHaveLength(2);
  expect(recentRuns.querySelectorAll(".chat-row")).toHaveLength(2);
  const rows = collectSearchResults(
    projects as unknown as HTMLElement,
    archives as unknown as HTMLElement,
  );
  expect(rows.map((row) => searchResultKey(row))).toEqual([
    "project:C:\\team-a\\app",
    "chat:C:\\team-a\\app:chat-a-pinned",
    "chat:C:\\team-a\\app:chat-a-plain",
    "project:C:\\team-b\\app",
    "chat:C:\\team-b\\app:chat-b-pinned",
    "chat:C:\\team-b\\app:chat-b-plain",
    "chat:C:\\team-a\\app:chat-a-archived",
  ]);
  expect(new Set(rows.map((row) => searchResultKey(row))).size).toBe(rows.length);
  const selected = () =>
    selectedButtons(projects)
      .concat(selectedButtons(archives))
      .map((button) => ({ root: button.dataset.root, chat: button.dataset.chat }));
  expect(selected()).toEqual([{ root: projectA.root, chat: "chat-a-pinned" }]);
  filter.dispatch("keydown", keyEvent("ArrowDown"));
  expect(selected()).toEqual([{ root: projectA.root, chat: "chat-a-plain" }]);
  filter.dispatch("keydown", keyEvent("ArrowDown"));
  expect(selected()).toEqual([{ root: projectB.root, chat: undefined }]);
  filter.dispatch("keydown", keyEvent("ArrowDown"));
  expect(selected()).toEqual([{ root: projectB.root, chat: "chat-b-pinned" }]);
  filter.dispatch("keydown", keyEvent("Enter"));
  expect(opened).toEqual([{ root: projectB.root, chat: "chat-b-pinned" }]);
  expect(search.isOpen()).toBe(false);

  search.open();
  filter.value = "同名";
  filter.dispatch("input", {});
  const archivedRow = archives
    .querySelectorAll(".chat-row")
    .find((button) => button.dataset.chat === "chat-a-archived");
  expect(archivedRow).toBeDefined();
  archivedRow!.click();
  expect(opened.at(-1)).toEqual({ root: projectA.root, chat: "chat-a-archived" });

  search.open();
  filter.value = "本地新会话";
  filter.dispatch("input", {});
  expect(
    collectSearchResults(
      projects as unknown as HTMLElement,
      archives as unknown as HTMLElement,
    ).map((row) => searchResultKey(row)),
  ).toEqual(["project:C:\\team-a\\app", "chat:C:\\team-a\\app:draft:local"]);
  filter.dispatch("keydown", keyEvent("Enter"));
  expect(opened.at(-1)).toEqual({ root: projectA.root, chat: "draft:local" });

  search.open();
  filter.value = "同名";
  filter.dispatch("input", {});
  expect(
    projects.querySelectorAll(".chat-row").some((row) => row.dataset.chat === "chat-b-plain"),
  ).toBe(true);
  filter.dispatch("keydown", keyEvent("Escape"));
  expect(search.isOpen()).toBe(false);
  expect(pinnedSection.hidden).toBe(false);
  expect(recents.hidden).toBe(false);
  expect(
    projects.querySelectorAll(".chat-row").some((row) => row.dataset.chat === "chat-b-plain"),
  ).toBe(false);
  expect(
    pinned.querySelectorAll(".chat-row").filter((row) => row.dataset.chat === "chat-a-pinned"),
  ).toHaveLength(1);
  expect(
    projects.querySelectorAll(".chat-row").some((row) => row.dataset.chat === "chat-a-pinned"),
  ).toBe(false);
  render({ ...snapshot, projects: [projectA] }, "chat-a-plain", new Map());
  expect(recents.hidden).toBe(true);
});

it("links the search toggle to its filter and highlights the selected result", () => {
  const html = readFileSync(new URL("../desktop/index.html", import.meta.url), "utf8");
  const css = readFileSync(new URL("../desktop/styles.css", import.meta.url), "utf8");

  const toggle = html.match(/<button\b[^>]*id="search-toggle"[^>]*>/)?.[0];
  expect(toggle).toContain('aria-expanded="false"');
  expect(toggle).toContain('aria-controls="chat-filter"');
  expect(html).toContain('id="chat-filter"');

  expect(css).toMatch(
    /\.project-title\[data-search-selected="true"\],\s*\.chat-row\[data-search-selected="true"\]\s*\{[^}]*background:\s*var\(--accent-soft\)[^}]*box-shadow:\s*inset 2px 0 0 var\(--accent\)/s,
  );
  expect(css).toMatch(
    /\.sidebar #search-toggle\[aria-expanded="true"\]\s*\{[^}]*background:\s*var\(--accent-soft\)/,
  );
});
