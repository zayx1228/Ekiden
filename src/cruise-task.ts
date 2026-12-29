import { english } from "./i18n-en.js";
import { locale } from "./i18n.js";

// Planners may classify an empty step. A classification never certifies a delivery.
export const noTaskReasons = ["insufficient-evidence", "already-covered", "low-impact"] as const;
export type NoTaskReason = (typeof noTaskReasons)[number];

const noTaskLabels = {
  "insufficient-evidence": "规划者无法核实问题，本轮未运行验证。请附上复现步骤和预期结果。",
  "already-covered": "规划者认为已有改动覆盖了目标，本轮未运行验证。请核对验收条件。",
  "low-impact": "规划者判断剩余改动收益有限，本轮未运行验证。可补充实际影响。",
} as const satisfies Record<NoTaskReason, keyof typeof english>;

export function noTaskMessage(reason?: NoTaskReason, language = locale) {
  if (!reason || !Object.hasOwn(noTaskLabels, reason)) return;
  const label = noTaskLabels[reason];
  return language === "en" ? english[label] : label;
}

/** Shared task limits and counting rules for the CLI and desktop cruise form. */
export const CRUISE_TASK_MAX_LENGTH = 4000;
export const ACCEPTANCE_MAX_LENGTH = 800;
export const DECISION_MAX_LENGTH = 400;
export const CHANNEL_MESSAGE_LIMIT = 1500;
export const CRUISE_TASK_HINT_THRESHOLD = 400;

export interface CruiseTaskCheck {
  /** The task as the backend will store it: outer whitespace trimmed. */
  trimmed: string;
  /** Unicode code points, matching the backend Zod `.max()` counting rule. */
  length: number;
  remaining: number;
  overBy: number;
  empty: boolean;
  tooLong: boolean;
  hasNul: boolean;
  valid: boolean;
}

/** Count code points like the backend schema: an emoji surrogate pair counts once. */
export function countCodePoints(value: string): number {
  let count = 0;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff && index + 1 < value.length) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) index++;
    }
    count++;
  }
  return count;
}

export function inspectCruiseTask(value: string): CruiseTaskCheck {
  const trimmed = value.trim();
  const length = countCodePoints(trimmed);
  const remaining = CRUISE_TASK_MAX_LENGTH - length;
  const tooLong = remaining < 0;
  const empty = length === 0;
  const hasNul = trimmed.includes("\0");
  return {
    trimmed,
    length,
    remaining,
    overBy: tooLong ? -remaining : 0,
    empty,
    tooLong,
    hasNul,
    valid: !empty && !tooLong && !hasNul,
  };
}
