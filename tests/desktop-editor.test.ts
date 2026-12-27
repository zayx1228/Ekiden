import { syntaxTree } from "@codemirror/language";
import { classHighlighter, highlightTree } from "@lezer/highlight";
import { describe, expect, it } from "vitest";
import { setLanguage } from "../src/i18n.js";
import { createSourceState, localizeSourceState, sourceLanguage } from "../src/desktop/editor.js";

describe("file syntax in the desktop editor", () => {
  it("preserves source edits, history and selection when changing the editor language", () => {
    const path = "测试.ts";
    const original = createSourceState(path, "const x = 1;", false, () => {});
    const edited = original.update({
      changes: { from: 10, to: 11, insert: "2" },
      selection: { anchor: 7 },
    }).state;
    expect(edited.phrase("Find")).toBe("查找");
    try {
      setLanguage("en", "zh-CN");
      const translated = localizeSourceState(edited, path);
      expect(translated.phrase("Find")).toBe("Find");
      expect(translated.sliceDoc()).toBe("const x = 2;");
      expect(translated.selection.main.anchor).toBe(7);
      expect(localizeSourceState(translated, path)).toBe(translated);
      setLanguage("zh-CN", "en");
      expect(localizeSourceState(translated, path).phrase("replace all")).toBe("全部替换");
    } finally {
      setLanguage("zh-CN", "zh-CN");
    }
  });
  it.each([false, true])(
    "parses EditorConfig sections, settings and values without changing CRLF (read-only %s)",
    (readOnly) => {
      const text =
        "# File\r\n[*.[ch]]\r\ntrim_trailing_whitespace = true\r\nindent_size = 2\r\n[*.md]\r\ntrim_trailing_whitespace = false\r\n";
      const state = createSourceState("nested/.editorconfig", text, readOnly, () => {});
      const tokens: Record<string, string[]> = {};
      highlightTree(syntaxTree(state), classHighlighter, (from, to, classes) => {
        (tokens[classes] ??= []).push(state.sliceDoc(from, to));
      });
      expect(tokens["tok-propertyName"]).toEqual([
        "trim_trailing_whitespace",
        "indent_size",
        "trim_trailing_whitespace",
      ]);
      expect(tokens["tok-heading"]).toEqual(["[*.[ch]]", "[*.md]"]);
      expect(tokens["tok-comment"]).toEqual(["# File"]);
      expect(tokens["tok-bool"]).toEqual(["true", "false"]);
      expect(tokens["tok-number"]).toEqual(["2"]);
      const pos = state.doc.line(6).from + 7;
      const word = state.wordAt(pos)!;
      expect(state.sliceDoc(word.from, word.to)).toBe("trim_trailing_whitespace");
      expect(state.readOnly).toBe(readOnly);
      expect(state.sliceDoc()).toBe(text);
    },
  );
  it.each([
    ["a.INI", "INI"],
    ["nested\\Dockerfile.dev", "Dockerfile"],
    [".env.example", "Dotenv"],
    ["test.tsx", "TypeScript JSX"],
    ["main.cpp", "C++"],
    ["script.sql", "SQL"],
    ["tool.cs", "C#"],
    ["test.swift", "Swift"],
  ])("recognizes %s", (file, label) => {
    expect(sourceLanguage(file)?.label).toBe(label);
    expect(createSourceState(file, "example", false, () => {}).sliceDoc()).toBe("example");
  });
});
