/// <reference lib="dom" />
import { clipboardLimit } from "../text-limits.js";
import { t } from "../i18n.js";
import type { ChatHead } from "../store.js";
import { chatMarkdown } from "./chat-markdown.js";
import type { DesktopApi } from "./contracts.js";
import { actionButton, node } from "./elements.js";
import { field, sheet } from "./sheet.js";
import { chatTitle } from "./ui-text.js";

/** Preview the exact, editable clipboard text. Loading or cancelling never
 * touches the clipboard, the draft, the transcript or the reading position. */
export function previewChatCopy(api: DesktopApi, root: string, chat: ChatHead) {
  const { dialog, body, status, footer, report, run } = sheet(
    t("预览并复制 Markdown"),
    t("复制前可以删去敏感内容。这里的编辑不会更改原会话。"),
  );
  dialog.classList.add("chat-copy");
  const text = node("textarea");
  text.spellcheck = false;
  text.maxLength = clipboardLimit;
  const copy = actionButton(
    t("复制 Markdown"),
    () =>
      void run(async () => {
        await api.copy(text.value);
        dialog.close();
      }),
    "button primary",
    "Copy",
  );
  copy.disabled = true;
  text.oninput = () => {
    copy.disabled = !text.value.trim();
  };
  footer.append(
    actionButton(t("取消"), () => dialog.close()),
    copy,
  );
  status.textContent = t("正在加载…");
  async function load() {
    const page = await api.task(chat.id);
    if (!dialog.open) return;
    if (
      page.conversationId !== chat.conversationId ||
      page.status === "running" ||
      (chat.pendingFork ? !page.fork?.pending : page.conversation.at(-1)?.id !== chat.id)
    )
      throw new Error(t("会话已变化，请重新打开。"));
    const title = chatTitle(chat.conversationTitle);
    const markdown = await chatMarkdown(title, page, (before) => {
      if (!dialog.open) throw new Error(t("取消"));
      return api.earlierTurns({ root, chat: chat.conversationId, before });
    });
    if (!dialog.open) return;
    report();
    text.value = markdown;
    body.append(field(title, text));
    copy.disabled = !text.value.trim();
  }
  void load().catch((reason) => {
    if (dialog.open) report(reason);
  });
}
