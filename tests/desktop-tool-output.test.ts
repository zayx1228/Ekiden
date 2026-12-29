import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { registered, type Unregistered } from "./helpers/agents.js";
import type { DesktopSnapshot, RunActivityEntry, RunDetail } from "../src/desktop/contracts.js";
import { DesktopController } from "../src/desktop/controller.js";
import { createGitProject } from "../src/desktop/project.js";
import {
  TOOL_OUTPUT_COLLAPSE_LABEL,
  TOOL_OUTPUT_EXPAND_LABEL,
  TOOL_OUTPUT_INLINE_MAX_CHARS,
  TOOL_OUTPUT_INLINE_MAX_LINES,
  ToolOutputRegistry,
  delegationSummary,
  isLongToolOutput,
  renderToolCall,
  toolCallsFromActivity,
  toolCommandText,
  toolScopeKey,
} from "../src/desktop/tool-output.js";
import { mountTranscript } from "../src/desktop/transcript.js";
import { setLanguage } from "../src/i18n.js";
import { Store } from "../src/store.js";

class FakeElement {
  readonly tagName: string;
  className = "";
  id = "";
  title = "";
  type = "";
  tabIndex = -1;
  hidden = false;
  textContent: string | null = "";
  innerHTMLTouched = false;
  readonly dataset: Record<string, string | undefined> = {};
  readonly attributes = new Map<string, string>();
  readonly children: FakeElement[] = [];
  parentElement: FakeElement | null = null;
  onclick: (() => void) | null = null;
  onkeydown: ((event: { key: string; preventDefault(): void }) => void) | null = null;

  constructor(tagName: string) {
    this.tagName = tagName.toUpperCase();
  }

  set innerHTML(_value: string) {
    this.innerHTMLTouched = true;
  }

  get innerHTML() {
    return "";
  }

  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }

  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }

  querySelectorAll() {
    return [];
  }
  replaceChildren(...nodes: FakeElement[]) {
    this.children.length = 0;
    this.append(...nodes);
  }
  appendChild(child: FakeElement) {
    this.append(child);
  }
  append(...nodes: (FakeElement | string)[]) {
    for (const child of nodes) {
      if (typeof child === "string") {
        this.textContent += child;
        continue;
      }
      child.parentElement = this;
      this.children.push(child);
    }
  }

  find(className: string): FakeElement | undefined {
    for (const child of this.children) {
      if (child.className.split(/\s+/).includes(className)) return child;
      const nested = child.find(className);
      if (nested) return nested;
    }
    return undefined;
  }

  findAll(className: string): FakeElement[] {
    const found: FakeElement[] = [];
    for (const child of this.children) {
      if (child.className.split(/\s+/).includes(className)) found.push(child);
      found.push(...child.findAll(className));
    }
    return found;
  }
}

function installFakeDocument() {
  const ids = new Map<string, FakeElement>();
  const document = {
    createElement: (tag: string) => new FakeElement(tag),
    createElementNS: (_ns: string, tag: string) => new FakeElement(tag),
    getElementById(id: string) {
      if (!ids.has(id)) ids.set(id, new FakeElement("div"));
      return ids.get(id)!;
    },
    querySelectorAll: () => [],
  };
  vi.stubGlobal("document", document);
  vi.stubGlobal("HTMLElement", FakeElement);
  vi.stubGlobal("Node", FakeElement);
  return document;
}

afterEach(() => {
  vi.unstubAllGlobals();
  setLanguage("zh-CN", "zh-CN");
});

describe("tool output grouping", () => {
  it("keeps interleaved jobs from the same worker separate from the primary tool", () => {
    const records = [
      { event: "delegate", message: "local · job-1 · implement · 修改 A · 保持接口" },
      { event: "delegate-output", message: "local · job-1 ·   first" },
      { event: "progress", message: "协调者检查" },
      { event: "delegate", message: "local · job-2 · inspect · 检查 B" },
      { event: "delegate-progress", message: "local · job-2 · 阅读中" },
      { event: "delegate-output", message: "local · job-1 ·  · second\n" },
      { event: "delegate-result", message: "local · job-2 · failed · 未找到 · B" },
      { event: "delegate-result", message: "local · job-1 · completed" },
    ];
    const context = { turnId: "one", turnStatus: "running", agentLabel: () => "本机助手" };
    const calls = toolCallsFromActivity(records, context);
    expect(calls).toMatchObject([
      {
        name: "本机助手",
        detail: "实施 · 修改 A · 保持接口",
        output: "  first · second\n",
        status: "succeeded",
      },
      { name: "协调者检查", status: "running", output: "" },
      {
        name: "本机助手",
        detail: "检查 · 检查 B",
        output: "阅读中\n",
        status: "failed",
        failureSummary: "未找到 · B",
      },
    ]);
    const resumed = toolCallsFromActivity(
      [
        ...records,
        { event: "delegate", message: "backup · job-2 · review · 审查修改" },
        { event: "delegate-result", message: "backup · job-2 · completed" },
      ],
      context,
    );
    expect(resumed.map((call) => call.id)).toEqual(calls.map((call) => call.id));
    expect(resumed[2]).toMatchObject({
      detail: "审查 · 审查修改",
      updates: ["任务已更新 · 本机助手 · 检查 · 检查 B → 审查 · 审查修改"],
      status: "succeeded",
    });
    expect(resumed[2]?.failureSummary).toBeUndefined();
    expect(toolCallsFromActivity(records, { ...context, turnId: "two" })[0]?.id).not.toBe(
      calls[0]?.id,
    );
  });

  it("translates handoffs without attributing an unknown direction to the coordinator", () => {
    setLanguage("en", "en");
    const summary = (direction: string) =>
      delegationSummary(
        { event: "delegate-message", message: "local · job-4 · " + direction + " · 继续" },
        () => "My helper",
      );
    expect(summary("up")).toBe("My helper · Worker report · 继续");
    expect(summary("down")).toBe("My helper · Coordinator guidance · 继续");
    expect(summary("unknown")).toBe("My helper · Text · unknown · 继续");
  });

  it("shows both sides of the handoff above collapsed output and in live activity", () => {
    const doc = installFakeDocument();
    const activity = [
      { event: "delegate", message: "local · job-1 · implement · 修复测试" },
      { event: "delegate-output", message: "local · job-1 · " + "log\n".repeat(20) },
      { event: "delegate-message", message: "local · job-1 · up · 已定位 <button> · 正在修复" },
      { event: "delegate-message", message: "local · job-1 · down · 请补充测试" },
    ];
    const turn = {
      id: "turn",
      mode: "agent",
      status: "running",
      primary: "lead",
      request: "修复",
      workers: [],
      activity,
      accountLabels: { local: "小马" },
    };
    const transcript = mountTranscript({ copy: vi.fn() }, () => {});
    transcript.render(
      {
        ...turn,
        conversationId: "chat",
        conversation: [turn],
        attempts: [],
      } as unknown as RunDetail,
      { agents: [] } as unknown as DesktopSnapshot,
    );
    const pane = doc.getElementById("transcript");
    expect(pane.find("tool-name")?.textContent).toBe("小马");
    expect(pane.find("tool-detail")?.textContent).toBe("实施 · 修复测试");
    expect(pane.find("tool-output-toggle")?.getAttribute("aria-expanded")).toBe("false");
    const updates = pane.find("tool-updates")!;
    expect(updates.hidden).toBe(false);
    expect(updates.innerHTMLTouched).toBe(false);
    expect(updates.textContent).toBe(
      "执行者汇报 · 已定位 <button> · 正在修复\n协调者指示 · 请补充测试",
    );
    expect(doc.getElementById("agent-progress").textContent).toBe("小马 · 协调者指示 · 请补充测试");
    expect(doc.getElementById("activity").textContent).not.toMatch(
      /job-1|implement|delegate-message/,
    );
  });

  it("groups real persisted test, delegate and progress events with status and errors", () => {
    expect(toolCommandText('["pnpm","run","check"]')).toBe("pnpm run check");
    expect(toolCommandText("plain command")).toBe("plain command");

    const records: RunActivityEntry[] = [
      { event: "route", message: "codex · selected", at: "t0" },
      { event: "test", message: '["pnpm","check"]', at: "t1" },
      { event: "test-output", message: "first line\n  indented 中文\n", at: "t2" },
      { event: "test-output", message: "Error: boom\n", at: "t3" },
      { event: "repair", message: "Verification failed. Retrying.", at: "t4" },
      { event: "test", message: '["pnpm","build"]', at: "t5" },
      { event: "subtask", message: "Subtask s1 verified", at: "t6" },
      { event: "delegate", message: "opencode · implement · update value", at: "t7" },
      { event: "delegate-output", message: "worker partial\n", at: "t8" },
      { event: "delegate-result", message: "opencode · quota exhausted", at: "t9" },
      { event: "progress", message: "Codex tool fileChange", at: "t10" },
      { event: "result", message: "failed: permission denied", at: "t11" },
    ];
    const calls = toolCallsFromActivity(records, { turnId: "turn-1", turnStatus: "failed" });
    expect(calls.map((call) => call.name)).toEqual([
      "测试命令",
      "测试命令",
      "委派 opencode",
      "Codex tool fileChange",
    ]);
    expect(calls.map((call) => call.status)).toEqual(["failed", "succeeded", "failed", "failed"]);
    expect(calls[0]?.detail).toBe("pnpm check");
    expect(calls[0]?.output).toBe("first line\n  indented 中文\nError: boom\n");
    expect(calls[0]?.failureSummary).toBeUndefined();
    expect(calls[1]?.detail).toBe("pnpm build");
    expect(calls[1]?.hasOutput).toBe(false);
    expect(calls[2]?.detail).toBe("implement · update value");
    expect(calls[2]?.output).toBe("worker partial\n");
    expect(calls[2]?.failureSummary).toBe("quota exhausted");
    expect(calls[3]?.failureSummary).toBe("permission denied");

    const running = toolCallsFromActivity(
      [{ event: "test", message: '["pnpm","test"]', at: "t1" }],
      { turnId: "turn-2", turnStatus: "running" },
    );
    expect(running[0]?.status).toBe("running");
    expect(running[0]?.hasOutput).toBe(false);

    const succeeded = toolCallsFromActivity(
      [
        { event: "test", message: '["pnpm","test"]', at: "t1" },
        { event: "test-output", message: "ok\n", at: "t2" },
        { event: "result", message: "succeeded: done", at: "t3" },
      ],
      { turnId: "turn-3", turnStatus: "succeeded" },
    );
    expect(succeeded[0]?.status).toBe("succeeded");
    expect(succeeded[0]?.output).toBe("ok\n");

    const ordinaryRepair = toolCallsFromActivity(
      [
        { event: "test", message: '["pnpm","check"]', at: "t1" },
        {
          event: "test-output",
          message: "AssertionError: expected 1 to be 2\n".repeat(12),
          at: "t2",
        },
        { event: "stage", message: "repair", at: "t3" },
      ],
      { turnId: "turn-repair", turnStatus: "running" },
    );
    expect(ordinaryRepair[0]?.status).toBe("failed");
    expect(ordinaryRepair[0]?.long).toBe(true);
    expect(ordinaryRepair[0]?.failureSummary).toContain("AssertionError");
  });

  it("keeps the long/short boundary explicit and hides controls for empty bodies", () => {
    const shortByChars = "a".repeat(TOOL_OUTPUT_INLINE_MAX_CHARS);
    expect(isLongToolOutput(shortByChars)).toBe(false);
    expect(isLongToolOutput(shortByChars + "a")).toBe(true);
    const shortByLines = Array.from(
      { length: TOOL_OUTPUT_INLINE_MAX_LINES },
      (_, index) => "line " + index,
    ).join("\n");
    expect(isLongToolOutput(shortByLines)).toBe(false);
    expect(isLongToolOutput(shortByLines + "\nline extra")).toBe(true);

    const calls = toolCallsFromActivity(
      [
        { event: "test", message: '["a"]', at: "t1" },
        { event: "test-output", message: "short\n  body", at: "t2" },
        { event: "test", message: '["b"]', at: "t3" },
        { event: "test-output", message: "x".repeat(TOOL_OUTPUT_INLINE_MAX_CHARS + 1), at: "t4" },
        { event: "test", message: '["c"]', at: "t5" },
        { event: "test-output", message: "  \n\t ", at: "t6" },
        { event: "test", message: '["d"]', at: "t7" },
      ],
      { turnId: "turn-boundary", turnStatus: "succeeded" },
    );
    expect(calls).toHaveLength(4);
    expect(calls[0]).toMatchObject({ hasOutput: true, long: false });
    expect(calls[1]).toMatchObject({ hasOutput: true, long: true });
    expect(calls[2]).toMatchObject({ hasOutput: false, long: false });
    expect(calls[3]).toMatchObject({ hasOutput: false, long: false });
  });
});

describe("tool output rendering", () => {
  it("renders safe text and independent expandable controls with keyboard-usable buttons", () => {
    installFakeDocument();
    const state = new ToolOutputRegistry();
    const special = [
      "第一行 <img src=x onerror=alert(1)>",
      "  \t保留缩进 & <script>alert('x')</script>",
      "",
      "  中文特殊字符 \\n \"quotes\" 'single'",
      "last line ".repeat(30),
    ].join("\n");
    const records: RunActivityEntry[] = [
      { event: "worktree-setup", message: '["npm","ci"]', at: "t0" },
      { event: "stage", message: "test", at: "t1" },
      { event: "test", message: '["first"]', at: "t2" },
      { event: "test-output", message: special, at: "t3" },
      { event: "repair", message: "Verification failed", at: "t4" },
      { event: "test", message: '["second"]', at: "t5" },
      { event: "test-output", message: "second long output ".repeat(20), at: "t6" },
      { event: "result", message: "failed: tests failed", at: "t7" },
      { event: "test", message: '["short"]', at: "t8" },
      { event: "test-output", message: "short body", at: "t9" },
      { event: "test", message: '["no-body"]', at: "t10" },
      { event: "stage", message: "review", at: "t11" },
    ];
    const calls = toolCallsFromActivity(records, { turnId: "turn-ui", turnStatus: "failed" });
    expect(calls[0]).toMatchObject({ name: "准备工作树", status: "succeeded", hasOutput: false });
    const scope = toolScopeKey("D:/project", "chat-1");
    const first = renderToolCall(calls[1]!, { scope, state }) as unknown as FakeElement;
    const second = renderToolCall(calls[2]!, { scope, state }) as unknown as FakeElement;

    expect(first.tagName).toBe("SECTION");
    expect(first.findAll("tool-call").length).toBe(0);
    expect(first.find("tool-name")?.textContent).toBe("测试命令");
    expect(first.find("tool-name")?.className).toBe("tool-name");
    expect(first.find("tool-detail")?.textContent).toBe("first");
    expect(first.find("tool-status")?.textContent).toBe("失败");
    expect(first.find("tool-status")?.dataset.status).toBe("failed");
    expect(first.find("tool-error")?.textContent).toContain("错误：");
    expect(first.find("tool-error")?.textContent).toContain("last line");

    const pre = first.find("tool-output")!;
    expect(pre.tagName).toBe("PRE");
    expect(pre.tabIndex).toBe(0);
    expect(pre.textContent).toBe(special);
    expect(pre.innerHTMLTouched).toBe(false);
    expect(pre.hidden).toBe(true);

    const toggle = first.find("tool-output-toggle")!;
    expect(toggle.tagName).toBe("BUTTON");
    expect(toggle.type).toBe("button");
    expect(toggle.textContent).toBe(TOOL_OUTPUT_EXPAND_LABEL);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.getAttribute("aria-controls")).toBe(pre.id);
    expect(toggle.dataset.state).toBe("collapsed");

    const secondToggle = second.find("tool-output-toggle")!;
    expect(second.find("tool-output")?.hidden).toBe(true);
    expect(secondToggle.textContent).toBe(TOOL_OUTPUT_EXPAND_LABEL);

    toggle.onclick?.();
    expect(first.find("tool-output")?.hidden).toBe(false);
    expect(toggle.textContent).toBe(TOOL_OUTPUT_COLLAPSE_LABEL);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(state.isExpanded(scope, calls[1]!.id)).toBe(true);
    expect(second.find("tool-output")?.hidden).toBe(true);
    expect(secondToggle.textContent).toBe(TOOL_OUTPUT_EXPAND_LABEL);

    const rerendered = renderToolCall(calls[1]!, { scope, state }) as unknown as FakeElement;
    expect(rerendered.find("tool-output")?.hidden).toBe(false);
    expect(rerendered.find("tool-output-toggle")?.textContent).toBe(TOOL_OUTPUT_COLLAPSE_LABEL);
    expect(rerendered.find("tool-output-toggle")?.getAttribute("aria-expanded")).toBe("true");

    const prevented: string[] = [];
    secondToggle.onkeydown?.({
      key: "Enter",
      preventDefault: () => prevented.push("enter"),
    });
    expect(prevented).toEqual(["enter"]);
    expect(second.find("tool-output")?.hidden).toBe(false);
    expect(secondToggle.textContent).toBe(TOOL_OUTPUT_COLLAPSE_LABEL);
    expect(secondToggle.getAttribute("aria-expanded")).toBe("true");
    expect(first.find("tool-output")?.hidden).toBe(false);
    secondToggle.onkeydown?.({
      key: " ",
      preventDefault: () => prevented.push("space"),
    });
    expect(prevented).toEqual(["enter", "space"]);
    expect(second.find("tool-output")?.hidden).toBe(true);
    expect(secondToggle.textContent).toBe(TOOL_OUTPUT_EXPAND_LABEL);
    secondToggle.onkeydown?.({ key: "Tab", preventDefault: () => prevented.push("tab") });
    expect(prevented).toEqual(["enter", "space"]);
    expect(second.find("tool-output")?.hidden).toBe(true);

    const short = renderToolCall(calls[3]!, { scope, state }) as unknown as FakeElement;
    expect(short.find("tool-output-toggle")).toBeUndefined();
    expect(short.find("tool-output")?.hidden).toBe(false);
    expect(short.find("tool-output")?.textContent).toBe("short body");

    const empty = renderToolCall(calls[4]!, { scope, state }) as unknown as FakeElement;
    expect(empty.find("tool-output-toggle")).toBeUndefined();
    expect(empty.find("tool-output")).toBeUndefined();
    expect(empty.find("tool-status")?.textContent).toBe("成功");
  });

  it("keeps choices through incremental updates and isolates project and session scopes", () => {
    installFakeDocument();
    const state = new ToolOutputRegistry();
    const initial: RunActivityEntry[] = [
      { event: "delegate", message: "opencode · implement · task", at: "t1" },
      {
        event: "delegate-output",
        message: "x".repeat(TOOL_OUTPUT_INLINE_MAX_CHARS + 20),
        at: "t2",
      },
    ];
    const first = toolCallsFromActivity(initial, { turnId: "turn-a", turnStatus: "running" });
    const id = first[0]!.id;
    expect(first[0]?.status).toBe("running");
    const scopeA = toolScopeKey("D:/project-a", "chat-a");
    const element = renderToolCall(first[0]!, { scope: scopeA, state }) as unknown as FakeElement;
    element.find("tool-output-toggle")!.onclick?.();
    expect(state.isExpanded(scopeA, id)).toBe(true);

    const incremented: RunActivityEntry[] = [
      ...initial,
      { event: "delegate-output", message: "\nmore output", at: "t3" },
    ];
    const later = toolCallsFromActivity(incremented, {
      turnId: "turn-a",
      turnStatus: "running",
    });
    expect(later[0]?.id).toBe(id);
    expect(later[0]?.output).toContain("more output");
    const rerendered = renderToolCall(later[0]!, {
      scope: scopeA,
      state,
    }) as unknown as FakeElement;
    expect(rerendered.find("tool-output")?.hidden).toBe(false);
    expect(rerendered.find("tool-output-toggle")?.textContent).toBe(TOOL_OUTPUT_COLLAPSE_LABEL);

    const otherSession = toolScopeKey("D:/project-a", "chat-b");
    const otherProject = toolScopeKey("D:/project-b", "chat-a");
    expect(state.isExpanded(otherSession, id)).toBe(false);
    expect(state.isExpanded(otherProject, id)).toBe(false);
    const isolated = renderToolCall(later[0]!, {
      scope: otherSession,
      state,
    }) as unknown as FakeElement;
    expect(isolated.find("tool-output")?.hidden).toBe(true);
    expect(isolated.find("tool-output-toggle")?.textContent).toBe(TOOL_OUTPUT_EXPAND_LABEL);
    expect(isolated.find("tool-output")?.id).not.toBe(rerendered.find("tool-output")?.id);

    state.clearScope(scopeA);
    expect(state.isExpanded(scopeA, id)).toBe(false);
  });

  it("wraps long tool output without hiding the toggle", () => {
    const css = readFileSync(new URL("../desktop/styles.css", import.meta.url), "utf8");

    expect(css).toMatch(/\.tool-calls\s*\{[^}]*min-width:\s*0/);
    expect(css).toMatch(/\.tool-call-header\s*\{[^}]*flex-wrap:\s*wrap/);
    expect(css).toMatch(/\.tool-output\s*\{[^}]*white-space:\s*pre-wrap/);
    expect(css).toMatch(/\.tool-output\s*\{[^}]*overflow-wrap:\s*anywhere/);
    expect(css).toMatch(/\.tool-output\s*\{[^}]*max-width:\s*100%/);
    expect(css).toMatch(/\.tool-output-toggle\s*\{[^}]*white-space:\s*nowrap/);
    expect(css).toContain("@container (max-width:510px)");
  });
});

describe("desktop controller tool activity", () => {
  it("keeps per-turn activity from fake adapter events without starting real models", async () => {
    const base = realpathSync(tmpdir());
    const fixture = mkdtempSync(join(base, "ekiden-tool-output-"));
    const state = join(fixture, "state");
    const store = new Store(state);
    const signals: string[] = [];
    const worker: Unregistered = {
      probe: async () => {
        throw new Error("Unexpected probe");
      },
      run: async ({ prompt }, emit) => {
        signals.push(prompt);
        emit({ type: "session", id: "fixture-session" });
        emit({
          type: "progress",
          text: prompt === "first" ? "Codex tool commandExecution" : "OpenCode tool bash",
        });
        return "reply " + prompt;
      },
    };
    const controller = new DesktopController(
      store,
      registered({ codex: worker, opencode: worker, zcode: worker }),
    );
    try {
      const cwd = await createGitProject(fixture, "project", AbortSignal.timeout(15_000));
      await controller.select(cwd);
      const first = await controller.start({
        task: "first",
        primary: "codex",
        collaboration: "solo",
      });
      await vi.waitFor(() => expect(controller.detail(first).status).toBe("succeeded"));
      const second = await controller.start({
        task: "second",
        primary: "codex",
        collaboration: "solo",
        followUp: first,
      });
      await vi.waitFor(() => expect(controller.detail(second).status).toBe("succeeded"));
      expect(signals).toEqual(["first", "second"]);

      const detail = controller.detail(second);
      expect(detail.conversation).toHaveLength(2);
      expect(JSON.stringify(detail)).not.toContain("fixture-session");
      const firstTurn = detail.conversation[0]!;
      const secondTurn = detail.conversation[1]!;
      expect(firstTurn.activity?.some((item) => item.event === "progress")).toBe(true);
      expect(secondTurn.activity?.some((item) => item.event === "progress")).toBe(true);
      expect(firstTurn.activity?.[0]?.at).toBeTruthy();
      expect(JSON.stringify(firstTurn.activity)).not.toContain("OpenCode tool bash");
      const firstCalls = toolCallsFromActivity(firstTurn.activity ?? [], {
        turnId: firstTurn.id,
        turnStatus: firstTurn.status,
      });
      const secondCalls = toolCallsFromActivity(secondTurn.activity ?? [], {
        turnId: secondTurn.id,
        turnStatus: secondTurn.status,
      });
      expect(firstCalls.map((call) => call.name)).toEqual(["Codex tool commandExecution"]);
      expect(secondCalls.map((call) => call.name)).toEqual(["OpenCode tool bash"]);
      expect(firstCalls[0]?.status).toBe("succeeded");
      expect(secondCalls[0]?.status).toBe("succeeded");
      expect(firstCalls[0]?.id).not.toBe(secondCalls[0]?.id);

      const extra: RunActivityEntry = { event: "test", message: '["pnpm","check"]', at: "manual" };
      store.log(second, extra);
      expect(controller.detail(second).activity.at(-1)).toEqual(extra);

      for (let index = 0; index < 130; index++)
        store.log(second, { event: "test-output", message: "line-" + index + "\n" });
      const longDetail = controller.detail(second);
      expect(longDetail.activity.length).toBeGreaterThan(100);
      const longCalls = toolCallsFromActivity(longDetail.conversation[1]!.activity ?? [], {
        turnId: longDetail.conversation[1]!.id,
        turnStatus: longDetail.conversation[1]!.status,
      });
      const started = longCalls.find((call) => call.name === "测试命令");
      expect(started).toBeDefined();
      expect(started?.detail).toBe("pnpm check");
      expect(started?.status).toBe("succeeded");
      expect(started?.output).toContain("line-0\n");
      expect(started?.output).toContain("line-129\n");

      const registry = new ToolOutputRegistry();
      const scope = toolScopeKey(cwd, second);
      registry.setExpanded(scope, started!.id, true);
      for (let index = 130; index < 146; index++)
        store.log(second, { event: "test-output", message: "line-" + index + "\n" });
      const nextDetail = controller.detail(second);
      const incremented = toolCallsFromActivity(nextDetail.conversation[1]!.activity ?? [], {
        turnId: nextDetail.conversation[1]!.id,
        turnStatus: nextDetail.conversation[1]!.status,
      }).find((call) => call.name === "测试命令");
      expect(incremented?.id).toBe(started!.id);
      expect(incremented?.output).toContain("line-0\n");
      expect(incremented?.output).toContain("line-145\n");
      expect(registry.isExpanded(scope, incremented!.id)).toBe(true);

      const doc = installFakeDocument();
      const pane = doc.getElementById("transcript");
      const copy = vi.fn(async (_text: string) => {});
      const transcript = mountTranscript({ copy }, (error) => {
        throw error;
      });
      const desktop = controller.view();
      transcript.render(longDetail, desktop);
      expect(pane.findAll("turn")).toHaveLength(2);
      expect(pane.findAll("tool-call").map((card) => card.dataset.toolId)).toContain(started!.id);
      expect(pane.find("tool-output")?.hidden).toBe(true);
      pane.find("tool-output-toggle")!.onclick!();
      const firstSection = pane.children[0];
      transcript.render(longDetail, desktop);
      expect(pane.children[0]).toBe(firstSection);
      transcript.render(nextDetail, desktop);
      expect(pane.find("tool-output")?.hidden).toBe(false);
      expect(pane.find("tool-output")?.textContent).toContain("line-145");
      pane.find("copy-reply")!.onclick!();
      expect(copy).toHaveBeenCalledWith("reply first");
      transcript.clear();
      expect(pane.children).toHaveLength(0);
      transcript.render(nextDetail, { ...desktop, workspace: { cwd: base, root: base } });
      expect(pane.find("tool-output")?.hidden).toBe(true);
      transcript.clear();
      transcript.render(nextDetail, desktop);
      expect(pane.find("tool-output")?.hidden).toBe(false);
    } finally {
      await controller.close();
      if (dirname(fixture) === base && basename(fixture).startsWith("ekiden-tool-output-"))
        rmSync(fixture, { recursive: true, force: true });
    }
  }, 30000);
});
