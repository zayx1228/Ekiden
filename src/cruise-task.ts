/** Shared task limits and counting rules for the CLI and desktop cruise form. */
export const CRUISE_TASK_MAX_LENGTH = 4000;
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
function countCodePoints(value: string): number {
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
