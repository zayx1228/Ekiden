import type { LightKind } from "../light-task.js";
import { t } from "../i18n.js";
import { element } from "./elements.js";

export type Purpose = "code" | "deck" | "sheet" | "writing" | "visual";
export function filePurpose(path: string): Purpose {
  if (/\.pptx$/i.test(path)) return "deck";
  if (/\.(?:xlsx|csv|tsv)$/i.test(path)) return "sheet";
  if (/\.(?:md|mdown|markdown|docx|txt|pdf)$/i.test(path)) return "writing";
  if (/\.(?:html?|jpg|jpeg|png|webp|gif|ico|bmp)$/i.test(path)) return "visual";
  return "code";
}

/** Suggest only a supported output. Trial artefacts can coexist with the full
 * delivery. Never guess that an arbitrary script is a finished document. */
export function primaryOutput(files: string[], kind: LightKind, trial: boolean) {
  return files
    .filter((path) => filePurpose(path) !== "code")
    .map((path) => {
      const purpose = filePurpose(path);
      const sample = /(?:试稿|小样|试做|示例|预览|sample|trial|preview|draft)/i.test(path);
      const final = /(?:终稿|最终|正式|完整|final|complete)/i.test(path);
      const native = /\.(?:docx|xlsx|pptx)$/i.test(path);
      const target = kind === "rename" ? "sheet" : kind;
      const score =
        (purpose === target ? 8 : 0) +
        (trial ? (sample ? 5 : 0) : final ? 5 : sample ? -5 : 0) +
        (native ? 2 : 0);
      return { path, score };
    })
    .sort((a, b) => b.score - a.score)[0]?.path;
}

export function layoutRatio(purpose: Purpose, mode: string, stacked = false) {
  if (mode === "chat") return 62;
  if (mode === "balanced") return 50;
  if (mode === "file") return stacked ? 39 : 33;
  if (stacked) return 54;
  return { code: 44, writing: 41, deck: 36, sheet: 36, visual: 38 }[purpose];
}

export function mountLayout(choose: (mode: string) => void) {
  const panel = element("editor-area");
  const select = element<HTMLSelectElement>("layout-choice");
  const holder = element("layout-picker");
  const trigger = element<HTMLButtonElement>("split-view");
  const handle = element("split-resize");
  let custom: number | undefined;
  let purpose: Purpose = "code";
  const ratio = () => custom ?? layoutRatio(purpose, select.value, panel.clientWidth <= 690);
  const apply = () => {
    const size = ratio();
    panel.style.setProperty("--conversation-width", size + "%");
    panel.style.setProperty("--conversation-height", size + "%");
    handle.setAttribute("aria-valuenow", String(size));
    handle.setAttribute("aria-valuetext", t("对话占 {0}%", size));
    const stacked = panel.clientWidth <= 690;
    handle.setAttribute("aria-orientation", stacked ? "horizontal" : "vertical");
    const mode = custom !== undefined ? t("自由调整") : select.selectedOptions[0]!.textContent;
    const name = {
      code: t("代码"),
      writing: t("文稿"),
      deck: t("演示文稿"),
      sheet: t("数据表格"),
      visual: t("视觉预览"),
    }[purpose];
    holder.title = [mode, name].join(" · ");
    trigger.title = trigger.ariaPressed === "true" ? t("收起分栏") : t("与对话并排");
  };
  const resize = (value: number) => {
    const start = custom === undefined;
    custom = Math.min(67, Math.max(33, Math.round(value)));
    select.value = "custom";
    if (start) choose("custom");
    apply();
  };
  const reset = () => {
    select.value = "auto";
    custom = undefined;
    apply();
  };
  select.onchange = () => {
    if (select.value === "custom") return;
    custom = undefined;
    choose(select.value);
    apply();
  };
  handle.onpointerdown = (event) => {
    if (!event.isPrimary || event.button !== 0) return;
    event.preventDefault();
    handle.setPointerCapture(event.pointerId);
    handle.classList.add("moving");
  };
  handle.onpointermove = (event) => {
    if (!handle.hasPointerCapture(event.pointerId)) return;
    const area = panel.getBoundingClientRect();
    resize(
      area.width <= 690
        ? ((area.bottom - event.clientY) / area.height) * 100
        : ((event.clientX - area.x) / area.width) * 100,
    );
  };
  handle.onlostpointercapture = () => handle.classList.remove("moving");
  function automatic() {
    reset();
    choose("auto");
  }
  handle.ondblclick = automatic;
  handle.onkeydown = (event) => {
    if (event.key === "Home" || event.key === "Enter") {
      event.preventDefault();
      automatic();
      return;
    }
    const delta =
      event.key === "ArrowLeft" || event.key === "ArrowDown"
        ? -2
        : event.key === "ArrowRight" || event.key === "ArrowUp"
          ? 2
          : 0;
    if (!delta) return;
    event.preventDefault();
    resize(ratio() + delta);
  };
  new ResizeObserver(apply).observe(panel);
  return {
    update(path: string | undefined, split: boolean) {
      holder.hidden = !path;
      handle.hidden = !split;
      if (!path) return;
      purpose = filePurpose(path);
      panel.dataset.purpose = purpose;
      apply();
    },
    reset,
  };
}
