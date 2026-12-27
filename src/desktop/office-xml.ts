import { t } from "../i18n.js";
import { node } from "./elements.js";

export type Parts = Record<string, string>;
export type Section = Element | null | undefined;
export function children(parent: Section, tag?: string): Element[] {
  return parent ? Array.from(parent.children).filter((item) => !tag || item.localName === tag) : [];
}
export function child(parent: Section, tag: string) {
  if (parent)
    for (let i = 0; i < parent.children.length; i++) {
      const el = parent.children.item(i);
      if (el?.localName === tag) return el;
    }
}
export function descendants(parent: Section, tag: string) {
  return parent ? Array.from(parent.getElementsByTagNameNS("*", tag)) : [];
}
export function first(parent: Section, tag: string) {
  return parent?.getElementsByTagNameNS("*", tag).item(0);
}
export function attr(parent: Section, key: string) {
  return parent?.getAttribute(key) ?? "";
}
export function relationId(parent: Section, key = "id") {
  return (
    parent?.getAttributeNS(
      "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
      key,
    ) ?? attr(parent, "r:" + key)
  );
}
export function numberAttr(parent: Section, key: string, fallback = 0) {
  const value = attr(parent, key);
  return value && Number.isFinite(Number(value)) ? Number(value) : fallback;
}

export function readXml(parts: Parts, key: string) {
  const value = parts[key];
  if (!value || (!key.endsWith(".xml") && !key.endsWith(".rels"))) return;
  const document = new DOMParser().parseFromString(value, "application/xml");
  if (document.documentElement.localName === "parsererror" || document.querySelector("parsererror"))
    throw new Error(t("文档格式无法识别。"));
  return document.documentElement;
}

// Resolve references only against the parts already admitted to the in-memory package.
export function relationships(parts: Parts, key: string) {
  const base = key.split("/");
  const name = base.pop()!;
  const rels = readXml(parts, [...base, "_rels", name + ".rels"].join("/"));
  const targets = new Map<string, string>();
  for (const rel of children(rels, "Relationship")) {
    const target = attr(rel, "Target");
    if (
      !target ||
      attr(rel, "TargetMode").toLowerCase() === "external" ||
      /[:\\?#]/.test(target) ||
      target.startsWith("//")
    )
      continue;
    const path = target.startsWith("/") ? [] : [...base];
    let valid = true;
    for (const part of target.split("/")) {
      if (!part || part === ".") continue;
      if (part === "..") {
        if (!path.pop()) {
          valid = false;
          break;
        }
      } else path.push(part);
    }
    const id = attr(rel, "Id");
    const resolved = path.join("/");
    if (valid && id && Object.hasOwn(parts, resolved)) targets.set(id, resolved);
  }
  return targets;
}
// Bound all references per rendered page, including repeated copies of one image.
export function imageReader(parts: Parts, rels: Map<string, string>) {
  let remaining = 48 * 1024 * 1024;
  return (container: Element) => {
    const blip = first(container, "blip");
    if (!blip) return;
    const key = rels.get(relationId(blip, "embed"));
    const data = key && parts[key];
    if (!data || !/^data:image\/(?:png|jpeg|webp);base64,/.test(data)) return;
    remaining -= data.length;
    if (remaining < 0) throw new Error(t("文档格式无法识别。"));
    const image = node("img");
    image.alt =
      attr(first(container, "cNvPr"), "descr") || attr(first(container, "docPr"), "descr");
    image.decoding = "async";
    image.loading = "lazy";
    image.draggable = false;
    image.src = data;
    return image;
  };
}

function enabled(properties: Section, name: string) {
  const flag = child(properties, name);
  return !!flag && !["off", "false", "0"].includes(attr(flag, "w:val"));
}
function hiddenText(run: Element) {
  const props = child(run, "rPr");
  return enabled(props, "vanish") || enabled(props, "webHidden") || !!run.closest("del,moveFrom");
}

export function officeTable(source: Element) {
  const table = node("table");
  for (const row of children(source, "tr").slice(0, 150)) {
    const tr = node("tr");
    for (const cell of children(row, "tc").slice(0, 40)) {
      const td = node(
        "td",
        descendants(cell, "t")
          .filter((text) => !text.parentElement || !hiddenText(text.parentElement))
          .map((run) => run.textContent)
          .join(""),
      );
      tr.append(td);
    }
    table.append(tr);
  }
  return table;
}
export function wordDocument(parts: Parts) {
  const key = "word/document.xml";
  const body = child(readXml(parts, key), "body");
  if (!body) throw new Error(t("文档格式无法识别。"));
  const embeddedImage = imageReader(parts, relationships(parts, key));
  const article = node("article");
  article.className = "document manuscript";
  article.dataset.artifact = "docx";
  let count = 0;
  for (const block of children(body)) {
    if (++count > 3000) {
      article.append(node("p", t("文档较长，仅显示前 {0} 段。", count - 1)));
      break;
    }
    if (block.localName === "tbl") {
      article.append(officeTable(block));
      continue;
    }
    if (block.localName !== "p") continue;
    const style = attr(child(child(block, "pPr"), "pStyle"), "w:val").toLowerCase();
    const paragraph = node(
      style === "title" || style === "heading1"
        ? "h1"
        : style === "heading2"
          ? "h2"
          : style.startsWith("heading")
            ? "h3"
            : "p",
    );
    paragraph.dataset.paragraph = String(count);
    for (const run of descendants(block, "r")) {
      if (hiddenText(run)) continue;
      const properties = child(run, "rPr");
      const span = node("span");
      if (enabled(properties, "b")) span.style.fontWeight = "650";
      if (enabled(properties, "i")) span.style.fontStyle = "italic";
      for (const item of children(run)) {
        if (item.localName === "t") span.append(item.textContent ?? "");
        if (item.localName === "tab") span.append("\t");
        if (item.localName === "br") span.append(node("br"));
        if (item.localName === "drawing") {
          const image = embeddedImage(item);
          if (image) span.append(image);
        }
      }
      if (span.hasChildNodes()) paragraph.append(span);
    }
    if (paragraph.hasChildNodes()) article.append(paragraph);
  }
  return article;
}
