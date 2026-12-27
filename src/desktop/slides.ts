import { t } from "../i18n.js";
import { actionButton, node } from "./elements.js";
import {
  attr,
  child,
  children,
  descendants,
  imageReader,
  first,
  numberAttr,
  officeTable,
  readXml,
  relationships,
  relationId,
  type Parts,
  type Section,
} from "./office-xml.js";
import { pageNavigation, unavailable, type ArtifactPosition } from "./artifact-navigation.js";

type Palette = Map<string, string>;
function rgb(value: string) {
  if (/^[0-9a-f]{6}$/i.test(value)) return "#" + value;
}
function color(element: Section, palette: Palette) {
  const solid = child(element, "solidFill");
  const scheme = attr(child(solid, "schemeClr"), "val");
  return rgb(attr(child(solid, "srgbClr"), "val")) ?? palette.get(scheme);
}
function theme(parts: Parts) {
  const clrs = first(readXml(parts, "ppt/theme/theme1.xml"), "clrScheme");
  const palette = new Map<string, string>();
  for (const clr of children(clrs)) {
    const value =
      rgb(attr(child(clr, "srgbClr"), "val")) ?? rgb(attr(child(clr, "sysClr"), "lastClr"));
    if (value) palette.set(clr.localName, value);
  }
  palette.set("tx1", palette.get("dk1") ?? "#15171d");
  palette.set("bg1", palette.get("lt1") ?? "#ffffff");
  palette.set("tx2", palette.get("dk2") ?? "#303d5c");
  palette.set("bg2", palette.get("lt2") ?? "#eeeeee");
  return palette;
}

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}
function rect(xfrm: Element, prefix = ""): Rect {
  const off = child(xfrm, prefix ? "chOff" : "off"),
    ext = child(xfrm, prefix ? "chExt" : "ext");
  return {
    x: numberAttr(off, "x"),
    y: numberAttr(off, "y"),
    w: numberAttr(ext, "cx"),
    h: numberAttr(ext, "cy"),
  };
}
function geometry(shape: Section) {
  return (
    child(child(shape, "spPr"), "xfrm") ??
    child(shape, "xfrm") ??
    child(child(shape, "grpSpPr"), "xfrm")
  );
}
function placeholder(shape: Element) {
  const ph = first(shape, "ph");
  return ph ? attr(ph, "idx") || attr(ph, "type") || "body" : undefined;
}
function placement(shape: Element, parent: Rect, transform: Element) {
  const box = rect(transform);
  const el = node("div");
  el.className = "slide-item";
  const percentage = (n: number) => Math.max(-200, Math.min(400, 100 * n)) + "%";
  el.style.left = percentage((box.x - parent.x) / parent.w);
  el.style.top = percentage((box.y - parent.y) / parent.h);
  el.style.width = percentage(Math.max(0, box.w) / parent.w);
  el.style.height = percentage(Math.max(0, box.h) / parent.h);
  const angle = numberAttr(transform, "rot") / 60000;
  if (angle) el.style.transform = "rotate(" + angle + "deg)";
  const preset = attr(first(shape, "prstGeom"), "prst");
  if (preset === "ellipse") el.style.borderRadius = "50%";
  if (preset === "roundRect") el.style.borderRadius = "0.8cqw";
  return el;
}
function slideText(shape: Element, el: HTMLElement, width: number, palette: Palette) {
  const body = child(shape, "txBody");
  if (!body) return;
  const anchor = attr(child(body, "bodyPr"), "anchor");
  const title = /title/i.test(attr(first(shape, "ph"), "type"));
  el.style.justifyContent = anchor === "ctr" ? "center" : anchor === "b" ? "end" : "start";
  for (const para of children(body, "p")) {
    const p = node("p");
    const props = child(para, "pPr");
    const align = attr(props, "algn");
    p.style.textAlign = align === "ctr" ? "center" : align === "r" ? "right" : "left";
    const level = numberAttr(props, "lvl");
    if (child(props, "buChar")) p.append(attr(child(props, "buChar"), "char") + " ");
    if (level) p.style.paddingLeft = Math.min(12, level * 2) + "cqw";
    for (const run of children(para)) {
      if (run.localName === "br") {
        p.append(node("br"));
        continue;
      }
      const value = child(run, "t")?.textContent;
      if (!value) continue;
      const span = node("span", value);
      const format = child(run, "rPr");
      const def = child(props, "defRPr");
      const size = numberAttr(format, "sz", numberAttr(def, "sz", title ? 3200 : 1800));
      span.style.fontSize = Math.max(0.3, Math.min(25, (size * 12700) / width)) + "cqw";
      if (attr(format, "b") === "1" || title) span.style.fontWeight = "650";
      if (attr(format, "i") === "1") span.style.fontStyle = "italic";
      span.style.color = color(format, palette) ?? color(def, palette) ?? "";
      p.append(span);
    }
    if (!p.hasChildNodes()) p.append(node("br"));
    el.append(p);
  }
  el.classList.add("slide-copy");
}

function slidePage(parts: Parts, key: string, page: Rect, palette: Palette, small = false) {
  const slide = readXml(parts, key);
  const rels = relationships(parts, key);
  const embeddedImage = imageReader(parts, rels);
  const layoutKey = Array.from(rels.values()).find((path) => path.startsWith("ppt/slideLayouts/"));
  const layout = layoutKey ? readXml(parts, layoutKey) : undefined;
  const placeholders = new Map<string, Element>();
  for (const shape of children(first(layout, "spTree"))) {
    const id = placeholder(shape);
    const transform = geometry(shape);
    if (id && transform) placeholders.set(id, transform);
  }
  const panel = node("div");
  panel.className = "slide-paper";
  panel.style.aspectRatio = page.w + " / " + page.h;
  if (!small) panel.style.width = "min(100%," + (100 * page.w) / page.h + "cqh)";
  panel.style.background =
    color(first(slide, "bgPr"), palette) ??
    color(first(layout, "bgPr"), palette) ??
    palette.get("bg1")!;
  panel.style.color = palette.get("tx1")!;
  let count = 0,
    unsupported = false;
  function paint(tree: Section, target: HTMLElement, area: Rect, depth: number) {
    if (depth > 6) return;
    for (const shape of children(tree)) {
      if (!["grpSp", "sp", "pic", "graphicFrame", "cxnSp"].includes(shape.localName)) continue;
      if (++count > (small ? 100 : 500)) {
        unsupported = true;
        return;
      }
      if (["true", "1"].includes(attr(first(shape, "cNvPr"), "hidden"))) continue;
      const transform = geometry(shape) ?? placeholders.get(placeholder(shape) ?? "");
      if (!transform) {
        unsupported = true;
        continue;
      }
      const el = placement(shape, area, transform);
      if (shape.localName === "grpSp") {
        const box = rect(transform, "ch");
        if (box.w > 0 && box.h > 0) paint(shape, el, box, depth + 1);
      } else if (shape.localName === "pic") {
        const image = embeddedImage(shape);
        if (image) el.append(image);
        else unsupported = true;
      } else if (shape.localName === "graphicFrame") {
        const table = first(shape, "tbl");
        if (table) el.append(officeTable(table));
        else {
          el.classList.add("slide-unavailable");
          el.textContent = t("无法显示此图表");
          unsupported = true;
        }
      } else {
        const props = child(shape, "spPr");
        const bg = color(props, palette);
        if (bg) el.style.background = bg;
        const line = color(child(props, "ln"), palette);
        if (line) el.style.border = "0.1cqw solid " + line;
        slideText(shape, el, page.w, palette);
      }
      target.append(el);
    }
  }
  paint(first(slide, "spTree"), panel, page, 0);
  if (unsupported) panel.title = t("此页包含暂不支持的元素。");
  return panel;
}

export function slideDeck(parts: Parts, location: ArtifactPosition) {
  const key = "ppt/presentation.xml";
  const presentation = readXml(parts, key);
  const rels = relationships(parts, key);
  const palette = theme(parts);
  const size = first(presentation, "sldSz");
  const page = {
    x: 0,
    y: 0,
    w: numberAttr(size, "cx", 12192000),
    h: numberAttr(size, "cy", 6858000),
  };
  const pages = descendants(presentation, "sldId").flatMap((el) => {
    const path = rels.get(relationId(el));
    return path?.startsWith("ppt/slides/slide") ? [path] : [];
  });
  if (!pages.length || page.h <= 0 || page.w <= 0 || page.w / page.h > 5 || page.w / page.h < 0.2)
    throw new Error(t("文档格式无法识别。"));
  const deck = node("div");
  deck.className = "artifact-view slide-deck";
  const strip = node("nav");
  strip.className = "slide-strip";
  strip.ariaLabel = t("幻灯片缩略图");
  const stage = node("div");
  stage.className = "slide-stage";
  const footer = node("div");
  footer.className = "artifact-toolbar";
  const note = node("span", t("静态预览"));
  note.title = t("仅预览文字、图片和常见形状。字体、图表和动画可能与原稿不同。");
  deck.append(strip, stage, footer);
  const render = (index: number) => {
    if (!pages[index]) return;
    location.index = index;
    try {
      const paper = slidePage(parts, pages[index], page, palette);
      paper.dataset.slide = String(index + 1);
      paper.dataset.artifact = t("第 {0} 页", index + 1);
      stage.replaceChildren(paper);
      note.textContent = paper.title || t("静态预览");
    } catch {
      stage.replaceChildren(unavailable());
    }
    if (!strip.querySelector('[data-page="' + index + '"]')) {
      strip.replaceChildren();
      const start = Math.max(0, Math.min(pages.length - 10, index - 4));
      for (let i = start; i < Math.min(start + 10, pages.length); i++) {
        const pick = actionButton("", () => render(i), "slide-thumb");
        pick.dataset.page = String(i);
        pick.ariaLabel = t("第 {0} 页", i + 1);
        try {
          const mini = slidePage(parts, pages[i]!, page, palette, true);
          mini.setAttribute("aria-hidden", "true");
          pick.append(mini);
        } catch {
          pick.append(node("span", "…"));
        }
        pick.append(node("span", String(i + 1)));
        strip.append(pick);
      }
    }
    for (const thumb of strip.querySelectorAll<HTMLElement>("button")) {
      const current = thumb.dataset.page === String(index);
      thumb.setAttribute("aria-current", current ? "page" : "false");
      if (current)
        requestAnimationFrame(() => {
          if (thumb.isConnected) thumb.scrollIntoView({ block: "nearest", inline: "nearest" });
        });
    }
    footer.replaceChildren(note, pageNavigation(pages.length, index, render));
  };
  deck.tabIndex = 0;
  deck.onkeydown = (event) => {
    if (event.target instanceof HTMLInputElement || event.altKey || event.ctrlKey || event.metaKey)
      return;
    const move = ["ArrowRight", "PageDown"].includes(event.key)
      ? 1
      : ["ArrowLeft", "PageUp"].includes(event.key)
        ? -1
        : 0;
    if (!move) return;
    event.preventDefault();
    render(location.index + move);
  };
  render(Math.max(0, Math.min(location.index, pages.length - 1)));
  return deck;
}
