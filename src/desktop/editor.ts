/// <reference lib="dom" />

import { locale, t } from "../i18n.js";
import { css } from "@codemirror/lang-css";
import { html } from "@codemirror/lang-html";
import { javascript } from "@codemirror/lang-javascript";
import { json } from "@codemirror/lang-json";
import { markdown } from "@codemirror/lang-markdown";
import { python } from "@codemirror/lang-python";
import { yaml } from "@codemirror/lang-yaml";
import { StreamLanguage, syntaxHighlighting } from "@codemirror/language";
import { c, cpp, csharp, java, kotlin } from "@codemirror/legacy-modes/mode/clike";
import { dockerFile } from "@codemirror/legacy-modes/mode/dockerfile";
import { properties } from "@codemirror/legacy-modes/mode/properties";
import { standardSQL } from "@codemirror/legacy-modes/mode/sql";
import { swift } from "@codemirror/legacy-modes/mode/swift";
import { go } from "@codemirror/legacy-modes/mode/go";
import { powerShell } from "@codemirror/legacy-modes/mode/powershell";
import { rust } from "@codemirror/legacy-modes/mode/rust";
import { shell } from "@codemirror/legacy-modes/mode/shell";
import { toml } from "@codemirror/legacy-modes/mode/toml";
import { xml } from "@codemirror/legacy-modes/mode/xml";
import { highlightSelectionMatches } from "@codemirror/search";
import { Compartment, EditorState, Prec } from "@codemirror/state";
import { keymap, type ViewUpdate } from "@codemirror/view";
import { classHighlighter } from "@lezer/highlight";
import { basicSetup, EditorView } from "codemirror";

const javascriptModes = {
  ts: { typescript: true, jsx: false },
  tsx: { typescript: true, jsx: true },
  js: { typescript: false, jsx: false },
  jsx: { typescript: false, jsx: true },
};
const ts = () => javascript(javascriptModes.ts);
const js = () => javascript(javascriptModes.js);
const bash = () => StreamLanguage.define(shell);
const htmlSource = () => html();
const xmlSource = () => StreamLanguage.define(xml);
const markdownSource = () => markdown();
// EditorConfig globs can contain bracket expressions. Treat the complete
// section as a token and never split a key at an underscore or a hyphen.
const ini = StreamLanguage.define({
  name: "ini",
  languageData: { commentTokens: { line: "#" }, wordChars: "-" },
  token(stream) {
    if (stream.eatSpace()) return null;
    if (stream.match(/^[#;].*/)) return "comment";
    if (stream.match(/^\[.*\]/)) return "heading";
    if (stream.match(/^[^\s=:]+(?=\s*[=:])/)) return "propertyName";
    if (stream.eat(/[=:]/)) return "operator";
    if (stream.match(/^(?:true|false|unset)\b/i)) return "bool";
    if (stream.match(/^\d+\b/)) return "number";
    stream.skipToEnd();
    return "string";
  },
});
const cppSource = () => StreamLanguage.define(cpp);
const languages = new Map([
  ["editorconfig", { label: "EditorConfig", load: () => ini }],
  ["ini", { label: "INI", load: () => ini }],
  ["gitconfig", { label: "Git Config", load: () => ini }],
  ["properties", { label: "Properties", load: () => StreamLanguage.define(properties) }],
  ["dockerfile", { label: "Dockerfile", load: () => StreamLanguage.define(dockerFile) }],
  ["c", { label: "C", load: () => StreamLanguage.define(c) }],
  ["h", { label: "C/C++", load: cppSource }],
  ["cc", { label: "C++", load: cppSource }],
  ["cpp", { label: "C++", load: cppSource }],
  ["hpp", { label: "C++", load: cppSource }],
  ["cs", { label: "C#", load: () => StreamLanguage.define(csharp) }],
  ["java", { label: "Java", load: () => StreamLanguage.define(java) }],
  ["kt", { label: "Kotlin", load: () => StreamLanguage.define(kotlin) }],
  ["swift", { label: "Swift", load: () => StreamLanguage.define(swift) }],
  ["sql", { label: "SQL", load: () => StreamLanguage.define(standardSQL) }],
  ["jsonc", { label: "JSON with Comments", load: js }],
  ["zsh", { label: "Zsh", load: bash }],
  ["env", { label: "Dotenv", load: bash }],
  ["ts", { label: "TypeScript", load: ts }],
  ["cts", { label: "TypeScript", load: ts }],
  ["mts", { label: "TypeScript", load: ts }],
  ["tsx", { label: "TypeScript JSX", load: () => javascript(javascriptModes.tsx) }],
  ["js", { label: "JavaScript", load: js }],
  ["mjs", { label: "JavaScript", load: js }],
  ["cjs", { label: "JavaScript", load: js }],
  ["jsx", { label: "JavaScript JSX", load: () => javascript(javascriptModes.jsx) }],
  ["json", { label: "JSON", load: () => json() }],
  ["html", { label: "HTML", load: htmlSource }],
  ["htm", { label: "HTML", load: htmlSource }],
  ["css", { label: "CSS", load: () => css() }],
  ["xml", { label: "XML", load: xmlSource }],
  ["svg", { label: "SVG", load: xmlSource }],
  ["md", { label: "Markdown", load: markdownSource }],
  ["markdown", { label: "Markdown", load: markdownSource }],
  ["mdown", { label: "Markdown", load: markdownSource }],
  ["py", { label: "Python", load: () => python() }],
  ["yaml", { label: "YAML", load: () => yaml() }],
  ["yml", { label: "YAML", load: () => yaml() }],
  ["sh", { label: "Shell", load: bash }],
  ["bash", { label: "Shell", load: bash }],
  ["ps1", { label: "PowerShell", load: () => StreamLanguage.define(powerShell) }],
  ["go", { label: "Go", load: () => StreamLanguage.define(go) }],
  ["rs", { label: "Rust", load: () => StreamLanguage.define(rust) }],
  ["toml", { label: "TOML", load: () => StreamLanguage.define(toml) }],
]);

export function sourceLanguage(path: string) {
  const file = path.split(/[\\/]/).at(-1)?.toLowerCase() ?? "";
  if (file.startsWith(".env.")) return languages.get("env");
  if (file.startsWith("dockerfile.")) return languages.get("dockerfile");
  return languages.get(file.split(".").at(-1) ?? "");
}

// CodeMirror translates its own search panels, fold controls and screen-reader
// announcements through the EditorState.phrases facet.
const phrases = {
  en: {},
  "zh-CN": {
    Find: "查找",
    Replace: "替换",
    next: "下一个",
    previous: "上一个",
    all: "全部",
    close: "关闭",
    "match case": "区分大小写",
    regexp: "正则表达式",
    "by word": "全字匹配",
    replace: "替换",
    "replace all": "全部替换",
    "Go to line": "跳转到行",
    go: "跳转",
    "current match": "当前匹配",
    "on line": "行号",
    "replaced match on line $": "已替换第 $ 行的匹配项",
    "replaced $ matches": "已替换 $ 个匹配项",
    "Control character": "控制字符",
    "Fold line": "折叠行",
    "Unfold line": "展开行",
    "Folded lines": "已折叠行",
    "Unfolded lines": "已展开行",
    to: "至",
    "folded code": "已折叠的代码",
    unfold: "展开",
  },
};
const languageSettings = new Compartment();
function sourceLabels(path: string, readOnly: boolean) {
  return [
    EditorState.phrases.of(phrases[locale]),
    EditorView.contentAttributes.of({
      "aria-label": (readOnly ? t("查看 ") : t("编辑 ")) + path,
      tabindex: "0",
    }),
  ];
}

export function localizeSourceState(state: EditorState, path: string) {
  if (state.facet(EditorState.phrases).includes(phrases[locale])) return state;
  return state.update({ effects: languageSettings.reconfigure(sourceLabels(path, state.readOnly)) })
    .state;
}

export function createSourceState(
  path: string,
  text: string,
  readOnly: boolean,
  update: (event: ViewUpdate) => void,
  onJumpToLine?: () => void,
) {
  // Use the file's separator for normal CRLF or CR documents. LF also preserves
  // literal CR characters already present in a mixed-ending file.
  const separator =
    text.includes("\r\n") && !text.replaceAll("\r\n", "").includes("\n")
      ? "\r\n"
      : !text.includes("\n") && text.includes("\r")
        ? "\r"
        : "\n";
  return EditorState.create({
    doc: text,
    extensions: [
      basicSetup,
      highlightSelectionMatches({
        highlightWordAroundCursor: true,
        wholeWords: true,
        maxMatches: 500,
      }),
      ...(onJumpToLine
        ? [
            Prec.high(
              keymap.of([
                {
                  key: "Ctrl-g",
                  run: (view) => {
                    if (view.dom.querySelector(".cm-search")) return false;
                    onJumpToLine();
                    return true;
                  },
                },
              ]),
            ),
          ]
        : []),
      sourceLanguage(path)?.load() ?? [],
      syntaxHighlighting(classHighlighter),
      EditorState.readOnly.of(readOnly),
      EditorView.editable.of(!readOnly),
      EditorState.lineSeparator.of(separator),
      languageSettings.of(sourceLabels(path, readOnly)),
      EditorView.updateListener.of(update),
    ],
  });
}
