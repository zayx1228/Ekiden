/// <reference lib="dom" />

import { quotaRemaining } from "../agents/quota.js";
import { t } from "../i18n.js";
import type { DesktopCruise } from "./contracts.js";
import {
  cruiseWaitActive,
  type CruiseDeadlineHint,
  type CruiseDeadlineTarget,
} from "./cruise-deadline.js";
import { element } from "./elements.js";
import { LOW_QUOTA_PERCENT, type QuotaReading } from "./quota-remaining.js";
import { folderName } from "./ui-text.js";

export function cruiseNight(at?: number) {
  if (at === undefined) return false;
  const hour = new Date(at).getHours();
  return hour < 6 || hour >= 19;
}

const actions = {
  get plan() {
    return t("在规划下一步");
  },
  get implement() {
    return t("在执行任务");
  },
  get review() {
    return t("在检查改动");
  },
  get repair() {
    return t("在修复问题");
  },
  get agent() {
    return t("在处理任务");
  },
  get test() {
    return t("在运行检查");
  },
  get retest() {
    return t("在重新验证");
  },
  get commit() {
    return t("在保存改动");
  },
  get done() {
    return t("在整理结果");
  },
};

const help = {
  get quota() {
    return t("额度已用完。恢复后可在巡航历程里检查进度。");
  },
  get rate_limit() {
    return t("请求过于频繁。请稍后检查巡航历程。");
  },
  get auth() {
    return t("请先确认 Agent 已登录。");
  },
  get permission() {
    return t("请检查权限和审批记录。临时授权不会沿用。");
  },
  get configuration() {
    return t("请检查项目里的 Agent 设置。");
  },
  get timeout() {
    return t("本轮超时，请在巡航历程里核对停止状态。");
  },
};

interface Scene {
  pace: "run" | "walk" | "tired" | "rest" | "alert" | "done" | "idle";
  title: string;
  story: string;
  energy?: string;
  time?: string;
}

const waitingStages: Partial<Record<string, string>> = {
  get plan() {
    return t("规划");
  },
  get implement() {
    return t("实施");
  },
  get repair() {
    return t("修复");
  },
  get review() {
    return t("审查");
  },
};

export function cruiseProgressLabel(progress: { repairs: number } | undefined): string {
  if (!progress || !Number.isSafeInteger(progress.repairs) || progress.repairs < 0) return "";
  return progress.repairs === 0 ? t("首次开发") : t("第 {0} 次修复", progress.repairs);
}

export function formatCruiseRetryWait(remainingMs: number): string {
  const totalSeconds = Math.max(1, Math.ceil(remainingMs / 1_000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes > 0)
    return seconds > 0
      ? t("约 ") + minutes + t(" 分 ") + seconds + t(" 秒后重试")
      : t("约 ") + minutes + t(" 分钟后重试");
  return t("约 ") + totalSeconds + t(" 秒后重试");
}

function waitingScene(stage: NonNullable<DesktopCruise["stage"]>, now: number): Scene {
  const retry = stage.retry;
  const reason =
    retry?.reason === "transport"
      ? t("连接中断")
      : retry?.reason === "session_missing"
        ? t("原会话无法恢复，需要重建")
        : t("等待原因尚未确定");
  const step = waitingStages[stage.phase] ?? t("当前");
  const next = retry?.agent
    ? t("将由 ") + retry.agent + t(" 在") + step + t("阶段继续")
    : t("将在") + step + t("阶段继续，接手者尚未确定");
  const readyAt = retry?.readyAt;
  const time =
    typeof readyAt === "number" && Number.isFinite(readyAt) && Number.isFinite(now)
      ? now < readyAt
        ? formatCruiseRetryWait(readyAt - now)
        : t("重试时间已到")
      : t("重试时间尚未确定");
  if (retry?.reason === "setup")
    return {
      pace: "rest",
      title: t("等待重试工作区准备"),
      story: t("将从中断的步骤继续，完成后开始规划。"),
      time,
    };
  return {
    pace: "rest",
    title: t("在驿站稍等片刻"),
    story: reason + t("，") + next + t("。"),
    time,
  };
}

/** The latest round can end before the cruise does. Only describe that round.
 * A local test, a handoff and an agent turn are different sights on the trail. */
export function cruiseScene(
  cruise: DesktopCruise,
  hint: CruiseDeadlineHint,
  now: number,
  reading?: QuotaReading,
): Scene {
  const { stage, status, commits } = cruise;
  const name = stage?.agent?.label;
  const failure = stage?.failure;
  if (status === "cancelled")
    return {
      pace: "rest",
      title: t("巡航已取消"),
      story: t("小马回到驿站了。可以在历程里查看已完成的工作。"),
    };
  if (status === "blocked" || status === "failed") {
    if (
      status === "blocked" &&
      stage &&
      cruiseWaitActive(stage, now) &&
      !cruise.cancelRequested &&
      (!failure ||
        failure === "transport" ||
        failure === "session_missing" ||
        (failure === "configuration" && stage.retry?.reason === "setup"))
    )
      return waitingScene(stage, now);
    if (stage?.preparing && failure === "configuration")
      return {
        pace: "alert",
        title: t("工作区准备未完成"),
        story: t("请检查初始化命令和依赖缓存，确认任务已停止后再恢复。"),
      };
    return {
      pace: "alert",
      title: status === "blocked" ? t("这一步需要你看看") : t("这一轮没跑完"),
      story:
        failure && Object.hasOwn(help, failure)
          ? help[failure as keyof typeof help]
          : t("请查看巡航历程，确认任务已停止后再决定是否恢复。"),
    };
  }
  if (status === "unverified")
    return {
      pace: "alert",
      title: t("还差一步验证"),
      story: t("这一轮还没有通过验证，请先检查改动。"),
    };
  if (status === "succeeded" && stage?.noWork && !commits && !stage.objective && cruise.round === 1)
    return {
      pace: "rest",
      title: t("这趟没有进入实施"),
      story: t("没有选出可执行的步骤，目标仍待确认。可以补充示例或验收条件。"),
    };
  if (status === "succeeded")
    return {
      pace: stage?.noWork ? "rest" : "done",
      title: stage?.noWork
        ? stage.task
          ? t("这趟巡航已结束")
          : t("暂时没有新任务")
        : t("这一轮顺利完成"),
      story: commits
        ? t("这趟巡航已留下 {0} 次本地提交。", commits)
        : t("这趟巡航还没有产生新的提交。"),
    };
  if (hint.kind === "cancelled")
    return {
      pace: "rest",
      title: t("正在停下脚步"),
      story: t("已收到取消请求，正在等当前任务停止。"),
    };
  const requester = cruise.live?.members.find((member) => (member.approval?.expiresAt ?? 0) > now);
  if (requester)
    return {
      pace: "alert",
      title: t("{0} 等待命令授权", requester.label),
      story: t("请在下方确认或拒绝。超时后会自动拒绝。"),
    };
  if (stage && cruiseWaitActive(stage, now)) return waitingScene(stage, now);
  if (stage?.preparing)
    return {
      pace: "walk",
      title: t("正在准备隔离工作区"),
      story: t("准备完成后开始规划。"),
    };

  const agent = stage?.agent;
  // A slow probe can finish after the baton has already changed hands.
  const latest =
    agent?.quotaId &&
    reading &&
    reading.cwd === cruise.cwd &&
    reading.requestedAt >= (agent.startedAt ?? 0)
      ? reading.windows.get(agent.quotaId)
      : undefined;
  let remaining: number | undefined;
  for (const sample of latest ?? agent?.quota ?? []) {
    const value = quotaRemaining(sample, now);
    if (value !== undefined) remaining = Math.min(remaining ?? 100, value);
  }
  const tired = remaining !== undefined && remaining < LOW_QUOTA_PERCENT;
  const closing = hint.kind === "closing";
  const activity = stage && actions[stage.phase];
  const local = stage && ["test", "retest", "commit", "done"].includes(stage.phase);
  const title = closing
    ? (name ? name + " " : "") + t("正在收尾")
    : name
      ? name + " " + (activity || t("在处理任务"))
      : local
        ? t("正{0}", activity)
        : t("正在准备下一棒");
  const story = closing
    ? t("已到截止时间，这一轮结束后不再开新轮。")
    : stage?.objective ||
      (stage?.task && stage.phase === "plan"
        ? t("正在对照你的任务和最近的提交，确认接下来要做什么。")
        : "") ||
      (local
        ? t("这一步由本机完成。")
        : !name
          ? t("正在为这一轮安排执行者。")
          : stage?.phase === "plan"
            ? t("先看看项目近况，挑出这轮值得做的改动。")
            : t("正在处理这一轮的工作。"));
  const source = latest ? t("额度") : t("接棒时额度");
  const energy =
    tired && remaining !== undefined
      ? remaining > 0 && remaining < 1
        ? t("{0}不足 1%", source)
        : t("{0}剩 {1}%", source, Number(remaining.toFixed(1)))
      : undefined;
  return {
    title,
    story,
    pace: tired ? "tired" : closing ? "walk" : name || local ? "run" : "idle",
    ...(energy && { energy }),
  };
}

function setText(id: string, value: string) {
  const target = element(id);
  if (target.textContent !== value) target.textContent = value;
  return target;
}

/** Keep the drawing mounted while data changes so refresh never resets a stride. */
export function mountCruiseScene(reading: () => QuotaReading | undefined) {
  const scene = element("cruise-scene");
  const motion = element<HTMLButtonElement>("cruise-motion");
  const mark = document.getElementById("cruise-mark")!;
  motion.onclick = () => {
    const paused = scene.dataset.paused !== "true";
    scene.dataset.paused = String(paused);
    motion.ariaLabel = motion.title = paused ? t("继续小马动画") : t("暂停小马动画");
  };

  function show(cruise: DesktopCruise | undefined, empty = false): CruiseDeadlineTarget[] {
    scene.hidden = !cruise && !empty;
    if (scene.hidden) return [];
    const agent =
      cruise?.status === "running" && !cruise.cancelRequested ? cruise.stage?.agent : undefined;
    const symbol = !agent ? "mark.svg#ekiden" : agent.mark ? "agent-marks.svg#" + agent.mark : "";
    if (symbol) {
      if (mark.getAttribute("href") !== symbol) mark.setAttribute("href", symbol);
    } else mark.removeAttribute("href");
    setText(
      "cruise-initial",
      symbol ? "" : (Array.from(agent?.label.trim() ?? "")[0]?.toUpperCase() ?? ""),
    );
    setText(
      "cruise-project",
      cruise ? (cruise.cwd ? folderName(cruise.cwd) : t("最近巡航")) : t("Ekiden 驿传"),
    );
    setText("cruise-round", cruise?.round === undefined ? "" : t("第 {0} 轮", cruise.round));
    setText("cruise-progress", cruiseProgressLabel(cruise?.stage?.progress));
    setText(
      "cruise-handoff",
      agent && cruise?.stage?.previous ? t("上一棒 ") + cruise.stage.previous : "",
    );
    element("cruise-project").title = cruise?.cwd ?? "";

    function render(state: Scene, time = "") {
      if (scene.dataset.pace !== state.pace) scene.dataset.pace = state.pace;
      setText("cruise-title", state.title);
      const story = setText("cruise-story", state.story);
      if (story.title !== state.story) story.title = state.story;
      element("cruise-time").hidden = !time;
      setText("cruise-time-label", time);
      element("cruise-energy").hidden = !state.energy;
      setText("cruise-energy-label", state.energy ?? "");
    }
    if (!cruise) {
      delete scene.dataset.night;
      render({
        pace: "idle",
        title: t("小马在驿站等你"),
        story: t("选好项目和时长，准备第一趟巡航。出发后，可以在这里看 Agent 接力。"),
      });
      return [];
    }
    return [
      {
        cruise,
        update: (hint, now) => {
          const night = String(cruise.status === "running" && cruiseNight(now));
          if (scene.dataset.night !== night) scene.dataset.night = night;
          const state = cruiseScene(cruise, hint, now, reading());
          render(state, state.time ?? (hint.kind === "remaining" ? hint.text : ""));
        },
      },
    ];
  }
  return { show };
}
