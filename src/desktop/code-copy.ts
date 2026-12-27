import { t } from "../i18n.js";
export const COPY_CODE_LABEL = "复制代码";
export const COPYING_CODE_LABEL = "复制中…";
export const COPIED_CODE_LABEL = "已复制";
export const COPY_CODE_FAILED_LABEL = "复制失败，重试";
export const COPY_FEEDBACK_MS = 1800;
export const COPY_FAILURE_MS = 3000;

export type CodeCopyState = "idle" | "pending" | "success" | "error";

export interface CodeCopyButton {
  textContent: string | null;
  title: string;
  dataset?: Record<string, string | undefined>;
  isConnected?: boolean;
  addEventListener(type: "click", listener: () => void): void;
}

export interface CodeCopyController {
  readonly state: CodeCopyState;
  dispose(): void;
}

const controllers = new Map<CodeCopyButton, CodeCopyController>();

function setLabel(button: CodeCopyButton, text: string, title: string, state: CodeCopyState) {
  button.textContent = text;
  button.title = title;
  if (button.dataset) button.dataset.state = state;
}

/**
 * Wires a copy button to a clipboard write. Each button owns its feedback state,
 * timers and generation counter so stale async results never overwrite newer actions.
 */
export function attachCodeCopy(
  button: CodeCopyButton,
  text: string,
  copy: (text: string) => Promise<void> | void,
): CodeCopyController {
  let state: CodeCopyState = "idle";
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  let registered = false;

  const connected = () => button.isConnected !== false;
  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  const isCurrent = (token: number) => !disposed && token === generation;
  const unregister = () => {
    if (registered) {
      controllers.delete(button);
      registered = false;
    }
  };
  const register = () => {
    if (!disposed && !registered) {
      controllers.set(button, controller);
      registered = true;
    }
  };
  const update = (next: CodeCopyState) => {
    state = next;
    if (next === "idle") {
      setLabel(button, t(COPY_CODE_LABEL), t(COPY_CODE_LABEL), "idle");
      unregister();
    } else if (next === "pending") {
      setLabel(button, t(COPYING_CODE_LABEL), t("正在复制代码"), "pending");
    } else if (next === "success") {
      setLabel(button, t(COPIED_CODE_LABEL), t(COPIED_CODE_LABEL), "success");
    } else {
      setLabel(button, t(COPY_CODE_FAILED_LABEL), t("复制代码失败，点击重试"), "error");
    }
  };
  const scheduleReset = (token: number, delay: number) => {
    timer = setTimeout(() => {
      timer = undefined;
      if (!isCurrent(token)) return;
      if (!connected()) {
        controller.dispose();
        return;
      }
      if (state !== "pending") update("idle");
    }, delay);
  };
  const controller: CodeCopyController = {
    get state() {
      return state;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      generation++;
      clearTimer();
      unregister();
    },
  };

  button.addEventListener("click", () => {
    void (async () => {
      if (disposed || !connected()) return;
      clearTimer();
      const token = ++generation;
      register();
      update("pending");
      try {
        await copy(text);
      } catch {
        if (!isCurrent(token)) return;
        if (!connected()) {
          controller.dispose();
          return;
        }
        update("error");
        scheduleReset(token, COPY_FAILURE_MS);
        return;
      }
      if (!isCurrent(token)) return;
      if (!connected()) {
        controller.dispose();
        return;
      }
      update("success");
      scheduleReset(token, COPY_FEEDBACK_MS);
    })();
  });

  update("idle");
  return controller;
}

/** Cancels pending feedback for matching buttons, e.g. when messages are replaced. */
export function disposeCodeCopiesWhere(matches: (button: CodeCopyButton) => boolean): void {
  for (const [button, controller] of [...controllers]) {
    if (matches(button)) controller.dispose();
  }
}
