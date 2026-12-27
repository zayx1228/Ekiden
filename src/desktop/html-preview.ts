/// <reference lib="dom" />

import { t } from "../i18n.js";
import { ErrorCodes, html, parse, type DefaultTreeAdapterTypes } from "parse5";

import { node } from "./elements.js";
import { tableScrollLabel } from "./ui-text.js";

export const HTML_PREVIEW_INVALID_MESSAGE = "HTML 结构无法安全解析，已回退源码。";
export const HTML_PREVIEW_COMPLEX_MESSAGE = "HTML 结构过于复杂，已回退源码。";
export const HTML_PREVIEW_EMPTY_MESSAGE = "没有可安全预览的静态内容，已回退源码。";

export type HtmlPreviewResult = { ok: true; element: HTMLElement } | { ok: false; reason: string };

const MAX_HTML_TOKENS = 20_000;
const MAX_HTML_ELEMENTS = 4_000;
const MAX_HTML_DEPTH = 64;

type AstNode = DefaultTreeAdapterTypes.Node;
type AstElement = DefaultTreeAdapterTypes.Element;
type AstDocument = DefaultTreeAdapterTypes.Document;

// Active, embedded, media, form and metadata elements are dropped together with their contents.
const DROP_TAGS = new Set([
  "script",
  "style",
  "template",
  "noscript",
  "iframe",
  "frame",
  "frameset",
  "noframes",
  "noembed",
  "xmp",
  "plaintext",
  "object",
  "embed",
  "applet",
  "param",
  "svg",
  "math",
  "canvas",
  "audio",
  "video",
  "source",
  "track",
  "picture",
  "img",
  "image",
  "map",
  "area",
  "link",
  "meta",
  "base",
  "title",
  "head",
  "input",
  "button",
  "select",
  "option",
  "optgroup",
  "textarea",
  "datalist",
  "output",
  "progress",
  "meter",
  "dialog",
  "form",
  "slot",
  "portal",
]);

const ALLOWED_TAGS = new Set([
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "p",
  "div",
  "section",
  "article",
  "main",
  "header",
  "footer",
  "aside",
  "nav",
  "blockquote",
  "pre",
  "code",
  "kbd",
  "samp",
  "var",
  "ul",
  "ol",
  "li",
  "dl",
  "dt",
  "dd",
  "table",
  "thead",
  "tbody",
  "tfoot",
  "tr",
  "th",
  "td",
  "caption",
  "figure",
  "figcaption",
  "strong",
  "b",
  "em",
  "i",
  "u",
  "s",
  "strike",
  "del",
  "ins",
  "sub",
  "sup",
  "small",
  "mark",
  "abbr",
  "cite",
  "q",
  "time",
  "span",
  "a",
  "tt",
  "br",
  "hr",
  "wbr",
]);

const TAG_ALIASES = new Map([
  ["a", "span"],
  ["strike", "s"],
  ["tt", "code"],
]);

function isElement(value: AstNode): value is AstElement {
  return "tagName" in value;
}

function isTemplate(value: AstNode): value is DefaultTreeAdapterTypes.Template {
  if (!isElement(value)) return false;
  if (value.namespaceURI !== html.NS.HTML) return false;
  if (value.tagName !== "template") return false;
  return "content" in value;
}

function isText(value: AstNode): value is DefaultTreeAdapterTypes.TextNode {
  return value.nodeName === "#text";
}

function childNodesOf(value: AstNode): AstNode[] {
  return "childNodes" in value ? value.childNodes : [];
}

/**
 * Conservative linear bound before parsing: every possible tag start counts,
 * including closing tags and ignored markup, so huge non-element input cannot
 * bypass the AST budget.
 */
function exceedsMarkupBudget(text: string): boolean {
  let openings = 0;
  for (let index = 0; index < text.length; index++) {
    if (text.charCodeAt(index) === 60 && ++openings > MAX_HTML_TOKENS) return true;
  }
  return false;
}

/**
 * Counts parsed nodes across the document, including template contents that
 * are never rendered, so hidden markup cannot bypass the processing budget.
 */
function checkComplexity(document: AstDocument): boolean {
  let nodes = 0;
  const stack: Array<{ node: AstNode; depth: number }> = [];
  const pushChildren = (parent: AstNode, depth: number) => {
    const children = childNodesOf(parent);
    for (let index = children.length - 1; index >= 0; index--) {
      const child = children[index];
      if (child) stack.push({ node: child, depth });
    }
    if (isTemplate(parent)) {
      const content = parent.content.childNodes;
      for (let index = content.length - 1; index >= 0; index--) {
        const child = content[index];
        if (child) stack.push({ node: child, depth });
      }
    }
  };

  pushChildren(document, 0);
  while (stack.length > 0) {
    const entry = stack.pop()!;
    nodes++;
    if (nodes > MAX_HTML_TOKENS) return false;
    const current = entry.node;
    if (!isElement(current)) continue;
    if (entry.depth > MAX_HTML_DEPTH) return false;
    const childDepth =
      current.namespaceURI === html.NS.HTML && current.tagName === "html" ? 0 : entry.depth + 1;
    pushChildren(current, childDepth);
  }
  return true;
}

function findBody(document: AstDocument): AstElement | undefined {
  for (const child of document.childNodes) {
    if (!isElement(child)) continue;
    if (child.namespaceURI !== html.NS.HTML) continue;
    if (child.tagName !== "html") continue;
    for (const grandchild of child.childNodes) {
      if (!isElement(grandchild)) continue;
      if (grandchild.namespaceURI !== html.NS.HTML) continue;
      if (grandchild.tagName === "body") return grandchild;
    }
  }
  return undefined;
}

/**
 * Builds an inert static preview from semantic tags and text only.
 * parse5 supplies the browser-standard tree; attributes are ignored and only
 * whitelisted elements are recreated as DOM nodes instead of injecting HTML.
 */
export function htmlPreview(text: string): HtmlPreviewResult {
  if (exceedsMarkupBudget(text)) return { ok: false, reason: t(HTML_PREVIEW_COMPLEX_MESSAGE) };
  let unfinishedTagAtEof = false;
  let document: AstDocument;
  try {
    document = parse(text, {
      onParseError(error) {
        if (error.code === ErrorCodes.eofInTag) unfinishedTagAtEof = true;
      },
    });
  } catch {
    return { ok: false, reason: t(HTML_PREVIEW_INVALID_MESSAGE) };
  }
  if (!checkComplexity(document)) return { ok: false, reason: t(HTML_PREVIEW_COMPLEX_MESSAGE) };
  const body = findBody(document);
  if (!body) return { ok: false, reason: t(HTML_PREVIEW_EMPTY_MESSAGE) };

  const root = node("article");
  root.className = "document html-document";
  const pending: Array<{ node: AstNode; parent: HTMLElement }> = [];
  const pushChildren = (parentNode: AstNode, outputParent: HTMLElement) => {
    const children = childNodesOf(parentNode);
    for (let index = children.length - 1; index >= 0; index--) {
      const child = children[index];
      if (child) pending.push({ node: child, parent: outputParent });
    }
  };
  let elements = 0;
  let hasVisibleContent = false;

  pushChildren(body, root);
  while (pending.length > 0) {
    const { node: current, parent } = pending.pop()!;
    if (isText(current)) {
      if (current.value) {
        parent.append(current.value);
        if (current.value.trim()) hasVisibleContent = true;
      }
      continue;
    }
    if (!isElement(current)) continue;
    if (current.namespaceURI !== html.NS.HTML) continue;
    const name = current.tagName.toLowerCase();
    if (DROP_TAGS.has(name)) continue;
    if (!ALLOWED_TAGS.has(name)) {
      pushChildren(current, parent);
      continue;
    }
    const needsTableRegion = name === "table";
    elements += needsTableRegion ? 2 : 1;
    if (elements > MAX_HTML_ELEMENTS) {
      return { ok: false, reason: t(HTML_PREVIEW_COMPLEX_MESSAGE) };
    }
    const outputTag = TAG_ALIASES.get(name) ?? name;
    const element = node(outputTag as keyof HTMLElementTagNameMap);
    if (name === "a") element.className = "document-link";
    if (name === "hr") hasVisibleContent = true;
    if (needsTableRegion) {
      const region = node("div");
      region.className = "table-scroll";
      region.setAttribute("tabindex", "0");
      region.setAttribute("role", "region");
      region.setAttribute("aria-label", t(tableScrollLabel));
      parent.append(region);
      region.append(element);
    } else parent.append(element);
    pushChildren(current, element);
  }

  if (!hasVisibleContent) {
    // parse5 recovers printable content from incomplete trailing tags; only
    // an EOF-in-tag with nothing safe to show (such as an open attribute) fails.
    return {
      ok: false,
      reason: unfinishedTagAtEof ? t(HTML_PREVIEW_INVALID_MESSAGE) : t(HTML_PREVIEW_EMPTY_MESSAGE),
    };
  }
  return { ok: true, element: root };
}
