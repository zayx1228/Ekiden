/// <reference lib="dom" />
import { t, locale } from "../i18n.js";
import type { CruiseBrief, CruiseMilestone } from "./contracts.js";
import { phaseLabel } from "./ui-text.js";
import { cruiseNight } from "./cruise-scene.js";
import { cruiseTitle, resultStatus } from "./cruise-records.js";
import { actionButton, element, icon, node } from "./elements.js";

const eventName = ({ kind, reason }: CruiseMilestone) =>
  ({
    start: t("出发"),
    commit: t("本地提交"),
    concern: t("待处理"),
    preserved: t("保留现场"),
    quota: t("额度用尽"),
    quota_pending: t("恢复未确认"),
    rate_limit: t("触发限流"),
    transport: t("连接中断"),
    session_missing: t("会话失效"),
    relay: reason === "repair" ? t("修复接力") : t("额度接力"),
    recovered: t("恢复响应"),
    return: t("重新接手"),
    resume: t("恢复运行"),
    escalate: t("更换执行者"),
    stop: t("收尾"),
  })[kind];

export function endingLabel(ending: CruiseBrief["ending"]) {
  return {
    active: t("正在巡航"),
    unfinished: t("最后一轮未完成"),
    cancelled: t("已取消"),
    "no-work": t("没有下一项，已收尾"),
    deadline: t("到点收尾"),
    "max-rounds": t("已到轮数上限"),
    ended: t("本趟已结束"),
  }[ending];
}

export function handoffLabel(event: CruiseMilestone) {
  return t(
    event.reason === "repair"
      ? "{0} 修复未通过，{1} 已接手并返回结果。"
      : "{0} 受限后，{1} 已接手并返回结果。",
    event.from ?? t("原 Agent"),
    event.agent ?? t("Agent"),
  );
}

function explanation(event: CruiseMilestone, report: CruiseBrief) {
  const agent = event.agent ?? t("Agent");
  const phase = phaseLabel(event.phase);
  switch (event.kind) {
    case "commit":
    case "preserved":
      return cruiseTitle(event.objective) || eventName(event);
    case "concern": {
      const row = report.concerns.find((item) => item.runId === event.runId);
      return row
        ? [resultStatus(row), cruiseTitle(row.objective)].filter(Boolean).join(" · ")
        : eventName(event);
    }
    case "start":
      return cruiseTitle(report.task) || t("开始巡航");
    case "quota_pending":
      return t("{0} 的额度恢复尚未确认，已跳过本次{1}。", agent, phase);
    case "relay":
      return handoffLabel(event);
    case "return":
      return t("{0} 已再次响应。", agent);
    case "recovered":
      return event.from && event.from !== agent
        ? t("{0} 中断后，{1} 返回了结果。", event.from, agent)
        : t("{0} 已恢复响应。", agent);
    case "resume":
      return t("已从这一轮的检查点继续。");
    case "stop":
      return [
        endingLabel(report.ending),
        report.concerns.length && t("{0} 项待处理", report.concerns.length),
        report.deadline &&
          event.at &&
          event.at > report.deadline &&
          t("最后一轮在截止时间之后结束。"),
      ]
        .filter(Boolean)
        .join(" · ");
    default:
      return [agent, phase, eventName(event)].join(" · ");
  }
}

export function mountReplay(report: CruiseBrief, position?: number) {
  const { events } = report;
  const steps = element("journey-steps");
  const play = element<HTMLButtonElement>("journey-play");
  const prev = element<HTMLButtonElement>("journey-prev");
  const next = element<HTMLButtonElement>("journey-next");
  const replay = element<HTMLDetailsElement>("brief-replay");
  const scene = replay.querySelector<HTMLElement>(".journey")!;
  const note = element("journey-note");
  const clock = new Intl.DateTimeFormat(locale, {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    ...(report.stoppedAt && report.startedAt && report.stoppedAt - report.startedAt < 120_000
      ? { second: "2-digit" }
      : {}),
  });
  const count = Math.min(5, events.length);
  const scrub = element<HTMLInputElement>("journey-position");
  scrub.max = String(events.length - 1);
  scrub.hidden = events.length <= count;
  let index = position ?? events.length - 1;
  let first = -1;
  let timer: number | undefined;
  function paused() {
    window.clearTimeout(timer);
    timer = undefined;
    scene.classList.remove("playing");
    play.title = play.ariaLabel = index === events.length - 1 ? t("播放巡航旅程") : t("继续回放");
    play.replaceChildren(icon("Play"));
    play.ariaPressed = "false";
  }
  function seek(pick: number, focus = false) {
    select(pick, focus);
    paused();
  }
  function schedule() {
    if (index === events.length - 1) {
      paused();
      return;
    }
    timer = window.setTimeout(() => {
      if (!scene.isConnected || !scene.getClientRects().length || document.hidden) {
        paused();
        return;
      }
      select(index + 1);
      schedule();
    }, 2400);
  }
  play.onclick = () => {
    if (timer !== undefined) {
      paused();
      return;
    }
    if (index === events.length - 1) select(0);
    scene.classList.add("playing");
    play.title = play.ariaLabel = t("暂停回放");
    play.ariaPressed = "true";
    play.replaceChildren(icon("Pause"));
    schedule();
  };
  function select(pick: number, focus = false) {
    index = Math.max(0, Math.min(pick, events.length - 1));
    const event = events[index]!;
    const start = Math.min(Math.max(0, index - 2), events.length - count);
    if (start !== first) {
      first = start;
      steps.replaceChildren(
        ...events.slice(first, first + count).map((item, offset) => {
          const at = first + offset;
          const button = actionButton(eventName(item), () => seek(at, true), "journey-step");
          button.dataset.event = item.kind;
          const time = node("time", item.at ? clock.format(item.at) : t("第 {0} 轮", item.round));
          if (item.at) time.title = new Date(item.at).toLocaleString(locale);
          button.append(time);
          button.title = [time.title, t("第 {0} 轮", item.round), explanation(item, report)]
            .filter(Boolean)
            .join(" · ");
          return button;
        }),
      );
    }
    const buttons = Array.from(steps.querySelectorAll("button"));
    buttons.forEach((b, n) => (b.ariaPressed = String(n + first === index)));
    if (focus) buttons[index - first]?.focus({ preventScroll: true });
    prev.disabled = index === 0;
    next.disabled = index === events.length - 1;
    scene.dataset.event = event.kind;
    scene.dataset.finish = String(
      event.kind === "stop" &&
        !report.concerns.length &&
        report.ending !== "unfinished" &&
        report.ending !== "cancelled",
    );
    scene.style.setProperty("--position", ((index - first + 0.5) / count) * 100 + "%");
    scene.dataset.night = String(cruiseNight(event.at));
    note.textContent = [
      index + 1 + " / " + events.length,
      event.round && t("第 {0} 轮", event.round),
      explanation(event, report),
    ]
      .filter(Boolean)
      .join(" · ");
    scrub.value = String(index);
    scrub.setAttribute("aria-valuetext", note.textContent);
    note.scrollTop = 0;
    note.title = note.textContent;
  }
  scrub.oninput = () => seek(scrub.valueAsNumber);
  prev.onclick = () => seek(index - 1);
  next.onclick = () => seek(index + 1);
  steps.onkeydown = (event) => {
    const at =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? events.length - 1
          : event.key === "ArrowLeft"
            ? index - 1
            : event.key === "ArrowRight"
              ? index + 1
              : undefined;
    if (at === undefined) return;
    event.preventDefault();
    seek(at, true);
  };
  const visibility = () => {
    if (document.hidden || !replay.open) paused();
  };
  document.addEventListener("visibilitychange", visibility);
  replay.addEventListener("toggle", visibility);
  seek(index);
  return {
    position: () => index,
    pause: paused,
    dispose() {
      paused();
      document.removeEventListener("visibilitychange", visibility);
      replay.removeEventListener("toggle", visibility);
      scrub.removeAttribute("aria-valuetext");
      play.onclick = next.onclick = prev.onclick = steps.onkeydown = null;
      scrub.oninput = null;
      steps.replaceChildren();
      note.textContent = note.title = "";
    },
  };
}
