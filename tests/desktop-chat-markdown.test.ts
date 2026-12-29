import { expect, it, vi } from "vitest";
import { clipboardLimit } from "../src/text-limits.js";
import { chatMarkdown } from "../src/desktop/chat-markdown.js";
import type { ConversationTurn } from "../src/desktop/contracts.js";
import { locale, setLanguage } from "../src/i18n.js";

function turn(id: string, request: string): ConversationTurn {
  return {
    id,
    request,
    primary: "codex",
    conversationId: "parent",
    conversationTitle: "private",
    status: "succeeded",
    phase: "done",
    mode: "agent",
    routing: undefined,
    transfer: undefined,
    tokens: undefined,
    cachedInput: 0,
    workers: [],
  };
}

it("copies the visible branch in order through the original right edge, excluding private metadata", async () => {
  const reply = "  **保留**  \n\n```ts\nconst x = 1;\n```";
  const current = {
    ...turn("three", "继续"),
    conversationId: "fork",
    actualPrimary: "opencode",
    answer: reply,
    message: "private",
    prediction: "private",
    command: "private",
    log: "private",
    accountLabels: { opencode: "private" },
  };
  const latest = { conversation: [current], hasEarlier: true };
  const earlier = vi.fn(async (before: string) => {
    if (before === "three") {
      current.answer = "late edit";
      latest.conversation.push({ ...current, id: "four" });
      return {
        conversation: [{ ...turn("two", "分支点"), implementation: "改动", review: "通过" }],
        hasEarlier: true,
      };
    }
    return {
      conversation: [
        { ...turn("one", "开始"), primary: "codex-local-0123456789abcdef", answer: "完成" },
      ],
    };
  });
  expect(await chatMarkdown("记录\n# 标题", latest, earlier)).toBe(
    "# 记录 \\# 标题\n\n## 用户\n\n开始\n\n## Codex\n\n完成\n\n## 用户\n\n分支点\n\n## 实施结果\n\n改动\n\n## 审查\n\n通过\n\n## 用户\n\n继续\n\n## OpenCode\n\n" +
      reply +
      "\n",
  );
  expect(earlier.mock.calls).toEqual([["three"], ["two"]]);
});

it("refuses a missing or repeated page instead of returning a partial chat", async () => {
  const latest = { conversation: [turn("one", "开始")], hasEarlier: true };
  for (const page of [{ conversation: [] }, latest]) {
    const earlier = vi.fn(async () => page);
    await expect(chatMarkdown("", latest, earlier)).rejects.toThrow("完整读取");
    expect(earlier).toHaveBeenCalledTimes(1);
  }
  await expect(chatMarkdown("", { conversation: [] }, vi.fn())).rejects.toThrow("暂无可复制");
});

it("copies each mid-turn correction as its own user message, without internal handbacks", async () => {
  const current = turn("one", "改成蓝色");
  current.orchestration = {
    stage: "done",
    plan: { kind: "quick", summary: "private plan" },
    history: [
      { reason: "steer", steer: "保留背景", progress: "private notes" },
      { reason: "blocked", progress: "private report", steer: "not a user" },
      { reason: "steer", steer: "只改按钮", progress: "private notes" },
    ],
  };
  current.answer = "已调整按钮。";
  expect(await chatMarkdown("主题", { conversation: [current] }, vi.fn())).toBe(
    "# 主题\n\n## 用户\n\n改成蓝色\n\n## 用户\n\n保留背景\n\n## 用户\n\n只改按钮\n\n## Codex\n\n已调整按钮。\n",
  );
});

it("counts the full localized Markdown against the clipboard limit without truncation", async () => {
  const previous = locale;
  setLanguage("en", "en");
  try {
    const prefix = "# Chat\n\n## User\n\n";
    const prompt = "🎉"
      .repeat(Math.floor((clipboardLimit - prefix.length - 1) / 2))
      .padEnd(clipboardLimit - prefix.length - 1, "x");
    const latest = { conversation: [turn("one", prompt)], hasEarlier: false };
    const earlier = vi.fn();
    expect(await chatMarkdown("", latest, earlier)).toBe(prefix + prompt + "\n");
    latest.conversation[0]!.request += "x";
    latest.hasEarlier = true;
    await expect(chatMarkdown("", latest, earlier)).rejects.toThrow("clipboard limit");
    expect(earlier).not.toHaveBeenCalled();
  } finally {
    setLanguage(previous, previous);
  }
});
