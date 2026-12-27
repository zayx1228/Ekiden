/// <reference lib="dom" />
import { t } from "../i18n.js";
import { element } from "./elements.js";

/** The preview is not a draft. Use the same input event as typing only on acceptance. */
export function mountPrediction(input: HTMLTextAreaElement, composing: () => boolean) {
  const ghost = element("composer-prediction");
  const text = element("prediction-text");
  const accept = element<HTMLButtonElement>("prediction-accept");
  const dismissed = new Set<string>();
  let current: { id: string; text: string } | undefined;
  function hide() {
    current = undefined;
    ghost.hidden = true;
    input.removeAttribute("aria-describedby");
    text.textContent = "";
    accept.removeAttribute("title");
  }
  function dismiss() {
    if (!current) return;
    dismissed.add(current.id);
    if (dismissed.size > 128) dismissed.delete(dismissed.values().next().value!);
    hide();
  }
  function usable() {
    return !!current && !input.value && !input.disabled && !composing();
  }
  function take() {
    if (!usable() || !current) return;
    const value = current.text;
    dismiss();
    input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.focus();
    input.setSelectionRange(value.length, value.length);
  }
  input.addEventListener("keydown", (event) => {
    if (
      !usable() ||
      event.defaultPrevented ||
      event.isComposing ||
      event.keyCode === 229 ||
      event.shiftKey ||
      event.metaKey ||
      event.altKey ||
      event.ctrlKey ||
      event.repeat
    )
      return;
    if (event.key !== "Tab" && event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === "Tab") take();
    else dismiss();
  });
  input.addEventListener("compositionstart", dismiss);
  input.addEventListener("input", () => {
    if (input.value) dismiss();
  });
  accept.onclick = take;
  return (id?: string, suggestion?: string) => {
    if (!id || !suggestion || input.value || input.disabled || composing() || dismissed.has(id)) {
      if (current) hide();
      return;
    }
    current = { id, text: suggestion };
    if (text.textContent !== suggestion) text.textContent = suggestion;
    accept.title = t("Tab 接受建议，Esc 忽略") + "\n" + suggestion;
    ghost.hidden = false;
    input.setAttribute("aria-describedby", ghost.id);
  };
}
