/// <reference lib="dom" />

import { t, locale } from "../i18n.js";
import type { ChatHead } from "../run-history.js";
import type { ConversationTurn, DesktopApi, DesktopSnapshot, RunDetail } from "./contracts.js";
import { mountPendingTask, taskOutcome, type OutcomeActions } from "./task-outcome.js";
import { actionButton, element, icon, node } from "./elements.js";
import type { MenuAction } from "./sheet.js";
import { hasFencedCode, markdownBody } from "./markup.js";
import { chatTitle, statusLabels as states } from "./ui-text.js";
import { checkSummary } from "./protection-view.js";
import {
  appendChatPlan,
  appendReportedChecks,
  chatProgress,
  currentChatPlan,
  separateChatProgress,
} from "./chat-plan.js";
import { disposeCodeCopiesWhere } from "./code-copy.js";
import {
  ToolOutputRegistry,
  delegationSummary,
  renderToolCall,
  toolCallsFromActivity,
  toolScopeKey,
} from "./tool-output.js";

type AgentLabel = (id: string) => string;

function usageLabel(tokens: number | undefined, running: boolean) {
  if (tokens === undefined) return running ? t("等待用量回报") : t("用量未回报");
  return t("已回报 ") + tokens.toLocaleString(locale) + " tokens";
}

function routeSummary(turn: ConversationTurn, agentLabel: AgentLabel) {
  const route = turn.routing;
  if (!route) return;
  const { planner, executor } = turn.orchestration ?? {};
  const transfer = turn.transfer;
  const details = node("details");
  details.className = "turn-route";
  details.dataset.turn = turn.id;
  const path =
    planner && executor && planner !== executor
      ? agentLabel(planner) + " → " + agentLabel(executor)
      : route.previous && route.previous !== turn.primary
        ? agentLabel(route.previous) + " → " + agentLabel(turn.primary)
        : agentLabel(turn.primary);
  const sync =
    transfer &&
    {
      new: t("新会话"),
      resume: t("原生续接"),
      handoff: transfer.edited ? t("自定义交接") : t("带入历史"),
      delta: t("增量同步"),
      rebuild: t("重建上下文"),
    }[transfer.mode];
  const count = transfer?.turns ? " " + t("{0} 轮", transfer.turns) : "";
  const mode = route.fallbackFrom ? t("候补切换") : route.automatic ? t("自动") : t("指定");
  const showTransfer = transfer && transfer.mode !== "new" && transfer.mode !== "resume";
  const label = [route.fallbackFrom && mode, showTransfer && sync && sync + count];
  if (planner && !executor && turn.status === "succeeded") label.push(t("只读回答"));
  if (transfer?.shortened || transfer?.omitted) label.push(t("已精简"));
  const type = {
    general: t("对话"),
    planning: t("规划"),
    review: t("审查"),
    implementation: t("实施"),
    debugging: t("调试"),
    testing: t("测试"),
    documentation: t("文档"),
    refactoring: t("重构"),
  }[route.taskType];
  const difficulty = { simple: t("简单"), normal: t("常规"), complex: t("复杂") }[route.difficulty];
  const quota =
    route.remainingPercent !== undefined
      ? t("调度时最低剩余额度 ") + Number(route.remainingPercent.toFixed(1)) + "%"
      : route.unknownQuota
        ? t("额度未知")
        : "";
  const meta = [
    [mode, sync && sync + count, type, difficulty, route.readOnly && t("只读"), route.reason]
      .filter(Boolean)
      .join(" · "),
    [
      turn.model,
      quota,
      usageLabel(turn.tokens, turn.status === "running"),
      turn.cachedInput ? t("含缓存读取 ") + turn.cachedInput.toLocaleString(locale) : "",
    ]
      .filter(Boolean)
      .join(" · "),
    transfer?.bytes
      ? t("上下文 ") +
        transfer.bytes.toLocaleString(locale) +
        t(" 字节") +
        (transfer.omitted ? t(" · 省略 ") + t("{0} 轮", transfer.omitted) : "")
      : "",
  ];
  const summary = node("summary");
  summary.append(node("strong", path));
  const note = label.filter(Boolean).join(" · ");
  if (note) summary.append(node("span", note));
  summary.append(icon("ChevronRight"));
  details.append(summary, node("p", meta.filter(Boolean).join("\n")));
  return details;
}

/** The current transcript owns its copy handlers and tab selection. Tool
 * expansion survives switching conversations, scoped by project and chat. */
export function mountTranscript(
  api: Pick<DesktopApi, "copy">,
  showError: (error: unknown) => void,
  onCruise?: (from: string) => void,
  actions?: (id: string, title: string, trial: boolean, handoff: MenuAction[]) => HTMLElement,
  branch?: { create(from: string): void; openSource(chat: string): void; earlier(): Promise<void> },
  task?: OutcomeActions & {
    api: Pick<DesktopApi, "task">;
    pass(role: "implement" | "review" | "other"): void;
  },
) {
  const transcript = element("transcript");
  const toolOutputState = new ToolOutputRegistry();
  let transcriptKey = "";
  const activityTabs = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-tab]"));
  let tab = "activity";

  function clear() {
    disposeTranscriptCodeCopies();
    transcript.replaceChildren();
    transcriptKey = "";
    tab = "activity";
    for (const button of activityTabs) button.onclick = null;
    element<HTMLDetailsElement>("run-activity").open = false;
  }

  function disposeTranscriptCodeCopies() {
    disposeCodeCopiesWhere((button) => button instanceof Node && transcript.contains(button));
  }

  function renderMessages(
    view: RunDetail,
    desktop: DesktopSnapshot,
    label: AgentLabel,
    head?: ChatHead,
  ) {
    const key = JSON.stringify([
      view.id,
      head?.archived,
      view.conversation,
      view.outcome,
      view.status,
      view.locked,
      view.activity,
      view.fork,
      view.hasEarlier,
    ]);
    if (key === transcriptKey) return;
    disposeTranscriptCodeCopies();
    const focusedToggle =
      document.activeElement instanceof HTMLElement &&
      transcript.contains(document.activeElement) &&
      document.activeElement.classList.contains("tool-output-toggle")
        ? document.activeElement.closest<HTMLElement>(".tool-call")?.dataset.toolId
        : undefined;
    const scope = toolScopeKey(
      desktop.workspace?.root ?? desktop.workspace?.cwd,
      view.conversationId,
    );
    const expanded = new Set(
      Array.from(
        transcript.querySelectorAll<HTMLDetailsElement>(".turn-route[open], .task-request[open]"),
        (row) => row.dataset.turn,
      ),
    );
    const expandedChatDetails = new Set(
      Array.from(
        transcript.querySelectorAll<HTMLDetailsElement>(".chat-detail[open]"),
        (row) => row.dataset.detail ?? "",
      ),
    );
    const turns = view.conversation.map((turn) => {
      const agentLabel = (id: string) => turn.accountLabels?.[id] ?? label(id);
      const pair = node("section");
      pair.className = "turn";
      const question = node("div");
      question.className = "turn-user";
      question.dataset.message = "question";
      if (hasFencedCode(turn.request)) {
        question.classList.add("turn-user-code");
        question.append(markdownBody(turn.request));
      } else question.textContent = turn.request;
      const delivered = turn.mode === "workflow" && turn.intent === "deliver";
      if (delivered && (turn.request.length > 240 || turn.request.split("\n", 6).length > 5)) {
        const request = node("details");
        request.className = "task-request";
        request.dataset.turn = turn.id;
        request.open = expanded.has(turn.id);
        request.append(node("summary", chatTitle(turn.request)), question);
        pair.append(request);
      } else pair.append(question);
      const route = routeSummary(turn, agentLabel);
      if (route) {
        route.open = expanded.has(turn.id);
        pair.append(route);
      }
      appendChatPlan(pair, turn, expandedChatDetails);
      const summary = delivered && turn.status !== "running" ? node("details") : undefined;
      if (summary) {
        summary.className = "task-record";
        summary.append(node("summary", t("实施与审查记录")));
        pair.append(summary);
      }
      const record = summary ?? pair;
      for (const worker of turn.workers) {
        const row = node("details");
        row.className = "handoff";
        const role =
          worker.phase === "plan"
            ? t("规划")
            : worker.phase === "repair"
              ? t("修复")
              : worker.phase === "implement"
                ? t("实施")
                : worker.phase === "review"
                  ? t("审查")
                  : t("检查");
        const state = {
          running: t("执行中"),
          succeeded: t("已完成"),
          failed: t("失败"),
          interrupted: t("已停止"),
          uncertain: t("待确认"),
        }[worker.state];
        row.append(
          node(
            "summary",
            [
              (turn.mode === "agent" && !turn.orchestration
                ? agentLabel(turn.primary) + " → "
                : "") + (worker.agent ? agentLabel(worker.agent) : t("项目检查")),
              role,
              state,
            ].join(" · "),
          ),
        );
        if (worker.model) row.append(node("small", worker.model));
        if (worker.reason) row.append(node("p", worker.reason));
        if (worker.observation) row.append(node("p", t("执行者反馈 · ") + worker.observation));
        // Planner and executor are stages of this turn. Keep their attempt
        // records in its routing details instead of drawing delegated jobs.
        (turn.orchestration && route ? route : record).append(row);
      }
      const activity = turn.activity ?? (turn.id === view.id ? view.activity : []);
      const toolCalls = toolCallsFromActivity(
        turn.orchestration ? separateChatProgress(route ?? record, activity) : activity,
        { turnId: turn.id, turnStatus: turn.status, agentLabel },
      );
      if (toolCalls.length) {
        const tools = node("div");
        tools.className = "tool-calls";
        tools.setAttribute("aria-label", t("工具执行"));
        for (const call of toolCalls)
          tools.append(renderToolCall(call, { scope, state: toolOutputState }));
        record.append(tools);
      }
      const inlineRoute =
        (!turn.workers.length || turn.orchestration) && !toolCalls.length ? route : undefined;
      const answers = [
        [agentLabel(turn.primary), turn.answer],
        [t("实施结果"), turn.implementation],
        [t("审查"), turn.review],
        [t("状态"), turn.message],
      ] as const;
      const canPass =
        turn.id === view.id &&
        !view.fork?.pending &&
        view.mode === "agent" &&
        view.status === "succeeded" &&
        !view.locked &&
        !view.light &&
        desktop.agents.length > 0 &&
        !head?.archived;
      for (const [index, [label, text]] of answers.entries()) {
        if (!text) continue;
        const answer = node("article");
        answer.className = "turn-agent";
        answer.dataset.message = ["answer", "implementation", "review", "message"][index]!;
        const byline = node("header");
        const copy = node("button");
        const copyLabel = node("span", t("复制"));
        copy.append(icon("Copy"), copyLabel);
        copy.className = "copy-reply";
        copy.title = t("复制回复");
        copy.setAttribute("aria-label", copy.title);
        copy.onclick = () =>
          void api.copy(text).then(() => {
            copyLabel.textContent = t("已复制");
          }, showError);
        byline.append(index === 0 && inlineRoute ? inlineRoute : node("strong", label), copy);
        if (branch && index === 0 && turn.mode === "agent" && turn.status === "succeeded") {
          const fork = node("button");
          fork.type = "button";
          fork.className = "copy-reply fork-chat";
          fork.append(icon("Split"), node("span", t("从此处分支")));
          fork.setAttribute("aria-label", t("从此处分支"));
          fork.title = t("新会话只继承到这条回复，项目文件保持现状。");
          fork.onclick = () => branch.create(turn.id);
          byline.append(fork);
        }
        if (onCruise && index === 0 && turn.status === "succeeded") {
          const cruise = node("button");
          cruise.type = "button";
          cruise.append(icon("Flag"), node("span", t("交给巡航")));
          cruise.className = "copy-reply to-cruise";
          cruise.title = t("将这条回复整理成巡航草稿");
          cruise.setAttribute("aria-label", t("交给巡航"));
          cruise.onclick = () => onCruise(turn.id);
          byline.append(cruise);
        }
        if (actions && index === 0 && turn.status === "succeeded") {
          const more: MenuAction[] =
            canPass && task
              ? [
                  [t("只读复核"), "ShieldCheck", () => task.pass("review")],
                  [t("选择接手者"), "ChevronRight", () => task.pass("other")],
                ]
              : [];
          byline.append(actions(turn.id, turn.request, !!turn.sampleOnly, more));
        }
        answer.append(byline, markdownBody(text));
        if (index === 0 && turn.reportedChecks !== undefined)
          appendReportedChecks(answer, turn.reportedChecks);
        if (index === 0 && turn.checksByRule?.length) {
          const info = node("details");
          info.className = "message-checks";
          info.append(node("summary", t("验收保护")), node("p", checkSummary(turn.checksByRule)));
          answer.append(info);
        }
        record.append(answer);
      }
      if (!answers.some(([, text]) => text) && turn.status !== "running")
        pair.append(node("small", states[turn.status]));
      if (turn.id === view.id && !view.fork?.pending) {
        const proposed =
          !turn.orchestration ||
          (!turn.orchestration.executor &&
            (turn.intent === "discuss" ||
              turn.routing?.taskType === "planning" ||
              turn.routing?.taskType === "review"));
        if (canPass && task && proposed) {
          const handoff = node("div");
          handoff.className = "reply-actions";
          handoff.append(
            actionButton(t("按方案实施"), () => task.pass("implement"), "button", "Workflow"),
          );
          pair.append(handoff);
        }
        const result = taskOutcome(view, agentLabel, task, desktop.workspace?.root);
        if (result) pair.append(result);
      }
      const fork = view.fork;
      if (branch && fork?.from === turn.id) {
        const marker = node("div");
        marker.className = "fork-origin";
        const source = node("button", t("查看原会话"));
        source.type = "button";
        source.onclick = () => branch.openSource(fork.source);
        const hint = view.light?.trial
          ? t("从这份试稿继续，调整后需重新确认。")
          : t("已继承到这条回复，项目文件保持现状。");
        marker.append(icon("Split"), node("span", fork.pending ? hint : t("从这里分支")), source);
        pair.append(marker);
      }
      return pair;
    });
    if (branch && view.hasEarlier) {
      const more = node("button", t("加载更早的对话"));
      more.type = "button";
      more.className = "earlier-turns";
      more.onclick = async () => {
        more.disabled = true;
        try {
          await branch.earlier();
        } catch (error) {
          showError(error);
        } finally {
          more.disabled = false;
        }
      };
      turns.unshift(more);
    }
    transcript.replaceChildren(...turns);
    transcriptKey = key;
    if (focusedToggle) {
      for (const button of transcript.querySelectorAll<HTMLButtonElement>(".tool-output-toggle"))
        if (button.closest<HTMLElement>(".tool-call")?.dataset.toolId === focusedToggle) {
          button.focus({ preventScroll: true });
          break;
        }
    }
  }

  function renderActivity(view: RunDetail, agentLabel: AgentLabel, head?: ChatHead) {
    const current = view.mode === "agent";
    const label = (id: string) => view.accountLabels?.[id] ?? agentLabel(id);
    const progress = element("agent-progress");
    progress.hidden = view.status !== "running";
    const state = currentChatPlan(view);
    const last = view.activity.findLast((item) =>
      ["progress", "delegate", "delegate-message", "delegate-result", "fallback", "stage"].includes(
        item.event,
      ),
    );
    progress.textContent = view.approval
      ? t("等待确认命令")
      : state
        ? view.cancelRequested
          ? t("正在等待当前步骤停止…")
          : chatProgress(state, label, view.activity.at(-1))
        : last
          ? (delegationSummary(last, label) ?? last.message)
          : label(view.primary) + t(" 正在回复…");
    const agentAttempt = view.attempts.findLast((item) =>
      state ? !!item.agent : item.phase === "agent",
    );
    const tokens =
      view.tokenSum !== undefined || !current
        ? usageLabel(view.tokenSum, view.status === "running")
        : "";
    element("task-status").textContent = states[view.status];
    if (head?.cruiseOutcome)
      element("task-status").textContent = {
        "no-task": t("未进入实施"),
        "no-change": t("审查通过，没有新提交"),
        delivery: t("已交付"),
      }[head.cruiseOutcome];
    element("task-summary").textContent = [
      agentAttempt?.model,
      tokens,
      current ? "" : t("验证 ") + view.verification,
    ]
      .filter(Boolean)
      .join(" · ");
    element("task-summary").hidden = !!view.outcome;
    element("task-status").hidden =
      (!!state && view.status === "running") ||
      (!!view.outcome && view.phase === "done") ||
      !!view.fork?.pending ||
      (current && view.status === "succeeded") ||
      (!!view.light && view.status === "succeeded" && !head?.cruiseOutcome);
    element("resume").hidden =
      !!head?.cruiseId ||
      current ||
      view.phase === "done" ||
      view.locked ||
      !["blocked", "cancelled"].includes(view.status);
    element("acknowledge").hidden =
      !!head?.cruiseId || !(view.status === "blocked" && (current || view.locked));
    element("legacy-activity").hidden = current;
    const activity = element("activity");
    const records = view.activity.filter((item) => item.event !== "output");
    const text =
      !current && tab === "verification"
        ? view.verificationOutput
        : !current && tab === "review"
          ? view.review
          : records
              .map(
                (item) => delegationSummary(item, label) ?? "[" + item.event + "] " + item.message,
              )
              .join("\n");
    activity.textContent = text || t("暂无记录");
    element("run-activity").hidden =
      current &&
      !element("task-summary").textContent &&
      !records.some((item) => !["route", "result", "handoff"].includes(item.event));
    for (const button of activityTabs) {
      button.setAttribute("aria-pressed", String(button.dataset.tab === tab));
      button.onclick = () => {
        tab = button.dataset.tab ?? "activity";
        renderActivity(view, agentLabel, head);
      };
    }
  }

  function render(view: RunDetail, desktop: DesktopSnapshot, head?: ChatHead) {
    /** Labels come from the snapshot, so registry additions need no UI change. */
    function agentLabel(id: string) {
      return desktop.agents.find((agent) => agent.id === id)?.label ?? id;
    }
    renderMessages(view, desktop, agentLabel, head);
    renderActivity(view, agentLabel, head);
  }
  return { render, clear, pendingTask: task && mountPendingTask(task) };
}
