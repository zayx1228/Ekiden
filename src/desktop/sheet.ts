/// <reference lib="dom" />
import { t } from "../i18n.js";
import { presentDecision, type Decision } from "./decision.js";
import { actionButton, iconButton, node } from "./elements.js";
import { errorMessage } from "./ui-text.js";

export function field(name: string, input: HTMLElement, hint?: string) {
  const label = node("label");
  label.className = "sheet-field";
  const title = node("span", name);
  label.append(title, input);
  if (hint) label.append(node("small", hint));
  return label;
}

export function sheet(title: string, hint?: string) {
  const dialog = node("dialog");
  dialog.className = "detail-sheet";
  dialog.ariaLabel = title;
  const header = node("header");
  const caption = node("div");
  caption.append(node("h2", title));
  if (hint) caption.append(node("p", hint));
  const close = iconButton(t("关闭"), "X", () => dialog.close());
  header.append(caption, close);
  const body = node("div");
  body.className = "sheet-body";
  const footer = node("footer");
  const status = node("p");
  status.className = "sheet-status";
  status.setAttribute("role", "status");
  const report = (reason?: unknown) => {
    status.classList.toggle("error", !!reason);
    status.textContent = reason ? errorMessage(reason) : "";
  };
  let busy = false;
  const run = async (fn: () => Promise<void>) => {
    if (busy || !dialog.open) return;
    const active = document.activeElement;
    busy = true;
    report();
    body.inert = footer.inert = close.disabled = true;
    dialog.setAttribute("aria-busy", "true");
    try {
      await fn();
    } catch (e) {
      report(e);
    } finally {
      body.inert = footer.inert = close.disabled = busy = false;
      dialog.removeAttribute("aria-busy");
      if (
        dialog.open &&
        (document.activeElement === document.body || document.activeElement === dialog)
      ) {
        if (
          active instanceof HTMLElement &&
          dialog.contains(active) &&
          !active.matches(":disabled")
        )
          active.focus({ preventScroll: true });
        else
          (footer.querySelector<HTMLElement>("button.primary:enabled") ?? close).focus({
            preventScroll: true,
          });
      }
    }
  };
  dialog.append(header, body, status, footer);
  document.body.append(dialog);
  dialog.oncancel = (event) => {
    if (busy) event.preventDefault();
  };
  dialog.addEventListener("close", () => dialog.remove(), { once: true });
  dialog.showModal();
  return { dialog, body, status, footer, report, run };
}

export function confirmAction(
  title: string,
  description: string,
  action: string,
  options: Pick<Decision, "danger" | "cancel" | "path" | "directory"> = {},
) {
  return presentDecision({
    title,
    description,
    action,
    close: t("关闭"),
    cancel: t("取消"),
    ...options,
  });
}

export type MenuAction = [string, Parameters<typeof iconButton>[1], () => void];
export function overflowMenu(label: string, items: MenuAction[], style = "icon") {
  const trigger = iconButton(label, "Ellipsis", () => {
    const previous = trigger.nextElementSibling;
    if (previous instanceof HTMLElement && previous.matches(".action-menu:popover-open")) {
      previous.hidePopover();
      return;
    }
    trigger.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" });
    const menu = node("div");
    menu.className = "action-menu";
    menu.popover = "auto";
    menu.setAttribute("role", "menu");
    menu.ariaLabel = label;
    const buttons = items.map(([text, icon, run]) => {
      const button = actionButton(
        text,
        () => {
          menu.hidePopover();
          trigger.focus({ preventScroll: true });
          run();
        },
        "menu-entry",
        icon,
      );
      button.setAttribute("role", "menuitem");
      return button;
    });
    menu.append(...buttons);
    trigger.after(menu);
    trigger.ariaExpanded = "true";
    menu.ontoggle = () => {
      if (!menu.matches(":popover-open")) {
        menu.remove();
        trigger.ariaExpanded = "false";
      }
    };
    menu.onkeydown = (event) => {
      const i = buttons.findIndex((item) => item === document.activeElement);
      if (
        event.key === "ArrowDown" ||
        event.key === "ArrowUp" ||
        event.key === "Home" ||
        event.key === "End"
      ) {
        event.preventDefault();
        const next =
          event.key === "Home"
            ? 0
            : event.key === "End"
              ? buttons.length - 1
              : i + (event.key === "ArrowDown" ? 1 : -1);
        buttons[(next + buttons.length) % buttons.length]?.focus();
      } else if (event.key === "Escape" || event.key === "Tab") {
        event.preventDefault();
        menu.hidePopover();
        trigger.focus({ preventScroll: true });
      }
    };
    menu.showPopover();
    const rect = trigger.getBoundingClientRect();
    menu.style.left =
      Math.max(8, Math.min(rect.right - menu.offsetWidth, innerWidth - menu.offsetWidth - 8)) +
      "px";
    const top =
      rect.bottom + menu.offsetHeight + 12 > innerHeight
        ? rect.top - menu.offsetHeight - 4
        : rect.bottom + 4;
    menu.style.top = Math.max(8, Math.min(top, innerHeight - menu.offsetHeight - 8)) + "px";
    buttons[0]?.focus({ preventScroll: true });
  });
  trigger.className = style;
  trigger.setAttribute("aria-haspopup", "menu");
  trigger.ariaExpanded = "false";
  return trigger;
}
