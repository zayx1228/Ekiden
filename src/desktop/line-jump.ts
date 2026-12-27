/// <reference lib="dom" />

import { t } from "../i18n.js";
import type { EditorState, TransactionSpec } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

export const JUMP_TO_LINE_LABEL = "跳转到行";

export type LineNumberResult = { line: number } | { error: string };

export function parseLineNumber(input: string, lineCount: number): LineNumberResult {
  const trimmed = input.trim();
  if (!trimmed) return { error: t("请输入行号。") };
  if (/^-\d+$/.test(trimmed)) return { error: t("行号不能为负数。") };
  if (/^0+$/.test(trimmed)) return { error: t("行号必须大于 0。") };
  if (!/^\d+$/.test(trimmed)) return { error: t("请输入整数行号，不能包含小数或其他字符。") };
  const line = Number(trimmed);
  const total = Math.max(0, Math.trunc(lineCount));
  if (!Number.isSafeInteger(line) || line < 1 || line > total)
    return { error: t("行号超出范围，当前文档共 {0} 行。", total) };
  return { line };
}

export function lineJumpSpec(state: EditorState, line: number): TransactionSpec {
  const target = state.doc.line(line);
  return {
    selection: { anchor: target.from },
    effects: EditorView.scrollIntoView(target.from, { y: "center" }),
  };
}

export interface LineJumpEditorView {
  state: EditorState;
  dispatch(spec: TransactionSpec): void;
  focus(): void;
}

export function jumpEditorToLine(view: LineJumpEditorView, line: number) {
  view.dispatch(lineJumpSpec(view.state, line));
}

export interface LineJumpTarget {
  path: string;
  lineCount(): number;
  jumpToLine(line: number): void;
  focus(): void;
}

export interface LineJumpElements {
  panel: HTMLElement;
  input: HTMLInputElement;
  error: HTMLElement;
  confirm: HTMLButtonElement;
  cancel: HTMLButtonElement;
  trigger?: HTMLElement;
}

export interface LineJumpWorkspaceElements extends LineJumpElements {
  trigger: HTMLButtonElement;
}

export interface LineJumpSession {
  path: string;
  view: LineJumpEditorView;
}

export class LineJumpController {
  private target: LineJumpTarget | undefined;
  private composing = false;
  private readonly elements: LineJumpElements;

  constructor(elements: LineJumpElements) {
    this.elements = elements;
    elements.input.addEventListener("compositionstart", () => {
      this.composing = true;
    });
    elements.input.addEventListener("compositionend", () => {
      this.composing = false;
    });
    elements.input.addEventListener("input", () => {
      this.clearError();
    });
    elements.input.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        this.cancel();
        return;
      }
      if (event.key !== "Enter") return;
      if (event.isComposing || this.composing || event.keyCode === 229) return;
      event.preventDefault();
      this.submit();
    });
    elements.panel.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      this.cancel();
    });
    elements.confirm.addEventListener("click", () => this.submit());
    elements.cancel.addEventListener("click", () => this.cancel());
  }

  get open() {
    return !this.elements.panel.hidden;
  }

  get path() {
    return this.target?.path;
  }

  show(target: LineJumpTarget) {
    this.target = target;
    this.composing = false;
    this.elements.panel.hidden = false;
    this.elements.trigger?.setAttribute("aria-expanded", "true");
    this.elements.input.value = "";
    this.elements.input.placeholder = `1–${Math.max(1, target.lineCount())}`;
    this.elements.input.setAttribute("aria-label", t(JUMP_TO_LINE_LABEL));
    this.elements.input.removeAttribute("aria-invalid");
    this.clearError();
    this.elements.input.focus();
    this.elements.input.select();
  }

  submit(): boolean {
    if (!this.target || this.elements.panel.hidden) return false;
    const result = parseLineNumber(this.elements.input.value, this.target.lineCount());
    if ("error" in result) {
      this.elements.error.textContent = result.error;
      this.elements.error.hidden = false;
      this.elements.input.setAttribute("aria-invalid", "true");
      this.elements.input.focus();
      return false;
    }
    const target = this.target;
    this.hide();
    target.jumpToLine(result.line);
    target.focus();
    return true;
  }

  cancel(): boolean {
    if (!this.target || this.elements.panel.hidden) return false;
    const target = this.target;
    this.hide();
    target.focus();
    return true;
  }

  close() {
    this.hide();
  }

  private hide() {
    this.target = undefined;
    this.composing = false;
    this.elements.panel.hidden = true;
    this.elements.trigger?.setAttribute("aria-expanded", "false");
    this.elements.input.value = "";
    this.elements.input.removeAttribute("aria-invalid");
    this.clearError();
  }

  private clearError() {
    this.elements.error.hidden = true;
    this.elements.error.textContent = "";
    this.elements.input.removeAttribute("aria-invalid");
  }
}

export class LineJumpWorkspace {
  readonly controller: LineJumpController;
  private readonly active: () => LineJumpSession | undefined;

  constructor(elements: LineJumpWorkspaceElements, active: () => LineJumpSession | undefined) {
    this.active = active;
    this.controller = new LineJumpController(elements);
    elements.trigger.addEventListener("click", () => this.open());
  }

  open() {
    const session = this.active();
    if (!session) return;
    const { path, view } = session;
    this.controller.show({
      path,
      lineCount: () => view.state.doc.lines,
      jumpToLine: (line) => {
        const current = this.active();
        if (!current || current.view !== view || current.path !== path) return;
        jumpEditorToLine(view, line);
      },
      focus: () => {
        const current = this.active();
        if (current?.view === view && current.path === path) view.focus();
      },
    });
  }

  close() {
    this.controller.close();
  }
}
