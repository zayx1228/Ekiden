/// <reference lib="dom" />

import { t } from "../i18n.js";
import type { DesktopApi } from "./contracts.js";
import { element, node } from "./elements.js";
import { errorMessage } from "./ui-text.js";

/** Scope each asynchronous file index and every selection to the chat and
 * worktree that opened it. A dialog can reopen before the first read finishes. */
export function mountComposerReferences(
  api: Pick<DesktopApi, "fileIndex">,
  input: HTMLTextAreaElement,
  context: () => string,
  toolRoot: () => string | undefined,
) {
  const dialog = element<HTMLDialogElement>("reference-dialog");
  const filter = element<HTMLInputElement>("reference-filter");
  const results = element("reference-results");
  let generation = 0;
  filter.setAttribute("aria-controls", results.id);
  element("close-reference").onclick = () => dialog.close();
  dialog.onclose = () => {
    if (dialog.open) return;
    filter.oninput = null;
    results.replaceChildren();
  };
  filter.onkeydown = (event) => {
    if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    const first = results.querySelector("button");
    if (!first) return;
    if (event.key === "Enter") {
      event.preventDefault();
      if (!event.repeat) first.click();
    } else if (event.key === "ArrowDown") {
      event.preventDefault();
      first.focus();
    }
  };
  element("attach").onclick = async () => {
    const root = toolRoot();
    if (!root || input.disabled || dialog.open) return;
    const key = context();
    const request = ++generation;
    const current = () => {
      if (request !== generation || !dialog.open) return false;
      if (context() === key && root === toolRoot() && !input.disabled) return true;
      dialog.close();
      return false;
    };
    filter.value = "";
    filter.oninput = null;
    dialog.setAttribute("aria-label", t("引用项目文件"));
    results.textContent = t("正在读取文件…");
    dialog.showModal();
    filter.focus();
    let files: string[];
    try {
      files = await api.fileIndex(root);
    } catch (error) {
      if (current()) results.textContent = errorMessage(error);
      return;
    }
    function render() {
      if (!current()) return;
      const query = filter.value.trim().toLowerCase();
      const rows: HTMLButtonElement[] = [];
      for (const path of files) {
        if (!path.toLowerCase().includes(query)) continue;
        const row = node("button", path);
        row.className = "file-row";
        row.title = path;
        const index = rows.length;
        row.onkeydown = (event) => {
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
          event.preventDefault();
          if (event.key === "ArrowDown") rows[index + 1]?.focus();
          else (rows[index - 1] ?? filter).focus();
        };
        row.onclick = () => {
          if (!current()) return;
          const value = (/\s/.test(path) ? '@"' + path + '"' : "@" + path) + " ";
          const { selectionStart, selectionEnd, maxLength } = input;
          if (
            maxLength >= 0 &&
            input.value.length - (selectionEnd - selectionStart) + value.length > maxLength
          ) {
            if (!results.querySelector("p")) {
              const error = node("p", t("消息已达到长度上限。"));
              error.setAttribute("role", "alert");
              results.prepend(error);
            }
            return;
          }
          input.setRangeText(value, selectionStart, selectionEnd, "end");
          dialog.close();
          input.focus();
          input.dispatchEvent(new Event("input", { bubbles: true }));
        };
        rows.push(row);
        if (rows.length === 60) break;
      }
      results.replaceChildren(...rows);
      if (!rows.length) results.append(node("p", t("未找到文件")));
    }
    if (!current()) return;
    filter.oninput = render;
    render();
  };
}
