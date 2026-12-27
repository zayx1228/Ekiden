/// <reference lib="dom" />

import { t } from "../i18n.js";
import { markdownHeadingSlug } from "../markdown-heading.js";
export { markdownHeadingSlug } from "../markdown-heading.js";
import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import go from "highlight.js/lib/languages/go";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import markdown from "highlight.js/lib/languages/markdown";
import powershell from "highlight.js/lib/languages/powershell";
import python from "highlight.js/lib/languages/python";
import rust from "highlight.js/lib/languages/rust";
import sql from "highlight.js/lib/languages/sql";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";
import MarkdownIt, { type MarkdownIt as MarkdownItInstance } from "markdown-it";
import { COPY_CODE_LABEL, attachCodeCopy } from "./code-copy.js";
import type { MarkdownImage } from "./document-images.js";
import { node } from "./elements.js";
import { tableScrollLabel } from "./ui-text.js";

for (const [name, grammar] of Object.entries({
  bash,
  css,
  diff,
  go,
  javascript,
  json,
  markdown,
  powershell,
  python,
  rust,
  sql,
  typescript,
  xml,
  yaml,
}))
  hljs.registerLanguage(name, grammar);

hljs.registerAliases(["tsx", "mts", "cts"], { languageName: "typescript" });
hljs.registerAliases(["mjs", "cjs"], { languageName: "javascript" });

const markdownOptions = {
  html: false,
  linkify: false,
  highlight: (text: string, language: string) =>
    text.length <= 64 * 1024 && hljs.getLanguage(language)
      ? hljs.highlight(text, { language, ignoreIllegals: true }).value
      : "",
};

const parser = new MarkdownIt(markdownOptions);

interface MarkdownEnvironment {
  [key: string]: unknown;
  [key: symbol]: unknown;
  documentImages?: MarkdownImage[];
}

function renderDocumentImagePlaceholder(images: MarkdownImage[], source: string, alt: string) {
  const imageIndex = images.length;
  images.push({ src: source, alt });
  return `<span class="document-image document-image-loading" data-document-image="${imageIndex}">${parser.utils.escapeHtml(alt || t("图片"))}</span>`;
}

// Treat workspace and Agent Markdown as document content. Remote images and navigation stay inert.
parser.renderer.rules.link_open = (tokens, index) => {
  const anchor = tokens[index]?.meta?.documentAnchor;
  return typeof anchor === "string"
    ? `<button type="button" class="document-link document-anchor" data-document-anchor="${parser.utils.escapeHtml(anchor)}">`
    : '<span class="document-link">';
};
parser.renderer.rules.link_close = (tokens, index) =>
  typeof tokens[index]?.meta?.documentAnchor === "string" ? "</button>" : "</span>";
parser.renderer.rules.image = (tokens, index, _options, env) => {
  const token = tokens[index];
  const alt = token?.content ?? "";
  const environment = env as MarkdownEnvironment;
  // Chat and Agent output never emit image sources; only document previews collect placeholders.
  const images = environment.documentImages;
  if (!images) return parser.utils.escapeHtml(alt);
  return renderDocumentImagePlaceholder(images, String(token?.attrGet("src") ?? ""), alt);
};
// Keep native table semantics while confining wide document tables to a focusable scroll region.
parser.renderer.rules.table_open = (tokens, index, options, env, self) => {
  const open = self.renderToken(tokens, index, options);
  if (env?.tableScroll !== true) return open;
  const label = parser.utils.escapeHtml(t(tableScrollLabel));
  return `<div class="table-scroll" tabindex="0" role="region" aria-label="${label}">${open}`;
};
parser.renderer.rules.table_close = (tokens, index, options, env, self) => {
  const close = self.renderToken(tokens, index, options);
  return env?.tableScroll === true ? close + "</div>" : close;
};

// Workbench document previews use a separate parser so rejected protocols still
// produce inert image tokens with their alt text; the shared parser stays untouched.
const documentParser = new MarkdownIt(markdownOptions);
documentParser.renderer = parser.renderer;
const normalizeDocumentLink = documentParser.normalizeLink.bind(documentParser);
const validateDocumentLink = documentParser.validateLink.bind(documentParser);
documentParser.normalizeLink = (url: string) => {
  const normalized = normalizeDocumentLink(url);
  return validateDocumentLink(normalized) ? normalized : "blocked:unsafe";
};

export function copyButton(text: string) {
  const copy = node("button", t(COPY_CODE_LABEL));
  copy.type = "button";
  copy.className = "button mini code-copy";
  copy.title = t(COPY_CODE_LABEL);
  copy.setAttribute("aria-live", "polite");
  attachCodeCopy(copy, text, (value) => window.ekiden.copy(value));
  return copy;
}

export interface MarkdownCodeBlock {
  language: string;
  code: string;
}

type MarkdownToken = ReturnType<typeof parser.parse>[number];

export interface MarkdownBodyOptions {
  documentNavigation?: boolean;
  tableScroll?: boolean;
}

function fenceLanguage(info: string) {
  return info.trim().split(/\s+/)[0] ?? "";
}

export function markdownDocumentAnchor(
  href: string | number | null | undefined,
  anchors: ReadonlySet<string>,
): string | undefined {
  if (typeof href !== "string" || !href.startsWith("#")) return undefined;
  const raw = href.slice(1);
  if (!raw || /%(?![0-9a-f]{2})/i.test(raw)) return undefined;
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return undefined;
  }
  if (!decoded || decoded.includes("%")) return undefined;
  return anchors.has(decoded) ? decoded : undefined;
}

function prepareDocumentAnchors(tokens: MarkdownToken[]) {
  const anchors = new Set<string>();
  const used = new Set<string>();
  const nextSuffix = new Map<string, number>();
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (token?.type !== "heading_open") continue;
    const inline = tokens[index + 1];
    if (inline?.type !== "inline") continue;
    const display = parser.renderer
      .renderInlineAsText(inline.children ?? [], parser.options, {})
      .trim();
    const base = markdownHeadingSlug(display);
    if (!base) continue;
    let suffix = nextSuffix.get(base) ?? 0;
    let slug = suffix === 0 ? base : `${base}-${suffix}`;
    while (used.has(slug)) slug = `${base}-${++suffix}`;
    nextSuffix.set(base, suffix + 1);
    used.add(slug);
    token.attrPush(["data-document-heading", slug]);
    anchors.add(slug);
  }
  if (!anchors.size) return;
  for (const token of tokens) {
    if (token.type !== "inline" || !token.children) continue;
    const opened: Array<MarkdownToken | undefined> = [];
    for (const child of token.children) {
      if (child.type === "link_open") {
        const anchor = markdownDocumentAnchor(child.attrGet("href"), anchors);
        if (anchor) child.meta = { ...(child.meta ?? {}), documentAnchor: anchor };
        opened.push(anchor ? child : undefined);
      } else if (child.type === "link_close") {
        const open = opened.pop();
        const anchor = open?.meta?.documentAnchor;
        if (typeof anchor === "string")
          child.meta = { ...(child.meta ?? {}), documentAnchor: anchor };
      }
    }
  }
}

function codeBlocksFromTokens(tokens: MarkdownToken[]): MarkdownCodeBlock[] {
  const blocks: MarkdownCodeBlock[] = [];
  for (const token of tokens) {
    if (token.type === "fence" || token.type === "code_block") {
      blocks.push({
        language: token.type === "fence" ? fenceLanguage(token.info) : "",
        code: token.content,
      });
    }
  }
  return blocks;
}

/** Extracts only fenced/block code bodies and languages from real Markdown parsing. */
export function markdownCodeBlocks(text: string): MarkdownCodeBlock[] {
  return codeBlocksFromTokens(parser.parse(text, {}));
}

/** Keeps ordinary user requests plain while rendering fenced code in place. */
export function hasFencedCode(text: string): boolean {
  return parser.parse(text, {}).some((token) => token.type === "fence");
}

function renderMarkdown(
  md: MarkdownItInstance,
  text: string,
  env: MarkdownEnvironment,
  options: MarkdownBodyOptions = {},
) {
  const article = node("article");
  article.className = "document";
  env.tableScroll = options.tableScroll === true;
  const tokens = md.parse(text, env);
  if (options.documentNavigation) prepareDocumentAnchors(tokens);
  const blocks = codeBlocksFromTokens(tokens);
  article.innerHTML = md.renderer.render(tokens, md.options, env);
  let index = 0;
  for (const code of article.querySelectorAll("pre > code")) {
    const pre = code.parentElement;
    const block = blocks[index++];
    if (!pre || !block) continue;
    const tools = node("div");
    tools.className = "code-tools";
    tools.append(
      node("span", block.language || code.className.replace(/^language-/, "") || t("代码")),
      copyButton(block.code),
    );
    pre.before(tools);
  }
  return article;
}

export function markdownBody(text: string, options: MarkdownBodyOptions = {}) {
  return renderMarkdown(parser, text, {}, options);
}

export interface MarkdownDocumentBody {
  article: HTMLElement;
  images: MarkdownImage[];
}

/** Document previews keep image references as inert placeholders until the workbench resolves them. */
export function markdownDocumentBody(text: string): MarkdownDocumentBody {
  const env: MarkdownEnvironment = { documentImages: [] };
  const article = renderMarkdown(documentParser, text, env, {
    documentNavigation: true,
    tableScroll: true,
  });
  return { article, images: env.documentImages ?? [] };
}
