/// <reference lib="dom" />
import { knownLabel, locale, t } from "../i18n.js";

/** Capture only the original static shell, before mounting any user content.
 * Re-apply a binding only while it still owns the node / attribute. */
export function bindShell(document: Document, mac: boolean) {
  const update: (() => void)[] = [];
  function bind(initial: string, get: () => string | null, set: (s: string) => void) {
    const key = knownLabel(initial) ? initial : initial.trim().replace(/[ \n\t]+/gu, " ");
    if (!knownLabel(key)) return;
    let previous = initial;
    update.push(() => {
      if (get() !== previous) return;
      let value = t(key);
      if (mac)
        value = value
          .replace(/Ctrl\+Shift\+([EG])/gu, "⇧⌘$1")
          .replace(/Ctrl\+([BNOPKS,])/gu, "⌘$1");
      previous = initial === key ? value : initial.replace(initial.trim(), () => value);
      set(previous);
    });
  }
  for (const element of document.body.querySelectorAll("*")) {
    if (element.matches(".rail button[title]")) {
      element.setAttribute("data-rail-title", element.getAttribute("title")!);
      element.removeAttribute("title");
    }
    for (const attr of [
      "title",
      "aria-label",
      "aria-description",
      "placeholder",
      "data-prompt",
      "data-rail-title",
      "alt",
    ]) {
      const value = element.getAttribute(attr);
      if (value)
        bind(
          value,
          () => element.getAttribute(attr),
          (text) => element.setAttribute(attr, text),
        );
    }
    for (const child of element.childNodes) {
      if (child.nodeType !== Node.TEXT_NODE || !child.textContent?.trim()) continue;
      bind(
        child.textContent,
        () => child.textContent,
        (text) => {
          child.textContent = text;
        },
      );
    }
  }
  return () => {
    document.documentElement.lang = locale;
    for (const apply of update) apply();
  };
}
