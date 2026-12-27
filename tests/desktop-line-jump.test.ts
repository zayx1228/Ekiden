import { readFileSync } from "node:fs";

import { EditorState, type TransactionSpec } from "@codemirror/state";
import { keymap, runScopeHandlers, type EditorView } from "@codemirror/view";
import { expect, it, vi } from "vitest";

import { createSourceState } from "../src/desktop/editor.js";
import {
  JUMP_TO_LINE_LABEL,
  LineJumpController,
  LineJumpWorkspace,
  lineJumpSpec,
  parseLineNumber,
  type LineJumpSession,
} from "../src/desktop/line-jump.js";

interface FakeKeyEvent {
  key: string;
  isComposing: boolean;
  keyCode: number;
  prevented: boolean;
  stopped: boolean;
  preventDefault(): void;
  stopPropagation(): void;
}

class FakeElement {
  hidden = true;
  textContent = "";
  value = "";
  placeholder = "";
  readonly attributes = new Map<string, string>();
  private readonly listeners = new Map<string, Array<(event: FakeKeyEvent) => void>>();
  focusCount = 0;
  selectCount = 0;

  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }

  removeAttribute(name: string) {
    this.attributes.delete(name);
  }

  addEventListener(type: string, listener: (event: FakeKeyEvent) => void) {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  focus() {
    this.focusCount++;
  }

  select() {
    this.selectCount++;
  }

  dispatch(
    type: string,
    init: Partial<Pick<FakeKeyEvent, "key" | "isComposing" | "keyCode">> = {},
  ) {
    const event: FakeKeyEvent = {
      key: init.key ?? "",
      isComposing: init.isComposing ?? false,
      keyCode: init.keyCode ?? 0,
      prevented: false,
      stopped: false,
      preventDefault() {
        event.prevented = true;
      },
      stopPropagation() {
        event.stopped = true;
      },
    };
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
    return event;
  }

  click() {
    this.dispatch("click");
  }
}

function makeElements() {
  const panel = new FakeElement();
  const input = new FakeElement();
  const error = new FakeElement();
  const confirm = new FakeElement();
  const cancel = new FakeElement();
  const trigger = new FakeElement();
  return {
    panel,
    input,
    error,
    confirm,
    cancel,
    trigger,
    typed: {
      panel: panel as unknown as HTMLElement,
      input: input as unknown as HTMLInputElement,
      error: error as unknown as HTMLElement,
      confirm: confirm as unknown as HTMLButtonElement,
      cancel: cancel as unknown as HTMLButtonElement,
      trigger: trigger as unknown as HTMLButtonElement,
    },
  };
}

function setup() {
  const elements = makeElements();
  const controller = new LineJumpController(elements.typed);
  return { controller, ...elements };
}

function setupWorkspace(active: () => LineJumpSession | undefined) {
  const elements = makeElements();
  const workspace = new LineJumpWorkspace(elements.typed, active);
  return { workspace, ...elements };
}

function keyEvent(init: {
  key: string;
  keyCode: number;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
}) {
  const event = {
    key: init.key,
    keyCode: init.keyCode,
    ctrlKey: init.ctrlKey ?? false,
    metaKey: init.metaKey ?? false,
    shiftKey: init.shiftKey ?? false,
    altKey: init.altKey ?? false,
    prevented: false,
    stopped: false,
    preventDefault() {
      event.prevented = true;
    },
    stopPropagation() {
      event.stopped = true;
    },
  };
  return event;
}

class FakeEditorView {
  state: EditorState;
  readonly dispatched: TransactionSpec[] = [];
  private focusCount = 0;

  constructor(text: string) {
    this.state = EditorState.create({ doc: text });
  }

  dispatch(spec: TransactionSpec) {
    this.dispatched.push(spec);
    this.state = this.state.update(spec).state;
  }

  focus() {
    this.focusCount++;
  }

  focuses() {
    return this.focusCount;
  }
}

function fakeEditorView(text: string) {
  return new FakeEditorView(text);
}

function fakeEditor(path: string, initialText: string) {
  let text = initialText;
  const jumps: number[] = [];
  let focuses = 0;
  return {
    target: {
      path,
      lineCount: () => text.split("\n").length,
      jumpToLine: (line: number) => {
        jumps.push(line);
      },
      focus: () => {
        focuses++;
      },
    },
    jumps,
    focuses: () => focuses,
    edit(next: string) {
      text = next;
    },
  };
}

it("accepts only positive in-range integer line numbers with clear Chinese errors", () => {
  expect(parseLineNumber("1", 3)).toEqual({ line: 1 });
  expect(parseLineNumber("3", 3)).toEqual({ line: 3 });
  expect(parseLineNumber(" 2 ", 3)).toEqual({ line: 2 });
  expect(parseLineNumber("1", 1)).toEqual({ line: 1 });

  const invalid: Array<[string, number, RegExp]> = [
    ["", 3, /请输入行号/],
    ["  \t ", 3, /请输入行号/],
    ["1.5", 3, /整数/],
    ["abc", 3, /整数/],
    ["1e2", 3, /整数/],
    ["+2", 3, /整数/],
    ["0", 3, /大于 0/],
    ["00", 3, /大于 0/],
    ["-1", 3, /负数/],
    ["- 2", 3, /整数/],
    ["4", 3, /超出范围/],
    ["2", 1, /超出范围/],
    ["999999999999999999999999", 3, /超出范围/],
  ];
  for (const [input, lines, pattern] of invalid) {
    const result = parseLineNumber(input, lines);
    expect("error" in result).toBe(true);
    if ("error" in result) {
      expect(result.error).toMatch(pattern);
      expect(result.error).toMatch(/[\u4e00-\u9fff]/);
    }
  }
});

it("builds a CodeMirror selection transaction for first, last and single lines without rewriting the document", () => {
  const text = "中文第一行\nsecond\n第三行";
  const state = EditorState.create({ doc: text });
  const first = state.update(lineJumpSpec(state, 1));
  expect(first.state.selection.main.empty).toBe(true);
  expect(first.state.selection.main.head).toBe(first.state.doc.line(1).from);
  expect(first.state.sliceDoc()).toBe(text);

  const last = state.update(lineJumpSpec(state, 3));
  expect(last.state.selection.main.head).toBe(last.state.doc.line(3).from);
  expect(last.state.doc.lineAt(last.state.selection.main.head).number).toBe(3);
  expect(last.state.sliceDoc()).toBe(text);

  const single = EditorState.create({ doc: "只有一行" });
  const jumped = single.update(lineJumpSpec(single, 1));
  expect(jumped.state.selection.main.head).toBe(0);
  expect(jumped.state.sliceDoc()).toBe("只有一行");
  expect(jumped.state.doc.lines).toBe(1);
});

it("wires the visible entry and Enter/confirm to jump and return focus to the editor", () => {
  const { controller, panel, input, error, confirm, trigger } = setup();
  const editor = fakeEditor("src/a.ts", "第一行\n第二行\n第三行");

  controller.show(editor.target);
  expect(panel.hidden).toBe(false);
  expect(trigger.attributes.get("aria-expanded")).toBe("true");
  expect(input.focusCount).toBe(1);
  expect(input.selectCount).toBe(1);
  expect(input.placeholder).toBe("1–3");
  expect(input.attributes.get("aria-label")).toBe(JUMP_TO_LINE_LABEL);

  input.value = " 3 ";
  const enter = input.dispatch("keydown", { key: "Enter" });
  expect(enter.prevented).toBe(true);
  expect(editor.jumps).toEqual([3]);
  expect(editor.focuses()).toBe(1);
  expect(panel.hidden).toBe(true);
  expect(error.hidden).toBe(true);
  expect(input.value).toBe("");
  expect(input.attributes.has("aria-invalid")).toBe(false);
  expect(trigger.attributes.get("aria-expanded")).toBe("false");

  controller.show(editor.target);
  input.value = "1";
  confirm.click();
  expect(editor.jumps).toEqual([3, 1]);
  expect(editor.focuses()).toBe(2);

  const single = fakeEditor("single.txt", "单行文件");
  controller.show(single.target);
  expect(input.placeholder).toBe("1–1");
  input.value = "1";
  input.dispatch("keydown", { key: "Enter" });
  expect(single.jumps).toEqual([1]);
  expect(single.focuses()).toBe(1);
});

it("shows Chinese errors for invalid input without moving the cursor or closing the panel", () => {
  const { controller, panel, input, error } = setup();
  const editor = fakeEditor("src/a.ts", "一\n二\n三");
  controller.show(editor.target);

  const invalid: Array<[string, RegExp]> = [
    ["", /请输入行号/],
    ["   ", /请输入行号/],
    ["1.5", /整数/],
    ["abc", /整数/],
    ["0", /大于 0/],
    ["-2", /负数/],
    ["4", /超出范围/],
  ];
  for (const [value, pattern] of invalid) {
    input.value = value;
    const event = input.dispatch("keydown", { key: "Enter" });
    expect(event.prevented).toBe(true);
    expect(panel.hidden).toBe(false);
    expect(error.hidden).toBe(false);
    expect(error.textContent).toMatch(pattern);
    expect(error.textContent).toContain("行");
    expect(input.attributes.get("aria-invalid")).toBe("true");
    expect(editor.jumps).toEqual([]);
    expect(editor.focuses()).toBe(0);

    input.dispatch("input");
    expect(error.hidden).toBe(true);
    expect(error.textContent).toBe("");
    expect(input.attributes.has("aria-invalid")).toBe(false);
  }

  input.value = "2";
  input.dispatch("keydown", { key: "Enter" });
  expect(editor.jumps).toEqual([2]);
});

it("cancels with Escape and the cancel button, restoring editor focus without jumping", () => {
  const { controller, panel, input, error, cancel } = setup();
  const editor = fakeEditor("src/a.ts", "一\n二\n三");
  controller.show(editor.target);
  input.value = "2";
  const escape = input.dispatch("keydown", { key: "Escape" });
  expect(escape.prevented).toBe(true);
  expect(escape.stopped).toBe(true);
  expect(panel.hidden).toBe(true);
  expect(editor.jumps).toEqual([]);
  expect(editor.focuses()).toBe(1);
  expect(input.value).toBe("");

  controller.show(editor.target);
  input.value = "3";
  const panelEscape = panel.dispatch("keydown", { key: "Escape" });
  expect(panelEscape.prevented).toBe(true);
  expect(panel.hidden).toBe(true);
  expect(editor.focuses()).toBe(2);
  expect(error.hidden).toBe(true);
  expect(editor.jumps).toEqual([]);

  controller.show(editor.target);
  cancel.click();
  expect(panel.hidden).toBe(true);
  expect(editor.focuses()).toBe(3);
  expect(editor.jumps).toEqual([]);
});

it("ignores Enter during Chinese input composition and submits after composition ends", () => {
  const { controller, panel, input } = setup();
  const editor = fakeEditor("src/a.ts", "一\n二\n三");
  controller.show(editor.target);
  input.value = "2";

  input.dispatch("compositionstart");
  const during = input.dispatch("keydown", { key: "Enter" });
  expect(during.prevented).toBe(false);
  expect(panel.hidden).toBe(false);
  expect(editor.jumps).toEqual([]);

  const flagged = input.dispatch("keydown", { key: "Enter", isComposing: true });
  expect(flagged.prevented).toBe(false);
  expect(panel.hidden).toBe(false);
  expect(editor.jumps).toEqual([]);

  const legacy = input.dispatch("keydown", { key: "Enter", keyCode: 229 });
  expect(legacy.prevented).toBe(false);
  expect(panel.hidden).toBe(false);
  expect(editor.jumps).toEqual([]);

  input.dispatch("compositionend");
  input.value = "3";
  const completed = input.dispatch("keydown", { key: "Enter" });
  expect(completed.prevented).toBe(true);
  expect(editor.jumps).toEqual([3]);
  expect(panel.hidden).toBe(true);
});

it("uses the current in-memory document and keeps unsaved edits and dirty state untouched", () => {
  const initial = "one\ntwo\nthree";
  const state = createSourceState("src/a.ts", initial, false, () => {});
  const edited = state.update({ changes: { from: 0, insert: "edited\n" } }).state;
  const before = edited.sliceDoc();
  expect(edited.doc.lines).toBe(4);

  const target = fakeEditor("src/a.ts", before);
  const { controller, input, panel } = setup();
  controller.show(target.target);
  input.value = "4";
  input.dispatch("keydown", { key: "Enter" });
  expect(target.jumps).toEqual([4]);

  const jump = edited.update(lineJumpSpec(edited, 4));
  expect(jump.docChanged).toBe(false);
  expect(jump.changes.empty).toBe(true);
  expect(jump.state.sliceDoc()).toBe(before);
  expect(jump.state.doc.lineAt(jump.state.selection.main.head).number).toBe(4);
  expect(jump.state.selection.main.head).toBe(jump.state.doc.line(4).from);

  controller.show(fakeEditor("src/a.ts", "only").target);
  input.value = "2";
  input.dispatch("keydown", { key: "Enter" });
  expect(panel.hidden).toBe(false);
  expect(input.attributes.get("aria-invalid")).toBe("true");

  controller.show(fakeEditor("src/a.ts", before).target);
  input.value = "3";
  input.dispatch("keydown", { key: "Escape" });
  expect(panel.hidden).toBe(true);
});

it("isolates targets when tabs close or switch so stale controls cannot move another file", () => {
  const { controller, panel, input, confirm } = setup();
  const first = fakeEditor("src/a.ts", "a1\na2\na3");
  const second = fakeEditor("src/b.ts", "b1\nb2");

  controller.show(first.target);
  input.value = "3";
  controller.close();
  expect(panel.hidden).toBe(true);
  input.dispatch("keydown", { key: "Enter" });
  confirm.click();
  expect(first.jumps).toEqual([]);
  expect(second.jumps).toEqual([]);
  expect(first.focuses()).toBe(0);

  controller.show(second.target);
  input.value = "4";
  input.dispatch("keydown", { key: "Enter" });
  expect(second.jumps).toEqual([]);
  expect(input.attributes.get("aria-invalid")).toBe("true");

  input.value = "2";
  input.dispatch("keydown", { key: "Enter" });
  expect(second.jumps).toEqual([2]);
  expect(first.jumps).toEqual([]);
  expect(second.focuses()).toBe(1);
});

it("opens from the real workspace trigger and jumps only the active editor", () => {
  const first = fakeEditorView("a1\na2\na3");
  const second = fakeEditorView("b1\nb2");
  let active: LineJumpSession | undefined = { path: "src/a.ts", view: first };
  const { workspace, panel, input, trigger } = setupWorkspace(() => active);

  trigger.click();
  expect(panel.hidden).toBe(false);
  expect(input.focusCount).toBe(1);
  input.value = "3";
  input.dispatch("keydown", { key: "Enter" });
  expect(panel.hidden).toBe(true);
  expect(first.state.selection.main.head).toBe(first.state.doc.line(3).from);
  expect(first.focuses()).toBe(1);
  expect(second.state.selection.main.head).toBe(0);

  active = undefined;
  trigger.click();
  expect(panel.hidden).toBe(true);

  active = { path: "src/a.ts", view: first };
  trigger.click();
  active = { path: "src/b.ts", view: second };
  input.value = "2";
  input.dispatch("keydown", { key: "Enter" });
  expect(second.state.selection.main.head).toBe(0);
  expect(second.focuses()).toBe(0);
  expect(first.state.selection.main.head).toBe(first.state.doc.line(3).from);
  expect(first.focuses()).toBe(1);

  workspace.close();
  expect(panel.hidden).toBe(true);
});

it("routes Ctrl+G through the real CodeMirror keymap and leaves search find-next intact", () => {
  let jumps = 0;
  const state = createSourceState(
    "src/a.ts",
    "a\nb\nc",
    false,
    () => {},
    () => {
      jumps++;
    },
  );
  const bindings = state.facet(keymap);
  expect(bindings.some((group) => group.some((binding) => binding.key === "Ctrl-g"))).toBe(true);

  const search = { open: false };
  const dispatch = vi.fn();
  const view = {
    state,
    dom: {
      querySelector: (selector: string) => (selector === ".cm-search" && search.open ? {} : null),
    },
    dispatch,
    focus: vi.fn(),
    root: { activeElement: null },
  } as unknown as EditorView;

  expect(
    runScopeHandlers(
      view,
      keyEvent({ key: "g", keyCode: 71, ctrlKey: true }) as unknown as KeyboardEvent,
      "editor",
    ),
  ).toBe(true);
  expect(jumps).toBe(1);
  expect(dispatch).not.toHaveBeenCalled();

  expect(
    runScopeHandlers(
      view,
      keyEvent({ key: "g", keyCode: 71 }) as unknown as KeyboardEvent,
      "editor",
    ),
  ).toBe(false);
  expect(jumps).toBe(1);

  search.open = true;
  // CodeMirror uses Mod+G for find-next, while go-to-line stays Ctrl+G.
  const findNext = () =>
    keyEvent({
      key: "g",
      keyCode: 71,
      ...(/Mac/.test(navigator.platform) ? { metaKey: true } : { ctrlKey: true }),
    }) as unknown as KeyboardEvent;
  expect(runScopeHandlers(view, findNext(), "editor")).toBe(true);
  expect(jumps).toBe(1);
  expect(dispatch).toHaveBeenCalledTimes(1);

  const reviewState = createSourceState("src/a.ts", "a\nb", false, () => {});
  expect(
    reviewState.facet(keymap).some((group) => group.some((binding) => binding.key === "Ctrl-g")),
  ).toBe(false);
  const reviewDispatch = vi.fn();
  const reviewView = {
    state: reviewState,
    dom: { querySelector: () => null },
    dispatch: reviewDispatch,
    focus: vi.fn(),
    root: { activeElement: null },
  } as unknown as EditorView;
  expect(runScopeHandlers(reviewView, findNext(), "editor")).toBe(true);
  expect(jumps).toBe(1);
  expect(reviewDispatch).toHaveBeenCalledTimes(1);
});

it("labels the line jump shortcut and keeps its controls hidden initially", () => {
  const html = readFileSync(new URL("../desktop/index.html", import.meta.url), "utf8");
  const css = readFileSync(new URL("../desktop/styles.css", import.meta.url), "utf8");

  expect(html).toMatch(/id="jump-to-line"[\s\S]*?跳转到行/);
  expect(html).toMatch(/id="jump-to-line"[^>]*title="[^"]*Ctrl\+G/);
  expect(html).toMatch(/id="jump-to-line"[^>]*hidden/);
  expect(html).toMatch(/id="line-jump"[^>]*hidden/);
  expect(html).toContain('id="line-jump-input"');
  expect(html).toContain('id="line-jump-error"');

  expect(css).toMatch(/\.line-jump\s*\{[^}]*flex-wrap:\s*wrap/);
  expect(css).toMatch(/\.line-jump\s*\{[^}]*min-width:\s*0/);
  expect(css).toMatch(/\.source-pane \.panel-actions\s*\{[^}]*flex-wrap:\s*wrap/);
  expect(css).not.toMatch(/\.line-jump\s*\{[^}]*position:\s*(absolute|fixed)/);
});
