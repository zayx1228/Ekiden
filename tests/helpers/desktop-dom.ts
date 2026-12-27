/// <reference lib="dom" />

import { vi } from "vitest";

export interface FakeEventInit {
  detail?: number;
  key?: string;
  isComposing?: boolean;
  keyCode?: number;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
}

export class FakeEvent {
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

export function camelCase(name: string) {
  return name.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
}

function decodeEntities(value: string) {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/&amp;/g, "&");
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

export function descendants(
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

export class FakeElement {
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
  clientWidth = 0;
  clientHeight = 0;
  scrollWidth = 0;
  scrollHeight = 0;
  tabIndex = -1;
  isConnected = true;
  focusCount = 0;
  alt = "";
  src = "";
  private ownText = "";
  readonly dataset: Record<string, string | undefined> = {};
  readonly attributes = new Map<string, string>();
  readonly children: FakeElement[] = [];
  parentElement: FakeElement | null = null;
  onclick: ((event: FakeEvent) => void) | null = null;
  oninput: ((event: FakeEvent) => void) | null = null;
  onkeydown: ((event: FakeEvent) => void) | null = null;
  onsubmit: ((event: FakeEvent) => void) | null = null;
  ontoggle: ((event: FakeEvent) => void) | null = null;
  onerror: ((event: FakeEvent) => void) | null = null;
  onclose: ((event: FakeEvent) => void) | null = null;
  oncancel: ((event: FakeEvent) => void) | null = null;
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

  set innerHTML(value: string) {
    this.textContent = "";
    const placeholder =
      /<span class="([^"]*document-image[^"]*)" data-document-image="(\d+)">([^<]*)<\/span>/g;
    let plain = value;
    for (const match of value.matchAll(placeholder)) {
      const span = new FakeElement(this.ownerDocument, "span");
      span.className = match[1] ?? "";
      span.setAttribute("data-document-image", match[2] ?? "");
      span.textContent = decodeEntities(match[3] ?? "");
      span.parentElement = this;
      this.children.push(span);
      plain = plain.replace(match[0] ?? "", "");
    }
    this.ownText = decodeEntities(plain.replace(/<[^>]*>/g, ""));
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

  appendChild(item: FakeElement) {
    this.append(item);
    return item;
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

  contains(node: FakeElement): boolean {
    return node === this || this.children.some((child): boolean => child.contains(node));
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

  scrollIntoView() {}

  getBoundingClientRect() {
    return {
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      bottom: 0,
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

export class FakeDocument {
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

  createElement(tag: string) {
    const element = new FakeElement(this, tag);
    this.all.push(element);
    return element;
  }

  createElementNS(_namespace: string, tag: string) {
    return this.createElement(tag);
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
  "transcript",
  "run-activity",
  "activity",
  "agent-progress",
  "task-status",
  "task-summary",
  "resume",
  "acknowledge",
  "legacy-activity",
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

export function installFakeDom() {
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
  }
  const shell = doc.createElement("div");
  shell.className = "shell quota-closed";
  const windowListeners = new Map<string, Listener[]>();
  const windowFake = {
    confirm: () => false,
    addEventListener: (type: string, listener: Listener) => {
      const list = windowListeners.get(type) ?? [];
      list.push(listener);
      windowListeners.set(type, list);
    },
    ekiden: { copy: async () => undefined },
  };
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", windowFake);
  return { doc, shell, windowFake };
}
