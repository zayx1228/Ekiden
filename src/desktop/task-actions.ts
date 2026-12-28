/// <reference lib="dom" />
import { t, locale } from "../i18n.js";
import { agentMark } from "./agent-option.js";
import type { ModelSettings } from "../config.js";
import type { ChatHead } from "../run-history.js";
import type { DesktopSnapshot } from "./contracts.js";
import { actionButton, element, icon, node } from "./elements.js";
import { chatTitle } from "./ui-text.js";
import type { ComposerDraft } from "./composer-toolbar.js";

export type TaskIntent = ComposerDraft["intent"];

/** A reminder is navigation only. Opening the project never resumes work. */
export function projectReminders(
  desktop: Pick<DesktopSnapshot, "runs" | "cruiseApproval">,
  unread?: string,
) {
  const seen = new Set<string>();
  const entries: { head: ChatHead; label: string; priority: number }[] = [];
  const ordered = desktop.runs
    .filter((h) => !h.removed && !h.archived && !h.pendingFork)
    .sort((a, b) => b.order - a.order);
  for (const head of ordered) {
    if (head.cruiseId) {
      if (seen.has(head.cruiseId)) continue;
      seen.add(head.cruiseId);
    }
    const [priority, label] = taskReminder(head, desktop.cruiseApproval, unread);
    if (priority === 5 && entries.some((item) => item.priority === 5)) continue;
    entries.push({ head, priority, label });
  }
  return entries.sort((a, b) => a.priority - b.priority).slice(0, 3);
}

export function taskReminder(head: ChatHead, approval?: string, unread?: string): [number, string] {
  if (head.awaitingApproval || (head.cruiseId && head.cruiseId === approval))
    return [0, t("等待授权")];
  if (head.locked) return [1, t("核对停止状态")];
  if (head.awaitingAcceptance) return [2, t("待验收")];
  if (head.status === "running") return [3, head.cruiseId ? t("巡航中") : t("进行中")];
  if (head.cruiseId && head.cruiseId === unread) {
    if (head.cruiseOutcome === "no-task") return [4, t("未进入实施")];
    if (head.cruiseOutcome === "delivery") return [4, t("查看成果")];
    return [4, t("查看巡航报告")];
  }
  return [5, head.draft ? t("继续编辑") : t("回到上次任务")];
}

export function mountReminders(open: (head: ChatHead) => void) {
  const host = element("project-reminders");
  let previous = "";
  return (desktop: DesktopSnapshot, unread: string | undefined, visible: boolean) => {
    const rows = visible ? projectReminders(desktop, unread) : [];
    const key = JSON.stringify(
      rows.map(({ head, label }) => [head.id, head.conversationTitle, label]),
    );
    if (key === previous) return;
    previous = key;
    host.hidden = !rows.length;
    host.replaceChildren(
      ...rows.map(({ head, priority, label }) => {
        const button = actionButton("", () => open(head), "reminder");
        button.dataset.urgent = String(priority <= 1);
        button.append(
          icon(
            priority === 0
              ? "LockKeyhole"
              : head.cruiseId
                ? "Flag"
                : head.awaitingAcceptance
                  ? "ShieldCheck"
                  : "History",
          ),
          node("span", chatTitle(head.conversationTitle)),
          node("small", label),
          icon("ChevronRight"),
        );
        button.title = head.conversationTitle;
        return button;
      }),
    );
  };
}

/** Preferences, not a dispatch prediction. Routing and availability apply at launch. */
export function mountAssignment() {
  const host = element("assignment-preview");
  let previous = "";
  return (roles: ModelSettings["roles"], primary: string, agents: DesktopSnapshot["agents"]) => {
    const ids = roles
      ? [roles.plan, primary === "auto" ? roles.implement : primary, roles.review]
      : [];
    const members = ids.map((id) => agents.find((a) => a.id === id));
    const key = JSON.stringify([locale, members]);
    if (previous === key) return;
    previous = key;
    host.hidden = !members.length || members.some((agent) => !agent);
    host.replaceChildren();
    if (host.hidden) return;
    host.append(node("small", t("首选分工")));
    const labels = [t("规划"), t("实施"), t("审查")];
    members.forEach((agent, i) => {
      if (!agent) return;
      const role = node("span");
      role.title = agent.label;
      role.append(agentMark(agent), node("bdi", agent.label), node("small", labels[i]));
      if (i) host.append(icon("ChevronRight"));
      host.append(role);
    });
  };
}

export function mountTaskModes(change: (intent: TaskIntent) => void, cruise: () => void) {
  const host = element("task-modes");
  const note = element("intent-note");
  const buttons = Array.from(host.querySelectorAll<HTMLButtonElement>("button[data-intent]"));
  const launch = element<HTMLButtonElement>("mode-cruise");
  for (const button of buttons)
    button.onclick = () => change((button.dataset.intent as TaskIntent) || undefined);
  launch.onclick = cruise;
  return (intent: TaskIntent, hidden: boolean, disabled: boolean, handoff: boolean) => {
    host.hidden = hidden;
    launch.disabled = disabled;
    for (const button of buttons) {
      button.disabled = disabled || handoff;
      button.ariaPressed = String(button.dataset.intent === (intent ?? ""));
    }
    note.hidden = hidden || !intent || handoff;
    note.textContent =
      intent === "discuss"
        ? t("只读讨论，不修改文件。")
        : intent === "deliver"
          ? t("仅发送当前草稿，独立审查后停下，不提交。")
          : "";
  };
}
