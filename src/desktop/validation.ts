/// <reference lib="dom" />
import { t } from "../i18n.js";
import { node } from "./elements.js";

/** Keep the browser's submission checks. Replace just its default tooltip,
 * including for dynamically created forms and the first of several errors. */
export function installValidation(doc: Document) {
  let pending = false;
  let clear: (() => void) | undefined;
  doc.addEventListener(
    "invalid",
    (event) => {
      const field = event.target;
      if (!(
        field instanceof HTMLInputElement ||
        field instanceof HTMLTextAreaElement ||
        field instanceof HTMLSelectElement
      ))
        return;
      event.preventDefault();
      if (pending) return;
      pending = true;
      queueMicrotask(() => {
        pending = false;
        clear?.();
        if (!field.isConnected || field.validity.valid || !field.getClientRects().length) return;
        field.focus();
        if (doc.activeElement !== field) return;
        const tip = node(
          "span",
          field.validity.valueMissing
            ? field instanceof HTMLSelectElement
              ? t("请选择一项。")
              : t("请填写此项。")
            : t("请检查输入的内容。"),
        );
        tip.id = "field-validation";
        tip.setAttribute("role", "alert");
        const invalid = field.getAttribute("aria-invalid");
        const description = field.getAttribute("aria-describedby");
        field.setAttribute("aria-invalid", "true");
        field.setAttribute("aria-describedby", [description, tip.id].filter(Boolean).join(" "));
        field.after(tip);
        const events = new AbortController();
        clear = () => {
          events.abort();
          tip.remove();
          if (invalid === null) field.removeAttribute("aria-invalid");
          else field.setAttribute("aria-invalid", invalid);
          if (description === null) field.removeAttribute("aria-describedby");
          else field.setAttribute("aria-describedby", description);
          clear = undefined;
        };
        for (const type of ["input", "change"])
          field.addEventListener(type, clear, { signal: events.signal });
        field.form?.addEventListener("reset", clear, { signal: events.signal });
        field.closest("dialog")?.addEventListener("close", clear, { signal: events.signal });
      });
    },
    true,
  );
}
