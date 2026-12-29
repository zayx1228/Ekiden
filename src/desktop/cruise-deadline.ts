/// <reference lib="dom" />

import { t } from "../i18n.js";
import type { CruiseListing } from "../store.js";

/** Local-clock cadence for the cruise list's deadline hints. This timer only
 * recomputes labels from the data already on screen; it never queries data. */
export const CRUISE_DEADLINE_TICK_MS = 1_000;

export const CRUISE_DEADLINE_CLOSING_TEXT = "已到截止时间，当前轮收尾中";
export const CRUISE_DEADLINE_CLOSING_DETAIL = "不会再开启新轮";
export const CRUISE_DEADLINE_CANCELLED_TEXT = "已请求取消，正在停止当前轮";
export const CRUISE_DEADLINE_ENDED_TEXT = "本轮已结束";
export const CRUISE_DEADLINE_BLOCKED_TEXT = "本轮已受阻";
export const CRUISE_DEADLINE_UNKNOWN_TEXT = "无有效截止时间";

export type CruiseDeadlineHintKind =
  "remaining" | "closing" | "cancelled" | "ended" | "blocked" | "unknown";

export interface CruiseDeadlineHint {
  kind: CruiseDeadlineHintKind;
  text: string;
  detail?: string;
}

type CruiseDeadlineListing = Pick<CruiseListing, "status" | "deadline" | "cancelRequested">;
type CruiseWaitingStage = {
  waiting?: boolean;
  retry?: { deadline?: number };
  roundExpiresAt?: number;
};
export type CruiseDeadlineSource = CruiseDeadlineListing & { stage?: CruiseWaitingStage };

/** A first-plan wait stops at the cruise deadline even on an already-open page. */
export function cruiseWaitActive(stage: CruiseWaitingStage | undefined, now: number): boolean {
  if (stage?.waiting !== true) return false;
  const deadline = stage.retry?.deadline;
  return !(typeof deadline === "number" && Number.isFinite(deadline) && now >= deadline);
}

/** Parse the persisted ISO deadline without inventing one for missing or
 * malformed legacy values. */
export function parseCruiseDeadline(deadline: string | undefined): number | undefined {
  if (typeof deadline !== "string" || deadline.trim() === "") return undefined;
  const time = Date.parse(deadline);
  return Number.isFinite(time) ? time : undefined;
}

export function formatCruiseDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "";
  const totalSeconds = Math.floor(ms / 1_000);
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  const parts: string[] = [];
  if (hours > 0) parts.push(hours + t(" 小时"));
  if (minutes > 0) parts.push(minutes + t(" 分钟"));
  if (seconds > 0 || parts.length === 0) parts.push(seconds + t(" 秒"));
  return parts.join(" ");
}

function pad(value: number, width = 2): string {
  return String(value).padStart(width, "0");
}

/** Format an absolute deadline with the local clock fields, including the
 * date so a duration that crosses midnight shows the next day explicitly. */
export function formatCruiseDeadline(at: number): string {
  if (!Number.isFinite(at)) return "";
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return "";
  return (
    pad(date.getFullYear(), 4) +
    t("年") +
    pad(date.getMonth() + 1) +
    t("月") +
    pad(date.getDate()) +
    t("日 ") +
    pad(date.getHours()) +
    ":" +
    pad(date.getMinutes()) +
    ":" +
    pad(date.getSeconds())
  );
}

export function formatCruiseRemaining(remainingMs: number): string {
  const totalSeconds = Math.max(1, Math.ceil(remainingMs / 1_000));
  const days = Math.floor(totalSeconds / 86_400);
  const hours = Math.floor((totalSeconds % 86_400) / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  if (days > 0)
    return hours > 0
      ? t("剩余 ") + days + t(" 天 ") + hours + t(" 小时")
      : t("剩余 ") + days + t(" 天");
  if (hours > 0)
    return minutes > 0
      ? t("剩余 ") + hours + t(" 小时 ") + minutes + t(" 分钟")
      : t("剩余 ") + hours + t(" 小时");
  if (minutes > 0)
    return seconds > 0
      ? t("剩余 ") + minutes + t(" 分 ") + seconds + t(" 秒")
      : t("剩余 ") + minutes + t(" 分钟");
  return t("剩余 ") + seconds + t(" 秒");
}

/** Presentation priority: cancellation for a running round first, then the
 * deadline countdown/closing state, and never a closing claim for a finished
 * or blocked round. */
export function cruiseDeadlineHint(cruise: CruiseDeadlineSource, now: number): CruiseDeadlineHint {
  if (cruise.status === "running") {
    if (cruise.cancelRequested)
      return { kind: "cancelled", text: t(CRUISE_DEADLINE_CANCELLED_TEXT) };
    const deadline = parseCruiseDeadline(cruise.deadline);
    if (deadline === undefined || !Number.isFinite(now))
      return { kind: "unknown", text: t(CRUISE_DEADLINE_UNKNOWN_TEXT) };
    const cutoff = cruise.stage?.roundExpiresAt;
    const round =
      typeof cutoff === "number" &&
      Number.isSafeInteger(cutoff) &&
      cutoff > 0 &&
      Number.isFinite(new Date(cutoff).getTime()) &&
      !cruise.stage?.waiting
        ? cutoff > now
          ? t("本轮约剩 {0}", formatCruiseDuration(Math.ceil((cutoff - now) / 1000) * 1000))
          : t("本轮计时已到，等待状态更新")
        : undefined;
    if (now >= deadline)
      return {
        kind: "closing",
        text: t(CRUISE_DEADLINE_CLOSING_TEXT),
        detail: round ?? t(CRUISE_DEADLINE_CLOSING_DETAIL),
      };
    const remaining = formatCruiseRemaining(deadline - now);
    return round
      ? { kind: "remaining", text: t("巡航{0}", remaining), detail: round }
      : { kind: "remaining", text: remaining };
  }
  if (cruise.status === "blocked")
    return { kind: "blocked", text: t(CRUISE_DEADLINE_BLOCKED_TEXT) };
  return { kind: "ended", text: t(CRUISE_DEADLINE_ENDED_TEXT) };
}

export interface CruiseDeadlineHintElements {
  hint: HTMLElement;
  detail: HTMLElement;
}

export function applyCruiseDeadlineHint(
  elements: CruiseDeadlineHintElements,
  hint: CruiseDeadlineHint,
) {
  elements.hint.textContent = hint.text;
  elements.hint.dataset.kind = hint.kind;
  elements.hint.title = hint.detail ? hint.text + t("，") + hint.detail : hint.text;
  elements.detail.textContent = hint.detail ?? "";
  elements.detail.hidden = hint.detail === undefined;
}

export interface CruiseDeadlineTarget {
  cruise: CruiseDeadlineSource;
  update(hint: CruiseDeadlineHint, now: number): void;
}

/** One local-clock timer for whichever cruise rows are currently displayed.
 * `replace` owns the complete lifecycle so rerenders, history switches and
 * closing the dialog cannot leave a second timer or stale row targets. */
export class CruiseDeadlineClock {
  private timer: ReturnType<typeof setInterval> | undefined;
  private targets: readonly CruiseDeadlineTarget[] = [];
  private readonly now: () => number;

  constructor(now: () => number = () => Date.now()) {
    this.now = now;
  }

  replace(targets: readonly CruiseDeadlineTarget[]) {
    this.stopTimer();
    this.targets = [...targets];
    this.refresh();
    if (this.targets.length > 0)
      this.timer = setInterval(() => this.refresh(), CRUISE_DEADLINE_TICK_MS);
  }

  stop() {
    this.stopTimer();
    this.targets = [];
  }

  refresh() {
    const now = this.now();
    for (const target of this.targets) target.update(cruiseDeadlineHint(target.cruise, now), now);
    this.targets = this.targets.filter(
      ({ cruise }) =>
        !cruise.cancelRequested &&
        (cruise.status === "running" ||
          (cruise.status === "blocked" && cruiseWaitActive(cruise.stage, now))),
    );
    if (this.targets.length === 0) this.stopTimer();
  }

  private stopTimer() {
    if (this.timer === undefined) return;
    clearInterval(this.timer);
    this.timer = undefined;
  }
}
