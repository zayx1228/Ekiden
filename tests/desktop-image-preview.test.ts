/// <reference lib="dom" />
import { readFileSync } from "node:fs";

import { afterEach, expect, it, vi } from "vitest";

import {
  IMAGE_DECODE_ERROR,
  IMAGE_FIT_LABEL,
  IMAGE_LOADING_LABEL,
  IMAGE_ORIGINAL_LABEL,
  IMAGE_ZOOM_IN_LABEL,
  IMAGE_ZOOM_OUT_LABEL,
  ImagePreview,
} from "../src/desktop/image-preview.js";

interface FakeEventInit {
  key?: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
}

class FakeEvent {
  readonly type: string;
  readonly key: string;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
  defaultPrevented = false;
  stopped = false;

  constructor(type: string, init: FakeEventInit) {
    this.type = type;
    this.key = init.key ?? "";
    this.ctrlKey = init.ctrlKey ?? false;
    this.metaKey = init.metaKey ?? false;
    this.altKey = init.altKey ?? false;
    this.shiftKey = init.shiftKey ?? false;
  }

  preventDefault() {
    this.defaultPrevented = true;
  }

  stopPropagation() {
    this.stopped = true;
  }
}

type Listener = (event: FakeEvent) => void;

class FakeElement {
  readonly tagName: string;
  id = "";
  type = "";
  title = "";
  alt = "";
  src = "";
  draggable = true;
  hidden = false;
  disabled = false;
  tabIndex = -1;
  textContent = "";
  className = "";
  readonly style: Record<string, string> = {};
  scrollLeft = 0;
  scrollTop = 0;
  clientWidth = 0;
  clientHeight = 0;
  naturalWidth = 0;
  naturalHeight = 0;
  complete = false;
  focusCount = 0;
  readonly attributes = new Map<string, string>();
  readonly children: FakeElement[] = [];
  private readonly listeners = new Map<string, Listener[]>();

  constructor(tag: string) {
    this.tagName = tag.toLowerCase();
  }

  setAttribute(name: string, value: string) {
    this.attributes.set(name, value);
  }

  getAttribute(name: string) {
    return this.attributes.get(name) ?? null;
  }

  removeAttribute(name: string) {
    this.attributes.delete(name);
  }

  append(...items: Array<FakeElement | string>) {
    for (const item of items) {
      if (typeof item === "string") this.textContent += item;
      else this.children.push(item);
    }
  }

  addEventListener(type: string, listener: Listener) {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  dispatch(type: string, init: FakeEventInit = {}) {
    const event = new FakeEvent(type, init);
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
    return event;
  }

  click() {
    if (this.disabled) return;
    this.dispatch("click");
  }

  focus() {
    this.focusCount++;
  }
}

function installDom() {
  vi.stubGlobal("document", {
    createElement: (tag: string) => new FakeElement(tag),
  });
}

function descendants(
  root: FakeElement,
  predicate: (element: FakeElement) => boolean,
): FakeElement[] {
  const results: FakeElement[] = [];
  const walk = (element: FakeElement) => {
    for (const child of element.children) {
      if (predicate(child)) results.push(child);
      walk(child);
    }
  };
  walk(root);
  return results;
}

function viewElement(view: ImagePreview) {
  return view.element as unknown as FakeElement;
}

function stageOf(view: ImagePreview) {
  return view.stage as unknown as FakeElement;
}

function imageOf(view: ImagePreview) {
  return view.image as unknown as FakeElement;
}

function find(view: ImagePreview, predicate: (element: FakeElement) => boolean) {
  const match = descendants(viewElement(view), predicate)[0];
  if (!match) throw new Error("Expected image preview element was not rendered");
  return match;
}

function button(view: ImagePreview, label: string) {
  return find(
    view,
    (element) => element.tagName === "button" && element.getAttribute("aria-label") === label,
  );
}

function status(view: ImagePreview) {
  return find(view, (element) => element.getAttribute("role") === "status");
}

function errorMessage(view: ImagePreview) {
  return find(view, (element) => element.getAttribute("role") === "alert");
}

function toolbar(view: ImagePreview) {
  return find(view, (element) => element.getAttribute("role") === "toolbar");
}

function loadedImage(
  path: string,
  width: number,
  height: number,
  viewportWidth: number,
  viewportHeight: number,
) {
  const view = new ImagePreview(path, "data:image/png;base64,AAAA");
  stageOf(view).clientWidth = viewportWidth;
  stageOf(view).clientHeight = viewportHeight;
  imageOf(view).naturalWidth = width;
  imageOf(view).naturalHeight = height;
  imageOf(view).dispatch("load");
  return view;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

it("fits large images proportionally, updates on resize and scrolls at original size", () => {
  installDom();
  const view = new ImagePreview("screens/large.png", "data:image/png;base64,AAAA");
  const zoomIn = button(view, IMAGE_ZOOM_IN_LABEL);
  const zoomOut = button(view, IMAGE_ZOOM_OUT_LABEL);
  const fit = button(view, IMAGE_FIT_LABEL);
  const original = button(view, IMAGE_ORIGINAL_LABEL);

  expect(viewElement(view).getAttribute("role")).toBe("region");
  expect(viewElement(view).getAttribute("aria-label")).toContain("screens/large.png");
  expect(status(view).textContent).toBe(IMAGE_LOADING_LABEL);
  expect(zoomIn.disabled).toBe(true);
  expect(zoomOut.disabled).toBe(true);
  expect(fit.disabled).toBe(true);
  expect(original.disabled).toBe(true);

  stageOf(view).clientWidth = 800;
  stageOf(view).clientHeight = 400;
  imageOf(view).naturalWidth = 2000;
  imageOf(view).naturalHeight = 1000;
  imageOf(view).dispatch("load");

  expect(imageOf(view).style.width).toBe("800px");
  expect(imageOf(view).style.height).toBe("400px");
  expect(status(view).textContent).toBe("2000 × 1000 · 40% · 适应视口");
  expect(view.state).toMatchObject({
    mode: "fit",
    loaded: true,
    failed: false,
    width: 2000,
    height: 1000,
    scale: 0.4,
    percent: 40,
  });
  expect(fit.getAttribute("aria-pressed")).toBe("true");
  expect(original.getAttribute("aria-pressed")).toBe("false");
  expect(zoomIn.disabled).toBe(false);
  expect(zoomOut.disabled).toBe(false);
  expect(fit.disabled).toBe(false);
  expect(original.disabled).toBe(false);

  // Fit mode follows a smaller preview area without manual input.
  stageOf(view).clientWidth = 500;
  stageOf(view).clientHeight = 250;
  view.resize();
  expect(imageOf(view).style.width).toBe("500px");
  expect(imageOf(view).style.height).toBe("250px");
  expect(status(view).textContent).toBe("2000 × 1000 · 25% · 适应视口");

  // Fit never enlarges a small image past its original pixels.
  stageOf(view).clientWidth = 3000;
  stageOf(view).clientHeight = 2000;
  view.resize();
  expect(imageOf(view).style.width).toBe("2000px");
  expect(imageOf(view).style.height).toBe("1000px");
  expect(status(view).textContent).toBe("2000 × 1000 · 100% · 适应视口");

  stageOf(view).clientWidth = 800;
  stageOf(view).clientHeight = 400;
  view.resize();
  original.click();
  expect(imageOf(view).style.width).toBe("2000px");
  expect(imageOf(view).style.height).toBe("1000px");
  expect(status(view).textContent).toBe("2000 × 1000 · 100% · 原始尺寸");
  expect(original.getAttribute("aria-pressed")).toBe("true");
  expect(fit.getAttribute("aria-pressed")).toBe("false");
  expect(parseFloat(imageOf(view).style.width ?? "")).toBeGreaterThan(stageOf(view).clientWidth);
  expect(parseFloat(imageOf(view).style.height ?? "")).toBeGreaterThan(stageOf(view).clientHeight);

  stageOf(view).scrollLeft = 320;
  stageOf(view).scrollTop = 180;
  stageOf(view).clientWidth = 600;
  stageOf(view).clientHeight = 300;
  view.resize();
  expect(imageOf(view).style.width).toBe("2000px");
  expect(imageOf(view).style.height).toBe("1000px");
  expect(status(view).textContent).toBe("2000 × 1000 · 100% · 原始尺寸");
  expect(stageOf(view).scrollLeft).toBe(320);
  expect(stageOf(view).scrollTop).toBe(180);

  fit.click();
  expect(imageOf(view).style.width).toBe("600px");
  expect(imageOf(view).style.height).toBe("300px");
  expect(status(view).textContent).toBe("2000 × 1000 · 30% · 适应视口");
  expect(stageOf(view).scrollLeft).toBe(0);
  expect(stageOf(view).scrollTop).toBe(0);
});

it("zooms with buttons and keys, stops at the scale bounds and keeps accessible names", () => {
  installDom();
  const view = loadedImage("screens/zoom.png", 2000, 1000, 800, 400);
  const zoomIn = button(view, IMAGE_ZOOM_IN_LABEL);
  const zoomOut = button(view, IMAGE_ZOOM_OUT_LABEL);
  const fit = button(view, IMAGE_FIT_LABEL);
  const original = button(view, IMAGE_ORIGINAL_LABEL);

  expect(zoomIn.getAttribute("aria-label")).toBe("放大图片");
  expect(zoomOut.getAttribute("aria-label")).toBe("缩小图片");
  expect(fit.getAttribute("aria-label")).toBe("适应视口");
  expect(original.getAttribute("aria-label")).toBe("原始尺寸");
  expect(toolbar(view).getAttribute("aria-label")).toBe("图片缩放");

  zoomIn.click();
  expect(imageOf(view).style.width).toBe("1000px");
  expect(status(view).textContent).toBe("2000 × 1000 · 50%");
  expect(fit.getAttribute("aria-pressed")).toBe("false");
  expect(original.getAttribute("aria-pressed")).toBe("false");

  zoomIn.click();
  expect(imageOf(view).style.width).toBe("1500px");
  expect(status(view).textContent).toBe("2000 × 1000 · 75%");

  zoomOut.click();
  expect(imageOf(view).style.width).toBe("1000px");
  expect(status(view).textContent).toBe("2000 × 1000 · 50%");

  const plus = viewElement(view).dispatch("keydown", { key: "+" });
  expect(plus.defaultPrevented).toBe(true);
  expect(view.state.scale).toBe(0.75);

  const equals = viewElement(view).dispatch("keydown", { key: "=" });
  expect(equals.defaultPrevented).toBe(true);
  expect(status(view).textContent).toBe("2000 × 1000 · 100% · 原始尺寸");
  expect(original.getAttribute("aria-pressed")).toBe("true");

  const minus = viewElement(view).dispatch("keydown", { key: "-" });
  expect(minus.defaultPrevented).toBe(true);
  expect(status(view).textContent).toBe("2000 × 1000 · 75%");

  const fitKey = viewElement(view).dispatch("keydown", { key: "0" });
  expect(fitKey.defaultPrevented).toBe(true);
  expect(status(view).textContent).toBe("2000 × 1000 · 40% · 适应视口");
  expect(fit.getAttribute("aria-pressed")).toBe("true");

  const originalKey = viewElement(view).dispatch("keydown", { key: "1" });
  expect(originalKey.defaultPrevented).toBe(true);
  expect(status(view).textContent).toBe("2000 × 1000 · 100% · 原始尺寸");

  const modified = loadedImage("screens/modified.png", 2000, 1000, 800, 400);
  const modifiedPlus = viewElement(modified).dispatch("keydown", { key: "+", ctrlKey: true });
  expect(modifiedPlus.defaultPrevented).toBe(false);
  expect(modified.state.scale).toBe(0.4);

  for (let index = 0; index < 20; index++) zoomIn.click();
  expect(imageOf(view).style.width).toBe("8000px");
  expect(imageOf(view).style.height).toBe("4000px");
  expect(status(view).textContent).toBe("2000 × 1000 · 400%");
  expect(view.state.scale).toBe(4);
  expect(zoomIn.disabled).toBe(true);
  expect(zoomIn.title).toBe("已达最大缩放");
  const atMax = viewElement(view).dispatch("keydown", { key: "+" });
  expect(atMax.defaultPrevented).toBe(false);
  expect(status(view).textContent).toBe("2000 × 1000 · 400%");

  for (let index = 0; index < 20; index++) zoomOut.click();
  expect(imageOf(view).style.width).toBe("200px");
  expect(imageOf(view).style.height).toBe("100px");
  expect(status(view).textContent).toBe("2000 × 1000 · 10%");
  expect(view.state.scale).toBe(0.1);
  expect(zoomOut.disabled).toBe(true);
  expect(zoomOut.title).toBe("已达最小缩放");
  const atMin = viewElement(view).dispatch("keydown", { key: "-" });
  expect(atMin.defaultPrevented).toBe(false);
  expect(status(view).textContent).toBe("2000 × 1000 · 10%");
});

it("clears old state and ignores late load or error events after switching files", () => {
  installDom();
  const first = loadedImage("screens/first.png", 2000, 1000, 800, 400);
  button(first, IMAGE_ORIGINAL_LABEL).click();
  stageOf(first).scrollLeft = 240;
  stageOf(first).scrollTop = 120;
  const firstImage = imageOf(first);
  first.dispose();

  expect(first.state).toMatchObject({
    loaded: false,
    failed: false,
    width: 0,
    height: 0,
    scale: 1,
  });
  expect(firstImage.style.width).toBe("");
  expect(firstImage.style.height).toBe("");
  expect(stageOf(first).scrollLeft).toBe(0);
  expect(stageOf(first).scrollTop).toBe(0);

  const second = new ImagePreview("screens/second.png", "data:image/png;base64,BBBB");
  stageOf(second).clientWidth = 640;
  stageOf(second).clientHeight = 360;

  // The old element's late events must not touch the current preview.
  firstImage.dispatch("load");
  firstImage.dispatch("error");
  expect(status(second).textContent).toBe(IMAGE_LOADING_LABEL);
  expect(errorMessage(second).hidden).toBe(true);
  expect(toolbar(second).hidden).toBe(false);
  expect(imageOf(second).style.width).toBe("");

  const secondImage = imageOf(second);
  second.dispose();
  const third = new ImagePreview("screens/third.png", "data:image/png;base64,CCCC");
  stageOf(third).clientWidth = 800;
  stageOf(third).clientHeight = 400;
  secondImage.dispatch("load");
  secondImage.dispatch("error");
  expect(status(third).textContent).toBe(IMAGE_LOADING_LABEL);
  expect(errorMessage(third).hidden).toBe(true);
  expect(third.state.failed).toBe(false);

  imageOf(third).naturalWidth = 1600;
  imageOf(third).naturalHeight = 800;
  imageOf(third).dispatch("load");
  expect(status(third).textContent).toBe("1600 × 800 · 50% · 适应视口");
  expect(imageOf(third).style.width).toBe("800px");

  imageOf(third).dispatch("error");
  imageOf(third).naturalWidth = 999;
  imageOf(third).dispatch("load");
  expect(status(third).textContent).toBe("1600 × 800 · 50% · 适应视口");
  expect(errorMessage(third).hidden).toBe(true);
  expect(third.state).toMatchObject({ loaded: true, failed: false, width: 1600, height: 800 });
});

it("shows a readable decode error and ignores later load events", () => {
  installDom();
  const view = new ImagePreview("screens/broken.png", "data:image/png;base64,broken");
  stageOf(view).clientWidth = 800;
  stageOf(view).clientHeight = 400;
  expect(errorMessage(view).hidden).toBe(true);

  imageOf(view).naturalWidth = 0;
  imageOf(view).naturalHeight = 0;
  imageOf(view).dispatch("error");

  expect(errorMessage(view).hidden).toBe(false);
  expect(errorMessage(view).textContent).toBe(IMAGE_DECODE_ERROR);
  expect(errorMessage(view).getAttribute("role")).toBe("alert");
  expect(toolbar(view).hidden).toBe(true);
  expect(stageOf(view).hidden).toBe(true);
  expect(status(view).textContent).toBe("");
  expect(view.state).toMatchObject({
    mode: "fit",
    loaded: false,
    failed: true,
    width: 0,
    height: 0,
    scale: 1,
  });
  expect(imageOf(view).style.width).toBe("");
  expect(imageOf(view).style.height).toBe("");
  expect(stageOf(view).scrollLeft).toBe(0);
  expect(stageOf(view).scrollTop).toBe(0);
  expect(button(view, IMAGE_ZOOM_IN_LABEL).disabled).toBe(true);
  expect(button(view, IMAGE_ZOOM_OUT_LABEL).disabled).toBe(true);

  // A late load event after an error never replaces the failure message.
  imageOf(view).naturalWidth = 1000;
  imageOf(view).naturalHeight = 500;
  imageOf(view).dispatch("load");
  expect(errorMessage(view).hidden).toBe(false);
  expect(toolbar(view).hidden).toBe(true);
  expect(view.state.failed).toBe(true);

  // Decoding an image whose load reports no natural size also fails cleanly.
  const empty = new ImagePreview("screens/empty.png", "data:image/png;base64,AAAA");
  imageOf(empty).naturalWidth = 0;
  imageOf(empty).naturalHeight = 0;
  imageOf(empty).dispatch("load");
  expect(errorMessage(empty).hidden).toBe(false);
  expect(errorMessage(empty).textContent).toBe(IMAGE_DECODE_ERROR);
  expect(empty.state.failed).toBe(true);
});

it("refits when split view or the terminal reduces the file panel", () => {
  installDom();
  const view = loadedImage("screens/tall.png", 1000, 2000, 800, 600);
  expect(view.state.scale).toBe(0.3);

  // Narrow split view leaves roughly a 250 × 120 stage after panel chrome.
  stageOf(view).clientWidth = 250;
  stageOf(view).clientHeight = 120;
  view.resize();
  expect(status(view).textContent).toBe("1000 × 2000 · 6% · 适应视口");
  expect(parseFloat(imageOf(view).style.height ?? "")).toBeLessThanOrEqual(120);
  expect(parseFloat(imageOf(view).style.width ?? "")).toBeLessThanOrEqual(250);

  // Opening the terminal keeps the width but removes vertical room.
  stageOf(view).clientHeight = 80;
  view.resize();
  expect(status(view).textContent).toBe("1000 × 2000 · 4% · 适应视口");
  expect(parseFloat(imageOf(view).style.height ?? "")).toBeLessThanOrEqual(80);
  expect(parseFloat(imageOf(view).style.width ?? "")).toBeLessThanOrEqual(250);
  expect(view.state.scale).toBeCloseTo(0.04);
});

it("shows a non-zero percentage when a long screenshot fits below one percent", () => {
  installDom();
  const view = loadedImage("screens/very-tall.png", 1080, 20000, 250, 80);

  expect(view.state.scale).toBeCloseTo(0.004);
  expect(view.state.percent).toBe(0.4);
  expect(status(view).textContent).toBe("1080 × 20000 · 0.4% · 适应视口");
  expect(parseFloat(imageOf(view).style.height ?? "")).toBeCloseTo(80);
  expect(parseFloat(imageOf(view).style.width ?? "")).toBeCloseTo(4.32);

  // Smaller effective scales stay concise and non-zero too.
  stageOf(view).clientWidth = 250;
  stageOf(view).clientHeight = 8;
  view.resize();
  expect(view.state.scale).toBeCloseTo(0.0004);
  expect(view.state.percent).toBe(0.04);
  expect(status(view).textContent).toBe("1080 × 20000 · 0.04% · 适应视口");
  expect(parseFloat(imageOf(view).style.height ?? "")).toBeCloseTo(8);
  expect(parseFloat(imageOf(view).style.width ?? "")).toBeCloseTo(0.432);

  // Regular rounded percentages above one percent are unchanged.
  const normal = loadedImage("screens/normal.png", 2000, 1000, 800, 400);
  expect(normal.state.percent).toBe(40);
  expect(status(normal).textContent).toBe("2000 × 1000 · 40% · 适应视口");
});

function cssRule(css: string, selector: string) {
  const start = css.indexOf(selector + " {");
  if (start < 0) throw new Error("Missing CSS rule: " + selector);
  return css.slice(start, css.indexOf("}", start));
}

it("sizes the image preview from remaining file panel space", () => {
  const css = readFileSync(new URL("../desktop/styles.css", import.meta.url), "utf8");
  const panel = cssRule(css, "#file-panel:has(.image-preview)");
  const body = cssRule(css, "#file-panel:has(.image-preview) #preview-body");
  const preview = cssRule(css, ".image-preview");
  const toolbar = cssRule(css, ".image-toolbar");
  const stage = cssRule(css, ".image-stage");
  const image = cssRule(css, ".project-image");

  expect(css).toMatch(/\.image-preview:focus-visible/);
  expect(panel).toContain("display: flex");
  expect(panel).toContain("flex-direction: column");
  expect(panel).toContain("overflow: hidden");
  expect(body).toContain("display: flex");
  expect(body).toContain("flex: 1 1 0");
  expect(body).toContain("min-height: 0");
  expect(preview).toContain("flex: 1 1 0");
  expect(preview).toContain("min-height: 0");
  expect(toolbar).toContain("flex: none");
  expect(toolbar).toContain("flex-wrap: wrap");
  expect(stage).toContain("flex: 1 1 0");
  expect(stage).toContain("overflow: auto");
  expect(stage).toContain("min-height: 0");
  expect(stage).not.toMatch(/(?:^|[;\s])height:/);
  expect(stage).not.toContain("vh");
  expect(image).toContain("max-width: none");
  expect(image).toContain("max-height: none");
});
