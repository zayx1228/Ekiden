/// <reference lib="dom" />

import { t } from "../i18n.js";
import { chatAddress, type ChatOrchestration, type ChatPlan } from "../chat-orchestration.js";
import type { ConversationTurn, DesktopAgent, RunActivityEntry, RunDetail } from "./contracts.js";
import { icon, node } from "./elements.js";

/** Present only known capability limits. The core chooses the actual planner
 * after applying the project, team, quota and message restrictions. */
export function plannerNotice(
  {
    agents,
    planningFallback,
  }: {
    agents: readonly Pick<DesktopAgent, "id" | "label" | "readOnlyPlanning">[];
    planningFallback?: true;
  },
  primary: string,
  discussing: boolean,
  solo: boolean,
  teamPlanners?: readonly string[],
) {
  if (!agents.length) return;
  if (teamPlanners) {
    const capable = new Set(
      agents.filter((agent) => agent.readOnlyPlanning).map((agent) => agent.id),
    );
    const position = teamPlanners.findIndex((id) => capable.has(id));
    if (position === 0) return;
    if (position < 0)
      return {
        blocked: true,
        message: t("这支团队没有可用的只读规划者。请更换团队或切回项目默认。"),
      };
    if (solo)
      return {
        blocked: true,
        message: t("团队首选规划者不支持只读规划。请允许候补或更换团队。"),
      };
    return { blocked: false, message: t("只读规划将由团队候补负责。") };
  }
  if (!agents.some((agent) => agent.readOnlyPlanning))
    return {
      blocked: true,
      message: discussing
        ? t("只读讨论需要支持只读规划的 Agent。请先安装或启用。")
        : t("未找到支持只读规划的 Agent。请在协作设置中改为单人执行，或安装可只读规划的 Agent。"),
    };
  const selected = agents.find((agent) => agent.id === primary);
  if (!selected || selected.readOnlyPlanning) return;
  if (!planningFallback)
    return {
      blocked: true,
      message: discussing
        ? t("{0} 和项目候补都不支持只读规划。请更换 Agent。", selected.label)
        : t("{0} 和项目候补都不支持只读规划。请更换 Agent，或改为单人执行。", selected.label),
    };
  if (discussing && solo)
    return {
      blocked: true,
      message: t("{0} 不支持只读规划。请换一位 Agent，或允许候补。", selected.label),
    };
  return {
    blocked: false,
    message: discussing
      ? t("{0} 不支持只读规划，将由项目候补回答。", selected.label)
      : t("{0} 是首选执行者。只读规划由项目候补负责。", selected.label),
  };
}

/** A pending fork can display the source turn without owning its controls. */
export function currentChatPlan(view: RunDetail | undefined) {
  const last = view?.conversation.at(-1);
  return last && last.id === view?.id && !view.fork?.pending ? last.orchestration : undefined;
}

/** Never follow a worker replacement or send a draft to several recipients. */
export function steerTarget(view: RunDetail | undefined) {
  const state = currentChatPlan(view);
  if (
    !state ||
    view?.mode !== "agent" ||
    view.status !== "running" ||
    view.cancelRequested ||
    view.locked
  )
    return;
  return chatAddress(view.id, state, view.live);
}

export function chatProgress(
  state: ChatOrchestration,
  label: (id: string) => string,
  latest?: RunActivityEntry,
) {
  const { planner, executor, stage } = state;
  if (stage === "stopping") return t("正在等待当前步骤停止…");
  if (stage === "done") return t("正在整理回复…");
  const agent = stage === "executing" ? executor : planner;
  const text = {
    planning: t("只读规划"),
    executing: t("按计划执行"),
    reviewing: t("只读复核进度"),
  }[stage];
  const progress =
    latest?.event === "progress" ? latest.message.trim().split(/\r?\n/, 1)[0]?.slice(0, 100) : "";
  return [agent && label(agent), text, progress].filter(Boolean).join(" · ");
}

/** A provider progress notification has no completion signal. A later agent
 * can succeed even when this particular tool was interrupted. */
export function separateChatProgress(parent: HTMLElement, records: RunActivityEntry[]) {
  const list = node("ol");
  list.className = "chat-activity";
  list.setAttribute("aria-label", t("工具执行"));
  const rest: RunActivityEntry[] = [];
  for (const item of records) {
    if (item.event === "progress") list.append(node("li", item.message));
    else rest.push(item);
  }
  if (list.children.length) parent.append(list);
  return rest;
}

export function appendReportedChecks(answer: HTMLElement, report: string | null) {
  if (!report) {
    const note = node("small", t("执行者未报告检查结果"));
    note.className = "message-checks";
    answer.append(note);
    return;
  }
  const info = node("details");
  info.className = "message-checks";
  info.append(node("summary", t("执行者报告的检查 · 未独立验证")), node("p", report));
  answer.append(info);
}

function chatDetails(
  kind: "chat-plan" | "chat-handback",
  key: string,
  heading: string,
  summary: string,
  expanded: ReadonlySet<string>,
) {
  const details = node("details");
  details.className = kind + " chat-detail";
  details.dataset.detail = key;
  details.open = expanded.has(key);
  const title = node("summary");
  title.append(icon("ChevronRight"), node("strong", heading), node("span", summary));
  details.append(title);
  return details;
}

/** Plans describe intended work. In particular a command listed here is
 * neither an authorization nor evidence that a check ran. Keep it inert. */
function detailsFor(plan: ChatPlan, id: string, expanded: ReadonlySet<string>) {
  const details = chatDetails("chat-plan", id, t("实施计划"), plan.summary, expanded);
  const fields = node("dl");
  for (const [heading, values, asCode] of [
    [t("执行步骤"), plan.steps, false],
    [t("涉及文件"), plan.files, true],
    [t("计划验证命令"), plan.checks, true],
    [t("重新规划条件"), plan.replanIf, false],
  ] as const) {
    if (!values?.length) continue;
    const list = node(values === plan.steps ? "ol" : "ul");
    list.setAttribute("aria-label", heading);
    for (const value of values) {
      const item = node("li");
      if (asCode) item.append(node("code", value));
      else item.textContent = value;
      list.append(item);
    }
    const value = node("dd");
    value.append(list);
    fields.append(node("dt", heading), value);
  }
  details.append(fields);
  return details;
}

export function appendChatPlan(
  pair: HTMLElement,
  turn: ConversationTurn,
  expanded: ReadonlySet<string>,
) {
  if (!turn.orchestration) return;
  const { id } = turn;
  const { plan, history } = turn.orchestration;
  for (const [index, handoff] of history.entries()) {
    if (handoff.reason === "steer" && handoff.steer) {
      const message = node("div", handoff.steer);
      message.className = "turn-user";
      message.dataset.message = "steer";
      pair.append(message);
    }
    const reason = {
      steer: t("收到新要求"),
      blocked: t("执行受阻"),
      mismatch: t("实际情况与计划不符"),
      verification: t("验证未通过"),
      checkpoint: t("进度复核"),
    }[handoff.reason];
    // After successful recovery, earlier warnings describe the interrupted
    // attempt. Keep all evidence visible while a stop or failure is unresolved.
    const [summary, ...more] = handoff.progress.split(/\r?\n/);
    if (turn.status === "succeeded" && summary && more.length) {
      const details = chatDetails("chat-handback", id + ":" + index, reason, summary, expanded);
      details.append(node("span", more.join("\n")));
      pair.append(details);
    } else {
      const row = node("div");
      row.className = "chat-handback";
      row.append(icon("RotateCcw"), node("strong", reason), node("span", handoff.progress));
      pair.append(row);
    }
  }
  if (!plan) return;
  if (plan.kind === "quick") {
    const row = node("div");
    row.className = "chat-plan";
    row.append(node("strong", t("简要计划")), node("span", plan.summary));
    pair.append(row);
  } else {
    // Open live work stays open across polls and interruptions. On success
    // give the answer priority, then honor any explicit reopen of the plan.
    const key = turn.status === "succeeded" ? id + ":done" : id;
    pair.append(detailsFor(plan, key, expanded));
  }
}
