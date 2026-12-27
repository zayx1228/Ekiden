/// <reference lib="dom" />

import { afterEach, expect, it, vi } from "vitest";
import { mountComposerReferences } from "../src/desktop/composer-references.js";
import { installFakeDom } from "./helpers/desktop-dom.js";

afterEach(() => vi.unstubAllGlobals());

function setup() {
  const { doc } = installFakeDom();
  const dialog = doc.register("reference-dialog", "dialog");
  const filter = doc.register("reference-filter", "input");
  const results = doc.register("reference-results");
  const attach = doc.register("attach", "button");
  const close = doc.register("close-reference", "button");
  const input = Object.assign(doc.register("task", "textarea"), {
    selectionStart: 0,
    selectionEnd: 0,
    maxLength: 8000,
    setRangeText: vi.fn(),
    dispatchEvent: vi.fn(),
  });
  const context = { chat: "draft:a", root: "ws-a" };
  const fileIndex = vi.fn(async (_root?: string) => ["docs/my plan.md", "src/app.ts"]);
  mountComposerReferences(
    { fileIndex },
    input as unknown as HTMLTextAreaElement,
    () => context.chat,
    () => context.root,
  );
  return { doc, dialog, filter, results, attach, close, input, context, fileIndex };
}

it.each(["resolve", "reject"] as const)(
  "ignores an obsolete file index on %s after reopening",
  async (result) => {
    const { attach, close, context, results, filter, fileIndex } = setup();
    const old = Promise.withResolvers<string[]>();
    fileIndex.mockReturnValueOnce(old.promise);
    attach.click();
    close.click();
    context.root = "ws-b";
    attach.click();
    filter.value = "app";
    filter.dispatch("input");
    expect(results.textContent).toBe("正在读取文件…");
    await Promise.resolve();
    expect(fileIndex.mock.calls).toEqual([["ws-a"], ["ws-b"]]);
    expect(results.textContent).toBe("src/app.ts");
    if (result === "resolve") old.resolve(["private-app.md"]);
    else old.reject(new Error("old project"));
    await Promise.resolve();
    expect(results.textContent).toBe("src/app.ts");
    filter.value = "";
    filter.dispatch("input");
    expect(results.querySelectorAll("button")).toHaveLength(2);
  },
);

it.each(["chat", "root"] as const)(
  "prevents stale references after a change of %s",
  async (field) => {
    const { dialog, attach, context, filter, input } = setup();
    attach.click();
    await Promise.resolve();
    context[field] = "another";
    filter.dispatch("keydown", { key: "Enter" });
    expect(dialog.open).toBe(false);
    expect(input.setRangeText).not.toHaveBeenCalled();
  },
);

it("lets the IME finish and navigates file rows without losing the search field", async () => {
  const { dialog, attach, filter, input, results, doc } = setup();
  attach.click();
  await Promise.resolve();
  const [first, second] = results.querySelectorAll("button");
  filter.dispatch("keydown", { key: "Enter", isComposing: true });
  filter.dispatch("keydown", { key: "Enter", keyCode: 229 });
  expect(input.setRangeText).not.toHaveBeenCalled();
  filter.dispatch("keydown", { key: "ArrowDown" });
  expect(doc.activeElement).toBe(first);
  first!.dispatch("keydown", { key: "ArrowDown" });
  expect(doc.activeElement).toBe(second);
  second!.dispatch("keydown", { key: "ArrowUp" });
  first!.dispatch("keydown", { key: "ArrowUp" });
  expect(doc.activeElement).toBe(filter);
  filter.dispatch("keydown", { key: "Enter" });
  expect(input.setRangeText).toHaveBeenCalledWith('@"docs/my plan.md" ', 0, 0, "end");
  expect(input.dispatchEvent).toHaveBeenCalledTimes(1);
  expect(dialog.open).toBe(false);
  expect(doc.activeElement).toBe(input);
});

it("checks the resulting length after replacing the selection and avoids duplicate errors", async () => {
  const { attach, input, results, dialog } = setup();
  input.maxLength = 24;
  input.value = "x".repeat(24);
  attach.click();
  await Promise.resolve();
  const row = results.querySelector("button")!;
  row.click();
  row.click();
  expect(dialog.open).toBe(true);
  expect(results.querySelectorAll("p")).toHaveLength(1);
  expect(input.setRangeText).not.toHaveBeenCalled();
  input.selectionEnd = 24;
  row.click();
  expect(input.setRangeText).toHaveBeenCalledWith('@"docs/my plan.md" ', 0, 24, "end");
});
