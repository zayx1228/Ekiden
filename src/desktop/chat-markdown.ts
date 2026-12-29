import { providerName } from "../account-identity.js";
import { chatMessages } from "../chat-orchestration.js";
import { clipboardLimit } from "../text-limits.js";
import { t } from "../i18n.js";
import type { ConversationPage, ConversationTurn } from "./contracts.js";

function heading(value: string) {
  return value
    .trim()
    .replace(/\s+/gu, " ")
    .replace(/[\\`*_#[\]<>~]/gu, "\\$&");
}

function speaker(turn: ConversationTurn) {
  return heading(providerName(turn.actualPrimary ?? turn.primary));
}

/** Traverse only the branch-aware pages supplied by the current chat. Format
 * each page before awaiting the next one so a live refresh cannot move the cut. */
export async function chatMarkdown(
  title: string,
  latest: ConversationPage,
  earlier: (before: string) => Promise<ConversationPage>,
): Promise<string> {
  const user = t("用户");
  const implementation = t("实施结果");
  const review = t("审查");
  const incomplete = t("无法完整读取会话，请刷新后重试。");
  const tooLarge = t("会话过长，超出剪贴板上限。请单独复制需要的回复。");
  const header = "# " + (heading(title) || t("会话")) + "\n";
  if (header.includes("\0")) throw new Error(incomplete);
  if (header.length > clipboardLimit) throw new Error(tooLarge);
  if (!latest.conversation.length && !latest.hasEarlier) throw new Error(t("暂无可复制的消息。"));
  const seen = new Set<string>();
  const turns: string[] = [];
  let remaining = clipboardLimit - header.length;
  let page = latest;
  for (;;) {
    const before = page.conversation[0]?.id;
    if (!before) throw new Error(incomplete);
    for (let i = page.conversation.length - 1; i >= 0; i--) {
      const turn = page.conversation[i]!;
      if (!turn.id || seen.has(turn.id)) throw new Error(incomplete);
      seen.add(turn.id);
      const parts = [
        ...chatMessages(turn).map((text) => [user, text] as const),
        [speaker(turn), turn.answer],
        [implementation, turn.implementation],
        [review, turn.review],
      ] as const;
      let block = "";
      for (const [label, text] of parts) {
        if (text) block += "\n## " + label + "\n\n" + text + "\n";
      }
      if (!block || block.includes("\0")) throw new Error(incomplete);
      remaining -= block.length;
      if (remaining < 0) throw new Error(tooLarge);
      turns.push(block);
    }
    if (!page.hasEarlier) return header + turns.reverse().join("");
    page = await earlier(before);
  }
}
