import type { Preferences } from "./preferences.js";
import { english } from "./i18n-en.js";

type Message = keyof typeof english;
// Disambiguate a short Chinese label when the English translation depends on
// where it appears. The dialog action 关闭 means Close, the effort state means Off.
const chinese: Partial<Record<Message, string>> = {
  关闭推理: "关闭",
};
const singular: Partial<Record<Message, string>> = {
  "功能清单仍有 {0} 项未验收": "1 feature still needs verification",
  "结束时有 {0} 项未提交改动": "1 uncommitted change at completion",
  "额度受限 {0} 次": "1 limit reached",
  "断线 {0} 次": "1 disconnect",
  "会话失效 {0} 次": "1 lost session",
  "从检查点恢复 {0} 次": "1 restart from a checkpoint",
  "共 {0} 轮": "1 round",
  "本地提交 {0} 次": "1 local commit",
  "{0} 项待处理": "1 item needs attention",
  "{0} 项待核对": "1 open check",
  "其余 {0} 项成果": "1 more result",
  "{0} 项任务被跳过": "1 task skipped",
  "巡航交付了 {0} 项成果": "1 result delivered locally",
  "接手方已回复 {0} 次": "1 handoff with a reply",
  "恢复响应 {0} 次": "1 recovery",
  "还有 {0} 条未进入下一轮": "1 note left in the queue",
  "接手方已配置 {0} 个服务，实际可用性取决于当前账号。":
    "1 server configured for the recipient. Availability depends on the active account.",
  "{0} 个技能不可用，请核对挂载": "1 skill unavailable. Check your selection.",
  "已选 {0} 个文件": "1 file selected",
  "另有 {0} 个文件，详见提交差异。": "See the commit diff for 1 more file.",
  "最多 {0} 轮": "Limit of 1 round",
  "此前已完成 {0} 轮": "1 round completed earlier",
  "{0} 轮": "1 turn",
  "{0} 次提交": "1 commit",
  "这趟巡航已留下 {0} 次本地提交。": "This cruise made 1 local commit.",
  "{0} 趟巡航": "1 cruise",
  "{0} 个会话": "1 chat",
  "{0} 个已配置的模型": "1 configured model",
  "{0} 个可选模型": "1 available model",
  "{0} 个文件": "1 file",
  "{0} 条提交": "1 commit",
  "{0} 个冲突": "1 conflict",
};
export type Language = "zh-CN" | "en";
export let locale: Language = "zh-CN";

export function setLanguage(preference: Preferences["language"], system: string) {
  const next = preference === "system" ? (/^zh\b/i.test(system) ? "zh-CN" : "en") : preference;
  const changed = locale !== next;
  locale = next;
  return changed;
}

export function t(key: Message, ...values: unknown[]): string {
  return translate(locale, key, ...values);
}

export function translate(language: Language, key: Message, ...values: unknown[]): string {
  const message =
    language === "en" ? (values[0] === 1 && singular[key]) || english[key] : (chinese[key] ?? key);
  return values.length
    ? message.replace(/\{(\d+)\}/gu, (_, index: string) => String(values[Number(index)]))
    : message;
}

export function knownLabel(text: string): text is Message {
  return Object.hasOwn(english, text);
}
