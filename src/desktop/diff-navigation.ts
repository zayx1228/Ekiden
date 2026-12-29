/// <reference lib="dom" />

import { t } from "../i18n.js";

export type DiffLineKind = "hunk" | "added" | "deleted" | "context" | "meta" | "marker";

export interface ParsedDiffLine {
  text: string;
  kind: DiffLineKind;
  /** Zero-based change block index, or null for unchanged/header lines. */
  block: number | null;
}

export interface DiffBlockInfo {
  index: number;
  startLine: number;
  endLine: number;
}

export interface ParsedDiff {
  /** False when the text is not a well-formed unified/untracked diff. */
  valid: boolean;
  lines: ParsedDiffLine[];
  blocks: DiffBlockInfo[];
}

function isMetadataLine(line: string) {
  return (
    line.startsWith("diff --git ") ||
    line.startsWith("index ") ||
    line.startsWith("new file mode ") ||
    line.startsWith("deleted file mode ") ||
    line.startsWith("old mode ") ||
    line.startsWith("new mode ") ||
    line.startsWith("similarity index ") ||
    line.startsWith("dissimilarity index ") ||
    line.startsWith("rename from ") ||
    line.startsWith("rename to ") ||
    line.startsWith("copy from ") ||
    line.startsWith("copy to ") ||
    line === "GIT binary patch" ||
    /^Binary files .* differ$/.test(line)
  );
}

/**
 * Parses the exact text shown in the review diff view into ordered, contiguous
 * change blocks. Adjacent additions and deletions belong to one block, while
 * context lines or a new hunk start the next block. Header lines such as
 * `--- a/file` are never counted as changes, but `+++ content` inside a hunk is.
 */
export function parseDiff(text: string): ParsedDiff {
  if (typeof text !== "string" || text.length === 0) return { valid: false, lines: [], blocks: [] };
  const rawLines = text.split("\n");
  const lines: ParsedDiffLine[] = [];
  const blocks: DiffBlockInfo[] = [];
  let valid = true;
  let inHunk = false;
  let currentBlock: DiffBlockInfo | null = null;

  let sawSectionHeading = false;
  for (let index = 0; index < rawLines.length; index++) {
    const raw = rawLines[index]!;
    const next = index + 1 < rawLines.length ? rawLines[index + 1] : undefined;
    if (raw === t("已暂存") || raw === t("未暂存")) {
      sawSectionHeading = true;
      inHunk = false;
      currentBlock = null;
      lines.push({ text: raw, kind: "meta", block: null });
      continue;
    }
    if (index === rawLines.length - 1 && raw === "" && rawLines.length > 1) {
      lines.push({ text: raw, kind: "meta", block: null });
      continue;
    }
    if (raw === "") {
      const beforeSectionHeading = next === t("已暂存") || next === t("未暂存");
      if (sawSectionHeading && (!inHunk || beforeSectionHeading)) {
        if (beforeSectionHeading) {
          inHunk = false;
          currentBlock = null;
        }
        lines.push({ text: raw, kind: "meta", block: null });
        continue;
      }
      valid = false;
      lines.push({ text: raw, kind: "meta", block: null });
      continue;
    }
    if (raw.startsWith("@@")) {
      if (!/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/.test(raw)) valid = false;
      inHunk = true;
      currentBlock = null;
      lines.push({ text: raw, kind: "hunk", block: null });
      continue;
    }
    if (!inHunk) {
      const previous = index > 0 ? rawLines[index - 1] : undefined;
      const fileHeader =
        (raw.startsWith("--- ") && !!next?.startsWith("+++ ")) ||
        (raw.startsWith("+++ ") && !!previous?.startsWith("--- "));
      if (fileHeader || isMetadataLine(raw)) {
        lines.push({ text: raw, kind: "meta", block: null });
        continue;
      }
      if (raw.startsWith("+") || raw.startsWith("-")) {
        const kind: DiffLineKind = raw.startsWith("+") ? "added" : "deleted";
        if (!currentBlock) {
          currentBlock = { index: blocks.length, startLine: lines.length, endLine: lines.length };
          blocks.push(currentBlock);
        }
        currentBlock.endLine = lines.length;
        lines.push({ text: raw, kind, block: currentBlock.index });
        continue;
      }
      valid = false;
      lines.push({ text: raw, kind: "meta", block: null });
      continue;
    }
    if (raw.startsWith("diff --git ")) {
      inHunk = false;
      currentBlock = null;
      lines.push({ text: raw, kind: "meta", block: null });
      continue;
    }
    if (raw.startsWith("\\")) {
      lines.push({
        text: raw,
        kind: "marker",
        block: currentBlock ? currentBlock.index : null,
      });
      continue;
    }
    const prefix = raw[0];
    if (prefix === " ") {
      currentBlock = null;
      lines.push({ text: raw, kind: "context", block: null });
      continue;
    }
    if (prefix === "+" || prefix === "-") {
      const kind: DiffLineKind = prefix === "+" ? "added" : "deleted";
      if (!currentBlock) {
        currentBlock = { index: blocks.length, startLine: lines.length, endLine: lines.length };
        blocks.push(currentBlock);
      }
      currentBlock.endLine = lines.length;
      lines.push({ text: raw, kind, block: currentBlock.index });
      continue;
    }
    valid = false;
    lines.push({ text: raw, kind: "meta", block: null });
  }

  if (!valid) {
    return {
      valid: false,
      lines: lines.map((line) => ({ ...line, block: null })),
      blocks: [],
    };
  }
  return { valid: true, lines, blocks };
}

export interface RenderedDiff {
  pre: HTMLElement;
  blocks: HTMLElement[];
  parsed: ParsedDiff;
}

/** Number actual hunk lines, not patch metadata. Paired rows align each change block independently. */
export function renderDiff(text: string, split = false): RenderedDiff {
  const pre = document.createElement("pre");
  pre.className = "review-diff";
  const parsed = parseDiff(text);
  const blocks: HTMLElement[] = [];
  const result = { pre, blocks, parsed };
  if (parsed.lines.length > 8000 || !parsed.valid) {
    pre.textContent = text;
    pre.setAttribute("data-raw", "true");
    return result;
  }
  pre.setAttribute("data-layout", split ? "split" : "inline");
  let left = 1,
    right = 1;
  const cell = (line: ParsedDiffLine, side?: "old" | "new") => {
    const span = document.createElement("span");
    const { kind, text } = line;
    span.className = kind;
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(text);
    if (hunk) {
      left = Number(hunk[1]);
      right = Number(hunk[2]);
    }
    if (kind === "context" || kind === "deleted" || kind === "added") {
      const before = kind === "added" || side === "new" ? "" : String(left++);
      const after = kind === "deleted" || side === "old" ? "" : String(right++);
      span.setAttribute(
        "data-lines",
        side ? before || after : before.padStart(5) + "  " + after.padStart(5),
      );
    }
    span.append(text + "\n");
    return span;
  };
  function pair(parent: HTMLElement, a?: ParsedDiffLine, b?: ParsedDiffLine) {
    const row = document.createElement("span");
    row.className = "diff-pair";
    row.append(
      a ? cell(a, "old") : document.createElement("span"),
      b ? cell(b, "new") : document.createElement("span"),
    );
    parent.append(row);
  }
  const { lines } = parsed;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.block === null) {
      if (split && line.kind === "context") pair(pre, line, line);
      else {
        const entry = cell(line);
        if (
          line.kind === "meta" &&
          parsed.blocks.length &&
          /^(?:diff --git |index |--- |\+\+\+ )/.test(line.text)
        )
          entry.hidden = true;
        pre.append(entry);
      }
      continue;
    }
    const group = document.createElement("span");
    group.className = "diff-block";
    group.setAttribute("data-diff-block", String(line.block));
    blocks.push(group);
    pre.append(group);
    const start = i;
    while (lines[i + 1]?.block === line.block) i++;
    const part = lines.slice(start, i + 1);
    if (!split) {
      for (const entry of part) group.append(cell(entry));
      continue;
    }
    const old: ParsedDiffLine[] = [],
      fresh: ParsedDiffLine[] = [];
    let column = old;
    for (const entry of part) {
      if (entry.kind === "added") column = fresh;
      if (entry.kind === "deleted") column = old;
      column.push(entry);
    }
    for (let j = 0; j < Math.max(old.length, fresh.length); j++) pair(group, old[j], fresh[j]);
  }
  return result;
}

export interface DiffNavigationElements {
  toolbar: HTMLElement;
  previous: HTMLButtonElement;
  next: HTMLButtonElement;
  position: HTMLElement;
}

/** Owns the previous/next buttons and current-block marker for one rendered diff view. */
export class DiffNavigationController {
  private readonly elements: DiffNavigationElements;
  private blocks: HTMLElement[] = [];
  private current = -1;

  constructor(elements: DiffNavigationElements) {
    this.elements = elements;
    elements.previous.addEventListener("click", () => {
      this.previous();
    });
    elements.next.addEventListener("click", () => {
      this.next();
    });
    this.clear();
  }

  get count() {
    return this.blocks.length;
  }

  get index() {
    return this.current;
  }

  reset(blocks: HTMLElement[]) {
    for (const block of this.blocks) this.unmark(block);
    this.blocks = [...blocks];
    this.current = blocks.length ? 0 : -1;
    if (this.current >= 0) this.mark(this.blocks[this.current]!);
    this.update();
  }

  clear() {
    this.reset([]);
  }

  previous() {
    if (this.current <= 0) return false;
    return this.go(this.current - 1);
  }

  next() {
    if (this.current < 0 || this.current >= this.blocks.length - 1) return false;
    return this.go(this.current + 1);
  }

  go(index: number) {
    if (index < 0 || index >= this.blocks.length) return false;
    if (this.current >= 0) this.unmark(this.blocks[this.current]!);
    this.current = index;
    const target = this.blocks[index]!;
    this.mark(target);
    this.update();
    target.scrollIntoView?.({ block: "center", inline: "nearest" });
    return true;
  }

  private update() {
    const total = this.blocks.length;
    const hasBlocks = total > 0;
    // The split-view button remains useful even for a single change.
    this.elements.toolbar.hidden = !hasBlocks;
    this.elements.previous.hidden =
      this.elements.next.hidden =
      this.elements.position.hidden =
        total < 2;
    this.elements.previous.disabled = !hasBlocks || this.current <= 0;
    this.elements.next.disabled = !hasBlocks || this.current >= total - 1;
    this.elements.position.textContent = hasBlocks ? `${this.current + 1} / ${total}` : "0 / 0";
    this.elements.position.setAttribute(
      "aria-label",
      hasBlocks ? t("第 {0} 处改动，共 {1} 处", this.current + 1, total) : t("没有可导航的改动"),
    );
  }

  private mark(block: HTMLElement) {
    block.classList.add("current");
    block.setAttribute("data-diff-current", "true");
    block.setAttribute("aria-current", "true");
  }

  private unmark(block: HTMLElement) {
    block.classList.remove("current");
    block.removeAttribute("data-diff-current");
    block.removeAttribute("aria-current");
  }
}
