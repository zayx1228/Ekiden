/// <reference lib="dom" />
import { actionButton, icon, iconButton, node } from "./elements.js";

export interface Decision {
  title: string;
  description: string;
  close: string;
  action?: string;
  cancel?: string;
  danger?: boolean;
  path?: string;
  directory?: boolean;
}

/** The renderer and the isolated preload use the same controls. Only the
 * action button can grant consent. Closing, Esc and cancellation always deny. */
export function presentDecision(
  question: Decision,
  options: { signal?: AbortSignal; trusted?: boolean } = {},
): Promise<boolean> {
  const { signal, trusted } = options;
  if (signal?.aborted || document.querySelector(".decision[open]")) return Promise.resolve(false);
  const previous = document.activeElement;
  const parent = previous?.closest("dialog");
  const dialog = node("dialog");
  dialog.className = "detail-sheet decision";
  dialog.setAttribute("role", "alertdialog");
  const header = node("header");
  const title = node("h2", question.title);
  title.id = "decision-title";
  dialog.setAttribute("aria-labelledby", title.id);
  const dismiss = () => dialog.close();
  header.append(title, iconButton(question.close, "X", dismiss));
  const body = node("div");
  body.className = "sheet-body";
  const description = node("p", question.description);
  description.id = "decision-description";
  body.append(description);
  if (question.path) {
    const target = node("div");
    target.className = "decision-target";
    const path = node("code", question.path);
    path.id = "decision-path";
    path.dir = "ltr";
    target.append(icon(question.directory ? "FolderClosed" : "File"), path);
    body.append(target);
  }
  dialog.setAttribute("aria-describedby", description.id + (question.path ? " decision-path" : ""));
  const footer = node("footer");
  const cancel = actionButton(question.cancel ?? question.close, dismiss);
  cancel.autofocus = true;
  footer.append(cancel);
  let accepted = false;
  if (question.action) {
    const apply = node("button", question.action);
    apply.type = "button";
    apply.className = question.danger ? "button danger" : "primary";
    apply.onclick = (event) => {
      if (!dialog.open || (trusted && !event.isTrusted)) return;
      accepted = true;
      dialog.close();
    };
    footer.append(apply);
  }
  // Keep Esc and Enter in the topmost dialog, including over unsaved tabs.
  dialog.onkeydown = (event) => {
    if (event.key === "Escape" || event.key === "Enter" || event.key === " ") {
      event.stopPropagation();
      if (event.isComposing || event.keyCode === 229) event.preventDefault();
    }
  };
  dialog.append(header, body, footer);
  document.body.append(dialog);
  return new Promise<boolean>((resolve) => {
    const finish = () => {
      signal?.removeEventListener("abort", dismiss);
      parent?.removeEventListener("close", dismiss);
      dialog.remove();
      resolve(accepted && !signal?.aborted && (!parent || parent.open));
    };
    signal?.addEventListener("abort", dismiss, { once: true });
    parent?.addEventListener("close", dismiss, { once: true });
    dialog.addEventListener("close", finish, { once: true });
    try {
      dialog.showModal();
    } catch {
      finish();
    }
  });
}
