import { t } from "../i18n.js";
import { iconButton, node } from "./elements.js";

export interface ArtifactPosition {
  index: number;
  row: number;
  column: number;
}

export function pageNavigation(count: number, index: number, select: (index: number) => void) {
  const controls = node("div");
  controls.className = "artifact-pagination";
  const input = node("input");
  input.type = "number";
  input.min = "1";
  input.max = String(count);
  input.value = String(index + 1);
  input.ariaLabel = t("页码");
  input.onchange = () => {
    const page = Number(input.value);
    if (Number.isInteger(page) && page > 0 && page <= count && page !== index + 1) select(page - 1);
    else input.value = String(index + 1);
  };
  input.onkeydown = (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      input.blur();
    }
  };
  const prev = iconButton(t("上一页"), "ChevronLeft", () => select(index - 1));
  const next = iconButton(t("下一页"), "ChevronRight", () => select(index + 1));
  prev.disabled = index <= 0;
  next.disabled = index >= count - 1;
  controls.append(prev, input, node("span", "/ " + count), next);
  return controls;
}

export function unavailable(
  message = t("无法预览此文档。请检查文件是否损坏、已加密或超过预览限制。"),
) {
  const p = node("p", message);
  p.className = "empty";
  return p;
}
