/// <reference lib="dom" />

import { t } from "../i18n.js";
import type { RunActivityEntry } from "./contracts.js";

export const TOOL_OUTPUT_EXPAND_LABEL = "展开输出";
export const TOOL_OUTPUT_COLLAPSE_LABEL = "收起输出";
export const TOOL_OUTPUT_INLINE_MAX_CHARS = 240;
export const TOOL_OUTPUT_INLINE_MAX_LINES = 4;

export type ToolCallStatus = "running" | "succeeded" | "failed";

export const TOOL_STATUS_LABELS: Record<ToolCallStatus, string> = {
  get running() {
    return t("执行中");
  },
  get succeeded() {
    return t("成功");
  },
  get failed() {
    return t("失败");
  },
};

export interface ToolCallView {
  id: string;
  name: string;
  detail?: string | undefined;
  status: ToolCallStatus;
  /** Exact stored output text, including indentation, blank lines and Unicode. */
  output: string;
  /** False when there is no readable body, so no empty control is shown. */
  hasOutput: boolean;
  /** Long output starts collapsed; short output stays directly readable. */
  long: boolean;
  failureSummary?: string | undefined;
  /** Keep handoffs readable even when the worker's output is collapsed. */
  updates?: string[];
}

export interface ToolActivityContext {
  turnId: string;
  agentLabel?: (id: string) => string;
  /** Current turn status: only "running" keeps an unfinished call active. */
  turnStatus?: string | undefined;
}

export interface ToolOutputState {
  isExpanded(scope: string, id: string): boolean;
  setExpanded(scope: string, id: string, expanded: boolean): void;
}

/** Per-scope expansion choices survive rerenders but never cross sessions or projects. */
export class ToolOutputRegistry implements ToolOutputState {
  private readonly scopes = new Map<string, Map<string, boolean>>();

  isExpanded(scope: string, id: string) {
    return this.scopes.get(scope)?.get(id) === true;
  }

  setExpanded(scope: string, id: string, expanded: boolean) {
    const entries = this.scopes.get(scope) ?? new Map<string, boolean>();
    entries.set(id, expanded);
    this.scopes.set(scope, entries);
  }

  clearScope(scope: string) {
    this.scopes.delete(scope);
  }

  clear() {
    this.scopes.clear();
  }
}

export function toolScopeKey(projectRoot: string | null | undefined, conversationId: string) {
  return (projectRoot ?? "") + "\u0000" + conversationId;
}

export function isLongToolOutput(text: string) {
  return (
    text.length > TOOL_OUTPUT_INLINE_MAX_CHARS ||
    text.split(/\r\n|\r|\n/).length > TOOL_OUTPUT_INLINE_MAX_LINES
  );
}

function toolOutputId(scope: string, id: string) {
  return "tool-output-" + hashText(scope + "\u0000" + id);
}

function excerpt(text: string, limit = 220) {
  const single = text.trim();
  return single.length > limit ? single.slice(0, limit) + "…" : single;
}

function hashText(text: string) {
  let hash = 2166136261;
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

/** Renders a persisted command array as the command a user recognizes. */
export function toolCommandText(message: string) {
  const trimmed = message.trim();
  if (!trimmed) return "";
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed) && parsed.every((part) => typeof part === "string"))
      return parsed.join(" ");
  } catch {
    /* Not a JSON command line; keep the original text. */
  }
  return trimmed;
}

function delegateName(message: string) {
  const agent = message.split(" · ")[0]?.trim();
  return agent ? t("委派 ") + agent : t("委派执行");
}

function delegateDetail(message: string) {
  const parts = message.split(" · ");
  parts.shift();
  return parts.join(" · ").trim();
}

function delegateFailedReason(message: string) {
  const trimmed = message.trim();
  const separator = trimmed.indexOf(" · ");
  return separator >= 0 ? trimmed.slice(separator + 3).trim() : trimmed;
}

/** Split only the envelope. A streamed chunk may contain separators, blank
 * lines or significant leading whitespace. Older records have no job key. */
function delegatedJob(record: RunActivityEntry, label?: ToolActivityContext["agentLabel"]) {
  if (!record.event.startsWith("delegate")) return;
  const prefix = /^([^\s·]+) · (job-\d+) · /u.exec(record.message);
  if (!prefix) return;
  const agent = label?.(prefix[1]!) ?? prefix[1]!;
  const id = prefix[2]!;
  const body = record.message.slice(prefix[0].length);
  const part = body.indexOf(" · ");
  const tag = part < 0 ? body : body.slice(0, part);
  const text = part < 0 ? "" : body.slice(part + 3);
  switch (record.event) {
    case "delegate": {
      const role = { implement: t("实施"), review: t("审查"), inspect: t("检查"), plan: t("规划") };
      return {
        id,
        agent,
        title: Object.hasOwn(role, tag) ? role[tag as keyof typeof role] : t("委派执行"),
        text,
      };
    }
    case "delegate-message":
      if (tag !== "up" && tag !== "down") return { id, agent, title: t("消息"), text: body };
      return { id, agent, title: tag === "up" ? t("执行者汇报") : t("协调者指示"), text };
    case "delegate-result":
      return {
        id,
        agent,
        title: tag === "completed" ? t("已完成") : t("失败"),
        text,
        succeeded: tag === "completed",
      };
    case "delegate-output":
    case "delegate-progress":
      return { id, agent, text: body };
  }
}

export function delegationSummary(record: RunActivityEntry, label: (id: string) => string) {
  const job = delegatedJob(record, label);
  if (job) return [job.agent, job.title, job.text].filter(Boolean).join(" · ");
}

function resultSummary(message: string) {
  return (
    excerpt(
      message.replace(/^(?:failed|blocked|cancelled|unverified|succeeded)\s*[:：]\s*/i, ""),
    ) || excerpt(message)
  );
}

function lastOutputLine(output: string) {
  const lines = output
    .split(/\r\n|\r|\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
  return excerpt(lines.at(-1) ?? "");
}

interface WorkingCall {
  id: string;
  kind: "test" | "delegate" | "worktree" | "progress";
  name: string;
  detail?: string | undefined;
  status: ToolCallStatus;
  output: string;
  errorSummary?: string | undefined;
  updates?: string[];
}

function finalize(call: WorkingCall): ToolCallView {
  const output = call.output;
  const hasOutput = output.trim().length > 0;
  const long = hasOutput && isLongToolOutput(output);
  let failureSummary = call.errorSummary?.trim() || undefined;
  if (call.status === "failed" && !failureSummary && long)
    failureSummary = lastOutputLine(output) || undefined;
  return {
    id: call.id,
    name: call.name,
    ...(call.detail ? { detail: call.detail } : {}),
    status: call.status,
    output,
    hasOutput,
    long,
    ...(failureSummary ? { failureSummary } : {}),
    ...(call.updates ? { updates: call.updates } : {}),
  };
}

/**
 * Groups existing persisted activity events into tool calls. A call keeps its
 * stable id while later events append, so rerenders retain the user's choice.
 */
export function toolCallsFromActivity(
  records: readonly RunActivityEntry[],
  context: ToolActivityContext,
): ToolCallView[] {
  const calls: WorkingCall[] = [];
  const jobs = new Map<string, WorkingCall>();
  const occurrences = new Map<string, number>();
  let open: WorkingCall | undefined;

  const idFor = (record: RunActivityEntry) => {
    const base = [context.turnId, record.at ?? "", record.event, record.message].join("\u0000");
    const count = occurrences.get(base) ?? 0;
    occurrences.set(base, count + 1);
    return "tool-" + hashText(base) + "-" + count;
  };
  const start = (
    record: RunActivityEntry,
    kind: WorkingCall["kind"],
    name: string,
    detail?: string,
    output = "",
  ) => {
    if (open) open.status = "succeeded";
    const call: WorkingCall = {
      id: idFor(record),
      kind,
      name,
      ...(detail ? { detail } : {}),
      status: "running",
      output,
    };
    calls.push(call);
    open = call;
    return call;
  };
  const close = (status: ToolCallStatus, errorSummary?: string) => {
    if (!open) return;
    open.status = status;
    if (errorSummary && !open.errorSummary) open.errorSummary = errorSummary;
    open = undefined;
  };

  for (const record of records) {
    const message = record.message ?? "";
    // Workers can overlap each other and the primary agent's open tool. A
    // resumed job retains its card and expansion state, even across accounts.
    const job = delegatedJob(record, context.agentLabel);
    if (job) {
      let call = jobs.get(job.id);
      if (!call) {
        call = {
          id: "tool-job-" + hashText(context.turnId + "\u0000" + job.id),
          kind: "delegate",
          name: job.agent,
          status: "running",
          output: "",
        };
        calls.push(call);
        jobs.set(job.id, call);
      }
      if (record.event === "delegate") {
        const detail = [job.title, job.text].filter(Boolean).join(" · ");
        if (call.detail)
          (call.updates ??= []).push(
            [t("任务已更新"), call.name, call.detail].join(" · ") + " → " + detail,
          );
        call.name = job.agent;
        call.detail = detail;
        call.status = "running";
        call.errorSummary = undefined;
      } else if (record.event === "delegate-result") {
        call.status = job.succeeded ? "succeeded" : "failed";
        call.errorSummary = job.succeeded ? undefined : job.text;
      } else if (record.event === "delegate-message") {
        (call.updates ??= []).push(job.title + " · " + job.text);
      } else if (record.event === "delegate-progress") {
        if (call.output && !call.output.endsWith("\n")) call.output += "\n";
        call.output += job.text.trimEnd() + "\n";
      } else call.output += job.text;
      continue;
    }
    switch (record.event) {
      case "test": {
        start(record, "test", t("测试命令"), toolCommandText(message) || undefined);
        break;
      }
      case "test-output": {
        if (open?.kind === "test") open.output += message;
        else start(record, "test", t("测试输出"), undefined, message);
        break;
      }
      case "worktree-setup": {
        start(record, "worktree", t("准备工作树"), toolCommandText(message) || undefined);
        break;
      }
      case "delegate": {
        start(record, "delegate", delegateName(message), delegateDetail(message) || undefined);
        break;
      }
      case "delegate-output":
      case "delegate-progress": {
        if (open?.kind === "delegate") open.output += message;
        else start(record, "delegate", t("委派输出"), undefined, message);
        break;
      }
      case "delegate-result": {
        const succeeded = /^[^\s·]+ completed$/.test(message.trim());
        if (open?.kind === "delegate") {
          close(
            succeeded ? "succeeded" : "failed",
            succeeded ? undefined : delegateFailedReason(message),
          );
        } else {
          const call = start(record, "delegate", t("委派结果"));
          call.status = succeeded ? "succeeded" : "failed";
          if (!succeeded) call.errorSummary = delegateFailedReason(message);
          open = undefined;
        }
        break;
      }
      case "progress": {
        start(record, "progress", message.trim() || t("工具执行"));
        break;
      }
      case "stage": {
        if (!open) break;
        // A failed verification enters the ordinary repair phase without a
        // separate repair log; the next stage event is the only transition.
        if (open.kind === "test" && message.trim() === "repair") close("failed");
        else close("succeeded");
        break;
      }
      case "subtask": {
        if (open?.kind !== "test") break;
        if (/failed verification|blocked/i.test(message)) close("failed");
        else if (/verified\b/i.test(message)) close("succeeded");
        break;
      }
      case "repair": {
        if (open?.kind === "test") close("failed");
        break;
      }
      case "fallback": {
        if (open) close("failed", message.trim() || undefined);
        break;
      }
      case "result": {
        const succeeded = /^succeeded\b/i.test(message.trim());
        if (open)
          close(succeeded ? "succeeded" : "failed", succeeded ? undefined : resultSummary(message));
        break;
      }
      default:
        break;
    }
  }

  for (const call of calls) {
    if (call.status !== "running") continue;
    const failed = ["failed", "blocked", "cancelled"].includes(context.turnStatus ?? "");
    call.status = context.turnStatus === "running" ? "running" : failed ? "failed" : "succeeded";
  }
  return calls.map(finalize);
}

function create<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string) {
  const item = document.createElement(tag);
  if (className) item.className = className;
  return item;
}

export interface RenderToolCallOptions {
  scope: string;
  state: ToolOutputState;
}

/** Builds one safe tool card using textContent only; output is never parsed as HTML. */
export function renderToolCall(call: ToolCallView, options: RenderToolCallOptions): HTMLElement {
  const section = create("section", "tool-call");
  section.dataset.toolId = call.id;
  section.dataset.status = call.status;
  section.setAttribute(
    "aria-label",
    t("工具 ") + call.name + " · " + TOOL_STATUS_LABELS[call.status],
  );

  const header = create("div", "tool-call-header");
  const name = create("strong", "tool-name");
  name.textContent = call.name;
  header.append(name);
  if (call.detail) {
    const detail = create("code", "tool-detail");
    detail.textContent = call.detail;
    detail.title = call.detail;
    header.append(detail);
  }
  const status = create("span", "tool-status");
  status.textContent = TOOL_STATUS_LABELS[call.status];
  status.dataset.status = call.status;
  header.append(status);

  let pre: HTMLPreElement | undefined;
  if (call.hasOutput) {
    const outputId = toolOutputId(options.scope, call.id);
    pre = create("pre", "tool-output");
    pre.id = outputId;
    pre.tabIndex = 0;
    pre.textContent = call.output;
    if (call.long) {
      let expanded = options.state.isExpanded(options.scope, call.id);
      const toggle = create("button", "button mini tool-output-toggle");
      toggle.type = "button";
      const apply = (next: boolean, persist: boolean) => {
        expanded = next;
        if (persist) options.state.setExpanded(options.scope, call.id, next);
        pre!.hidden = !next;
        toggle.textContent = next ? t(TOOL_OUTPUT_COLLAPSE_LABEL) : t(TOOL_OUTPUT_EXPAND_LABEL);
        toggle.title = next ? t(TOOL_OUTPUT_COLLAPSE_LABEL) : t(TOOL_OUTPUT_EXPAND_LABEL);
        toggle.setAttribute("aria-expanded", String(next));
        toggle.setAttribute("aria-controls", outputId);
        toggle.dataset.state = next ? "expanded" : "collapsed";
      };
      apply(expanded, false);
      toggle.onclick = () => apply(!expanded, true);
      toggle.onkeydown = (event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        apply(!expanded, true);
      };
      header.append(toggle);
    }
  }
  section.append(header);
  if (call.updates) {
    const updates = create("div", "tool-output tool-updates");
    updates.textContent = call.updates.join("\n");
    section.append(updates);
  }
  if (pre) section.append(pre);
  if (call.status === "failed" && call.failureSummary) {
    const error = create("p", "tool-error");
    error.textContent = t("错误：") + call.failureSummary;
    section.append(error);
  }
  return section;
}
