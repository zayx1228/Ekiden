import { readFileSync } from "node:fs";

import { afterEach, expect, it, vi } from "vitest";

import {
  COPIED_CODE_LABEL,
  COPY_CODE_FAILED_LABEL,
  COPY_CODE_LABEL,
  COPY_FAILURE_MS,
  COPY_FEEDBACK_MS,
  COPYING_CODE_LABEL,
  disposeCodeCopiesWhere,
  type CodeCopyButton,
} from "../src/desktop/code-copy.js";
import { copyButton, hasFencedCode, markdownCodeBlocks } from "../src/desktop/markup.js";

class FakeButton implements CodeCopyButton {
  textContent: string | null = "";
  title = "";
  dataset: Record<string, string | undefined> = {};
  isConnected = true;
  type = "";
  className = "";
  readonly attributes = new Map<string, string>();
  private readonly listeners = new Map<string, Array<() => void>>();

  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }

  addEventListener(type: "click", listener: () => void) {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  click() {
    for (const listener of [...(this.listeners.get("click") ?? [])]) listener();
  }
}

function installDom(copy?: (text: string) => Promise<void>) {
  const created: FakeButton[] = [];
  const ekiden: { copy?: (text: string) => Promise<void> } = {};
  if (copy) ekiden.copy = copy;
  vi.stubGlobal("document", {
    createElement: () => {
      const button = new FakeButton();
      created.push(button);
      return button;
    },
  });
  vi.stubGlobal("window", { ekiden });
  return { created, ekiden };
}

async function settle() {
  for (let index = 0; index < 4; index++) await Promise.resolve();
}

afterEach(() => {
  disposeCodeCopiesWhere(() => true);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("extracts only code block bodies through the real Markdown parser", () => {
  const firstCode = 'const 中文 = "特殊 <&> \\n";\n\n  // 缩进保留\n  return 中文;';
  const secondCode = "print('你好')\n\n    indented inside";
  const markdown = [
    "普通正文，行内代码 `inline()` 和 `复制代码` 都不应生成复制按钮。",
    "",
    '```ts title="示例"',
    firstCode,
    "```",
    "",
    "~~~python",
    secondCode,
    "~~~",
    "",
    "    indented block",
    "      second line",
  ].join("\n");

  const blocks = markdownCodeBlocks(markdown);
  expect(blocks).toHaveLength(3);
  expect(blocks.map((block) => block.language)).toEqual(["ts", "python", ""]);
  expect(blocks[0]?.code.startsWith(firstCode)).toBe(true);
  expect(blocks[1]?.code.startsWith(secondCode)).toBe(true);
  expect(blocks[2]?.code).toContain("indented block\n  second line");
  for (const block of blocks) {
    expect(block.code).not.toContain("```");
    expect(block.code).not.toContain("~~~");
    expect(block.code).not.toContain("language-");
    expect(block.code).not.toContain("复制代码");
    expect(block.code).not.toContain("<span");
  }
  expect(markdownCodeBlocks("普通正文 `inline()` 与 `复制代码` 不产生代码块")).toEqual([]);
  expect(hasFencedCode(markdown)).toBe(true);
  expect(hasFencedCode("仅普通正文 `inline()` 与 `复制代码`")).toBe(false);
});

it("extracts fenced code from user requests without copying inline code", () => {
  const request = [
    "请修复这段代码：",
    "",
    "```ts",
    'const 值 = "中文";',
    "  return 值;",
    "```",
    "",
    "补充说明 `inline()` 不生成复制按钮。",
  ].join("\n");
  expect(hasFencedCode(request)).toBe(true);
  const blocks = markdownCodeBlocks(request);
  expect(blocks).toHaveLength(1);
  expect(blocks[0]?.language).toBe("ts");
  expect(blocks[0]?.code.startsWith('const 值 = "中文";\n  return 值;')).toBe(true);
  expect(blocks[0]?.code).not.toContain("inline()");
});

it("wires the real copy button click to the clipboard with success feedback and reset", async () => {
  vi.useFakeTimers();
  const code = 'const 中文 = "特殊 <&> \\n";\n\n  return 中文;';
  const resolvers: Array<() => void> = [];
  const copy = vi.fn(
    (text: string) =>
      new Promise<void>((resolve) => {
        expect(text).toBe(code);
        resolvers.push(() => resolve(undefined));
      }),
  );
  const { created } = installDom(copy);
  const button = copyButton(code) as unknown as FakeButton;

  expect(created).toHaveLength(1);
  expect(created[0]).toBe(button);
  expect(button.type).toBe("button");
  expect(button.className).toContain("code-copy");
  expect(button.textContent).toBe(COPY_CODE_LABEL);
  expect(button.title).toBe(COPY_CODE_LABEL);
  expect(button.dataset.state).toBe("idle");
  expect(button.attributes.get("aria-live")).toBe("polite");

  button.click();
  expect(copy).toHaveBeenCalledTimes(1);
  expect(copy).toHaveBeenCalledWith(code);
  expect(button.textContent).toBe(COPYING_CODE_LABEL);
  expect(button.dataset.state).toBe("pending");

  resolvers[0]?.();
  await settle();
  expect(button.textContent).toBe(COPIED_CODE_LABEL);
  expect(button.dataset.state).toBe("success");

  await vi.advanceTimersByTimeAsync(COPY_FEEDBACK_MS - 1);
  expect(button.textContent).toBe(COPIED_CODE_LABEL);
  await vi.advanceTimersByTimeAsync(1);
  expect(button.textContent).toBe(COPY_CODE_LABEL);
  expect(button.dataset.state).toBe("idle");
});

it("reports Chinese failure feedback for rejected or missing clipboard access and retries", async () => {
  vi.useFakeTimers();
  const { ekiden } = installDom();
  const button = copyButton("失败后重试") as unknown as FakeButton;

  button.click();
  await settle();
  expect(button.textContent).toBe(COPY_CODE_FAILED_LABEL);
  expect(button.textContent).toContain("复制失败");
  expect(button.dataset.state).toBe("error");
  expect(button.textContent).not.toBe(COPIED_CODE_LABEL);
  await vi.advanceTimersByTimeAsync(COPY_FAILURE_MS);
  expect(button.textContent).toBe(COPY_CODE_LABEL);
  expect(button.dataset.state).toBe("idle");

  let attempts = 0;
  const copy = vi.fn(async () => {
    attempts++;
    if (attempts === 1) throw new Error("剪贴板拒绝写入");
  });
  ekiden.copy = copy;
  button.click();
  await settle();
  expect(copy).toHaveBeenCalledTimes(1);
  expect(button.textContent).toBe(COPY_CODE_FAILED_LABEL);
  expect(button.textContent).not.toBe(COPIED_CODE_LABEL);

  button.click();
  await settle();
  expect(copy).toHaveBeenCalledTimes(2);
  expect(button.textContent).toBe(COPIED_CODE_LABEL);
  expect(button.dataset.state).toBe("success");
});

it("ignores stale async results and timers when the same block is copied again", async () => {
  vi.useFakeTimers();
  const pending: Array<PromiseWithResolvers<void>> = [];
  const copy = vi.fn(() => {
    const deferred = Promise.withResolvers<void>();
    pending.push(deferred);
    return deferred.promise;
  });
  installDom(copy);
  const button = copyButton("重复复制") as unknown as FakeButton;

  button.click();
  button.click();
  expect(pending).toHaveLength(2);
  pending[1]?.resolve(undefined);
  await settle();
  expect(button.textContent).toBe(COPIED_CODE_LABEL);
  expect(button.dataset.state).toBe("success");

  pending[0]?.reject(new Error("late failure"));
  await settle();
  expect(button.textContent).toBe(COPIED_CODE_LABEL);
  expect(button.dataset.state).toBe("success");

  button.click();
  expect(pending).toHaveLength(3);
  await vi.advanceTimersByTimeAsync(COPY_FEEDBACK_MS + 100);
  expect(button.textContent).toBe(COPYING_CODE_LABEL);
  expect(button.dataset.state).toBe("pending");

  pending[2]?.reject(new Error("denied"));
  await settle();
  expect(button.textContent).toBe(COPY_CODE_FAILED_LABEL);
  expect(button.dataset.state).toBe("error");

  button.click();
  expect(pending).toHaveLength(4);
  pending[3]?.resolve(undefined);
  await settle();
  expect(button.textContent).toBe(COPIED_CODE_LABEL);
  await vi.advanceTimersByTimeAsync(COPY_FEEDBACK_MS);
  expect(button.textContent).toBe(COPY_CODE_LABEL);
});

it("keeps feedback and timers independent for multiple code blocks in one message", async () => {
  vi.useFakeTimers();
  const requests: Array<{ text: string; deferred: PromiseWithResolvers<void> }> = [];
  const copy = vi.fn((text: string) => {
    const deferred = Promise.withResolvers<void>();
    requests.push({ text, deferred });
    return deferred.promise;
  });
  installDom(copy);
  const firstCode = "const first = 1;\n  return first;";
  const secondCode = 'print("第二个")\n\n  indented';
  const first = copyButton(firstCode) as unknown as FakeButton;
  const second = copyButton(secondCode) as unknown as FakeButton;

  first.click();
  second.click();
  expect(requests.map((request) => request.text)).toEqual([firstCode, secondCode]);

  requests[0]?.deferred.resolve(undefined);
  await settle();
  expect(first.textContent).toBe(COPIED_CODE_LABEL);
  expect(second.textContent).toBe(COPYING_CODE_LABEL);
  expect(second.dataset.state).toBe("pending");

  requests[1]?.deferred.reject(new Error("denied"));
  await settle();
  expect(first.textContent).toBe(COPIED_CODE_LABEL);
  expect(second.textContent).toBe(COPY_CODE_FAILED_LABEL);
  expect(second.dataset.state).toBe("error");

  await vi.advanceTimersByTimeAsync(COPY_FEEDBACK_MS);
  expect(first.textContent).toBe(COPY_CODE_LABEL);
  expect(second.textContent).toBe(COPY_CODE_FAILED_LABEL);
  await vi.advanceTimersByTimeAsync(COPY_FAILURE_MS - COPY_FEEDBACK_MS);
  expect(second.textContent).toBe(COPY_CODE_LABEL);
});

it("cancels stale feedback on rerender and session switch without touching new blocks", async () => {
  vi.useFakeTimers();
  const requests: Array<PromiseWithResolvers<void>> = [];
  const copy = vi.fn(() => {
    const deferred = Promise.withResolvers<void>();
    requests.push(deferred);
    return deferred.promise;
  });
  installDom(copy);
  const oldSuccess = copyButton("旧消息代码") as unknown as FakeButton;
  const oldPending = copyButton("旧消息第二块") as unknown as FakeButton;
  oldSuccess.click();
  requests[0]?.resolve(undefined);
  await settle();
  expect(oldSuccess.textContent).toBe(COPIED_CODE_LABEL);
  oldPending.click();
  expect(requests).toHaveLength(2);

  const oldButtons = new Set<CodeCopyButton>([oldSuccess, oldPending]);
  disposeCodeCopiesWhere((button) => oldButtons.has(button));

  const next = copyButton("新消息代码") as unknown as FakeButton;
  next.click();
  expect(requests).toHaveLength(3);
  await vi.advanceTimersByTimeAsync(COPY_FEEDBACK_MS + 50);
  expect(next.textContent).toBe(COPYING_CODE_LABEL);
  expect(next.dataset.state).toBe("pending");

  requests[1]?.reject(new Error("late failure"));
  await settle();
  expect(oldPending.textContent).not.toBe(COPY_CODE_FAILED_LABEL);
  expect(next.textContent).toBe(COPYING_CODE_LABEL);
  expect(next.dataset.state).toBe("pending");

  requests[2]?.resolve(undefined);
  await settle();
  expect(next.textContent).toBe(COPIED_CODE_LABEL);
  expect(next.dataset.state).toBe("success");
});

it("keeps long code scrollable and the copy control reachable", () => {
  const css = readFileSync(new URL("../desktop/styles.css", import.meta.url), "utf8");

  expect(css).toMatch(/\.code-tools\s*\{[^}]*min-width:\s*0/);
  expect(css).toMatch(/\.code-tools > span\s*\{[^}]*text-overflow:\s*ellipsis/);
  expect(css).toMatch(/\.code-tools \.code-copy\s*\{[^}]*flex:\s*none/);
  expect(css).toMatch(/\.document pre\s*\{[^}]*overflow:\s*auto/);
  expect(css).toMatch(/\.document pre\s*\{[^}]*user-select:\s*text/);
  expect(css).not.toMatch(/\.code-tools\s*\{[^}]*position:\s*(absolute|fixed)/);
});
