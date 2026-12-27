/// <reference lib="dom" />

import { t } from "../i18n.js";
import { node } from "./elements.js";

export const IMAGE_DECODE_ERROR = "图片无法解码。";
export const IMAGE_LOADING_LABEL = "正在加载图片…";
export const IMAGE_ZOOM_IN_LABEL = "放大图片";
export const IMAGE_ZOOM_OUT_LABEL = "缩小图片";
export const IMAGE_FIT_LABEL = "适应视口";
export const IMAGE_ORIGINAL_LABEL = "原始尺寸";
export const IMAGE_ZOOM_STOPS = [0.1, 0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4] as const;
export const IMAGE_MIN_SCALE = IMAGE_ZOOM_STOPS[0];
export const IMAGE_MAX_SCALE = IMAGE_ZOOM_STOPS[IMAGE_ZOOM_STOPS.length - 1]!;

export type ImagePreviewMode = "fit" | "custom";
type LoadState = "loading" | "ready" | "failed" | "disposed";

export interface ImagePreviewState {
  mode: ImagePreviewMode;
  loaded: boolean;
  failed: boolean;
  width: number;
  height: number;
  scale: number;
  percent: number;
}

const EPSILON = 1e-9;

function displayPercent(scale: number): number {
  const percent = scale * 100;
  if (!Number.isFinite(percent) || percent <= 0) return 0;
  if (percent >= 1) return Math.round(percent);
  return Number(percent.toPrecision(2));
}

/**
 * Owns one project image preview: fit-to-viewport layout, bounded zoom, keyboard
 * shortcuts and decode failure feedback. A single instance never represents more
 * than one file, so callers replace and dispose it when switching files.
 */
export class ImagePreview {
  readonly element: HTMLElement;
  readonly stage: HTMLElement;
  readonly image: HTMLImageElement;
  private readonly toolbar: HTMLElement;
  private readonly zoomOut: HTMLButtonElement;
  private readonly fit: HTMLButtonElement;
  private readonly original: HTMLButtonElement;
  private readonly zoomIn: HTMLButtonElement;
  private readonly status: HTMLElement;
  private readonly error: HTMLElement;
  private loadState: LoadState = "loading";
  private mode: ImagePreviewMode = "fit";
  private width = 0;
  private height = 0;
  private fitScale = 1;
  private customScale = 1;

  constructor(path: string, src: string) {
    const root = node("div");
    root.className = "image-preview";
    root.tabIndex = 0;
    root.setAttribute("role", "region");
    root.setAttribute("aria-label", t("图片预览：") + path);
    root.setAttribute("aria-description", t("加号、减号缩放，0 适应视口，1 原始尺寸"));
    this.element = root;

    const toolbar = node("div");
    toolbar.className = "image-toolbar";
    toolbar.setAttribute("role", "toolbar");
    toolbar.setAttribute("aria-label", t("图片缩放"));
    this.toolbar = toolbar;

    this.zoomOut = node("button", "−");
    this.zoomOut.type = "button";
    this.zoomOut.className = "button mini";
    this.zoomOut.setAttribute("aria-label", t(IMAGE_ZOOM_OUT_LABEL));
    this.zoomOut.title = t(IMAGE_ZOOM_OUT_LABEL) + "（-）";

    this.fit = node("button", t("适应"));
    this.fit.type = "button";
    this.fit.className = "button mini";
    this.fit.setAttribute("aria-label", t(IMAGE_FIT_LABEL));
    this.fit.title = t(IMAGE_FIT_LABEL) + "（0）";
    this.fit.setAttribute("aria-pressed", "true");

    this.original = node("button", t("原始尺寸"));
    this.original.type = "button";
    this.original.className = "button mini";
    this.original.setAttribute("aria-label", t(IMAGE_ORIGINAL_LABEL));
    this.original.title = t(IMAGE_ORIGINAL_LABEL) + "（1）";
    this.original.setAttribute("aria-pressed", "false");

    this.zoomIn = node("button", "+");
    this.zoomIn.type = "button";
    this.zoomIn.className = "button mini";
    this.zoomIn.setAttribute("aria-label", t(IMAGE_ZOOM_IN_LABEL));
    this.zoomIn.title = t(IMAGE_ZOOM_IN_LABEL) + "（+）";

    this.status = node("span");
    this.status.className = "image-status";
    this.status.setAttribute("role", "status");
    this.status.setAttribute("aria-live", "polite");
    this.status.setAttribute("aria-atomic", "true");

    toolbar.append(this.zoomOut, this.fit, this.original, this.zoomIn, this.status);

    const stage = node("div");
    stage.className = "image-stage";
    this.stage = stage;

    const image = node("img");
    image.className = "project-image";
    image.alt = path;
    image.draggable = false;
    this.image = image;
    stage.append(image);

    const error = node("p", t(IMAGE_DECODE_ERROR));
    error.className = "empty image-error";
    error.setAttribute("role", "alert");
    error.hidden = true;
    this.error = error;

    root.append(toolbar, stage, error);

    this.zoomOut.addEventListener("click", () => this.zoomOutStep());
    this.fit.addEventListener("click", () => this.fitToViewport());
    this.original.addEventListener("click", () => this.actualSize());
    this.zoomIn.addEventListener("click", () => this.zoomInStep());
    root.addEventListener("keydown", (event) => this.handleKeydown(event));
    image.addEventListener("load", () => this.handleLoad());
    image.addEventListener("error", () => this.handleError());

    this.resetForLoading();
    image.src = src;
    if (image.complete === true && image.naturalWidth > 0) this.handleLoad();
  }

  get state(): ImagePreviewState {
    return {
      mode: this.mode,
      loaded: this.loadState === "ready",
      failed: this.loadState === "failed",
      width: this.width,
      height: this.height,
      scale: this.currentScale(),
      percent: displayPercent(this.currentScale()),
    };
  }

  focus() {
    this.element.focus();
  }

  /** Recomputes the fit layout after the preview area changes size. */
  resize() {
    if (this.loadState !== "ready" || this.mode !== "fit") return;
    const next = this.measureFitScale();
    if (Math.abs(next - this.fitScale) < EPSILON) return;
    this.fitScale = next;
    this.applyLayout(false);
  }

  zoomInStep() {
    if (this.loadState !== "ready") return false;
    const current = this.currentScale();
    const next = IMAGE_ZOOM_STOPS.find((stop) => stop > current + EPSILON);
    if (next === undefined) {
      this.updateControls();
      return false;
    }
    this.mode = "custom";
    this.customScale = next;
    this.applyLayout(false);
    return true;
  }

  zoomOutStep() {
    if (this.loadState !== "ready") return false;
    const current = this.currentScale();
    let next: number | undefined;
    for (let index = IMAGE_ZOOM_STOPS.length - 1; index >= 0; index--) {
      const stop = IMAGE_ZOOM_STOPS[index]!;
      if (stop < current - EPSILON) {
        next = stop;
        break;
      }
    }
    if (next === undefined) {
      this.updateControls();
      return false;
    }
    this.mode = "custom";
    this.customScale = next;
    this.applyLayout(false);
    return true;
  }

  fitToViewport() {
    if (this.loadState !== "ready") return false;
    this.mode = "fit";
    this.fitScale = this.measureFitScale();
    this.applyLayout(true);
    return true;
  }

  actualSize() {
    if (this.loadState !== "ready") return false;
    this.mode = "custom";
    this.customScale = 1;
    this.applyLayout(true);
    return true;
  }

  dispose() {
    if (this.loadState === "disposed") return;
    this.loadState = "disposed";
    this.mode = "fit";
    this.width = 0;
    this.height = 0;
    this.fitScale = 1;
    this.customScale = 1;
    this.stage.scrollLeft = 0;
    this.stage.scrollTop = 0;
    this.image.style.width = "";
    this.image.style.height = "";
  }

  private currentScale() {
    if (this.loadState !== "ready") return 1;
    return this.mode === "fit" ? this.fitScale : this.customScale;
  }

  private measureFitScale() {
    if (!this.width || !this.height) return 1;
    const availableWidth = this.stage.clientWidth;
    const availableHeight = this.stage.clientHeight;
    const widthRatio = availableWidth > 0 ? availableWidth / this.width : Infinity;
    const heightRatio = availableHeight > 0 ? availableHeight / this.height : Infinity;
    const ratio = Math.min(1, widthRatio, heightRatio);
    return Number.isFinite(ratio) && ratio > 0 ? ratio : 1;
  }

  private handleLoad() {
    if (this.loadState !== "loading") return;
    const width = this.image.naturalWidth;
    const height = this.image.naturalHeight;
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      this.fail();
      return;
    }
    this.width = width;
    this.height = height;
    this.mode = "fit";
    this.customScale = 1;
    this.fitScale = this.measureFitScale();
    this.loadState = "ready";
    this.error.hidden = true;
    this.toolbar.hidden = false;
    this.stage.hidden = false;
    this.applyLayout(true);
  }

  private handleError() {
    if (this.loadState !== "loading") return;
    this.fail();
  }

  private fail() {
    this.loadState = "failed";
    this.mode = "fit";
    this.width = 0;
    this.height = 0;
    this.fitScale = 1;
    this.customScale = 1;
    this.stage.scrollLeft = 0;
    this.stage.scrollTop = 0;
    this.image.style.width = "";
    this.image.style.height = "";
    this.toolbar.hidden = true;
    this.stage.hidden = true;
    this.error.hidden = false;
    this.status.textContent = "";
  }

  private resetForLoading() {
    this.loadState = "loading";
    this.mode = "fit";
    this.width = 0;
    this.height = 0;
    this.fitScale = 1;
    this.customScale = 1;
    this.stage.scrollLeft = 0;
    this.stage.scrollTop = 0;
    this.image.style.width = "";
    this.image.style.height = "";
    this.toolbar.hidden = false;
    this.stage.hidden = false;
    this.error.hidden = true;
    this.status.textContent = t(IMAGE_LOADING_LABEL);
    this.updateControls();
  }

  private applyLayout(resetScroll: boolean) {
    if (this.loadState !== "ready") return;
    const scale = this.currentScale();
    this.image.style.width = this.width * scale + "px";
    this.image.style.height = this.height * scale + "px";
    if (resetScroll) {
      this.stage.scrollLeft = 0;
      this.stage.scrollTop = 0;
    }
    this.updateControls();
  }

  private updateControls() {
    const ready = this.loadState === "ready";
    const scale = this.currentScale();
    const atMin = scale <= IMAGE_MIN_SCALE + EPSILON;
    const atMax = scale >= IMAGE_MAX_SCALE - EPSILON;
    this.zoomOut.disabled = !ready || atMin;
    this.zoomIn.disabled = !ready || atMax;
    this.fit.disabled = !ready;
    this.original.disabled = !ready;
    this.fit.setAttribute("aria-pressed", String(ready && this.mode === "fit"));
    this.original.setAttribute(
      "aria-pressed",
      String(ready && this.mode === "custom" && Math.abs(this.customScale - 1) < EPSILON),
    );
    this.zoomOut.title = atMin ? t("已达最小缩放") : t(IMAGE_ZOOM_OUT_LABEL) + "（-）";
    this.zoomIn.title = atMax ? t("已达最大缩放") : t(IMAGE_ZOOM_IN_LABEL) + "（+）";
    if (!ready) {
      if (this.loadState !== "failed") this.status.textContent = t(IMAGE_LOADING_LABEL);
      return;
    }
    const percent = displayPercent(scale);
    const modeLabel =
      this.mode === "fit"
        ? t(IMAGE_FIT_LABEL)
        : Math.abs(this.customScale - 1) < EPSILON
          ? t(IMAGE_ORIGINAL_LABEL)
          : "";
    this.status.textContent =
      `${this.width} × ${this.height} · ${percent}%` + (modeLabel ? " · " + modeLabel : "");
  }

  private handleKeydown(event: KeyboardEvent) {
    if (this.loadState === "disposed" || event.defaultPrevented) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    let handled = false;
    if (event.key === "+" || event.key === "=") handled = this.zoomInStep();
    else if (event.key === "-" || event.key === "_") handled = this.zoomOutStep();
    else if (event.key === "0") handled = this.fitToViewport();
    else if (event.key === "1") handled = this.actualSize();
    if (handled) event.preventDefault();
  }
}
