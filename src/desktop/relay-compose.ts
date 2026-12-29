import { validDeadline } from "../duration.js";
import { t } from "../i18n.js";
import type { MountOption, RelayPreview } from "../relay.js";

export interface CruiseSeed {
  task: string;
  /** Renderer-only draft binding. These fields are never part of the launch request. */
  draftKey?: string;
  saveDraft?(text: string): void;
  until?: number;
  duration?: string;
  skills?: MountOption[];
  fromWorktree?: boolean;
  /** A new worktree from the current HEAD, never the source chat's checkout. */
  preferWorktree?: boolean;
  fromChat?: boolean;
  customHandoff?: boolean;
  repeatRun?: string;
  /** Display-only. Never append a planner reply to the user’s instructions. */
  question?: string;
  teamId?: string;
  teamRevision?: number;
  editTeam?: boolean;
}

export const relayParts = [
  "goal",
  "decisions",
  "constraints",
  "progress",
  "remaining",
  "questions",
  "acceptance",
] as const;
export const optionalRelayParts = ["abandoned", "personal"] as const;
export type RelayPart = (typeof relayParts)[number] | (typeof optionalRelayParts)[number];

export function partTitle(key: RelayPart) {
  return {
    goal: t("原始目标"),
    decisions: t("已选方案"),
    abandoned: t("已放弃的尝试"),
    personal: t("可能包含私人信息"),
    constraints: t("用户约束"),
    progress: t("已有回复，需重新核实"),
    remaining: t("最近的要求"),
    questions: t("待确认的问题"),
    acceptance: t("验收条件"),
  }[key];
}

export function composeRelay(preview: RelayPreview, parts: readonly RelayPart[] = relayParts) {
  return parts
    .flatMap((key) => (preview[key] ? [partTitle(key) + "\n" + preview[key]] : []))
    .join("\n\n");
}

/** One discussion-to-work draft for both delivery and a cruise. Only move intact,
 * already visible sentences. Never promote omitted private text. */
export function composeImplementation(preview: RelayPreview) {
  const { discussion } = preview;
  if (!discussion?.length) return composeRelay(preview);
  const draft = { ...preview };
  const visible = new Set<string>();
  for (const key of ["goal", "constraints", "acceptance", "remaining"] as const) {
    draft[key] = preview[key]
      .split("\n")
      .filter((line) => {
        if (!discussion.includes(line)) return true;
        visible.add(line);
        return false;
      })
      .join("\n");
  }
  if (visible.size !== discussion.length) return composeRelay(preview);
  return [
    composeRelay(draft),
    t("上轮讨论请求（请核对哪些限制仍适用于实施）") + "\n" + discussion.join("\n"),
  ]
    .filter(Boolean)
    .join("\n\n");
}

function chineseNumber(value: string) {
  if (/^\d+$/.test(value)) return Number(value);
  const digits = "零一二三四五六七八九";
  const parts = value.replaceAll("两", "二").replaceAll("〇", "零").split("十");
  if (parts.length === 1) return parts[0]?.length === 1 ? digits.indexOf(parts[0]) : NaN;
  if (parts.length !== 2 || parts.some((part) => part.length > 1)) return NaN;
  const tens = parts[0] ? digits.indexOf(parts[0]) : 1;
  const ones = parts[1] ? digits.indexOf(parts[1]) : 0;
  return tens < 0 || ones < 0 ? NaN : tens * 10 + ones;
}

/** Suggestions only. An explicit start and the normal workspace checks are
 * mandatory. Use local calendar arithmetic, including daylight saving changes. */
export function cruiseIntent(
  text: string,
  now = Date.now(),
): Pick<CruiseSeed, "until" | "duration"> | undefined {
  if (!/巡航|疯跑|继续|运行|接着|做到|跑到|autopilot|cruise|keep working|continue/iu.test(text))
    return;
  if (
    /(?:不要|禁止|无需|取消|不用|别)\s*(?:自动)?(?:巡航|继续|疯跑|运行)|\b(?:do not|don't|stop|cancel)\s+(?:cruis\w*|working|autopilot|continu\w*)/iu.test(
      text,
    )
  )
    return;
  // Normalize common English word orders before interpreting the local time.
  // The draft still shows the user's original text.
  const clockText = text
    .replace(/\buntil\s+tomorrow\s+at\s+/iu, "until tomorrow ")
    .replace(
      /\buntil\s+(\d{1,2}(?::\d{2})?)(?:\s*([ap]m))?\s+tomorrow(?:\s+(morning|evening|afternoon))?\b/iu,
      (raw, hour: string, clock?: string, part?: string) => {
        const suffix = part ? (/^morning$/i.test(part) ? "am" : "pm") : clock;
        if (clock && part && clock.toLowerCase() !== suffix) return "";
        if (!suffix && !hour.includes(":")) return raw;
        return "until tomorrow " + hour + (suffix ? " " + suffix : "");
      },
    );
  const absolute =
    /(?:到|至|until\s+)\s*(明天早上|明天上午|明天晚上|明早|明晚|明天|今晚|今天|早上|下午|晚上|tomorrow\s+)?\s*([0-9]{1,2}|[零〇一二两三四五六七八九十]{1,3})(?:[点时](半|\d{1,2}分?)?|[:：](\d{2})|\s*([ap]m)\b)\s*([ap]m\b)?(?![\d:：])/iu.exec(
      clockText,
    );
  if (absolute) {
    const [, period = "", hour = "", part, minute, am, suffix] = absolute;
    let h = chineseNumber(hour);
    const m = part === "半" ? 30 : Number(minute ?? part?.replace("分", "") ?? 0);
    if (!Number.isInteger(h) || h < 0 || h > 23 || m < 0 || m > 59) return;
    const clock = (am ?? suffix)?.toLowerCase();
    if ((clock && (h === 0 || h > 12)) || (am && suffix)) return;
    if (clock === "am" && h === 12) h = 0;
    if ((clock === "pm" || /晚|下午/u.test(period)) && h < 12) h += 12;
    const date = new Date(now);
    if (/明|tomorrow/iu.test(period)) date.setDate(date.getDate() + 1);
    date.setHours(h, m, 0, 0);
    if (date.getTime() <= now && !/今天|今晚/u.test(period)) date.setDate(date.getDate() + 1);
    if (validDeadline(date.getTime(), now) && date.getHours() === h && date.getMinutes() === m)
      return { until: date.getTime() };
    return;
  }
  const relative =
    /(?<![\d.+\-一二两三四五六七八九十])(\d{1,4}|[一二两三四五六七八九十]{1,3})\s*(小时|分钟|hours?\b|minutes?\b|[hm]\b)/iu.exec(
      text,
    );
  if (
    !relative ||
    /^(?:\s*(?:\d+|[一二两三四五六七八九十]+)\s*(?:分|秒|m\b|s\b))|^\s*半/iu.test(
      text.slice(relative.index + relative[0].length),
    )
  )
    return;
  const quantity = chineseNumber(relative[1]!);
  if (quantity > 0) return { duration: quantity + (/小时|^h/iu.test(relative[2]!) ? "h" : "m") };
  return;
}

export function localMinute(value: number) {
  const date = new Date(value);
  const pair = (x: number) => String(x).padStart(2, "0");
  return (
    date.getFullYear() +
    "-" +
    pair(date.getMonth() + 1) +
    "-" +
    pair(date.getDate()) +
    "T" +
    pair(date.getHours()) +
    ":" +
    pair(date.getMinutes())
  );
}
