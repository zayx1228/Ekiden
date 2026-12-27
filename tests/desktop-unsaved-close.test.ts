/// <reference lib="dom" />
import { readFileSync } from "node:fs";

import { EditorState } from "@codemirror/state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { fakeViews } from "./helpers/desktop-editor.js";

import type { DesktopApi, FilePreview, TextPreview } from "../src/desktop/contracts.js";
import { markdownBody, markdownHeadingSlug } from "../src/desktop/markup.js";
import {
  HTML_PREVIEW_COMPLEX_MESSAGE,
  HTML_PREVIEW_EMPTY_MESSAGE,
  HTML_PREVIEW_INVALID_MESSAGE,
} from "../src/desktop/html-preview.js";
import * as sheet from "../src/desktop/sheet.js";
import { mountWorkbench } from "../src/desktop/workbench.js";
import { tableScrollLabel } from "../src/desktop/ui-text.js";
import { locale, setLanguage } from "../src/i18n.js";

const FAKE_TAB_WIDTH = 100;
const FAKE_TAB_GAP = 5;

interface FakeEventInit {
  detail?: number;
  key?: string;
  isComposing?: boolean;
  keyCode?: number;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
}

class FakeEvent {
  readonly detail: number;
  readonly type: string;
  readonly key: string;
  readonly isComposing: boolean;
  readonly keyCode: number;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  prevented = false;
  stopped = false;
  readonly target: unknown;

  constructor(type: string, init: FakeEventInit, target: unknown) {
    this.detail = init.detail ?? 0;
    this.type = type;
    this.key = init.key ?? "";
    this.isComposing = init.isComposing ?? false;
    this.keyCode = init.keyCode ?? 0;
    this.ctrlKey = init.ctrlKey ?? false;
    this.metaKey = init.metaKey ?? false;
    this.shiftKey = init.shiftKey ?? false;
    this.altKey = init.altKey ?? false;
    this.target = target;
  }

  preventDefault() {
    this.prevented = true;
  }

  stopPropagation() {
    this.stopped = true;
  }
}

function camelCase(name: string) {
  return name.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
}

function matchesSelector(element: FakeElement, rawSelector: string) {
  const match = /^([a-z0-9-]*)?(?:\.([\w-]+))?(?:\[([\w-]+)(?:="([^"]*)")?\])?$/.exec(
    rawSelector.trim(),
  );
  if (!match) return false;
  const [, tag, className, attribute, value] = match;
  if (tag && element.tagName !== tag.toLowerCase()) return false;
  if (className && !element.classList.contains(className)) return false;
  if (attribute) {
    if (attribute === "open") {
      if (!element.open) return false;
    } else if (attribute.startsWith("data-")) {
      const actual = element.dataset[camelCase(attribute.slice(5))];
      if (value !== undefined ? actual !== value : actual === undefined) return false;
    } else {
      const actual = element.attributes.get(attribute);
      if (value !== undefined ? actual !== value : actual === undefined) return false;
    }
  }
  return true;
}

function descendants(
  root: FakeElement,
  predicate: (element: FakeElement) => boolean,
): FakeElement[] {
  const results: FakeElement[] = [];
  const walk = (element: FakeElement) => {
    for (const child of element.children) {
      if (predicate(child)) results.push(child);
      walk(child);
    }
  };
  walk(root);
  return results;
}

type Listener = (event: FakeEvent) => void;

class FakeElement {
  readonly tagName: string;
  id = "";
  type = "";
  title = "";
  value = "";
  placeholder = "";
  hidden = false;
  disabled = false;
  open = false;
  checked = false;
  scrollTop = 0;
  scrollLeft = 0;
  alt = "";
  src = "";
  scrollHeight = 0;
  clientWidth = 0;
  clientHeight = 0;
  rectTop = 0;
  naturalWidth = 0;
  naturalHeight = 0;
  tabIndex = -1;
  isConnected = true;
  focusCount = 0;
  readonly style: Record<string, string> = {};
  readonly dataset: Record<string, string | undefined> = {};
  readonly attributes = new Map<string, string>();
  readonly children: FakeElement[] = [];
  readonly scrollCalls: Array<{ block?: string; inline?: string }> = [];
  parentElement: FakeElement | null = null;
  onclick: ((event: FakeEvent) => void) | null = null;
  oninput: ((event: FakeEvent) => void) | null = null;
  onkeydown: ((event: FakeEvent) => void) | null = null;
  onsubmit: ((event: FakeEvent) => void) | null = null;
  ontoggle: ((event: FakeEvent) => void) | null = null;
  onerror: ((event: FakeEvent) => void) | null = null;
  onclose: ((event: FakeEvent) => void) | null = null;
  oncancel: ((event: FakeEvent) => void) | null = null;
  private ownText = "";
  private readonly classes = new Set<string>();
  private readonly listeners = new Map<string, Listener[]>();

  constructor(
    private readonly ownerDocument: FakeDocument,
    tag: string,
  ) {
    this.tagName = tag.toLowerCase();
  }

  get textContent(): string {
    return this.ownText + this.children.map((child) => child.textContent).join("");
  }

  set textContent(value: string) {
    this.ownText = value;
    for (const child of this.children) child.parentElement = null;
    this.children.length = 0;
  }

  set innerHTML(html: string) {
    this.textContent = "";
    parseHtmlInto(this, html, this.ownerDocument);
  }

  get className() {
    return [...this.classes].join(" ");
  }

  set className(value: string) {
    this.classes.clear();
    for (const name of value.split(/\s+/).filter(Boolean)) this.classes.add(name);
  }

  readonly classList = {
    add: (...names: string[]) => {
      for (const name of names) this.classes.add(name);
    },
    remove: (...names: string[]) => {
      for (const name of names) this.classes.delete(name);
    },
    contains: (name: string) => this.classes.has(name),
    toggle: (name: string, force?: boolean) => {
      const next = force === undefined ? !this.classes.has(name) : force;
      if (next) this.classes.add(name);
      else this.classes.delete(name);
      return next;
    },
  };

  get lastElementChild(): FakeElement | null {
    return this.children[this.children.length - 1] ?? null;
  }

  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
    if (name === "class") this.className = value;
    if (name.startsWith("data-")) this.dataset[camelCase(name.slice(5))] = value;
    if (name === "open") this.open = true;
  }

  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }

  removeAttribute(name: string) {
    this.attributes.delete(name);
    if (name.startsWith("data-")) delete this.dataset[camelCase(name.slice(5))];
    if (name === "open") this.open = false;
  }

  append(...items: Array<FakeElement | string>) {
    for (const item of items) {
      if (typeof item === "string") {
        this.ownText += item;
        continue;
      }
      item.parentElement = this;
      this.children.push(item);
    }
  }

  appendChild(child: FakeElement) {
    this.append(child);
    return child;
  }

  prepend(...items: Array<FakeElement | string>) {
    for (const item of [...items].reverse()) {
      if (typeof item === "string") {
        this.ownText = item + this.ownText;
        continue;
      }
      item.parentElement = this;
      this.children.unshift(item);
    }
  }

  replaceChildren(...items: Array<FakeElement | string>) {
    this.textContent = "";
    this.append(...items);
  }

  replaceWith(...items: Array<FakeElement | string>) {
    const parent = this.parentElement;
    if (!parent) return;
    const index = parent.children.indexOf(this);
    if (index < 0) return;
    const replacement = items.filter((item): item is FakeElement => typeof item !== "string");
    for (const item of replacement) item.parentElement = parent;
    parent.children.splice(index, 1, ...replacement);
    this.parentElement = null;
  }

  remove() {
    const parent = this.parentElement;
    if (!parent) return;
    const index = parent.children.indexOf(this);
    if (index >= 0) parent.children.splice(index, 1);
    this.parentElement = null;
  }

  hasChildNodes() {
    return this.children.length > 0;
  }

  addEventListener(type: string, listener: Listener) {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  private propertyHandler(type: string) {
    if (type === "click") return this.onclick;
    if (type === "input") return this.oninput;
    if (type === "keydown") return this.onkeydown;
    if (type === "submit") return this.onsubmit;
    if (type === "toggle") return this.ontoggle;
    if (type === "error") return this.onerror;
    if (type === "close") return this.onclose;
    if (type === "cancel") return this.oncancel;
    return null;
  }

  dispatch(type: string, init: FakeEventInit = {}) {
    const event = new FakeEvent(type, init, this);
    this.propertyHandler(type)?.(event);
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
    return event;
  }

  click() {
    if (this.disabled) return;
    this.dispatch("click", { detail: 1 });
  }

  focus() {
    this.focusCount++;
    this.ownerDocument.activeElement = this;
  }

  select() {}

  scrollIntoView(options?: { block?: string; inline?: string }) {
    this.scrollCalls.push(options ?? {});
  }

  get scrollWidth() {
    if (this.id !== "file-tabs") return 0;
    const count = this.children.length;
    return count * FAKE_TAB_WIDTH + Math.max(0, count - 1) * FAKE_TAB_GAP;
  }

  getBoundingClientRect() {
    if (this.classList.contains("file-tab") && this.parentElement?.id === "file-tabs") {
      const left =
        this.parentElement.children.indexOf(this) * (FAKE_TAB_WIDTH + FAKE_TAB_GAP) -
        this.parentElement.scrollLeft;
      return {
        x: left,
        y: 0,
        top: 0,
        left,
        bottom: 0,
        right: left + FAKE_TAB_WIDTH,
        width: FAKE_TAB_WIDTH,
        height: 0,
        toJSON: () => ({}),
      };
    }
    return {
      x: 0,
      y: this.rectTop,
      top: this.rectTop,
      left: 0,
      bottom: this.rectTop,
      right: 0,
      width: 0,
      height: 0,
      toJSON: () => ({}),
    };
  }

  showModal() {
    this.open = true;
  }

  close() {
    if (!this.open) return;
    this.open = false;
    this.dispatch("close");
  }

  querySelector(selector: string) {
    return descendants(this, (element) => matchesSelector(element, selector))[0] ?? null;
  }

  querySelectorAll(selector: string) {
    return descendants(this, (element) => matchesSelector(element, selector));
  }
}

class FakeDocument {
  activeElement: FakeElement | null = null;
  readonly elements = new Map<string, FakeElement>();
  readonly all: FakeElement[] = [];
  private readonly listeners = new Map<string, Listener[]>();

  register(id: string, tag = "div") {
    const element = new FakeElement(this, tag);
    element.id = id;
    this.elements.set(id, element);
    this.all.push(element);
    return element;
  }

  createElementNS(namespace: string, tag: string) {
    if (namespace !== "http://www.w3.org/2000/svg") throw new Error("Unexpected namespace");
    return this.createElement(tag);
  }

  createElement(tag: string) {
    const element = new FakeElement(this, tag);
    this.all.push(element);
    return element;
  }

  getElementById(id: string) {
    return this.elements.get(id) ?? null;
  }

  addEventListener(type: string, listener: Listener) {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  dispatch(type: string, init: FakeEventInit = {}) {
    const event = new FakeEvent(type, init, this);
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
    return event;
  }

  querySelector(selector: string) {
    return this.all.find((element) => matchesSelector(element, selector)) ?? null;
  }

  querySelectorAll(selector: string) {
    return this.all.filter((element) => matchesSelector(element, selector));
  }
}

function decodeHtmlEntities(text: string) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot);/gi, (match, code: string) => {
    const lower = code.toLowerCase();
    if (lower === "amp") return "&";
    if (lower === "lt") return "<";
    if (lower === "gt") return ">";
    if (lower === "quot") return '"';
    const value = lower.startsWith("#x")
      ? Number.parseInt(lower.slice(2), 16)
      : Number.parseInt(lower.slice(1), 10);
    return Number.isFinite(value) ? String.fromCodePoint(value) : match;
  });
}

const voidHtmlTags = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

function parseHtmlInto(root: FakeElement, html: string, doc: FakeDocument) {
  const stack: FakeElement[] = [root];
  for (const token of html.match(/<[^>]*>|[^<]+/g) ?? []) {
    if (!token.startsWith("<")) {
      stack.at(-1)?.append(decodeHtmlEntities(token));
      continue;
    }
    if (token.startsWith("</")) {
      const tag = token.slice(2, -1).trim().toLowerCase();
      for (let index = stack.length - 1; index > 0; index--) {
        if (stack[index]?.tagName === tag) {
          stack.length = index;
          break;
        }
      }
      continue;
    }
    if (token.startsWith("<!")) continue;
    const selfClosing = token.endsWith("/>");
    const body = token.slice(1, selfClosing ? -2 : -1).trim();
    const match = /^([a-zA-Z0-9-]+)([\s\S]*)$/.exec(body);
    if (!match) continue;
    const element = doc.createElement(match[1]!);
    for (const attr of (match[2] ?? "").matchAll(
      /([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g,
    )) {
      const value = decodeHtmlEntities(attr[2] ?? attr[3] ?? attr[4] ?? "");
      element.setAttribute(attr[1]!, value);
    }
    stack.at(-1)?.append(element);
    if (!selfClosing && !voidHtmlTags.has(element.tagName)) stack.push(element);
  }
}

const elementIds = [
  "file-tree",
  "file-filter",
  "preview-body",
  "git-graph",
  "git-inspector",
  "git-patch",
  "git-selection",
  "toggle-source",
  "save-file",
  "file-panel",
  "editor-status",
  "git-commit-message",
  "git-commit-button",
  "jump-to-line",
  "line-jump",
  "line-jump-input",
  "line-jump-error",
  "line-jump-confirm",
  "line-jump-cancel",
  "file-notice",
  "preview-path",
  "file-tabs",
  "main-scroll",
  "editor-area",
  "chat-panel",
  "git-panel",
  "view-chat",
  "view-git",
  "view-file",
  "split-view",
  "sidebar-toggle",
  "history-panel",
  "files-panel",
  "nav-files",
  "refresh-files",
  "refresh-preview",
  "refresh-git",
  "close-git-inspector",
  "toggle-quota",
  "quota",
  "git-branch",
  "change-count",
  "git-changes",
  "git-commit-form",
  "git-action-status",
  "git-staged-count",
  "unsaved-dialog",
  "unsaved-path",
  "unsaved-error",
  "unsaved-save",
  "unsaved-discard",
  "unsaved-cancel",
];

const buttonIds = new Set([
  "toggle-source",
  "save-file",
  "git-commit-button",
  "jump-to-line",
  "line-jump-confirm",
  "line-jump-cancel",
  "view-chat",
  "view-git",
  "view-file",
  "split-view",
  "sidebar-toggle",
  "nav-files",
  "refresh-files",
  "refresh-preview",
  "refresh-git",
  "close-git-inspector",
  "toggle-quota",
  "unsaved-save",
  "unsaved-discard",
  "unsaved-cancel",
]);

function installFakeDom() {
  const doc = new FakeDocument();
  for (const id of elementIds) {
    let tag = "div";
    if (id === "unsaved-dialog") tag = "dialog";
    else if (buttonIds.has(id)) tag = "button";
    else if (id === "file-filter" || id === "line-jump-input") tag = "input";
    else if (id === "git-commit-message") tag = "textarea";
    else if (id === "git-commit-form") tag = "form";
    else if (id === "unsaved-path") tag = "code";
    const element = doc.register(id, tag);
    if (id === "line-jump" || id === "split-view" || id === "jump-to-line") element.hidden = true;
    if (id === "save-file" || id === "file-notice" || id === "editor-status") element.hidden = true;
    if (id === "git-inspector" || id === "quota" || id === "git-commit-form") element.hidden = true;
    if (id === "unsaved-error") element.hidden = true;
    if (id === "unsaved-save") element.textContent = "保存并关闭";
    if (id === "unsaved-discard") element.textContent = "放弃改动";
    if (id === "unsaved-cancel") element.textContent = "取消";
  }
  const shell = doc.createElement("div");
  shell.className = "shell quota-closed";
  const windowListeners = new Map<string, Listener[]>();
  const windowFake = {
    confirm: vi.fn(() => false),
    addEventListener: (type: string, listener: Listener) => {
      const list = windowListeners.get(type) ?? [];
      list.push(listener);
      windowListeners.set(type, list);
    },
  };
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", windowFake);
  const resizeObservers: Array<{ callback: () => void; targets: FakeElement[] }> = [];
  class FakeResizeObserver {
    readonly targets: FakeElement[] = [];
    constructor(callback: () => void) {
      resizeObservers.push({ callback, targets: this.targets });
    }
    observe(target: FakeElement) {
      this.targets.push(target);
    }
    disconnect() {
      this.targets.length = 0;
    }
  }
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  function resize(element: FakeElement, width?: number) {
    if (width !== undefined) element.clientWidth = width;
    for (const observer of resizeObservers) {
      if (observer.targets.includes(element)) observer.callback();
    }
  }
  return { doc, shell, windowFake, resize };
}

const conflictMessage = "磁盘文件已变更。草稿仍在编辑器中，请对照磁盘内容后重试。";
const wrappedConflictMessage =
  "Error invoking remote method 'desktop:save-file': Error: " + conflictMessage;

type SaveInput = Parameters<DesktopApi["saveFile"]>[0];
type DiskFile = { text: string; revision: string };

function diskKey(root: string, path: string) {
  return root + "\u0000" + path;
}

function createHarness() {
  const dom = installFakeDom();
  const disk = new Map<string, DiskFile>();
  const calls = {
    files: [] as Array<{ path: string; root: string | undefined }>,
    preview: [] as Array<{ path: string; root: string | undefined }>,
    save: [] as SaveInput[],
  };
  let saveOverride: ((input: SaveInput) => Promise<TextPreview>) | undefined;
  let revisionCounter = 0;

  const defaultSave = async (input: SaveInput): Promise<TextPreview> => {
    const file = disk.get(diskKey(input.root, input.path));
    if (!file) throw new Error("文件不存在：" + input.path);
    if (file.revision !== input.revision) throw new Error(wrappedConflictMessage);
    file.text = input.text;
    file.revision = "saved-" + ++revisionCounter;
    return { kind: "text", text: file.text, truncated: false, revision: file.revision };
  };

  const api = {
    files: vi.fn(async (path: string, root?: string) => {
      calls.files.push({ path, root });
      const prefix = (root ?? "") + "\u0000";
      const entries = [...disk.entries()]
        .filter(([key]) => key.startsWith(prefix))
        .map(([key]) => {
          const filePath = key.slice(prefix.length);
          return {
            name: filePath.split("/").at(-1) ?? filePath,
            path: filePath,
            kind: "file" as const,
          };
        });
      return { entries, truncated: false };
    }),
    preview: vi.fn(async (path: string, root?: string) => {
      calls.preview.push({ path, root });
      const file = disk.get(diskKey(root ?? "", path));
      if (!file) throw new Error("文件不存在：" + path);
      return {
        kind: "text" as const,
        text: file.text,
        truncated: false,
        revision: file.revision,
      };
    }),
    fileIndex: vi.fn(async (root?: string) => {
      const prefix = (root ?? "") + "\u0000";
      return [...disk.keys()]
        .filter((key) => key.startsWith(prefix))
        .map((key) => key.slice(prefix.length));
    }),
    saveFile: vi.fn(async (input: SaveInput) => {
      calls.save.push({ ...input });
      return (saveOverride ?? defaultSave)(input);
    }),
  } as unknown as DesktopApi;

  const workbench = mountWorkbench(api);
  const elements = dom.doc.elements;

  function addFile(root: string, path: string, text: string, revision: string) {
    disk.set(diskKey(root, path), { text, revision });
  }

  function diskFile(root: string, path: string) {
    return disk.get(diskKey(root, path));
  }

  function setSaveHandler(handler: ((input: SaveInput) => Promise<TextPreview>) | undefined) {
    saveOverride = handler;
  }

  async function openFile(path: string) {
    elements.get("nav-files")!.click();
    await flush();
    const tree = elements.get("file-tree")!;
    const button = descendants(
      tree,
      (element) => element.tagName === "button" && element.dataset.file === path,
    )[0];
    if (!button) throw new Error("未找到文件按钮：" + path);
    button.click();
    await flush();
    return fakeViews().at(-1)!;
  }

  function findCloseButton(row: FakeElement, path: string) {
    return descendants(
      row,
      (element) =>
        element.tagName === "button" && element.attributes.get("aria-label") === "关闭 " + path,
    )[0];
  }

  function tab(path: string) {
    return elements
      .get("file-tabs")!
      .children.find((row) => findCloseButton(row, path) !== undefined);
  }

  function tabOpen(path: string) {
    const row = tab(path);
    if (!row) return undefined;
    const close = findCloseButton(row, path);
    return row.children.find((element) => element.tagName === "button" && element !== close);
  }

  function closeButton(path: string) {
    const row = tab(path);
    if (!row) throw new Error("未找到标签页：" + path);
    const button = findCloseButton(row, path);
    if (!button) throw new Error("未找到关闭按钮：" + path);
    return button;
  }

  function dialog() {
    return elements.get("unsaved-dialog")!;
  }

  function resizeTabs(width: number) {
    dom.resize(elements.get("file-tabs")!, width);
  }

  async function filterEnter(query: string) {
    const input = elements.get("file-filter")!;
    input.value = query;
    input.dispatch("input");
    await flush();
    input.dispatch("keydown", { key: "Enter" });
    await flush();
  }

  return {
    ...dom,
    elements,
    api,
    calls,
    workbench,
    addFile,
    diskFile,
    setSaveHandler,
    openFile,
    tab,
    tabOpen,
    closeButton,
    dialog,
    resizeTabs,
    filterEnter,
  };
}

async function flush() {
  for (let index = 0; index < 24; index++) await Promise.resolve();
}

beforeEach(() => {
  fakeViews().length = 0;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("toggles the file tree independently of the open editor and its unsaved draft", async () => {
  const { workbench, doc, elements, addFile, openFile, tab } = createHarness();
  addFile("D:/project", "notes.ts", "first", "base");
  workbench.setWorkspace("D:/project");
  const editor = await openFile("notes.ts");
  editor.edit("draft");
  const toggle = () => doc.dispatch("keydown", { key: "E", ctrlKey: true, shiftKey: true });
  expect(toggle().prevented).toBe(true);
  expect(elements.get("files-panel")!.hidden).toBe(true);
  expect(elements.get("file-panel")!.hidden).toBe(false);
  expect(tab("notes.ts")?.dataset.dirty).toBe("true");
  expect(
    doc.dispatch("keydown", { key: "E", ctrlKey: true, shiftKey: true, isComposing: true })
      .prevented,
  ).toBe(false);
  expect(elements.get("files-panel")!.hidden).toBe(true);
  toggle();
  expect(elements.get("files-panel")!.hidden).toBe(false);
  workbench.toggleSidebar();
  expect(elements.get("nav-files")!.getAttribute("aria-pressed")).toBe("false");
  toggle();
  expect(elements.get("nav-files")!.getAttribute("aria-pressed")).toBe("true");
  expect(editor.state.sliceDoc()).toBe("draft");
});

it("makes room for quotas and restores only a sidebar the layout hid automatically", () => {
  const media = { matches: false, addEventListener: vi.fn() };
  vi.stubGlobal("matchMedia", () => media);
  const { workbench, elements } = createHarness();
  const sidebar = elements.get("sidebar-toggle")!;
  sidebar.setAttribute("aria-expanded", "true");
  workbench.setQuota(true);
  expect(sidebar.getAttribute("aria-expanded")).toBe("true");
  media.matches = true;
  const resize = media.addEventListener.mock.calls[0]![1] as () => void;
  resize();
  expect(sidebar.getAttribute("aria-expanded")).toBe("false");
  workbench.setQuota(false);
  expect(sidebar.getAttribute("aria-expanded")).toBe("true");
  workbench.toggleSidebar();
  workbench.setQuota(true);
  workbench.setQuota(false);
  expect(sidebar.getAttribute("aria-expanded")).toBe("false");
  workbench.setQuota(true);
  workbench.toggleSidebar();
  expect(elements.get("quota")!.hidden).toBe(true);
  expect(sidebar.getAttribute("aria-expanded")).toBe("true");
});

describe("workspace source tab unsaved changes close protection", () => {
  it("only reloads the exact file draft confirmed in the in-app prompt", async () => {
    const { workbench, addFile, openFile, elements, calls } = createHarness();
    const refresh = () => elements.get("refresh-preview")!.click();
    addFile("D:/project", "notes.ts", "disk", "rev");
    workbench.setWorkspace("D:/project");
    const editor = await openFile("notes.ts");
    editor.edit("first");
    const decision = vi.spyOn(sheet, "confirmAction").mockResolvedValue(false);
    refresh();
    await flush();
    expect(decision).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      expect.any(String),
      expect.objectContaining({ path: "notes.ts", danger: true }),
    );
    expect(editor.destroyed).toBe(false);
    const approve = Promise.withResolvers<boolean>();
    decision.mockReturnValueOnce(approve.promise);
    refresh();
    editor.edit("newer");
    approve.resolve(true);
    await flush();
    expect(editor.destroyed).toBe(false);
    expect(calls.preview).toHaveLength(1);
    decision.mockResolvedValueOnce(true);
    refresh();
    await flush();
    expect(editor.destroyed).toBe(true);
    expect(calls.preview).toHaveLength(2);
    expect(workbench.hasUnsavedFiles()).toBe(false);
  });

  it("closes clean tabs directly and keeps the Ctrl+S save shortcut working", async () => {
    const harness = createHarness();
    harness.addFile("D:/proj", "src/clean.ts", "export const clean = 1;\n", "rev-clean");
    harness.workbench.setWorkspace("D:/proj");
    const view = await harness.openFile("src/clean.ts");

    expect(harness.tab("src/clean.ts")?.dataset.dirty).toBe("false");
    expect(view.state.sliceDoc()).toBe("export const clean = 1;\n");
    harness.closeButton("src/clean.ts").click();
    expect(harness.dialog().open).toBe(false);
    expect(harness.tab("src/clean.ts")).toBeUndefined();
    expect(harness.calls.save).toHaveLength(0);
    expect(harness.windowFake.confirm).not.toHaveBeenCalled();

    const dirtyView = await harness.openFile("src/clean.ts");
    dirtyView.edit("export const clean = 2;\n");
    harness.doc.dispatch("keydown", { key: "s", ctrlKey: true });
    await flush();
    expect(harness.calls.save).toEqual([
      {
        root: "D:/proj",
        path: "src/clean.ts",
        revision: "rev-clean",
        text: "export const clean = 2;\n",
      },
    ]);
    expect(harness.tab("src/clean.ts")?.dataset.dirty).toBe("false");
    harness.closeButton("src/clean.ts").click();
    expect(harness.dialog().open).toBe(false);
    expect(harness.tab("src/clean.ts")).toBeUndefined();
    expect(harness.windowFake.confirm).not.toHaveBeenCalled();
  });

  it("keeps the active editor and revalidates background tabs lazily after a run", async () => {
    const { addFile, workbench, openFile, calls } = createHarness();
    const root = "D:/proj";
    addFile(root, "first.ts", "first", "r1");
    addFile(root, "second.ts", "second", "r2");
    workbench.setWorkspace(root);
    const first = await openFile("first.ts");
    first.select(3);
    const second = await openFile("second.ts");
    second.select(4);
    workbench.refreshAfterRun(root);
    await flush();
    expect(second.destroyed).toBe(false);
    expect(second.state.selection.main.head).toBe(4);
    expect(calls.preview.map(({ path }) => path)).toEqual(["first.ts", "second.ts", "second.ts"]);
    expect((await openFile("first.ts")).state.selection.main.head).toBe(3);
    expect(calls.preview.at(-1)?.path).toBe("first.ts");
    addFile(root, "first.ts", "agent update", "r3");
    addFile(root, "second.ts", "background update", "r4");
    workbench.refreshAfterRun(root);
    await flush();
    expect(fakeViews().at(-1)?.state.sliceDoc()).toBe("agent update");
    expect((await openFile("second.ts")).state.sliceDoc()).toBe("background update");
    expect(calls.preview).toHaveLength(6);
  });

  it("never replaces an edit typed while a run refresh is reading the disk", async () => {
    const { addFile, workbench, openFile, api, tab } = createHarness();
    addFile("D:/proj", "a.ts", "before", "r1");
    workbench.setWorkspace("D:/proj");
    const editor = await openFile("a.ts");
    const pending = Promise.withResolvers<FilePreview>();
    vi.mocked(api.preview).mockReturnValueOnce(pending.promise);
    workbench.refreshAfterRun();
    editor.edit("draft");
    pending.resolve({ kind: "text", text: "agent", revision: "r2", truncated: false });
    await flush();
    expect(editor.destroyed).toBe(false);
    expect(editor.state.sliceDoc()).toBe("draft");
    expect(tab("a.ts")?.dataset.dirty).toBe("true");
  });

  it("saves the last explicit Ctrl+S snapshot against the new revision, leaving later edits dirty", async () => {
    const { addFile, workbench, openFile, doc, calls, elements, setSaveHandler, diskFile, tab } =
      createHarness();
    const root = "D:/proj";
    addFile(root, "a.ts", "original", "r1");
    workbench.setWorkspace(root);
    const editor = await openFile("a.ts");
    const pending = Promise.withResolvers<TextPreview>();
    setSaveHandler(() => pending.promise);
    const save = () => doc.dispatch("keydown", { key: "s", ctrlKey: true });
    editor.edit("one");
    save();
    editor.edit("two");
    save();
    editor.edit("three");
    save();
    editor.edit("still typing");
    expect(calls.save).toHaveLength(1);
    setSaveHandler(undefined);
    addFile(root, "a.ts", "one", "r2");
    pending.resolve({ kind: "text", text: "one", revision: "r2", truncated: false });
    await flush();
    expect(calls.save).toHaveLength(2);
    expect(calls.save[1]).toEqual({ root, path: "a.ts", revision: "r2", text: "three" });
    expect(diskFile(root, "a.ts")?.text).toBe("three");
    expect(tab("a.ts")?.dataset.dirty).toBe("true");
    expect(elements.get("file-notice")?.textContent).not.toBe("已保存");
    save();
    await flush();
    expect(elements.get("file-notice")?.textContent).toBe("已保存");
    editor.edit("later change");
    expect(elements.get("file-notice")?.textContent).not.toBe("已保存");
  });

  it("keeps undo-to-original pending during save, including an agent refresh in another workspace", async () => {
    const { addFile, workbench, openFile, doc, setSaveHandler, diskFile } = createHarness();
    const root = "D:/proj";
    addFile(root, "a.ts", "original", "r1");
    workbench.setWorkspace(root);
    const editor = await openFile("a.ts");
    const pending = Promise.withResolvers<TextPreview>();
    setSaveHandler(() => pending.promise);
    editor.edit("one");
    doc.dispatch("keydown", { key: "s", ctrlKey: true });
    editor.edit("original");
    doc.dispatch("keydown", { key: "s", ctrlKey: true });
    workbench.setWorkspace("D:/other");
    workbench.refreshAfterRun(root);
    expect(workbench.hasUnsaved(root)).toBe(true);
    setSaveHandler(undefined);
    addFile(root, "a.ts", "one", "r2");
    pending.resolve({ kind: "text", text: "one", revision: "r2", truncated: false });
    await flush();
    expect(diskFile(root, "a.ts")?.text).toBe("original");
    expect(workbench.hasUnsaved(root)).toBe(false);
    expect(workbench.hasUnsavedFiles()).toBe(false);
  });

  it("stops queued saves at a conflict and keeps the latest draft for review", async () => {
    const { addFile, workbench, openFile, doc, setSaveHandler, diskFile, calls, tab, elements } =
      createHarness();
    const root = "D:/proj";
    addFile(root, "a.ts", "original", "r1");
    workbench.setWorkspace(root);
    const editor = await openFile("a.ts");
    const pending = Promise.withResolvers<TextPreview>();
    setSaveHandler(() => pending.promise);
    editor.edit("one");
    doc.dispatch("keydown", { key: "s", ctrlKey: true });
    editor.edit("latest draft");
    doc.dispatch("keydown", { key: "s", ctrlKey: true });
    addFile(root, "a.ts", "agent change", "r2");
    pending.reject(new Error(wrappedConflictMessage));
    await flush();
    expect(calls.save).toHaveLength(1);
    expect(diskFile(root, "a.ts")?.text).toBe("agent change");
    expect(editor.state.sliceDoc()).toBe("latest draft");
    expect(tab("a.ts")?.dataset.dirty).toBe("true");
    expect(elements.get("file-notice")?.textContent).toContain(conflictMessage);
    expect(workbench.isWriting()).toBe(false);
  });

  it("disambiguates same-named tabs with minimal parent directories and restores unique labels", async () => {
    const harness = createHarness();
    harness.addFile("D:/proj", "apps/web/src/index.ts", "web\n", "rev-web");
    harness.addFile("D:/proj", "apps/admin/src/index.ts", "admin\n", "rev-admin");
    harness.addFile("D:/proj", "tools/scripts/index.ts", "scripts\n", "rev-scripts");
    harness.addFile("D:/proj", "services/api/main.ts", "api\n", "rev-api");
    harness.addFile("D:/proj", "services/worker/main.ts", "worker\n", "rev-worker");
    harness.addFile("D:/proj", "apps/web/src/unique.ts", "unique\n", "rev-unique");
    harness.workbench.setWorkspace("D:/proj");

    await harness.openFile("apps/web/src/index.ts");
    expect(harness.tabOpen("apps/web/src/index.ts")?.textContent).toBe("index.ts");

    await harness.openFile("apps/admin/src/index.ts");
    await harness.openFile("tools/scripts/index.ts");
    expect(harness.tabOpen("apps/web/src/index.ts")?.textContent).toBe("web/src/index.ts");
    expect(harness.tabOpen("apps/admin/src/index.ts")?.textContent).toBe("admin/src/index.ts");
    expect(harness.tabOpen("tools/scripts/index.ts")?.textContent).toBe("scripts/index.ts");

    await harness.openFile("services/api/main.ts");
    await harness.openFile("services/worker/main.ts");
    await harness.openFile("apps/web/src/unique.ts");
    expect(harness.tabOpen("services/api/main.ts")?.textContent).toBe("api/main.ts");
    expect(harness.tabOpen("services/worker/main.ts")?.textContent).toBe("worker/main.ts");
    expect(harness.tabOpen("apps/web/src/unique.ts")?.textContent).toBe("unique.ts");

    for (const path of [
      "apps/web/src/index.ts",
      "apps/admin/src/index.ts",
      "tools/scripts/index.ts",
      "services/api/main.ts",
      "services/worker/main.ts",
      "apps/web/src/unique.ts",
    ]) {
      const open = harness.tabOpen(path)!;
      expect(open.title).toBe(path);
      expect(open.getAttribute("aria-label")).toBe(path);
    }
    const webRow = harness.tab("apps/web/src/index.ts")!;
    expect(
      descendants(webRow, (element) => element.classList.contains("file-tab-dir")).map(
        (element) => element.textContent,
      ),
    ).toEqual(["web/src/"]);

    harness.closeButton("apps/admin/src/index.ts").click();
    expect(harness.tab("apps/admin/src/index.ts")).toBeUndefined();
    expect(harness.tabOpen("apps/web/src/index.ts")?.textContent).toBe("src/index.ts");
    expect(harness.tabOpen("tools/scripts/index.ts")?.textContent).toBe("scripts/index.ts");

    harness.closeButton("tools/scripts/index.ts").click();
    expect(harness.tab("tools/scripts/index.ts")).toBeUndefined();
    expect(harness.tabOpen("apps/web/src/index.ts")?.textContent).toBe("index.ts");

    harness.closeButton("services/worker/main.ts").click();
    expect(harness.tabOpen("services/api/main.ts")?.textContent).toBe("main.ts");
    expect(harness.tabOpen("apps/web/src/unique.ts")?.textContent).toBe("unique.ts");
  });

  it("updates tab hints across tab and workspace switches without resetting editor state", async () => {
    const harness = createHarness();
    harness.addFile("D:/proj", "apps/web/src/index.ts", "web disk\nline two", "rev-web");
    harness.addFile("D:/proj", "apps/admin/src/index.ts", "admin disk\nline two", "rev-admin");
    harness.addFile("D:/other", "lib/index.ts", "other lib", "rev-lib");
    harness.addFile("D:/other", "src/index.ts", "other src", "rev-src");
    harness.workbench.setWorkspace("D:/proj");

    const webView = await harness.openFile("apps/web/src/index.ts");
    webView.edit("web draft\nline two");
    webView.select(4);
    await harness.openFile("apps/admin/src/index.ts");
    harness.elements.get("split-view")!.click();
    expect(harness.elements.get("split-view")?.getAttribute("aria-pressed")).toBe("true");
    expect(harness.tabOpen("apps/web/src/index.ts")?.textContent).toBe("web/src/index.ts");
    expect(harness.tabOpen("apps/admin/src/index.ts")?.textContent).toBe("admin/src/index.ts");
    const webOpen = harness.tabOpen("apps/web/src/index.ts")!;
    expect(webOpen.title).toBe("apps/web/src/index.ts · 未保存");
    expect(webOpen.getAttribute("aria-label")).toBe("apps/web/src/index.ts · 未保存");
    expect(harness.tab("apps/web/src/index.ts")?.dataset.dirty).toBe("true");

    const previewCalls = harness.calls.preview.length;
    const mainScroll = harness.elements.get("main-scroll")!;
    const filePanel = harness.elements.get("file-panel")!;
    mainScroll.scrollTop = 42;
    filePanel.scrollTop = 88;
    webOpen.click();
    await flush();
    expect(mainScroll.scrollTop).toBe(42);
    expect(filePanel.scrollTop).toBe(88);
    const restored = fakeViews().at(-1)!;
    expect(restored.state).toBe(webView.state);
    expect(restored.state.sliceDoc()).toBe("web draft\nline two");
    expect(restored.state.selection.main.head).toBe(4);
    expect(harness.tab("apps/web/src/index.ts")?.dataset.active).toBe("true");
    expect(harness.elements.get("split-view")?.getAttribute("aria-pressed")).toBe("true");
    expect(harness.tabOpen("apps/web/src/index.ts")?.textContent).toBe("web/src/index.ts");
    expect(harness.tabOpen("apps/admin/src/index.ts")?.textContent).toBe("admin/src/index.ts");

    harness.closeButton("apps/web/src/index.ts").click();
    expect(harness.dialog().open).toBe(true);
    harness.elements.get("unsaved-cancel")!.click();
    expect(harness.dialog().open).toBe(false);
    expect(harness.tabOpen("apps/web/src/index.ts")?.textContent).toBe("web/src/index.ts");
    expect(harness.calls.preview).toHaveLength(previewCalls);

    harness.workbench.setWorkspace("D:/other");
    await harness.openFile("lib/index.ts");
    await harness.openFile("src/index.ts");
    expect(harness.tabOpen("lib/index.ts")?.textContent).toBe("lib/index.ts");
    expect(harness.tabOpen("src/index.ts")?.textContent).toBe("src/index.ts");

    harness.workbench.setWorkspace("D:/proj");
    await flush();
    expect(harness.tab("apps/web/src/index.ts")?.dataset.dirty).toBe("true");
    expect(harness.tabOpen("apps/web/src/index.ts")?.textContent).toBe("web/src/index.ts");
    expect(harness.tabOpen("apps/admin/src/index.ts")?.textContent).toBe("admin/src/index.ts");
    const reopened = await harness.openFile("apps/web/src/index.ts");
    expect(reopened.state.sliceDoc()).toBe("web draft\nline two");
    expect(reopened.state.selection.main.head).toBe(4);
    expect(harness.tabOpen("apps/web/src/index.ts")?.title).toBe("apps/web/src/index.ts · 未保存");

    harness.closeButton("apps/admin/src/index.ts").click();
    expect(harness.dialog().open).toBe(false);
    expect(harness.tabOpen("apps/web/src/index.ts")?.textContent).toBe("index.ts");
    expect(harness.tabOpen("apps/web/src/index.ts")?.title).toBe("apps/web/src/index.ts · 未保存");
  });

  it("keeps file names, dirty markers and close controls visible in narrow tab bars", () => {
    const css = readFileSync(new URL("../desktop/styles.css", import.meta.url), "utf8");
    expect(css).toMatch(/\.file-tab\s*\{[^}]*flex:\s*none/);
    expect(css).toMatch(/\.file-tab button:first-child\s*\{[^}]*display:\s*flex/);
    expect(css).toMatch(/\.file-tab button:first-child\s*\{[^}]*max-width:\s*180px/);
    expect(css).toMatch(/\.file-tab-dir\s*\{[^}]*flex:\s*0\s+1000\s+auto/);
    expect(css).toMatch(/\.file-tab-dir\s*\{[^}]*min-width:\s*0/);
    expect(css).toMatch(/\.file-tab-dir\s*\{[^}]*text-overflow:\s*ellipsis/);
    expect(css).toMatch(/\.file-tab-name\s*\{[^}]*flex:\s*0\s+1\s+auto/);
    expect(css).toMatch(/\.file-tab button:last-child\s*\{[^}]*flex:\s*none/);
    expect(css).toMatch(/\.file-tab\[data-dirty="true"\] \.file-row::after\s*\{[^}]*flex:\s*none/);
    expect(css).toMatch(/#file-tabs\s*\{[^}]*overflow-x:\s*auto/);
    expect(css).toMatch(/#file-tabs\s*\{[^}]*overscroll-behavior-x:\s*contain/);
  });

  it("scrolls the tab bar only as needed when opening or switching to hidden tabs", async () => {
    const harness = createHarness();
    const files = ["a", "b", "c", "d"].map((name) => `src/${name}.ts`);
    for (const path of files) harness.addFile("D:/proj", path, path, "rev-" + path);
    const tabs = harness.elements.get("file-tabs")!;
    const mainScroll = harness.elements.get("main-scroll")!;
    tabs.clientWidth = 250;
    harness.workbench.setWorkspace("D:/proj");

    await harness.openFile(files[0]!);
    expect(tabs.scrollLeft).toBe(0);
    await harness.openFile(files[1]!);
    expect(tabs.scrollLeft).toBe(0);

    // The third tab extends past the 250px bar; later tabs move the bar further right.
    await harness.openFile(files[2]!);
    expect(tabs.scrollLeft).toBe(60);
    await harness.openFile(files[3]!);
    expect(tabs.scrollLeft).toBe(165);
    mainScroll.scrollTop = 55;
    mainScroll.scrollLeft = 12;

    // The file filter's Enter path switches to the clipped leftmost open tab.
    await harness.filterEnter("a.ts");
    expect(tabs.scrollLeft).toBe(0);
    expect(harness.tab(files[0]!)?.dataset.active).toBe("true");

    // Switching to a fully visible tab keeps the current scroll position.
    harness.tabOpen(files[1]!)!.click();
    await flush();
    expect(tabs.scrollLeft).toBe(0);

    // The keyboard path to the clipped rightmost tab scrolls the bar right.
    await harness.filterEnter("d.ts");
    expect(tabs.scrollLeft).toBe(165);
    expect(harness.tab(files[3]!)?.dataset.active).toBe("true");

    // A visible tab in the scrolled view keeps the position.
    harness.tabOpen(files[2]!)!.click();
    await flush();
    expect(tabs.scrollLeft).toBe(165);

    // Switching back to the clipped left end scrolls only the tab bar.
    harness.tabOpen(files[0]!)!.click();
    await flush();
    expect(tabs.scrollLeft).toBe(0);
    expect(mainScroll.scrollTop).toBe(55);
    expect(mainScroll.scrollLeft).toBe(12);
    expect(tabs.scrollCalls).toHaveLength(0);
  });

  it("reveals the active tab after narrowing without stealing focus or scrolling the page", async () => {
    const harness = createHarness();
    const files = ["a", "b", "c", "d"].map((name) => `src/${name}.ts`);
    for (const path of files) harness.addFile("D:/proj", path, path, "rev-" + path);
    const tabs = harness.elements.get("file-tabs")!;
    harness.resizeTabs(500);
    harness.workbench.setWorkspace("D:/proj");
    for (const path of files.slice(0, 3)) await harness.openFile(path);
    const view = await harness.openFile(files[3]!);
    expect(tabs.scrollLeft).toBe(0);

    const mainScroll = harness.elements.get("main-scroll")!;
    mainScroll.scrollTop = 42;
    mainScroll.scrollLeft = 9;
    harness.doc.activeElement = harness.elements.get("preview-body")!;
    const focusBefore = view.focusCount;

    harness.resizeTabs(250);
    expect(tabs.scrollLeft).toBe(165);
    expect(harness.doc.activeElement).toBe(harness.elements.get("preview-body"));
    expect(view.focusCount).toBe(focusBefore);
    expect(mainScroll.scrollTop).toBe(42);
    expect(mainScroll.scrollLeft).toBe(9);
    expect(tabs.scrollCalls).toHaveLength(0);

    // Widening then narrowing with an already fully visible active tab keeps the bar still.
    harness.tabOpen(files[0]!)!.click();
    await flush();
    expect(tabs.scrollLeft).toBe(0);
    harness.resizeTabs(300);
    expect(tabs.scrollLeft).toBe(0);
    harness.resizeTabs(280);
    expect(tabs.scrollLeft).toBe(0);

    // An active tab hidden on the left after manual browsing is revealed by narrowing.
    tabs.scrollLeft = 165;
    harness.resizeTabs(260);
    expect(tabs.scrollLeft).toBe(0);
  });

  it("keeps manual tab bar browsing position across dirty-state refreshes", async () => {
    const harness = createHarness();
    const files = ["a", "b", "c", "d"].map((name) => `src/${name}.ts`);
    for (const path of files) harness.addFile("D:/proj", path, path, "rev-" + path);
    const tabs = harness.elements.get("file-tabs")!;
    harness.resizeTabs(250);
    harness.workbench.setWorkspace("D:/proj");
    for (const path of files) await harness.openFile(path);
    expect(tabs.scrollLeft).toBe(165);

    const view = fakeViews().at(-1)!;
    // Browse left while the rightmost tab remains active.
    tabs.scrollLeft = 40;
    view.edit(files[3]! + " changed");
    expect(harness.tab(files[3]!)?.dataset.dirty).toBe("true");
    expect(harness.tab(files[3]!)?.dataset.active).toBe("true");
    expect(tabs.scrollLeft).toBe(40);

    harness.elements.get("save-file")!.click();
    await flush();
    expect(harness.tab(files[3]!)?.dataset.dirty).toBe("false");
    expect(tabs.scrollLeft).toBe(40);

    // Widening keeps the manual position; a later narrowing reveals the active tab again.
    harness.resizeTabs(300);
    expect(tabs.scrollLeft).toBe(40);
    harness.resizeTabs(200);
    expect(tabs.scrollLeft).toBe(215);
  });

  it("asks in Chinese before closing a dirty tab and preserves tabs, drafts and selection on cancel and Esc", async () => {
    const harness = createHarness();
    harness.addFile("D:/proj", "src/editor.ts", "const value = 1;\n第二行", "rev-1");
    harness.workbench.setWorkspace("D:/proj");
    const view = await harness.openFile("src/editor.ts");
    const draft = "const value = 2;\n第二行新增";
    view.edit(draft);
    view.select(7);
    expect(harness.tab("src/editor.ts")?.dataset.dirty).toBe("true");

    harness.closeButton("src/editor.ts").click();
    expect(harness.dialog().open).toBe(true);
    expect(harness.elements.get("unsaved-path")?.textContent).toBe("src/editor.ts");
    expect(harness.elements.get("unsaved-save")?.textContent).toBe("保存并关闭");
    expect(harness.elements.get("unsaved-discard")?.textContent).toBe("放弃改动");
    expect(harness.elements.get("unsaved-cancel")?.textContent).toBe("取消");
    expect(harness.elements.get("unsaved-error")?.hidden).toBe(true);
    expect(harness.doc.activeElement).toBe(harness.elements.get("unsaved-cancel"));
    expect(harness.calls.save).toHaveLength(0);
    expect(view.destroyed).toBe(false);
    expect(view.state.sliceDoc()).toBe(draft);
    expect(view.state.selection.main.head).toBe(7);

    const focusBeforeCancel = view.focusCount;
    harness.elements.get("unsaved-cancel")!.click();
    expect(harness.dialog().open).toBe(false);
    expect(view.destroyed).toBe(false);
    expect(view.state.sliceDoc()).toBe(draft);
    expect(view.state.selection.main.head).toBe(7);
    expect(view.focusCount).toBe(focusBeforeCancel + 1);
    expect(harness.tab("src/editor.ts")?.dataset.dirty).toBe("true");

    harness.closeButton("src/editor.ts").click();
    const dialogEscape = harness.dialog().dispatch("keydown", { key: "Escape" });
    expect(dialogEscape.prevented).toBe(true);
    expect(dialogEscape.stopped).toBe(true);
    expect(harness.dialog().open).toBe(false);
    expect(view.destroyed).toBe(false);
    expect(view.state.sliceDoc()).toBe(draft);
    expect(view.state.selection.main.head).toBe(7);

    harness.closeButton("src/editor.ts").click();
    const documentEscape = harness.doc.dispatch("keydown", { key: "Escape" });
    expect(documentEscape.prevented).toBe(true);
    expect(harness.dialog().open).toBe(false);
    expect(view.state.selection.main.head).toBe(7);

    harness.closeButton("src/editor.ts").click();
    const cancelEvent = harness.dialog().dispatch("cancel");
    expect(cancelEvent.prevented).toBe(true);
    expect(harness.dialog().open).toBe(false);
    expect(view.state.sliceDoc()).toBe(draft);
    expect(view.state.selection.main.head).toBe(7);
    expect(harness.tab("src/editor.ts")?.dataset.dirty).toBe("true");
    expect(harness.calls.save).toHaveLength(0);
    expect(harness.windowFake.confirm).not.toHaveBeenCalled();
  });

  it("ignores keys and clicks during Chinese IME composition until composition ends", async () => {
    const harness = createHarness();
    harness.addFile("D:/proj", "src/ime.ts", "旧内容", "rev-ime");
    harness.workbench.setWorkspace("D:/proj");
    const view = await harness.openFile("src/ime.ts");
    view.edit("新的中文内容");
    view.select(2);

    harness.closeButton("src/ime.ts").click();
    const dialog = harness.dialog();
    expect(dialog.open).toBe(true);

    dialog.dispatch("compositionstart");
    const enterDuringComposition = dialog.dispatch("keydown", { key: "Enter", keyCode: 229 });
    expect(enterDuringComposition.prevented).toBe(true);
    const escapeDuringComposition = dialog.dispatch("keydown", {
      key: "Escape",
      isComposing: true,
    });
    expect(escapeDuringComposition.prevented).toBe(true);
    dialog.dispatch("keydown", { key: "Escape", keyCode: 229 });
    dialog.dispatch("cancel");
    harness.elements.get("unsaved-save")!.click();
    harness.elements.get("unsaved-discard")!.click();
    harness.elements.get("unsaved-cancel")!.click();
    expect(dialog.open).toBe(true);
    expect(harness.calls.save).toHaveLength(0);
    expect(harness.tab("src/ime.ts")?.dataset.dirty).toBe("true");
    expect(view.destroyed).toBe(false);
    expect(view.state.sliceDoc()).toBe("新的中文内容");
    expect(view.state.selection.main.head).toBe(2);

    dialog.dispatch("compositionend");
    const escapeAfterComposition = dialog.dispatch("keydown", { key: "Escape" });
    expect(escapeAfterComposition.prevented).toBe(true);
    expect(dialog.open).toBe(false);
    expect(view.state.sliceDoc()).toBe("新的中文内容");
    expect(view.state.selection.main.head).toBe(2);
  });

  it("saves and closes only the target tab after a revision-checked save succeeds", async () => {
    const harness = createHarness();
    harness.addFile("D:/proj", "src/a.ts", "const a = 1;\n", "rev-a");
    harness.addFile("D:/proj", "src/b.ts", "const b = 1;\n", "rev-b");
    harness.workbench.setWorkspace("D:/proj");

    const firstView = await harness.openFile("src/a.ts");
    firstView.edit("const a = 2;\n");
    const secondView = await harness.openFile("src/b.ts");
    secondView.edit("const b = 2;\n");
    expect(harness.tab("src/a.ts")?.dataset.dirty).toBe("true");
    expect(harness.tab("src/b.ts")?.dataset.dirty).toBe("true");

    const pending = Promise.withResolvers<TextPreview>();
    harness.setSaveHandler(() => pending.promise);
    harness.closeButton("src/a.ts").click();
    expect(harness.dialog().open).toBe(true);
    harness.elements.get("unsaved-save")!.click();
    expect(harness.calls.save).toHaveLength(1);
    expect(harness.calls.save[0]).toEqual({
      root: "D:/proj",
      path: "src/a.ts",
      revision: "rev-a",
      text: "const a = 2;\n",
    });
    expect(harness.elements.get("unsaved-save")?.disabled).toBe(true);
    expect(harness.elements.get("unsaved-discard")?.disabled).toBe(true);
    expect(harness.elements.get("unsaved-cancel")?.disabled).toBe(true);
    expect(harness.elements.get("unsaved-save")?.textContent).toBe("正在保存…");
    harness.dialog().dispatch("keydown", { key: "Escape" });
    expect(harness.dialog().open).toBe(true);

    const savedA = {
      kind: "text" as const,
      text: "const a = 2;\n",
      truncated: false,
      revision: "rev-a2",
    };
    harness.addFile("D:/proj", "src/a.ts", savedA.text, savedA.revision);
    pending.resolve(savedA);
    await flush();

    expect(harness.dialog().open).toBe(false);
    expect(harness.tab("src/a.ts")).toBeUndefined();
    expect(harness.tab("src/b.ts")?.dataset.dirty).toBe("true");
    expect(secondView.destroyed).toBe(false);
    expect(secondView.state.sliceDoc()).toBe("const b = 2;\n");
    expect(harness.diskFile("D:/proj", "src/a.ts")?.text).toBe("const a = 2;\n");
    expect(harness.elements.get("unsaved-save")?.disabled).toBe(false);
    expect(harness.elements.get("unsaved-save")?.textContent).toBe("保存并关闭");

    harness.setSaveHandler(undefined);
    harness.closeButton("src/b.ts").click();
    expect(harness.dialog().open).toBe(true);
    harness.elements.get("unsaved-save")!.click();
    await flush();
    expect(harness.dialog().open).toBe(false);
    expect(harness.tab("src/b.ts")).toBeUndefined();
    expect(harness.calls.save).toHaveLength(2);
    expect(harness.calls.save[1]).toEqual({
      root: "D:/proj",
      path: "src/b.ts",
      revision: "rev-b",
      text: "const b = 2;\n",
    });
    expect(secondView.destroyed).toBe(true);
    expect(harness.diskFile("D:/proj", "src/b.ts")?.text).toBe("const b = 2;\n");
  });

  it("keeps the dirty tab and shows the real error on rejected, conflicted or failed saves", async () => {
    const cases: Array<{
      name: string;
      error: string;
      prepare?: (harness: ReturnType<typeof createHarness>) => void;
    }> = [
      {
        name: "保存被拒绝",
        error: "保存被拒绝：没有写入权限",
      },
      {
        name: "磁盘版本冲突",
        error: conflictMessage,
        prepare: (harness) => {
          harness.addFile("D:/proj", "src/conflict.ts", "磁盘上的新内容", "rev-disk-new");
        },
      },
      {
        name: "写入失败",
        error: "写入失败：EACCES",
      },
    ];

    for (const scenario of cases) {
      const harness = createHarness();
      harness.addFile("D:/proj", "src/conflict.ts", "原始磁盘内容", "rev-original");
      harness.workbench.setWorkspace("D:/proj");
      const view = await harness.openFile("src/conflict.ts");
      view.edit("本地未保存草稿");
      view.select(3);
      scenario.prepare?.(harness);
      if (scenario.name !== "磁盘版本冲突") {
        harness.setSaveHandler(async () => {
          throw new Error(scenario.error);
        });
      }

      harness.closeButton("src/conflict.ts").click();
      expect(harness.dialog().open).toBe(true);
      harness.elements.get("unsaved-save")!.click();
      await flush();

      expect(harness.dialog().open).toBe(true);
      expect(harness.elements.get("unsaved-error")?.hidden).toBe(false);
      expect(harness.elements.get("unsaved-error")?.textContent).toContain(scenario.error);
      expect(harness.elements.get("unsaved-save")?.disabled).toBe(false);
      expect(harness.elements.get("unsaved-save")?.textContent).toBe("保存并关闭");
      expect(harness.tab("src/conflict.ts")?.dataset.dirty).toBe("true");
      expect(view.destroyed).toBe(false);
      expect(view.state.sliceDoc()).toBe("本地未保存草稿");
      expect(view.state.selection.main.head).toBe(3);
      expect(harness.calls.save).toHaveLength(1);
      expect(harness.calls.save[0]?.revision).toBe("rev-original");
      expect(harness.calls.save[0]?.text).toBe("本地未保存草稿");
      const expectedDisk = scenario.name === "磁盘版本冲突" ? "磁盘上的新内容" : "原始磁盘内容";
      expect(harness.diskFile("D:/proj", "src/conflict.ts")?.text).toBe(expectedDisk);
    }
  });

  it("blocks keyboard activation of the focused discard button and still allows Esc", async () => {
    const harness = createHarness();
    harness.addFile("D:/proj", "src/a.ts", "磁盘内容", "rev-a");
    harness.workbench.setWorkspace("D:/proj");
    const view = await harness.openFile("src/a.ts");
    view.edit("未保存的草稿");
    view.select(2);
    harness.closeButton("src/a.ts").click();
    const discard = harness.elements.get("unsaved-discard")!;
    discard.focus();
    for (const key of ["Enter", " "]) {
      expect(discard.dispatch("keydown", { key }).prevented).toBe(true);
      expect(discard.dispatch("keyup", { key }).prevented).toBe(true);
      discard.dispatch("click", { detail: 0 });
      expect(harness.dialog().open).toBe(true);
      expect(harness.tab("src/a.ts")?.dataset.dirty).toBe("true");
    }
    discard.dispatch("keydown", { key: "Escape" });
    expect(harness.dialog().open).toBe(false);
    expect(view.destroyed).toBe(false);
    expect(view.state.sliceDoc()).toBe("未保存的草稿");
    expect(view.state.selection.main.head).toBe(2);
    expect(harness.calls.save).toHaveLength(0);
  });

  it("only discards the target draft when discard is explicitly clicked, preserving other tabs and split view", async () => {
    const harness = createHarness();
    harness.addFile("D:/proj", "src/a.ts", "磁盘 A", "rev-a");
    harness.addFile("D:/proj", "src/b.ts", "磁盘 B", "rev-b");
    harness.workbench.setWorkspace("D:/proj");
    const viewA = await harness.openFile("src/a.ts");
    viewA.edit("A 草稿");
    const viewB = await harness.openFile("src/b.ts");
    viewB.edit("B 草稿");
    harness.elements.get("split-view")!.click();
    expect(harness.elements.get("split-view")?.getAttribute("aria-pressed")).toBe("true");

    harness.closeButton("src/a.ts").click();
    expect(harness.dialog().open).toBe(true);
    harness.elements.get("unsaved-cancel")!.click();
    expect(harness.tab("src/a.ts")).toBeDefined();
    harness.closeButton("src/a.ts").click();
    harness.elements.get("unsaved-discard")!.click();

    expect(harness.dialog().open).toBe(false);
    expect(harness.tab("src/a.ts")).toBeUndefined();
    expect(harness.tab("src/b.ts")?.dataset.dirty).toBe("true");
    expect(viewB.destroyed).toBe(false);
    expect(viewB.state.sliceDoc()).toBe("B 草稿");
    expect(harness.elements.get("split-view")?.getAttribute("aria-pressed")).toBe("true");
    expect(harness.diskFile("D:/proj", "src/a.ts")?.text).toBe("磁盘 A");
    expect(harness.calls.save).toHaveLength(0);

    const reopened = await harness.openFile("src/a.ts");
    expect(reopened.state.sliceDoc()).toBe("磁盘 A");
    expect(harness.tab("src/a.ts")?.dataset.dirty).toBe("false");
    expect(harness.tab("src/b.ts")?.dataset.dirty).toBe("true");
  });

  it("isolates dirty drafts and save revisions across tabs and projects", async () => {
    const harness = createHarness();
    harness.addFile("D:/project-a", "src/shared.ts", "A 磁盘", "rev-a");
    harness.addFile("D:/project-b", "src/shared.ts", "B 磁盘", "rev-b");
    harness.addFile("D:/project-b", "src/other.ts", "B 其他磁盘", "rev-other");

    harness.workbench.setWorkspace("D:/project-a");
    const viewA = await harness.openFile("src/shared.ts");
    viewA.edit("A 草稿");
    expect(harness.tab("src/shared.ts")?.dataset.dirty).toBe("true");
    harness.closeButton("src/shared.ts").click();
    expect(harness.dialog().open).toBe(true);

    harness.workbench.setWorkspace("D:/project-b");
    await flush();
    expect(harness.dialog().open).toBe(false);
    const viewB = await harness.openFile("src/shared.ts");
    expect(viewB.state.sliceDoc()).toBe("B 磁盘");
    viewB.edit("B 草稿");
    const otherView = await harness.openFile("src/other.ts");
    otherView.edit("B 其他草稿");

    harness.closeButton("src/shared.ts").click();
    expect(harness.dialog().open).toBe(true);
    harness.elements.get("unsaved-save")!.click();
    await flush();
    expect(harness.dialog().open).toBe(false);
    expect(harness.tab("src/shared.ts")).toBeUndefined();
    expect(harness.tab("src/other.ts")?.dataset.dirty).toBe("true");
    expect(harness.calls.save).toHaveLength(1);
    expect(harness.calls.save[0]).toEqual({
      root: "D:/project-b",
      path: "src/shared.ts",
      revision: "rev-b",
      text: "B 草稿",
    });
    expect(harness.diskFile("D:/project-a", "src/shared.ts")?.text).toBe("A 磁盘");
    expect(harness.diskFile("D:/project-b", "src/shared.ts")?.text).toBe("B 草稿");
    expect(harness.diskFile("D:/project-b", "src/other.ts")?.text).toBe("B 其他磁盘");

    harness.workbench.setWorkspace("D:/project-a");
    await flush();
    expect(harness.tab("src/shared.ts")?.dataset.dirty).toBe("true");
    const restoredA = await harness.openFile("src/shared.ts");
    expect(restoredA.state.sliceDoc()).toBe("A 草稿");

    harness.closeButton("src/shared.ts").click();
    expect(harness.dialog().open).toBe(true);
    harness.elements.get("unsaved-discard")!.click();
    expect(harness.dialog().open).toBe(false);
    expect(harness.tab("src/shared.ts")).toBeUndefined();
    expect(harness.diskFile("D:/project-a", "src/shared.ts")?.text).toBe("A 磁盘");

    harness.workbench.setWorkspace("D:/project-b");
    await flush();
    expect(harness.tab("src/other.ts")?.dataset.dirty).toBe("true");
    const restoredOther = await harness.openFile("src/other.ts");
    expect(restoredOther.state.sliceDoc()).toBe("B 其他草稿");
    expect(harness.tab("src/shared.ts")).toBeUndefined();
    expect(harness.calls.save).toHaveLength(1);
  });

  it("previews images, ignores stale switches and shows decode errors", async () => {
    const harness = createHarness();
    for (const path of ["shots/a.png", "shots/b.png", "shots/c.png", "shots/broken.png"]) {
      harness.addFile("D:/proj", path, "placeholder", "rev-" + path);
    }
    const requests = new Map<string, PromiseWithResolvers<FilePreview>>();
    harness.api.preview = vi.fn((path: string) => {
      const pending = Promise.withResolvers<FilePreview>();
      requests.set(path, pending);
      return pending.promise;
    });
    harness.workbench.setWorkspace("D:/proj");
    const previewBody = harness.elements.get("preview-body")!;
    function inPreview(predicate: (element: FakeElement) => boolean) {
      const match = descendants(previewBody, predicate)[0];
      if (!match) throw new Error("Expected preview element");
      return match;
    }
    function imageInPreview() {
      return inPreview((element) => element.tagName === "img");
    }
    function rootInPreview() {
      return inPreview((element) => element.classList.contains("image-preview"));
    }
    function stageInPreview() {
      return inPreview((element) => element.classList.contains("image-stage"));
    }
    function statusInPreview() {
      return inPreview((element) => element.getAttribute("role") === "status");
    }
    function buttonInPreview(label: string) {
      return inPreview(
        (element) => element.tagName === "button" && element.getAttribute("aria-label") === label,
      );
    }

    await harness.openFile("shots/a.png");
    requests.get("shots/a.png")!.resolve({ kind: "image", src: "data:image/png;base64,AAAA" });
    await flush();
    const firstImage = imageInPreview();
    stageInPreview().clientWidth = 800;
    stageInPreview().clientHeight = 400;
    firstImage.naturalWidth = 2000;
    firstImage.naturalHeight = 1000;
    firstImage.dispatch("load");
    expect(statusInPreview().textContent).toBe("2000 × 1000 · 40% · 适应视口");
    expect(firstImage.style.width).toBe("800px");
    expect(firstImage.style.height).toBe("400px");

    buttonInPreview("原始尺寸").click();
    expect(statusInPreview().textContent).toBe("2000 × 1000 · 100% · 原始尺寸");
    expect(firstImage.style.width).toBe("2000px");
    stageInPreview().scrollLeft = 120;
    rootInPreview().dispatch("keydown", { key: "-" });
    expect(statusInPreview().textContent).toBe("2000 × 1000 · 75%");

    // B's late result must not replace C or the loading state.
    await harness.openFile("shots/b.png");
    expect(previewBody.textContent).toContain("正在读取文件…");
    await harness.openFile("shots/c.png");
    expect(previewBody.textContent).toContain("正在读取文件…");
    requests.get("shots/b.png")!.resolve({ kind: "image", src: "data:image/png;base64,BBBB" });
    await flush();
    expect(previewBody.textContent).toContain("正在读取文件…");

    // Events from the replaced image must not touch C's preview.
    firstImage.dispatch("load");
    firstImage.dispatch("error");
    expect(previewBody.textContent).toContain("正在读取文件…");
    expect(firstImage.style.width).toBe("");

    requests.get("shots/c.png")!.resolve({ kind: "image", src: "data:image/png;base64,CCCC" });
    await flush();
    const secondImage = imageInPreview();
    expect(secondImage).not.toBe(firstImage);
    stageInPreview().clientWidth = 800;
    stageInPreview().clientHeight = 400;
    secondImage.naturalWidth = 1600;
    secondImage.naturalHeight = 800;
    secondImage.dispatch("load");
    expect(statusInPreview().textContent).toBe("1600 × 800 · 50% · 适应视口");
    expect(secondImage.style.width).toBe("800px");
    stageInPreview().scrollLeft = 90;

    await harness.openFile("shots/broken.png");
    requests.get("shots/broken.png")!.resolve({
      kind: "image",
      src: "data:image/png;base64,broken",
    });
    await flush();
    const brokenImage = imageInPreview();
    brokenImage.dispatch("error");
    expect(previewBody.textContent).toContain("图片无法解码。");
    expect(inPreview((element) => element.getAttribute("role") === "alert").hidden).toBe(false);
    expect(secondImage.style.width).toBe("");
    expect(secondImage.style.height).toBe("");
    expect(stageInPreview().hidden).toBe(true);
    expect(stageInPreview().scrollLeft).toBe(0);
  });

  it("labels the unsaved changes dialog and keeps actions accessible in narrow windows", () => {
    const html = readFileSync(new URL("../desktop/index.html", import.meta.url), "utf8");
    const css = readFileSync(new URL("../desktop/styles.css", import.meta.url), "utf8");

    expect(html).toMatch(/<dialog\s+id="unsaved-dialog"[^>]*aria-labelledby="unsaved-title"/);
    expect(html).toContain('id="unsaved-title">有未保存的改动');
    expect(html).toContain('id="unsaved-path"');
    expect(html).toContain('id="unsaved-error" role="alert" hidden');
    for (const [id, label] of [
      ["save", "保存并关闭"],
      ["discard", "放弃改动"],
      ["cancel", "取消"],
    ]) {
      expect(html).toMatch(
        new RegExp(`<button[^>]*id="unsaved-${id}"[^>]*type="button"[^>]*>${label}</button>`),
      );
    }

    expect(css).toMatch(/#unsaved-dialog\s*\{[^}]*width:\s*min\([^}]*max-height:/);
    expect(css).toMatch(/#unsaved-dialog\s*\{[^}]*overflow:\s*auto/);
    expect(css).toMatch(
      /#unsaved-description,\s*#unsaved-path,\s*#unsaved-error\s*\{[^}]*overflow-wrap:\s*anywhere/,
    );
    expect(css).toMatch(/\.unsaved-actions\s*\{[^}]*flex-wrap:\s*wrap/);
    expect(css).toMatch(
      /@media \(max-width: 520px\)[\s\S]*?\.unsaved-actions\s*\{[^}]*flex-direction:\s*column/,
    );
  });
});

describe("workspace Markdown heading navigation", () => {
  function findInPreview(
    harness: ReturnType<typeof createHarness>,
    predicate: (element: FakeElement) => boolean,
  ) {
    const preview = harness.elements.get("preview-body")!;
    const match = descendants(preview, predicate)[0];
    if (!match) throw new Error("Expected Markdown preview element");
    return match;
  }

  function headingsInPreview(harness: ReturnType<typeof createHarness>) {
    return descendants(
      harness.elements.get("preview-body")!,
      (element) => element.getAttribute("data-document-heading") !== null,
    );
  }

  function anchorsInPreview(harness: ReturnType<typeof createHarness>) {
    return descendants(
      harness.elements.get("preview-body")!,
      (element) => element.tagName === "button" && element.classList.contains("document-anchor"),
    );
  }

  it("scrolls only the matched heading for duplicate, Chinese, encoded and escaped titles", async () => {
    const harness = createHarness();
    const markdown = [
      "## 概览",
      "",
      "[中文](#概览)",
      "",
      "[编码](#%E6%A6%82%E8%A7%88)",
      "",
      "## 概览",
      "",
      "[重复](#概览-1)",
      "",
      "[编码重复](#%E6%A6%82%E8%A7%88-1)",
      "",
      "## 概览 \\*重点\\* &amp; 补充",
      "",
      "[转义](#%E6%A6%82%E8%A7%88-%E9%87%8D%E7%82%B9-%E8%A1%A5%E5%85%85)",
      "",
      "## C\\+\\+ 指南",
      "",
      "[符号](#c-%E6%8C%87%E5%8D%97)",
      "",
      "[不存在](#不存在)",
      "",
      "[斜杠](#概/览)",
      "",
      "[空字节](#概%00览)",
      "",
      "[坏编码](#%E6%A6)",
      "",
      "[跨文件](other.md#概览)",
      "",
      "[外部](https://example.com/#概览)",
      "",
      "[危险](javascript:alert(1))",
    ].join("\n");
    harness.addFile("D:/proj", "docs/guide.md", markdown, "rev-guide");
    harness.workbench.setWorkspace("D:/proj");
    await harness.openFile("docs/guide.md");

    const headings = headingsInPreview(harness);
    expect(headings.map((heading) => heading.dataset.documentHeading)).toEqual([
      "概览",
      "概览-1",
      "概览-重点-补充",
      "c-指南",
    ]);
    expect(headings[2]?.textContent).toBe("概览 *重点* & 补充");

    const anchors = anchorsInPreview(harness);
    expect(anchors.map((anchor) => anchor.dataset.documentAnchor)).toEqual([
      "概览",
      "概览",
      "概览-1",
      "概览-1",
      "概览-重点-补充",
      "c-指南",
    ]);
    const inert = descendants(
      harness.elements.get("preview-body")!,
      (element) => element.tagName === "span" && element.classList.contains("document-link"),
    );
    expect(inert).toHaveLength(7);
    const preview = harness.elements.get("preview-body")!;
    expect(preview.textContent).toContain("危险");
    expect(preview.textContent).not.toContain("javascript:alert(1)");
    expect(
      descendants(
        preview,
        (element) =>
          element.tagName === "a" ||
          element.getAttribute("href") !== null ||
          element.getAttribute("src") !== null,
      ),
    ).toEqual([]);

    const filePanel = harness.elements.get("file-panel")!;
    const mainScroll = harness.elements.get("main-scroll")!;
    const editorArea = harness.elements.get("editor-area")!;
    filePanel.rectTop = 40;
    filePanel.clientHeight = 400;
    filePanel.scrollHeight = 5000;
    for (const [index, heading] of headings.entries()) heading.rectTop = 300 + index * 320;
    mainScroll.scrollTop = 55;
    editorArea.scrollTop = 35;

    const targets = [0, 0, 1, 1, 2, 3];
    for (const [index, anchor] of anchors.entries()) {
      filePanel.scrollTop = 0;
      const event = anchor.dispatch("click", { detail: 1 });
      expect(event.prevented).toBe(true);
      const target = headings[targets[index]!]!;
      expect(filePanel.scrollTop).toBe(target.rectTop - filePanel.rectTop - 12);
      expect(mainScroll.scrollTop).toBe(55);
      expect(editorArea.scrollTop).toBe(35);
      expect(headings.every((heading) => heading.scrollCalls.length === 0)).toBe(true);
    }

    filePanel.scrollTop = 123;
    for (const link of inert) {
      const event = link.dispatch("click", { detail: 1 });
      expect(event.prevented).toBe(false);
    }
    expect(filePanel.scrollTop).toBe(123);
    expect(mainScroll.scrollTop).toBe(55);
    expect(editorArea.scrollTop).toBe(35);
    expect(harness.calls.preview).toHaveLength(1);
    expect(harness.calls.save).toHaveLength(0);
  });

  it("ignores replaced previews, keeps source mode and chat links inert and isolates files", async () => {
    const harness = createHarness();
    const document = "## 概览\n\n[跳转](#概览)\n";
    harness.addFile("D:/proj", "docs/a.md", document, "rev-a");
    harness.addFile("D:/proj", "docs/b.md", document, "rev-b");
    harness.workbench.setWorkspace("D:/proj");
    await harness.openFile("docs/a.md");

    const firstAnchor = anchorsInPreview(harness)[0]!;
    const firstHeading = findInPreview(
      harness,
      (element) => element.dataset.documentHeading === "概览",
    );
    await harness.openFile("docs/b.md");
    const secondAnchor = anchorsInPreview(harness)[0]!;
    const secondHeading = findInPreview(
      harness,
      (element) => element.dataset.documentHeading === "概览",
    );
    expect(firstAnchor).not.toBe(secondAnchor);

    const filePanel = harness.elements.get("file-panel")!;
    const mainScroll = harness.elements.get("main-scroll")!;
    const editorArea = harness.elements.get("editor-area")!;
    filePanel.rectTop = 20;
    filePanel.clientHeight = 400;
    filePanel.scrollHeight = 5000;
    firstHeading.rectTop = 500;
    secondHeading.rectTop = 600;
    mainScroll.scrollTop = 55;
    editorArea.scrollTop = 35;

    filePanel.scrollTop = 0;
    const stale = firstAnchor.dispatch("click", { detail: 1 });
    expect(stale.prevented).toBe(false);
    expect(filePanel.scrollTop).toBe(0);
    secondAnchor.dispatch("click", { detail: 1 });
    expect(filePanel.scrollTop).toBe(600 - 20 - 12);
    expect(mainScroll.scrollTop).toBe(55);
    expect(editorArea.scrollTop).toBe(35);

    const source = harness.elements.get("toggle-source")!;
    source.click();
    filePanel.scrollTop = 0;
    const sourceStale = secondAnchor.dispatch("click", { detail: 1 });
    expect(sourceStale.prevented).toBe(false);
    expect(filePanel.scrollTop).toBe(0);

    source.click();
    const renderedAnchor = anchorsInPreview(harness)[0]!;
    const renderedHeading = findInPreview(
      harness,
      (element) => element.dataset.documentHeading === "概览",
    );
    renderedHeading.rectTop = 700;
    expect(renderedAnchor).not.toBe(secondAnchor);
    filePanel.scrollTop = 0;
    renderedAnchor.dispatch("click", { detail: 1 });
    expect(filePanel.scrollTop).toBe(700 - 20 - 12);
    expect(mainScroll.scrollTop).toBe(55);
    expect(editorArea.scrollTop).toBe(35);

    const chat = markdownBody("## 概览\n\n[跳转](#概览)") as unknown as FakeElement;
    expect(
      descendants(chat, (element) => element.getAttribute("data-document-heading") !== null),
    ).toEqual([]);
    expect(descendants(chat, (element) => element.classList.contains("document-anchor"))).toEqual(
      [],
    );
    const chatLink = descendants(chat, (element) =>
      element.classList.contains("document-link"),
    )[0]!;
    expect(chatLink.tagName).toBe("span");
    const chatEvent = chatLink.dispatch("click", { detail: 1 });
    expect(chatEvent.prevented).toBe(false);
    expect(filePanel.scrollTop).toBe(700 - 20 - 12);
  });

  it("keeps relative images and heading navigation working together across draft and page switches", async () => {
    const harness = createHarness();
    const initial = [
      "## 概览",
      "",
      "[跳到概览](#概览)",
      "",
      "![同目录图](same.png)",
      "",
      "![外网](https://example.invalid/tracker.png)",
      "",
      "## 概览",
      "",
      "[跳到重复](#概览-1)",
    ].join("\n");
    const draft = [
      "## 概览",
      "",
      "[跳到草稿](#概览)",
      "",
      "![草稿图](same.png)",
      "",
      "## 概览",
      "",
      "[跳到重复](#概览-1)",
    ].join("\n");
    harness.addFile("D:/proj", "docs/combo.md", initial, "rev-combo");
    const previewCalls: Array<{
      path: string;
      root: string | undefined;
      maxBytes: number | undefined;
    }> = [];
    harness.api.preview = vi.fn(async (path: string, root?: string, maxBytes?: number) => {
      previewCalls.push({ path, root, maxBytes });
      if (path === "docs/same.png")
        return {
          kind: "image" as const,
          src: "data:image/png;base64,U0FNRQ==",
          bytes: 4,
          bytesRead: 4,
        };
      if (path.endsWith(".png")) throw new Error("不应读取图片：" + path);
      if (path === "docs/combo.md")
        return {
          kind: "text" as const,
          text: initial,
          truncated: false,
          revision: "rev-combo",
        };
      throw new Error("文件不存在：" + path);
    });
    harness.workbench.setWorkspace("D:/proj");
    await harness.openFile("docs/combo.md");

    const preview = harness.elements.get("preview-body")!;
    const headings = () =>
      descendants(preview, (element) => element.dataset.documentHeading !== undefined);
    const anchors = () =>
      descendants(
        preview,
        (element) => element.tagName === "button" && element.classList.contains("document-anchor"),
      );
    const images = () => descendants(preview, (element) => element.tagName === "img");
    const fallbacks = () =>
      descendants(preview, (element) => element.classList.contains("document-image-fallback"));

    expect(previewCalls.map((call) => call.path)).toEqual(["docs/combo.md", "docs/same.png"]);
    expect(previewCalls[1]).toMatchObject({ root: "D:/proj" });
    const imageBudget = previewCalls[1]?.maxBytes;
    expect(imageBudget).toBeGreaterThan(0);
    expect(images().map((image) => [image.alt, image.src])).toEqual([
      ["同目录图", "data:image/png;base64,U0FNRQ=="],
    ]);
    expect(fallbacks()).toHaveLength(1);
    expect(fallbacks()[0]?.textContent).toContain("外网");
    expect(headings()).toHaveLength(2);
    expect(headings()[0]?.dataset.documentHeading).toBe("概览");
    expect(headings()[1]?.dataset.documentHeading).toBe("概览-1");
    expect(anchors()).toHaveLength(2);
    expect(anchors()[0]?.dataset.documentAnchor).toBe("概览");
    expect(anchors()[1]?.dataset.documentAnchor).toBe("概览-1");

    const filePanel = harness.elements.get("file-panel")!;
    filePanel.rectTop = 20;
    filePanel.clientHeight = 400;
    filePanel.scrollHeight = 5000;
    headings()[0]!.rectTop = 300;
    headings()[1]!.rectTop = 900;
    filePanel.scrollTop = 0;
    anchors()[0]!.click();
    expect(filePanel.scrollTop).toBe(268);
    filePanel.scrollTop = 0;
    anchors()[1]!.click();
    expect(filePanel.scrollTop).toBe(868);

    const initialAnchors = anchors();
    const source = harness.elements.get("toggle-source")!;
    source.click();
    fakeViews().at(-1)!.edit(draft);
    source.click();
    await flush();
    expect(previewCalls.map((call) => call.path)).toEqual([
      "docs/combo.md",
      "docs/same.png",
      "docs/same.png",
    ]);
    expect(images().map((image) => image.alt)).toEqual(["草稿图"]);
    filePanel.scrollTop = 0;
    const stale = initialAnchors[0]!.dispatch("click", { detail: 1 });
    expect(stale.prevented).toBe(false);
    expect(filePanel.scrollTop).toBe(0);

    headings()[0]!.rectTop = 500;
    headings()[1]!.rectTop = 1000;
    filePanel.scrollTop = 0;
    anchors()[0]!.click();
    expect(filePanel.scrollTop).toBe(468);
    filePanel.scrollTop = 0;
    anchors()[1]!.click();
    expect(filePanel.scrollTop).toBe(968);

    harness.elements.get("view-chat")!.click();
    const tab = descendants(
      harness.elements.get("file-tabs")!,
      (element) => element.tagName === "button" && element.title.startsWith("docs/combo.md"),
    )[0]!;
    expect(tab.title).toBe("docs/combo.md · 未保存");
    tab.click();
    await flush();
    expect(previewCalls).toHaveLength(3);
    expect(images().map((image) => image.alt)).toEqual(["草稿图"]);
    headings()[0]!.rectTop = 760;
    filePanel.scrollTop = 0;
    anchors()[0]!.click();
    expect(filePanel.scrollTop).toBe(728);
  });

  it("keeps heading anchors for blocked protocol images with duplicate titles", async () => {
    const harness = createHarness();
    harness.addFile(
      "D:/proj",
      "docs/logo.md",
      [
        "## ![概览](file:///logo.png)",
        "",
        "## 概览",
        "",
        "[跳到概览](#概览)",
        "",
        "[跳到重复](#概览-1)",
      ].join("\n"),
      "rev-logo",
    );
    harness.workbench.setWorkspace("D:/proj");
    await harness.openFile("docs/logo.md");

    const preview = harness.elements.get("preview-body")!;
    expect(harness.calls.preview.map((call) => call.path)).toEqual(["docs/logo.md"]);
    const headings = descendants(
      preview,
      (element) => element.getAttribute("data-document-heading") !== null,
    );
    expect(headings.map((heading) => heading.getAttribute("data-document-heading"))).toEqual([
      "概览",
      "概览-1",
    ]);
    const anchors = descendants(
      preview,
      (element) => element.tagName === "button" && element.classList.contains("document-anchor"),
    );
    expect(anchors.map((anchor) => anchor.getAttribute("data-document-anchor"))).toEqual([
      "概览",
      "概览-1",
    ]);
    const fallback = descendants(preview, (element) =>
      element.classList.contains("document-image-fallback"),
    )[0];
    expect(fallback?.textContent).toBe("图片「概览」无法显示：不支持外部或带协议的图片。");
    for (const element of descendants(preview, () => true)) {
      for (const value of element.attributes.values()) {
        expect(value).not.toMatch(/file:|javascript:|blocked:unsafe/);
      }
    }

    const filePanel = harness.elements.get("file-panel")!;
    filePanel.rectTop = 20;
    filePanel.clientHeight = 400;
    filePanel.scrollHeight = 5000;
    headings[0]!.rectTop = 300;
    headings[1]!.rectTop = 900;
    filePanel.scrollTop = 0;
    anchors[1]!.click();
    expect(filePanel.scrollTop).toBe(900 - 20 - 12);
    filePanel.scrollTop = 0;
    anchors[0]!.click();
    expect(filePanel.scrollTop).toBe(300 - 20 - 12);
  });

  it("normalizes long hyphen runs in linear time", () => {
    const interior = "a" + "-".repeat(20_000) + "b";
    expect(markdownHeadingSlug("-".repeat(20_000) + interior + "-".repeat(20_000))).toBe(interior);
    const long = "a" + "-".repeat(32_000) + "b" + "-".repeat(32_000);
    const started = performance.now();
    expect(markdownHeadingSlug(long)).toBe("a" + "-".repeat(32_000) + "b");
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe("workspace HTML static preview", () => {
  const source = [
    "<!doctype html>",
    "<html><head><title>页面</title></head><body>",
    "<h1>标题</h1>",
    "<p>正文 <strong>加粗</strong></p>",
    "<ul><li>第一项</li><li>第二项</li></ul>",
    "<table><thead><tr><th>列</th></tr></thead><tbody><tr><td>值</td></tr></tbody></table>",
    "<pre><code>const x = 1;</code></pre>",
    "</body></html>",
  ].join("");

  function previewArticle(harness: ReturnType<typeof createHarness>) {
    const body = harness.elements.get("preview-body")!;
    const article = descendants(body, (element) => element.classList.contains("html-document"))[0];
    if (!article) throw new Error("Expected HTML preview article");
    return article;
  }

  it("renders HTML and HTM semantically, previews unsaved drafts and keeps edits/save across toggles", async () => {
    const harness = createHarness();
    harness.addFile("D:/proj", "docs/page.html", source, "rev-html");
    harness.addFile("D:/proj", "docs/other.htm", "<h2>另一页</h2>", "rev-htm");
    harness.workbench.setWorkspace("D:/proj");

    await harness.openFile("docs/page.html");
    const article = previewArticle(harness);
    expect(article.className).toBe("document html-document");
    expect(fakeViews()).toHaveLength(0);
    expect(harness.elements.get("toggle-source")?.hidden).toBe(false);
    expect(harness.elements.get("toggle-source")?.textContent).toBe("源码");
    expect(harness.elements.get("save-file")?.hidden).toBe(true);
    expect(harness.elements.get("editor-status")?.hidden).toBe(true);

    for (const tag of ["h1", "p", "strong", "ul", "li", "table", "th", "td", "pre", "code"]) {
      expect(descendants(article, (element) => element.tagName === tag).length).toBeGreaterThan(0);
    }
    expect(descendants(article, (element) => element.tagName === "h1")[0]?.textContent).toBe(
      "标题",
    );
    expect(article.textContent).not.toContain("页面");
    expect(article.textContent).not.toContain("doctype");

    harness.elements.get("toggle-source")!.click();
    const view = fakeViews().at(-1)!;
    expect(view.state.sliceDoc()).toBe(source);
    expect(harness.elements.get("toggle-source")?.textContent).toBe("渲染预览");
    expect(harness.elements.get("toggle-source")?.getAttribute("aria-pressed")).toBe("true");
    expect(harness.elements.get("file-panel")?.classList.contains("source-pane")).toBe(true);
    expect(harness.elements.get("editor-status")?.hidden).toBe(false);

    const draft = "<h1>草稿标题</h1><p>未保存内容</p>";
    view.edit(draft);
    const stateAfterEdit = view.state;
    expect(harness.tab("docs/page.html")?.dataset.dirty).toBe("true");

    harness.elements.get("toggle-source")!.click();
    const draftArticle = previewArticle(harness);
    expect(descendants(draftArticle, (element) => element.tagName === "h1")[0]?.textContent).toBe(
      "草稿标题",
    );
    expect(descendants(draftArticle, (element) => element.tagName === "p")[0]?.textContent).toBe(
      "未保存内容",
    );
    expect(harness.elements.get("save-file")?.hidden).toBe(false);
    expect(harness.elements.get("save-file")?.disabled).toBe(false);
    expect(view.destroyed).toBe(true);

    await harness.openFile("docs/other.htm");
    const otherArticle = previewArticle(harness);
    expect(descendants(otherArticle, (element) => element.tagName === "h2")[0]?.textContent).toBe(
      "另一页",
    );
    expect(otherArticle.textContent).not.toContain("草稿标题");
    expect(previewArticle(harness)).not.toBe(article);

    await harness.openFile("docs/page.html");
    const restoredDraftArticle = previewArticle(harness);
    expect(
      descendants(restoredDraftArticle, (element) => element.tagName === "h1")[0]?.textContent,
    ).toBe("草稿标题");
    harness.elements.get("save-file")!.click();
    await flush();
    expect(harness.calls.save.at(-1)).toEqual({
      root: "D:/proj",
      path: "docs/page.html",
      revision: "rev-html",
      text: draft,
    });
    expect(harness.diskFile("D:/proj", "docs/page.html")?.text).toBe(draft);
    expect(harness.tab("docs/page.html")?.dataset.dirty).toBe("false");
    expect(harness.elements.get("save-file")?.disabled).toBe(true);

    harness.elements.get("toggle-source")!.click();
    const restored = fakeViews().at(-1)!;
    expect(restored.state).toBe(stateAfterEdit);
    expect(restored.state.sliceDoc()).toBe(draft);
  });

  it("rebuilds only whitelisted tags and text without copying attributes or active content", async () => {
    const harness = createHarness();
    const hostile = [
      "<!doctype html><html><head><title>pwned-title</title>",
      "<style>body { display: none } .shell { color: red }</style>",
      '<script>window.pwned = "script"</script></head><body>',
      '<div id="shell" class="shell" style="position:fixed" onclick="window.pwned=1">',
      "<h1>安全标题</h1><svg/>",
      '<p>段落 <strong>加粗</strong> 和 <a href="javascript:window.pwned=1" target="_blank">链接文本</a></p>',
      "<p>&lt;b&gt;不是标签&lt;/b&gt; &amp; 实体</p>",
      '<img src="https://example.invalid/pixel.png" alt="pwned-image" onerror="window.pwned=1">',
      '<svg><script>window.pwned = "svg"</script><text>pwned-svg</text></svg>',
      '<iframe src="https://example.invalid/frame">pwned-frame</iframe>',
      '<form action="https://example.invalid/post"><input value="pwned"><button>提交</button></form>',
      "<table><thead><tr><th>列</th></tr></thead><tbody><tr><td>值</td></tr></tbody></table>",
      '<pre><code class="language-js">const x = 1;</code></pre>',
      "</div></body></html>",
    ].join("");
    harness.addFile("D:/proj", "docs/hostile.html", hostile, "rev-hostile");
    harness.workbench.setWorkspace("D:/proj");

    await harness.openFile("docs/hostile.html");
    const article = previewArticle(harness);
    expect(article.textContent).toContain("安全标题");
    expect(article.textContent).toContain("段落");
    expect(article.textContent).toContain("链接文本");
    expect(article.textContent).toContain("<b>不是标签</b> & 实体");
    expect(article.textContent).toContain("列");
    expect(article.textContent).toContain("值");
    expect(article.textContent).toContain("const x = 1;");
    expect(article.textContent).not.toContain("pwned");
    expect(article.textContent).not.toContain("https://");
    expect(article.textContent).not.toContain("提交");

    const nodes = descendants(article, () => true);
    const tags = new Set(nodes.map((element) => element.tagName));
    for (const forbidden of [
      "script",
      "style",
      "img",
      "svg",
      "iframe",
      "form",
      "input",
      "button",
      "a",
      "link",
      "meta",
    ]) {
      expect(tags.has(forbidden)).toBe(false);
    }
    for (const required of ["h1", "p", "strong", "span", "table", "th", "td", "pre", "code"]) {
      expect(tags.has(required)).toBe(true);
    }
    for (const element of nodes) {
      if (element.classList.contains("table-scroll")) {
        expect([...element.attributes.keys()].sort()).toEqual(["aria-label", "role", "tabindex"]);
        expect(element.getAttribute("role")).toBe("region");
        expect(element.getAttribute("tabindex")).toBe("0");
        expect(element.getAttribute("aria-label")).toBe(tableScrollLabel);
        continue;
      }
      expect(element.attributes.size).toBe(0);
      const expectedClass =
        element === article
          ? "document html-document"
          : element.tagName === "span"
            ? "document-link"
            : "";
      expect(element.className).toBe(expectedClass);
    }
  });

  it("uses standard HTML boundaries for self-closing tags, unquoted slashes and templates", async () => {
    const harness = createHarness();
    const svgBoundary = "<h1>标题</h1><svg><title/></svg><p>正文</p>";
    const slashAttribute = "<h1 data-path=/docs/>标题</h1>";
    const templateOnly = "<template data-path=/docs/><h1>隐藏标题</h1></template>";
    const templateBody = [
      "<p>可见</p>",
      "<template data-path=/docs/><h1>隐藏标题</h1></template>",
      "<p>之后</p>",
    ].join("");
    harness.addFile("D:/proj", "docs/svg-boundary.html", svgBoundary, "rev-svg");
    harness.addFile("D:/proj", "docs/slash-attribute.html", slashAttribute, "rev-slash");
    harness.addFile("D:/proj", "docs/template-only.html", templateOnly, "rev-template");
    harness.addFile("D:/proj", "docs/template-body.html", templateBody, "rev-template-body");
    harness.workbench.setWorkspace("D:/proj");

    const tags = (article: ReturnType<typeof previewArticle>, tag: string) =>
      descendants(article, (element) => element.tagName === tag);
    const notice = harness.elements.get("file-notice")!;
    const toggle = harness.elements.get("toggle-source")!;
    const previewBody = harness.elements.get("preview-body")!;

    await harness.openFile("docs/svg-boundary.html");
    const boundaryArticle = previewArticle(harness);
    expect(boundaryArticle.className).toBe("document html-document");
    expect(tags(boundaryArticle, "h1")[0]?.textContent).toBe("标题");
    expect(tags(boundaryArticle, "p")[0]?.textContent).toBe("正文");
    expect(tags(boundaryArticle, "svg")).toHaveLength(0);
    expect(tags(boundaryArticle, "title")).toHaveLength(0);

    await harness.openFile("docs/slash-attribute.html");
    const slashArticle = previewArticle(harness);
    const slashHeading = tags(slashArticle, "h1")[0];
    expect(slashHeading?.textContent).toBe("标题");
    expect(slashArticle.textContent).toBe("标题");
    expect(slashHeading?.attributes.size).toBe(0);

    const templateView = await harness.openFile("docs/template-only.html");
    expect(templateView.state.sliceDoc()).toBe(templateOnly);
    expect(notice.hidden).toBe(false);
    expect(notice.textContent).toBe(HTML_PREVIEW_EMPTY_MESSAGE);
    expect(toggle.textContent).toBe("渲染预览");
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(
      descendants(previewBody, (element) => element.classList.contains("html-document")),
    ).toHaveLength(0);
    expect(previewBody.textContent).not.toContain("隐藏标题");

    await harness.openFile("docs/template-body.html");
    const templateArticle = previewArticle(harness);
    expect(templateArticle.textContent).toBe("可见之后");
    expect(tags(templateArticle, "h1")).toHaveLength(0);
    expect(notice.hidden).toBe(true);
  });

  it("keeps node, element and depth limits while recovering standard HTML errors", async () => {
    const harness = createHarness();
    const tooManyElements = "<span>x</span>".repeat(4_001);
    const tooManyNodes = "<body>" + "<!--x-->".repeat(20_001);
    const manyClosingTags = "<button></button>".repeat(11_000);
    const recoverable = "<ul><li>一<li>二</ul><p>段<p>落";
    harness.addFile("D:/proj", "docs/many-elements.html", tooManyElements, "rev-elements");
    harness.addFile("D:/proj", "docs/many-nodes.html", tooManyNodes, "rev-nodes");
    harness.addFile("D:/proj", "docs/many-closing-tags.html", manyClosingTags, "rev-closing");
    harness.addFile("D:/proj", "docs/recoverable.html", recoverable, "rev-recoverable");
    harness.workbench.setWorkspace("D:/proj");
    const notice = harness.elements.get("file-notice")!;
    const toggle = harness.elements.get("toggle-source")!;
    const previewBody = harness.elements.get("preview-body")!;
    const complexCases = [
      ["docs/many-elements.html", tooManyElements],
      ["docs/many-nodes.html", tooManyNodes],
      ["docs/many-closing-tags.html", manyClosingTags],
    ] as const;

    for (const [path, text] of complexCases) {
      const view = await harness.openFile(path);
      expect(view.state.sliceDoc()).toBe(text);
      expect(notice.hidden).toBe(false);
      expect(notice.textContent).toBe(HTML_PREVIEW_COMPLEX_MESSAGE);
      expect(toggle.textContent).toBe("渲染预览");
      expect(
        descendants(previewBody, (element) => element.classList.contains("html-document")),
      ).toHaveLength(0);
    }

    await harness.openFile("docs/recoverable.html");
    const article = previewArticle(harness);
    const renderTexts = (tag: string) => {
      const matched = descendants(article, (element) => element.tagName === tag);
      return matched.map((element) => element.textContent);
    };
    expect(renderTexts("li")).toEqual(["一", "二"]);
    expect(renderTexts("p")).toEqual(["段", "落"]);
    expect(notice.hidden).toBe(true);
  });

  it("counts table scroll regions within the HTML element budget", async () => {
    const harness = createHarness();
    const table = "<table><tr><td>x</td></tr></table>";
    const atLimit = table.repeat(800);
    const overLimit = table.repeat(801);
    harness.addFile("D:/proj", "docs/tables-at-limit.html", atLimit, "rev-tables-limit");
    harness.addFile("D:/proj", "docs/tables-over-limit.html", overLimit, "rev-tables-over");
    harness.workbench.setWorkspace("D:/proj");
    const notice = harness.elements.get("file-notice")!;
    const toggle = harness.elements.get("toggle-source")!;
    const previewBody = harness.elements.get("preview-body")!;

    await harness.openFile("docs/tables-at-limit.html");
    const article = previewArticle(harness);
    expect(
      descendants(article, (element) => element.classList.contains("table-scroll")),
    ).toHaveLength(800);
    expect(notice.hidden).toBe(true);

    const view = await harness.openFile("docs/tables-over-limit.html");
    expect(view.state.sliceDoc()).toBe(overLimit);
    expect(notice.hidden).toBe(false);
    expect(notice.textContent).toBe(HTML_PREVIEW_COMPLEX_MESSAGE);
    expect(toggle.textContent).toBe("渲染预览");
    expect(
      descendants(previewBody, (element) => element.classList.contains("html-document")),
    ).toHaveLength(0);
  });

  it("previews content recovered from incomplete trailing tags while keeping truncation read-only", async () => {
    const harness = createHarness();
    const incomplete = "<p>正文</p";
    const truncated = "<p>截断正文</p";
    harness.addFile("D:/proj", "docs/incomplete-end-tag.html", incomplete, "rev-incomplete");
    harness.addFile("D:/proj", "docs/truncated-end-tag.html", "disk", "rev-truncated-end");
    const preview = harness.api.preview;
    harness.api.preview = vi.fn(async (path: string, root?: string) =>
      path === "docs/truncated-end-tag.html"
        ? { kind: "text" as const, text: truncated, truncated: true }
        : preview(path, root),
    );
    harness.workbench.setWorkspace("D:/proj");

    const notice = harness.elements.get("file-notice")!;
    const toggle = harness.elements.get("toggle-source")!;
    const previewBody = harness.elements.get("preview-body")!;

    await harness.openFile("docs/incomplete-end-tag.html");
    const article = previewArticle(harness);
    expect(descendants(article, (element) => element.tagName === "p")[0]?.textContent).toBe("正文");
    expect(notice.hidden).toBe(true);
    expect(toggle.textContent).toBe("源码");

    await harness.openFile("docs/truncated-end-tag.html");
    const truncatedArticle = previewArticle(harness);
    expect(
      descendants(truncatedArticle, (element) => element.tagName === "p")[0]?.textContent,
    ).toBe("截断正文");
    expect(previewBody.textContent).toContain("显示文件前 256 KB。");
    expect(harness.elements.get("save-file")?.hidden).toBe(true);

    toggle.click();
    const truncatedView = fakeViews().at(-1)!;
    expect(truncatedView.state.sliceDoc()).toBe(truncated);
    expect(truncatedView.state.facet(EditorState.readOnly)).toBe(true);
    expect(harness.elements.get("save-file")?.hidden).toBe(true);
    expect(harness.elements.get("editor-status")?.textContent).toContain("只读 · 显示前 256 KB");

    toggle.click();
    const restoredArticle = previewArticle(harness);
    expect(descendants(restoredArticle, (element) => element.tagName === "p")[0]?.textContent).toBe(
      "截断正文",
    );
    expect(previewBody.textContent).toContain("显示文件前 256 KB。");
  });

  it("falls back to source on empty or unsafe HTML and keeps truncation read-only", async () => {
    const harness = createHarness();
    harness.addFile(
      "D:/proj",
      "docs/script-only.html",
      '<script>document.body.textContent = "pwned"</script>',
      "rev-script",
    );
    harness.addFile(
      "D:/proj",
      "docs/empty-root.html",
      '<div id="root"></div><script src="app.js"></script>',
      "rev-empty-root",
    );
    harness.addFile(
      "D:/proj",
      "docs/deep.html",
      "<div>".repeat(70) + "深处" + "</div>".repeat(70),
      "rev-deep",
    );
    harness.addFile("D:/proj", "docs/broken.html", '<div title="unclosed>正文', "rev-broken");
    harness.addFile("D:/proj", "docs/truncated.html", "disk", "rev-truncated");
    const preview = harness.api.preview;
    harness.api.preview = vi.fn(async (path: string, root?: string) =>
      path === "docs/truncated.html"
        ? { kind: "text" as const, text: "<h1>截断内容</h1>", truncated: true }
        : preview(path, root),
    );
    harness.workbench.setWorkspace("D:/proj");

    const notice = harness.elements.get("file-notice")!;
    const fallbackCases: Array<[string, string, string]> = [
      [
        "docs/script-only.html",
        '<script>document.body.textContent = "pwned"</script>',
        HTML_PREVIEW_EMPTY_MESSAGE,
      ],
      [
        "docs/empty-root.html",
        '<div id="root"></div><script src="app.js"></script>',
        HTML_PREVIEW_EMPTY_MESSAGE,
      ],
      [
        "docs/deep.html",
        "<div>".repeat(70) + "深处" + "</div>".repeat(70),
        HTML_PREVIEW_COMPLEX_MESSAGE,
      ],
      ["docs/broken.html", '<div title="unclosed>正文', HTML_PREVIEW_INVALID_MESSAGE],
    ];
    for (const [path, text, message] of fallbackCases) {
      const view = await harness.openFile(path);
      expect(view.state.sliceDoc()).toBe(text);
      expect(view.state.facet(EditorState.readOnly)).toBe(false);
      expect(notice.hidden).toBe(false);
      expect(notice.textContent).toBe(message);
      expect(notice.textContent).toContain("源码");
      expect(harness.elements.get("toggle-source")?.textContent).toBe("渲染预览");
      expect(harness.elements.get("toggle-source")?.getAttribute("aria-pressed")).toBe("true");
      expect(
        descendants(harness.elements.get("preview-body")!, (element) =>
          element.classList.contains("html-document"),
        ),
      ).toHaveLength(0);
      expect(harness.elements.get("preview-body")?.textContent).not.toContain("pwned");
    }

    await harness.openFile("docs/truncated.html");
    const truncatedPreview = harness.elements.get("preview-body")!;
    const truncatedArticle = previewArticle(harness);
    expect(truncatedArticle.textContent).toBe("截断内容");
    expect(truncatedPreview.textContent).toContain("显示文件前 256 KB。");
    expect(harness.elements.get("save-file")?.hidden).toBe(true);

    harness.elements.get("toggle-source")!.click();
    const truncatedView = fakeViews().at(-1)!;
    expect(truncatedView.state.sliceDoc()).toBe("<h1>截断内容</h1>");
    expect(truncatedView.state.facet(EditorState.readOnly)).toBe(true);
    expect(harness.elements.get("save-file")?.hidden).toBe(true);
    expect(harness.elements.get("editor-status")?.textContent).toContain("只读 · 显示前 256 KB");

    harness.elements.get("toggle-source")!.click();
    const repaired = previewArticle(harness);
    expect(descendants(repaired, (element) => element.tagName === "h1")[0]?.textContent).toBe(
      "截断内容",
    );
    expect(truncatedPreview.textContent).toContain("显示文件前 256 KB。");
  });

  it("keeps existing Markdown rendered preview and source toggle behavior", async () => {
    const harness = createHarness();
    const markdown = "# Markdown 标题\n\n正文内容\n";
    harness.addFile("D:/proj", "docs/readme.md", markdown, "rev-md");
    harness.workbench.setWorkspace("D:/proj");

    await harness.openFile("docs/readme.md");
    const body = harness.elements.get("preview-body")!;
    const article = descendants(body, (element) => element.classList.contains("document"))[0];
    expect(article).toBeDefined();
    expect(article!.className).toBe("document");
    expect(descendants(article!, (element) => element.tagName === "h1")[0]?.textContent).toBe(
      "Markdown 标题",
    );
    expect(harness.elements.get("toggle-source")?.hidden).toBe(false);
    expect(harness.elements.get("toggle-source")?.textContent).toBe("源码");
    expect(fakeViews()).toHaveLength(0);

    harness.elements.get("toggle-source")!.click();
    const view = fakeViews().at(-1)!;
    expect(view.state.sliceDoc()).toBe(markdown);
    expect(harness.elements.get("toggle-source")?.textContent).toBe("渲染预览");
    expect(harness.elements.get("file-panel")?.classList.contains("source-pane")).toBe(true);
  });
});

describe("workspace document table scrolling", () => {
  const headers = Array.from({ length: 20 }, (_, index) => `第${index + 1}项进展`);
  const values = Array.from({ length: 20 }, (_, index) => `待复核 ${index + 1}`);

  function documentArticle(harness: ReturnType<typeof createHarness>) {
    const body = harness.elements.get("preview-body")!;
    const article = descendants(body, (element) => element.classList.contains("document"))[0];
    if (!article) throw new Error("Expected document preview article");
    return article;
  }

  function expectScrollableTable(article: FakeElement, label: string = tableScrollLabel) {
    const table = descendants(article, (element) => element.tagName === "table")[0];
    if (!table) throw new Error("Expected table element");
    const region = table.parentElement!;
    expect(region.tagName).toBe("div");
    expect(region.className).toBe("table-scroll");
    expect(region.getAttribute("tabindex")).toBe("0");
    expect(region.getAttribute("role")).toBe("region");
    expect(region.getAttribute("aria-label")).toBe(label);
    expect(region.children).toHaveLength(1);
    expect(region.children[0]).toBe(table);
    expect(descendants(table, (element) => element.tagName === "thead")).toHaveLength(1);
    expect(descendants(table, (element) => element.tagName === "tbody")).toHaveLength(1);
    expect(
      descendants(table, (element) => element.tagName === "th").map((cell) => cell.textContent),
    ).toEqual(headers);
    expect(
      descendants(table, (element) => element.tagName === "td").map((cell) => cell.textContent),
    ).toEqual(values);
    return table;
  }

  it("wraps Markdown preview tables in a focusable local scroll region without changing chat", async () => {
    const harness = createHarness();
    const markdown = [
      `| ${headers.join(" | ")} |`,
      `| ${headers.map(() => "---").join(" | ")} |`,
      `| ${values.join(" | ")} |`,
    ].join("\n");
    harness.addFile("D:/proj", "docs/table.md", markdown, "rev-md-table");
    harness.workbench.setWorkspace("D:/proj");

    await harness.openFile("docs/table.md");
    expectScrollableTable(documentArticle(harness));
    const previous = locale;
    try {
      setLanguage("en", "en");
      harness.workbench.languageChanged();
      expectScrollableTable(documentArticle(harness), "Scrollable table");
    } finally {
      setLanguage(previous, previous);
    }

    const chat = markdownBody(markdown) as unknown as FakeElement;
    expect(descendants(chat, (element) => element.classList.contains("table-scroll"))).toHaveLength(
      0,
    );
    expect(descendants(chat, (element) => element.tagName === "table")[0]?.parentElement).toBe(
      chat,
    );
  });

  it("wraps HTML tables while preserving caption and native table semantics", async () => {
    const harness = createHarness();
    const source = [
      "<table>",
      "<caption>进度表</caption>",
      `<thead><tr>${headers.map((header) => `<th>${header}</th>`).join("")}</tr></thead>`,
      `<tbody><tr>${values.map((value) => `<td>${value}</td>`).join("")}</tr></tbody>`,
      "</table>",
    ].join("");
    harness.addFile("D:/proj", "docs/table.html", source, "rev-html-table");
    harness.workbench.setWorkspace("D:/proj");

    await harness.openFile("docs/table.html");
    const table = expectScrollableTable(documentArticle(harness));
    const caption = descendants(table, (element) => element.tagName === "caption")[0];
    expect(caption?.textContent).toBe("进度表");
    expect(caption?.parentElement).toBe(table);
    expect(table.attributes.size).toBe(0);
  });

  it("keeps preview table headers single-line and scrolling inside the table region", () => {
    const css = readFileSync(new URL("../desktop/styles.css", import.meta.url), "utf8");
    expect(css).toMatch(/\.document \.table-scroll\s*\{[^}]*max-width:\s*100%/);
    expect(css).toMatch(/\.document \.table-scroll\s*\{[^}]*overflow-x:\s*auto/);
    expect(css).toMatch(/\.document \.table-scroll\s*\{[^}]*overscroll-behavior-x:\s*contain/);
    expect(css).toMatch(/\.document \.table-scroll th\s*\{[^}]*white-space:\s*nowrap/);
    expect(css).toMatch(/\.table-scroll:focus-visible/);
  });
});
