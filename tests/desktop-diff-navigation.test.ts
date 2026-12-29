/// <reference lib="dom" />
import { readFileSync } from "node:fs";

import { afterEach, describe, expect, it, vi } from "vitest";

import type {
  ChangeReview,
  DesktopApi,
  DesktopSnapshot,
  SessionPatch,
} from "../src/desktop/contracts.js";
import { DiffNavigationController, parseDiff, renderDiff } from "../src/desktop/diff-navigation.js";
import * as sheet from "../src/desktop/sheet.js";
import { mountReviews } from "../src/desktop/review.js";
import type { mountWorkbench } from "../src/desktop/workbench.js";

const multiBlockDiff = [
  "diff --git a/src/中文.ts b/src/中文.ts",
  "index 1111111..2222222 100644",
  "--- a/src/中文.ts",
  "+++ b/src/中文.ts",
  "@@ -1,6 +1,6 @@",
  " 第一行上下文",
  "-旧的中文内容",
  "+新的中文内容",
  " 中间上下文一",
  " 中间上下文二",
  "-第二处旧内容",
  "+第二处新内容",
  "@@ -20,4 +20,5 @@",
  " 尾部上下文",
  "+新增第三处",
  "+继续新增",
  " 结束",
].join("\n");

const threeBlockDiff = [
  "--- a/src/c.ts",
  "+++ b/src/c.ts",
  "@@ -1,3 +1,3 @@",
  " 开头",
  "-旧值",
  "+新值",
  "@@ -10,3 +10,4 @@",
  " 中间",
  "+第二处新增",
  "@@ -30,2 +31,2 @@",
  "-删除第三处",
].join("\n");

const stagedOnlyDiff = [
  "已暂存",
  "diff --git a/src/entry.ts b/src/entry.ts",
  "index 1111111..2222222 100644",
  "--- a/src/entry.ts",
  "+++ b/src/entry.ts",
  "@@ -1,2 +1,3 @@",
  ' export const title = "中文";',
  "+export const value = 3;",
  "",
].join("\n");

const unstagedOnlyDiff = [
  "未暂存",
  "diff --git a/src/entry.ts b/src/entry.ts",
  "index 2222222..3333333 100644",
  "--- a/src/entry.ts",
  "+++ b/src/entry.ts",
  "@@ -1,3 +1,3 @@",
  ' export const title = "中文";',
  "-export const value = 3;",
  "+export const value = 4;",
  "",
].join("\n");

const stagedAndUnstagedDiff = [
  "已暂存",
  "diff --git a/src/entry.ts b/src/entry.ts",
  "index 1111111..2222222 100644",
  "--- a/src/entry.ts",
  "+++ b/src/entry.ts",
  "@@ -1,2 +1,3 @@",
  ' export const title = "中文";',
  "+export const value = 3;",
  "",
  "未暂存",
  "diff --git a/src/entry.ts b/src/entry.ts",
  "index 2222222..3333333 100644",
  "--- a/src/entry.ts",
  "+++ b/src/entry.ts",
  "@@ -1,3 +1,3 @@",
  ' export const title = "中文";',
  "-export const value = 3;",
  "+export const value = 4;",
  "",
].join("\n");

type ClickListener = (event: { type: string }) => void;

class FakeElement {
  readonly tagName: string;
  id = "";
  type = "";
  title = "";
  value = "";
  placeholder = "";
  hidden = false;
  disabled = false;
  inert = false;
  open = false;
  focused = false;
  private ownText = "";
  readonly dataset: Record<string, string | undefined> = {};
  readonly attributes = new Map<string, string>();
  readonly children: FakeElement[] = [];
  readonly scrollCalls: Array<{ block?: string; inline?: string }> = [];
  parentElement: FakeElement | null = null;
  onclick: (() => void) | null = null;
  onchange: (() => void) | null = null;
  oninput: (() => void) | null = null;
  onclose: (() => void) | null = null;
  oncancel: ((event: { preventDefault(): void }) => void) | null = null;
  private readonly classes = new Set<string>();
  private readonly listeners = new Map<string, ClickListener[]>();

  constructor(tag: string) {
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
    if (name.startsWith("data-")) {
      const key = name.slice(5).replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
      this.dataset[key] = value;
    }
  }

  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }

  removeAttribute(name: string) {
    this.attributes.delete(name);
    if (name.startsWith("data-")) {
      const key = name.slice(5).replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
      delete this.dataset[key];
    }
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

  replaceChildren(...items: Array<FakeElement | string>) {
    this.textContent = "";
    this.append(...items);
  }

  remove() {
    if (!this.parentElement) return;
    const index = this.parentElement.children.indexOf(this);
    if (index >= 0) this.parentElement.children.splice(index, 1);
    this.parentElement = null;
  }

  addEventListener(type: string, listener: ClickListener) {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  click() {
    if (this.disabled) return;
    this.onclick?.();
    for (const listener of [...(this.listeners.get("click") ?? [])]) listener({ type: "click" });
  }

  focus() {
    this.focused = true;
  }

  scrollIntoView(options?: { block?: string; inline?: string }) {
    this.scrollCalls.push({ ...(options ?? {}) });
  }

  showModal() {
    this.open = true;
  }

  close() {
    if (!this.open) return;
    this.open = false;
    this.onclose?.();
  }

  querySelectorAll(selector: string): FakeElement[] {
    const results: FakeElement[] = [];
    const matches = (element: FakeElement) => {
      if (selector === "button") return element.tagName === "button";
      if (selector === "[data-use]") return element.dataset.use !== undefined;
      return false;
    };
    const walk = (element: FakeElement) => {
      for (const child of element.children) {
        if (matches(child)) results.push(child);
        walk(child);
      }
    };
    walk(this);
    return results;
  }
}

class FakeOption extends FakeElement {
  constructor(text: string, value: string) {
    super("option");
    this.textContent = text;
    this.value = value;
  }
}

const reviewIds = [
  "changes-dialog",
  "review-session",
  "review-refresh",
  "review-close",
  "review-apply",
  "review-cancel",
  "review-git",
  "review-message",
  "review-status",
  "review-files",
  "review-filter",
  "review-split",
  "review-patch",
  "review-patch-content",
  "review-diff-nav",
  "review-diff-prev",
  "review-diff-next",
  "review-diff-position",
  "review-branches",
  "review-state",
  "review-count",
  "view-git",
];

function installFakeDocument() {
  const elements = new Map<string, FakeElement>();
  for (const id of reviewIds) elements.set(id, new FakeElement("div"));
  vi.stubGlobal("document", {
    activeElement: null as FakeElement | null,
    getElementById: (id: string) => elements.get(id) ?? null,
    createElement: (tag: string) => new FakeElement(tag),
  });
  vi.stubGlobal("Option", FakeOption);
  return { elements };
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

function diffBlocks(root: FakeElement) {
  return descendants(root, (element) => element.classList.contains("diff-block"));
}

function findButtonByText(root: FakeElement, text: string) {
  return descendants(
    root,
    (element) => element.tagName === "button" && element.textContent.includes(text),
  )[0];
}

function run(id: string, conversationId: string) {
  return {
    id,
    conversationId,
    conversationTitle: "会话 " + id,
    request: "请求",
    status: "succeeded",
    phase: "done",
    mode: "auto",
    worktree: { root: "D:/wt/" + id, branch: "feature/" + id },
  };
}

function snapshotOf(runs: unknown[]) {
  return {
    workspace: null,
    coordinator: null,
    agents: [],
    runs,
    projects: [],
  } as unknown as DesktopSnapshot;
}

function reviewOf(
  id: string,
  files: Array<{ path: string; status?: string; pending?: boolean; conflict?: boolean }>,
  state: ChangeReview["state"] = "pending",
) {
  return {
    id,
    source: "feature/" + id,
    target: "main",
    revision: "rev-" + id,
    state,
    blocker: "",
    files: files.map((file) => ({
      path: file.path,
      status: file.status ?? "M",
      pending: file.pending ?? true,
      conflict: file.conflict ?? false,
    })),
  } satisfies ChangeReview;
}

async function flush() {
  for (let index = 0; index < 16; index++) await Promise.resolve();
}

interface PendingPatch {
  promise: Promise<SessionPatch>;
  resolve: (value: SessionPatch) => void;
  reject: (error: unknown) => void;
}

function patchQueue() {
  const queues = new Map<string, PendingPatch[]>();
  const calls: Array<{ id: string; revision: string; path: string }> = [];
  return {
    calls,
    sessionPatch(input: { id: string; revision: string; path: string }) {
      calls.push({ ...input });
      const pending = Promise.withResolvers<SessionPatch>();
      const list = queues.get(input.path) ?? [];
      list.push(pending);
      queues.set(input.path, list);
      return pending.promise;
    },
    resolve(path: string, result: SessionPatch, index = 0) {
      const pending = queues.get(path)?.[index];
      if (!pending) throw new Error("No pending patch for " + path + " #" + index);
      pending.resolve(result);
    },
    reject(path: string, error: unknown, index = 0) {
      const pending = queues.get(path)?.[index];
      if (!pending) throw new Error("No pending patch for " + path + " #" + index);
      pending.reject(error);
    },
  };
}

function mountHarness(handlers: {
  snapshot: () => Promise<DesktopSnapshot> | DesktopSnapshot;
  reviewChanges: (id: string) => Promise<ChangeReview> | ChangeReview;
  sessionPatch: DesktopApi["sessionPatch"];
  integrate?: DesktopApi["integrate"];
}) {
  const { elements } = installFakeDocument();
  const calls = {
    snapshot: 0,
    reviewChanges: [] as string[],
    integrate: 0,
  };
  const api = {
    snapshot: async () => {
      calls.snapshot++;
      return handlers.snapshot();
    },
    reviewChanges: async (id: string) => {
      calls.reviewChanges.push(id);
      return handlers.reviewChanges(id);
    },
    sessionPatch: handlers.sessionPatch,
    integrate: async (input: Parameters<DesktopApi["integrate"]>[0]) => {
      calls.integrate++;
      if (!handlers.integrate) throw new Error("unexpected integrate");
      return handlers.integrate(input);
    },
  } as unknown as DesktopApi;
  const workbench = {
    hasUnsaved: () => false,
    refreshAfterRun: () => {},
    openGraph: vi.fn(),
  } as unknown as ReturnType<typeof mountWorkbench>;
  const open = mountReviews(
    api,
    workbench,
    () => {},
    () => {},
  );
  return { elements, calls, open, openGraph: workbench.openGraph };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("diff parsing and rendering", () => {
  it("orders additions, deletions, multiple changes, new hunks and Chinese content", () => {
    const parsed = parseDiff(multiBlockDiff);
    expect(parsed.valid).toBe(true);
    expect(parsed.blocks).toHaveLength(3);
    expect(parsed.blocks.map((block) => block.index)).toEqual([0, 1, 2]);
    expect(parsed.lines.filter((line) => line.block === 0).map((line) => line.text)).toEqual([
      "-旧的中文内容",
      "+新的中文内容",
    ]);
    expect(parsed.lines.filter((line) => line.block === 1).map((line) => line.text)).toEqual([
      "-第二处旧内容",
      "+第二处新内容",
    ]);
    expect(parsed.lines.filter((line) => line.block === 2).map((line) => line.text)).toEqual([
      "+新增第三处",
      "+继续新增",
    ]);
    expect(parsed.lines.some((line) => line.block !== null && line.text.includes("中文"))).toBe(
      true,
    );

    const additions = parseDiff("+第一行新增\n+第二行中文");
    expect(additions.valid).toBe(true);
    expect(additions.blocks).toHaveLength(1);
    expect(additions.lines.every((line) => line.kind === "added" && line.block === 0)).toBe(true);

    const deletion = parseDiff("--- a/old.txt\n+++ b/old.txt\n@@ -1,2 +1,0 @@\n-第一行\n-第二行");
    expect(deletion.valid).toBe(true);
    expect(deletion.blocks).toHaveLength(1);
    expect(deletion.lines.filter((line) => line.kind === "deleted")).toHaveLength(2);

    const contentLikeHeader = parseDiff("@@ -1 +1 @@\n-旧\n+++ 这是新增内容");
    expect(contentLikeHeader.valid).toBe(true);
    expect(contentLikeHeader.blocks).toHaveLength(1);
    expect(contentLikeHeader.lines.filter((line) => line.kind === "added")[0]?.text).toBe(
      "+++ 这是新增内容",
    );
  });

  it("returns no blocks for empty, binary, fallback or malformed diffs", () => {
    for (const text of [
      "",
      "   ",
      "Binary files a/image.png and b/image.png differ",
      "GIT binary patch\nliteral 0\nHcmV?d00001",
      "新增二进制文件",
      "没有可显示的文本差异。",
      "此文件与合并前的主分支一致。",
      "无法解析的差异\n+不是合法差异",
      "@@ broken header @@\n+坏数据",
    ]) {
      const parsed = parseDiff(text);
      expect(parsed.blocks).toEqual([]);
    }
  });

  it("parses staged, unstaged and combined working tree sections without treating headings as changes", () => {
    const staged = parseDiff(stagedOnlyDiff);
    expect(staged.valid).toBe(true);
    expect(staged.blocks).toHaveLength(1);
    expect(staged.lines.filter((line) => line.kind === "added").map((line) => line.text)).toEqual([
      "+export const value = 3;",
    ]);
    expect(staged.lines.find((line) => line.text === "已暂存")?.block).toBeNull();

    const unstaged = parseDiff(unstagedOnlyDiff);
    expect(unstaged.valid).toBe(true);
    expect(unstaged.blocks).toHaveLength(1);
    expect(
      unstaged.lines.filter((line) => line.kind === "deleted").map((line) => line.text),
    ).toEqual(["-export const value = 3;"]);
    expect(unstaged.lines.filter((line) => line.kind === "added").map((line) => line.text)).toEqual(
      ["+export const value = 4;"],
    );
    expect(unstaged.lines.find((line) => line.text === "未暂存")?.block).toBeNull();

    const both = parseDiff(stagedAndUnstagedDiff);
    expect(both.valid).toBe(true);
    expect(both.blocks).toHaveLength(2);
    expect(both.lines.filter((line) => line.block === 0).map((line) => line.text)).toEqual([
      "+export const value = 3;",
    ]);
    expect(both.lines.filter((line) => line.block === 1).map((line) => line.text)).toEqual([
      "-export const value = 3;",
      "+export const value = 4;",
    ]);
    expect(
      both.lines
        .filter((line) => line.text === "已暂存" || line.text === "未暂存")
        .every((line) => line.block === null),
    ).toBe(true);

    // workingDiff sections can meet without a blank line when a diff lacks a trailing newline.
    const compact = parseDiff(
      stagedAndUnstagedDiff.replace("\n\n未暂存", "\n未暂存").replace(/\n$/, ""),
    );
    expect(compact.valid).toBe(true);
    expect(compact.blocks).toHaveLength(2);

    installFakeDocument();
    const rendered = renderDiff(stagedAndUnstagedDiff);
    expect(rendered.blocks).toHaveLength(2);
    const pre = rendered.pre as unknown as FakeElement;
    expect(pre.textContent).toContain("已暂存");
    expect(pre.textContent).toContain("未暂存");
    expect((rendered.blocks[0] as unknown as FakeElement).textContent).toContain(
      "+export const value = 3;",
    );
    expect((rendered.blocks[1] as unknown as FakeElement).textContent).toContain(
      "-export const value = 3;",
    );
    expect((rendered.blocks[1] as unknown as FakeElement).textContent).toContain(
      "+export const value = 4;",
    );
  });

  it("aligns replacements and restarts line numbers at the next hunk", () => {
    installFakeDocument();
    const rendered = renderDiff(
      "@@ -5,2 +9,3 @@\n same\n-old\n+first\n+second\n@@ -23 +42 @@\n-x\n+y",
      true,
    );
    const pairs = rendered.blocks.map((block) =>
      (block as unknown as FakeElement).children.map((row) =>
        row.children.map((col) => col.getAttribute("data-lines")),
      ),
    );
    expect(pairs).toEqual([
      [
        ["6", "10"],
        [null, "11"],
      ],
      [["23", "42"]],
    ]);
  });

  it("renders grouped diff lines with one current-ready wrapper per change block", () => {
    installFakeDocument();
    const rendered = renderDiff(multiBlockDiff);
    expect(rendered.pre.className).toBe("review-diff");
    expect(rendered.blocks).toHaveLength(3);
    expect(
      rendered.blocks.map((block) => (block as unknown as FakeElement).dataset.diffBlock),
    ).toEqual(["0", "1", "2"]);
    const first = rendered.blocks[0] as unknown as FakeElement;
    expect(first.className).toBe("diff-block");
    expect(first.textContent).toContain("-旧的中文内容\n");
    expect(first.textContent).toContain("+新的中文内容\n");
    expect(first.children.map((child) => child.className)).toEqual(["deleted", "added"]);
    const renderedOrder = diffBlocks(rendered.pre as unknown as FakeElement).map(
      (block) => block.dataset.diffBlock,
    );
    expect(renderedOrder).toEqual(["0", "1", "2"]);
    expect((rendered.pre as unknown as FakeElement).textContent).toContain("继续新增");
    expect((rendered.pre as unknown as FakeElement).textContent).toContain("src/中文.ts");
  });
});

describe("diff navigation controller", () => {
  it("moves through blocks in order, marks the current block, scrolls it into view and disables boundaries", () => {
    const { elements } = installFakeDocument();
    const toolbar = elements.get("review-diff-nav")!;
    const previous = elements.get("review-diff-prev")!;
    const next = elements.get("review-diff-next")!;
    const position = elements.get("review-diff-position")!;
    const rendered = renderDiff(multiBlockDiff);
    const blocks = rendered.blocks as unknown as FakeElement[];
    const controller = new DiffNavigationController({
      toolbar: toolbar as unknown as HTMLElement,
      previous: previous as unknown as HTMLButtonElement,
      next: next as unknown as HTMLButtonElement,
      position: position as unknown as HTMLElement,
    });
    controller.reset(rendered.blocks);
    expect(toolbar.hidden).toBe(false);
    expect(previous.disabled).toBe(true);
    expect(next.disabled).toBe(false);
    expect(position.textContent).toBe("1 / 3");
    expect(blocks[0]!.classList.contains("current")).toBe(true);
    expect(blocks[0]!.getAttribute("aria-current")).toBe("true");
    expect(blocks[0]!.scrollCalls).toEqual([]);
    expect(controller.index).toBe(0);
    expect(controller.count).toBe(3);

    next.click();
    expect(controller.index).toBe(1);
    expect(position.textContent).toBe("2 / 3");
    expect(blocks[0]!.classList.contains("current")).toBe(false);
    expect(blocks[0]!.getAttribute("data-diff-current")).toBeNull();
    expect(blocks[1]!.classList.contains("current")).toBe(true);
    expect(blocks[1]!.getAttribute("data-diff-current")).toBe("true");
    expect(blocks[1]!.scrollCalls).toEqual([{ block: "center", inline: "nearest" }]);
    expect(previous.disabled).toBe(false);
    expect(next.disabled).toBe(false);

    next.click();
    expect(controller.index).toBe(2);
    expect(position.textContent).toBe("3 / 3");
    expect(blocks[2]!.scrollCalls).toEqual([{ block: "center", inline: "nearest" }]);
    expect(next.disabled).toBe(true);
    expect(previous.disabled).toBe(false);

    next.click();
    expect(controller.next()).toBe(false);
    expect(controller.index).toBe(2);
    expect(blocks[2]!.scrollCalls).toHaveLength(1);
    expect(position.textContent).toBe("3 / 3");

    previous.click();
    expect(controller.index).toBe(1);
    expect(position.textContent).toBe("2 / 3");
    expect(blocks[1]!.scrollCalls).toHaveLength(2);
    previous.click();
    expect(controller.index).toBe(0);
    expect(previous.disabled).toBe(true);
    expect(blocks[0]!.scrollCalls).toHaveLength(1);
    previous.click();
    expect(controller.previous()).toBe(false);
    expect(controller.index).toBe(0);
    expect(blocks[0]!.scrollCalls).toHaveLength(1);
  });

  it("hides and disables navigation when there are no valid blocks and resets cleanly", () => {
    const { elements } = installFakeDocument();
    const toolbar = elements.get("review-diff-nav")!;
    const previous = elements.get("review-diff-prev")!;
    const next = elements.get("review-diff-next")!;
    const position = elements.get("review-diff-position")!;
    const controller = new DiffNavigationController({
      toolbar: toolbar as unknown as HTMLElement,
      previous: previous as unknown as HTMLButtonElement,
      next: next as unknown as HTMLButtonElement,
      position: position as unknown as HTMLElement,
    });
    expect(toolbar.hidden).toBe(true);
    expect(previous.disabled).toBe(true);
    expect(next.disabled).toBe(true);
    expect(position.textContent).toBe("0 / 0");
    expect(position.getAttribute("aria-label")).toBe("没有可导航的改动");
    expect(controller.previous()).toBe(false);
    expect(controller.next()).toBe(false);
    expect(controller.go(0)).toBe(false);

    const rendered = renderDiff(threeBlockDiff);
    controller.reset(rendered.blocks);
    expect(toolbar.hidden).toBe(false);
    expect(position.textContent).toBe("1 / 3");
    controller.next();
    expect(position.textContent).toBe("2 / 3");

    controller.clear();
    expect(toolbar.hidden).toBe(true);
    expect(previous.disabled).toBe(true);
    expect(next.disabled).toBe(true);
    expect(position.textContent).toBe("0 / 0");
    expect((rendered.blocks[1] as unknown as FakeElement).classList.contains("current")).toBe(
      false,
    );
  });
});

describe("review dialog diff navigation wiring", () => {
  it("protects conflict decisions on Escape, changing sessions, refreshing and leaving for Git", async () => {
    const snapshot = snapshotOf([run("r1", "a"), run("r2", "b")]);
    const { elements, calls, open, openGraph } = mountHarness({
      snapshot: () => snapshot,
      reviewChanges: (id) => reviewOf(id, [{ path: "demo.ts", conflict: true }], "ready"),
      sessionPatch: async () => ({
        diff: "",
        conflict: { ours: { exists: true }, theirs: { exists: false } },
      }),
    });
    const decision = vi.spyOn(sheet, "confirmAction").mockResolvedValue(false);
    open(snapshot, "a");
    await flush();
    const dialog = elements.get("changes-dialog")!;
    const session = elements.get("review-session")!;
    const choice = findButtonByText(elements.get("review-patch-content")!, "采用主分支")!;
    choice.click();
    const preventDefault = vi.fn();
    dialog.oncancel!({ preventDefault });
    expect(preventDefault).toHaveBeenCalledOnce();
    await flush();
    expect(dialog.open).toBe(true);
    expect(open.hasEdits()).toBe(true);
    session.value = "r2";
    session.onchange!();
    await flush();
    expect(session.value).toBe("r1");
    elements.get("review-refresh")!.click();
    await flush();
    elements.get("review-git")!.click();
    await flush();
    expect(choice.getAttribute("aria-pressed")).toBe("true");
    expect(calls.reviewChanges).toEqual(["r1"]);
    expect(openGraph).not.toHaveBeenCalled();
    expect(decision).toHaveBeenCalledTimes(4);
    const approve = Promise.withResolvers<boolean>();
    decision.mockReturnValueOnce(approve.promise);
    elements.get("review-close")!.click();
    expect(dialog.open).toBe(true);
    approve.resolve(true);
    await flush();
    expect(dialog.open).toBe(false);
    expect(open.hasEdits()).toBe(false);
  });

  it("opens the commit graph directly instead of toggling the previous Git view", async () => {
    const snapshot = snapshotOf([run("run-1", "conv-1")]);
    const { elements, open, openGraph } = mountHarness({
      snapshot: () => snapshot,
      reviewChanges: () => reviewOf("review-1", []),
      sessionPatch: patchQueue().sessionPatch,
    });
    open(snapshot, "conv-1");
    await flush();
    elements.get("review-git")!.click();
    expect(openGraph).toHaveBeenCalledOnce();
    expect(elements.get("changes-dialog")!.open).toBe(false);
  });

  it("renders real diff navigation and moves across multiple blocks without touching review actions", async () => {
    const queue = patchQueue();
    const { elements, calls, open } = mountHarness({
      snapshot: () => snapshotOf([run("run-1", "conv-1")]),
      reviewChanges: () => reviewOf("review-1", [{ path: "src/中文.ts" }]),
      sessionPatch: queue.sessionPatch,
    });
    open(snapshotOf([run("run-1", "conv-1")]), "conv-1");
    await flush();
    expect(queue.calls).toHaveLength(1);
    queue.resolve("src/中文.ts", { diff: multiBlockDiff });
    await flush();

    const dialog = elements.get("changes-dialog")!;
    const patchContent = elements.get("review-patch-content")!;
    const toolbar = elements.get("review-diff-nav")!;
    const previous = elements.get("review-diff-prev")!;
    const next = elements.get("review-diff-next")!;
    const position = elements.get("review-diff-position")!;
    const fileButton = descendants(
      elements.get("review-files")!,
      (element) => element.tagName === "button",
    )[0]!;
    expect(dialog.open).toBe(true);
    expect(toolbar.hidden).toBe(false);
    expect(previous.disabled).toBe(true);
    expect(next.disabled).toBe(false);
    expect(position.textContent).toBe("1 / 3");
    expect(position.getAttribute("aria-label")).toBe("第 1 处改动，共 3 处");
    const blocks = diffBlocks(patchContent);
    expect(blocks).toHaveLength(3);
    expect(blocks[0]!.classList.contains("current")).toBe(true);
    expect(blocks[0]!.textContent).toContain("旧的中文内容");
    expect(blocks[1]!.textContent).toContain("第二处旧内容");
    expect(blocks[2]!.textContent).toContain("继续新增");
    expect(fileButton.getAttribute("aria-pressed")).toBe("true");

    next.click();
    expect(position.textContent).toBe("2 / 3");
    expect(blocks[0]!.classList.contains("current")).toBe(false);
    expect(blocks[1]!.classList.contains("current")).toBe(true);
    expect(blocks[1]!.scrollCalls).toEqual([{ block: "center", inline: "nearest" }]);
    next.click();
    expect(position.textContent).toBe("3 / 3");
    expect(next.disabled).toBe(true);
    expect(blocks[2]!.scrollCalls).toEqual([{ block: "center", inline: "nearest" }]);
    next.click();
    expect(position.textContent).toBe("3 / 3");
    expect(blocks[2]!.scrollCalls).toHaveLength(1);
    previous.click();
    expect(position.textContent).toBe("2 / 3");
    expect(blocks[1]!.scrollCalls).toHaveLength(2);
    previous.click();
    expect(position.textContent).toBe("1 / 3");
    expect(previous.disabled).toBe(true);
    expect(blocks[0]!.scrollCalls).toHaveLength(1);

    expect(calls.integrate).toBe(0);
    expect(calls.snapshot).toBe(1);
    expect(calls.reviewChanges).toEqual(["run-1"]);
    expect(queue.calls).toEqual([
      { id: "review-1", revision: "rev-review-1", path: "src/中文.ts" },
    ]);
    expect(fileButton.getAttribute("aria-pressed")).toBe("true");
  });

  it("filters review paths and preserves the current change when toggling split view", async () => {
    const { elements, calls, open } = mountHarness({
      snapshot: () => snapshotOf([run("run-1", "conv-1")]),
      reviewChanges: () =>
        reviewOf("review-1", [{ path: "src/中文.ts" }, { path: "docs/readme.md" }]),
      sessionPatch: async () => ({ diff: multiBlockDiff }),
    });
    open(snapshotOf([run("run-1", "conv-1")]), "conv-1");
    await flush();
    const filter = elements.get("review-filter")!;
    expect(filter.hidden).toBe(false);
    filter.value = "SRC/";
    filter.oninput!();
    expect(elements.get("review-count")!.textContent).toContain("1 / 2");
    expect(elements.get("review-files")!.children.map((row) => row.hidden)).toEqual([false, true]);
    elements.get("review-diff-next")!.click();
    elements.get("review-split")!.click();
    expect(elements.get("review-diff-position")!.textContent).toBe("2 / 3");
    expect(elements.get("review-split")!.getAttribute("aria-pressed")).toBe("true");
    const message = elements.get("review-message")!;
    message.value = "preserve on refresh";
    elements.get("review-refresh")!.click();
    await flush();
    expect(message.value).toBe("preserve on refresh");
    expect(calls.integrate).toBe(0);
  });

  it("offers no invalid navigation for empty, binary, malformed or file-less reviews", async () => {
    const patches: Record<string, SessionPatch> = {
      "empty.ts": { diff: "" },
      "binary.png": { diff: "Binary files a/binary.png and b/binary.png differ" },
      "bad.ts": { diff: "无法解析的差异\n+不是合法差异" },
    };
    const { elements, calls, open } = mountHarness({
      snapshot: () => snapshotOf([run("run-1", "conv-1")]),
      reviewChanges: () =>
        reviewOf("review-1", [{ path: "empty.ts" }, { path: "binary.png" }, { path: "bad.ts" }]),
      sessionPatch: async (input) => patches[input.path] ?? { diff: "" },
    });
    open(snapshotOf([run("run-1", "conv-1")]), "conv-1");
    await flush();

    const toolbar = elements.get("review-diff-nav")!;
    const previous = elements.get("review-diff-prev")!;
    const next = elements.get("review-diff-next")!;
    const position = elements.get("review-diff-position")!;
    const patchContent = elements.get("review-patch-content")!;
    const fileButton = (path: string) =>
      descendants(elements.get("review-files")!, (element) => element.tagName === "button").find(
        (button) => button.dataset.reviewFile === path,
      )!;

    const assertNoNavigation = (fallbackText?: string) => {
      expect(toolbar.hidden).toBe(true);
      expect(previous.disabled).toBe(true);
      expect(next.disabled).toBe(true);
      expect(position.textContent).toBe("0 / 0");
      expect(diffBlocks(patchContent)).toEqual([]);
      if (fallbackText) expect(patchContent.textContent).toContain(fallbackText);
      previous.click();
      next.click();
      expect(position.textContent).toBe("0 / 0");
    };

    assertNoNavigation("没有可显示的文本差异。");
    for (const [path, text] of [
      ["binary.png", "Binary files"],
      ["bad.ts", "无法解析"],
    ] as const) {
      fileButton(path).click();
      await flush();
      assertNoNavigation(text);
    }
    expect(calls.integrate).toBe(0);
  });

  it("shows no navigation when a review has no files", async () => {
    const { elements, open } = mountHarness({
      snapshot: () => snapshotOf([run("run-1", "conv-1")]),
      reviewChanges: () => reviewOf("review-1", [], "empty"),
      sessionPatch: async () => ({ diff: "" }),
    });
    open(snapshotOf([run("run-1", "conv-1")]), "conv-1");
    await flush();
    expect(elements.get("review-diff-nav")!.hidden).toBe(true);
    expect(elements.get("review-diff-prev")!.disabled).toBe(true);
    expect(elements.get("review-diff-next")!.disabled).toBe(true);
    expect(elements.get("review-patch-content")!.textContent).toContain("没有文件改动");
    expect(elements.get("review-filter")!.hidden).toBe(true);
    expect(elements.get("changes-dialog")!.dataset.empty).toBe("true");
    expect(elements.get("review-status")!.textContent).toBe("");
  });

  it("switches files, resets navigation and ignores late responses from an older view", async () => {
    const queue = patchQueue();
    const { elements, calls, open } = mountHarness({
      snapshot: () => snapshotOf([run("run-1", "conv-1")]),
      reviewChanges: () =>
        reviewOf("review-1", [{ path: "src/a.ts" }, { path: "src/b.ts" }, { path: "src/c.ts" }]),
      sessionPatch: queue.sessionPatch,
    });
    open(snapshotOf([run("run-1", "conv-1")]), "conv-1");
    await flush();
    queue.resolve("src/a.ts", { diff: multiBlockDiff });
    await flush();

    const toolbar = elements.get("review-diff-nav")!;
    const previous = elements.get("review-diff-prev")!;
    const next = elements.get("review-diff-next")!;
    const position = elements.get("review-diff-position")!;
    const patchContent = elements.get("review-patch-content")!;
    next.click();
    next.click();
    expect(position.textContent).toBe("3 / 3");
    const oldBlocks = diffBlocks(patchContent);
    expect(oldBlocks[2]!.scrollCalls).toHaveLength(1);

    const fileButton = (path: string) =>
      descendants(elements.get("review-files")!, (element) => element.tagName === "button").find(
        (button) => button.dataset.reviewFile === path,
      )!;
    fileButton("src/b.ts").click();
    expect(toolbar.hidden).toBe(true);
    expect(position.textContent).toBe("0 / 0");
    expect(patchContent.textContent).toContain("正在读取文件…");
    fileButton("src/c.ts").click();
    expect(toolbar.hidden).toBe(true);
    expect(position.textContent).toBe("0 / 0");

    queue.resolve("src/c.ts", { diff: threeBlockDiff });
    await flush();
    expect(patchContent.textContent).toContain("src/c.ts");
    expect(toolbar.hidden).toBe(false);
    expect(previous.disabled).toBe(true);
    expect(next.disabled).toBe(false);
    expect(position.textContent).toBe("1 / 3");
    const cBlocks = diffBlocks(patchContent);
    expect(cBlocks).toHaveLength(3);
    expect(cBlocks[0]!.classList.contains("current")).toBe(true);
    expect(diffBlocks(patchContent)).not.toContain(oldBlocks[0]);

    queue.resolve("src/b.ts", { diff: "-旧 B\n+新 B" });
    await flush();
    expect(patchContent.textContent).toContain("src/c.ts");
    expect(patchContent.textContent).not.toContain("src/b.ts");
    expect(diffBlocks(patchContent)).toHaveLength(3);
    expect(position.textContent).toBe("1 / 3");
    next.click();
    expect(position.textContent).toBe("2 / 3");
    expect(cBlocks[1]!.scrollCalls).toEqual([{ block: "center", inline: "nearest" }]);
    expect(calls.integrate).toBe(0);
    expect(queue.calls.map((call) => call.path)).toEqual(["src/a.ts", "src/b.ts", "src/c.ts"]);
  });

  it("resets after refresh and ignores a pre-refresh file response", async () => {
    const queue = patchQueue();
    let reviewCount = 0;
    const { elements, calls, open } = mountHarness({
      snapshot: () => snapshotOf([run("run-1", "conv-1")]),
      reviewChanges: () => {
        reviewCount++;
        return reviewOf("review-" + reviewCount, [{ path: "src/a.ts" }]);
      },
      sessionPatch: queue.sessionPatch,
    });
    open(snapshotOf([run("run-1", "conv-1")]), "conv-1");
    await flush();
    queue.resolve("src/a.ts", { diff: multiBlockDiff });
    await flush();

    const next = elements.get("review-diff-next")!;
    const position = elements.get("review-diff-position")!;
    const toolbar = elements.get("review-diff-nav")!;
    const patchContent = elements.get("review-patch-content")!;
    next.click();
    next.click();
    expect(position.textContent).toBe("3 / 3");
    const staleBlocks = diffBlocks(patchContent);
    expect(staleBlocks[2]!.scrollCalls).toHaveLength(1);

    // Start a fresh file request, then refresh again before it resolves.
    elements.get("review-refresh")!.click();
    await flush();
    expect(calls.snapshot).toBe(2);
    expect(queue.calls).toHaveLength(2);
    expect(toolbar.hidden).toBe(true);
    expect(position.textContent).toBe("0 / 0");
    elements.get("review-refresh")!.click();
    await flush();
    expect(calls.snapshot).toBe(3);
    expect(queue.calls).toHaveLength(3);
    expect(toolbar.hidden).toBe(true);
    expect(position.textContent).toBe("0 / 0");

    // The newest request renders; the older pre-refresh request arriving later is ignored.
    queue.resolve("src/a.ts", { diff: threeBlockDiff }, 2);
    await flush();
    expect(toolbar.hidden).toBe(false);
    expect(position.textContent).toBe("1 / 3");
    const refreshedBlocks = diffBlocks(patchContent);
    expect(refreshedBlocks).toHaveLength(3);
    expect(refreshedBlocks[0]!.textContent).toContain("旧值");
    expect(diffBlocks(patchContent)).not.toContain(staleBlocks[0]);

    queue.resolve("src/a.ts", { diff: multiBlockDiff }, 1);
    await flush();
    expect(toolbar.hidden).toBe(false);
    expect(position.textContent).toBe("1 / 3");
    const afterLateBlocks = diffBlocks(patchContent);
    expect(afterLateBlocks).toHaveLength(3);
    expect(afterLateBlocks[0]).toBe(refreshedBlocks[0]);
    expect(patchContent.textContent).not.toContain("旧的中文内容");
    next.click();
    expect(position.textContent).toBe("2 / 3");
    expect(refreshedBlocks[1]!.scrollCalls).toEqual([{ block: "center", inline: "nearest" }]);
    expect(calls.integrate).toBe(0);
  });

  it("switches workspace sessions and diff sources with matching navigation targets", async () => {
    const patches: Record<string, SessionPatch> = {
      "src/one.ts": {
        diff: "--- a/src/one.ts\n+++ b/src/one.ts\n@@ -1 +1 @@\n-旧一\n+新一\n@@ -8 +8 @@\n-旧二\n+新二",
      },
      "src/two.ts": {
        diff: "--- a/src/two.ts\n+++ b/src/two.ts\n@@ -1 +1 @@\n-旧二\n+新二\n@@ -4 +4 @@\n-旧三\n+新三",
        integratedDiff:
          "--- a/src/merged.ts\n+++ b/src/merged.ts\n@@ -1 +1 @@\n-合并旧\n+合并新\n@@ -5 +5 @@\n-合并二\n+合并二新\n@@ -9 +9 @@\n-合并三\n+合并三新",
      },
    };
    const { elements, calls, open } = mountHarness({
      snapshot: () => snapshotOf([run("run-1", "conv-1"), run("run-2", "conv-2")]),
      reviewChanges: (id) =>
        id === "run-1"
          ? reviewOf("review-1", [{ path: "src/one.ts" }])
          : reviewOf("review-2", [{ path: "src/two.ts" }]),
      sessionPatch: async (input) => patches[input.path] ?? { diff: "" },
    });
    open(snapshotOf([run("run-1", "conv-1"), run("run-2", "conv-2")]), "conv-1");
    await flush();
    const toolbar = elements.get("review-diff-nav")!;
    const previous = elements.get("review-diff-prev")!;
    const next = elements.get("review-diff-next")!;
    const position = elements.get("review-diff-position")!;
    const patchContent = elements.get("review-patch-content")!;
    expect(toolbar.hidden).toBe(false);
    expect(position.textContent).toBe("1 / 2");
    next.click();
    expect(position.textContent).toBe("2 / 2");
    expect(next.disabled).toBe(true);
    const oldBlocks = diffBlocks(patchContent);
    expect(oldBlocks).toHaveLength(2);

    const session = elements.get("review-session")!;
    session.value = "run-2";
    session.onchange?.();
    await flush();
    expect(toolbar.hidden).toBe(false);
    expect(position.textContent).toBe("1 / 3");
    expect(previous.disabled).toBe(true);
    expect(next.disabled).toBe(false);
    expect(patchContent.textContent).toContain("src/two.ts");
    const mergedBlocks = diffBlocks(patchContent);
    expect(mergedBlocks).not.toContain(oldBlocks[0]);
    expect(mergedBlocks).toHaveLength(3);
    expect(mergedBlocks[0]!.textContent).toContain("合并旧");
    expect(mergedBlocks[0]!.classList.contains("current")).toBe(true);

    const original = findButtonByText(patchContent, "会话原稿")!;
    const merged = findButtonByText(patchContent, "合并结果")!;
    expect(merged.getAttribute("aria-pressed")).toBe("true");
    expect(original.getAttribute("aria-pressed")).toBe("false");
    original.click();
    expect(original.getAttribute("aria-pressed")).toBe("true");
    expect(position.textContent).toBe("1 / 2");
    const originalBlocks = diffBlocks(patchContent);
    expect(originalBlocks).toHaveLength(2);
    expect(originalBlocks[0]!.textContent).toContain("旧二");
    expect(originalBlocks).not.toContain(mergedBlocks[0]);
    next.click();
    expect(position.textContent).toBe("2 / 2");
    expect(originalBlocks[1]!.scrollCalls).toEqual([{ block: "center", inline: "nearest" }]);

    merged.click();
    expect(merged.getAttribute("aria-pressed")).toBe("true");
    expect(position.textContent).toBe("1 / 3");
    expect(next.disabled).toBe(false);
    const restoredBlocks = diffBlocks(patchContent);
    expect(restoredBlocks).toHaveLength(3);
    expect(restoredBlocks[0]!.textContent).toContain("合并旧");
    expect(calls.integrate).toBe(0);
  });

  it("navigates staged and unstaged sections from shared-directory working diffs", async () => {
    const patches: Record<string, SessionPatch> = {
      "src/entry.ts": { diff: stagedAndUnstagedDiff },
      "src/staged.ts": { diff: stagedOnlyDiff },
      "src/unstaged.ts": { diff: unstagedOnlyDiff },
    };
    const sharedRun = {
      id: "run-local",
      conversationId: "conv-local",
      conversationTitle: "共享会话",
      request: "共享目录请求",
      status: "succeeded",
      phase: "done",
      mode: "auto",
    };
    const { elements, calls, open } = mountHarness({
      snapshot: () => snapshotOf([sharedRun]),
      reviewChanges: () =>
        reviewOf(
          "review-local",
          [{ path: "src/entry.ts" }, { path: "src/staged.ts" }, { path: "src/unstaged.ts" }],
          "local",
        ),
      sessionPatch: async (input) => patches[input.path] ?? { diff: "" },
    });
    open(snapshotOf([sharedRun]), "conv-local");
    await flush();

    const toolbar = elements.get("review-diff-nav")!;
    const previous = elements.get("review-diff-prev")!;
    const next = elements.get("review-diff-next")!;
    const position = elements.get("review-diff-position")!;
    const patchContent = elements.get("review-patch-content")!;
    const fileButton = (path: string) =>
      descendants(elements.get("review-files")!, (element) => element.tagName === "button").find(
        (button) => button.dataset.reviewFile === path,
      )!;

    expect(toolbar.hidden).toBe(false);
    expect(position.textContent).toBe("1 / 2");
    expect(previous.disabled).toBe(true);
    expect(next.disabled).toBe(false);
    expect(patchContent.textContent).toContain("已暂存");
    expect(patchContent.textContent).toContain("未暂存");
    const blocks = diffBlocks(patchContent);
    expect(blocks).toHaveLength(2);
    expect(blocks[0]!.textContent).toContain("+export const value = 3;");
    expect(blocks[0]!.textContent).not.toContain("已暂存");
    expect(blocks[0]!.classList.contains("current")).toBe(true);

    next.click();
    expect(position.textContent).toBe("2 / 2");
    expect(next.disabled).toBe(true);
    expect(previous.disabled).toBe(false);
    expect(blocks[1]!.classList.contains("current")).toBe(true);
    expect(blocks[1]!.textContent).toContain("-export const value = 3;");
    expect(blocks[1]!.textContent).toContain("+export const value = 4;");
    expect(blocks[1]!.scrollCalls).toEqual([{ block: "center", inline: "nearest" }]);

    fileButton("src/staged.ts").click();
    await flush();
    expect(toolbar.hidden).toBe(false);
    expect(position.textContent).toBe("1 / 1");
    expect([previous.hidden, next.hidden, position.hidden]).toEqual([true, true, true]);
    expect(elements.get("review-split")!.hidden).toBe(false);
    expect(previous.disabled).toBe(true);
    expect(next.disabled).toBe(true);
    const stagedBlocks = diffBlocks(patchContent);
    expect(stagedBlocks).toHaveLength(1);
    expect(stagedBlocks[0]!.textContent).toContain("+export const value = 3;");

    fileButton("src/unstaged.ts").click();
    await flush();
    expect(toolbar.hidden).toBe(false);
    expect(position.textContent).toBe("1 / 1");
    expect(previous.disabled).toBe(true);
    expect(next.disabled).toBe(true);
    const unstagedBlocks = diffBlocks(patchContent);
    expect(unstagedBlocks).toHaveLength(1);
    expect(unstagedBlocks[0]!.textContent).toContain("-export const value = 3;");
    expect(unstagedBlocks[0]!.textContent).toContain("+export const value = 4;");
    expect(calls.integrate).toBe(0);
  });

  it("keeps the Chinese navigation controls accessible, keyboard-native and non-overlapping", () => {
    const html = readFileSync(new URL("../desktop/index.html", import.meta.url), "utf8");
    const css = readFileSync(new URL("../desktop/styles.css", import.meta.url), "utf8");

    expect(html).toMatch(/id="review-diff-nav"[\s\S]*?role="group"[\s\S]*?hidden/);
    expect(html).toMatch(/id="review-diff-nav"[^>]*aria-label="差异改动导航"/);
    expect(html).toMatch(
      /<button[^>]*id="review-diff-prev"[^>]*type="button"[^>]*>\s*上一处改动\s*<\/button>/,
    );
    expect(html).toMatch(
      /<button[^>]*id="review-diff-next"[^>]*type="button"[^>]*>\s*下一处改动\s*<\/button>/,
    );
    expect(html).toContain('id="review-diff-position"');
    expect(html).toMatch(/id="review-diff-position"[\s\S]*?aria-live="polite"/);
    expect(html).toContain('id="review-patch-content"');

    expect(css).toMatch(/\.review-diff-nav\s*\{[^}]*flex-wrap:\s*wrap/);
    expect(css).toMatch(/\.review-diff-nav\s*\{[^}]*min-width:\s*0/);
    expect(css).not.toMatch(/\.review-diff-nav\s*\{[^}]*position:\s*(absolute|fixed)/);
    expect(css).toMatch(/\.review-diff \.diff-block\.current\s*\{[^}]*outline:/);
    expect(css).toMatch(/\.review-patch-content\s*\{[^}]*min-height:\s*0/);
  });
});
