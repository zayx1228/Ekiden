/// <reference lib="dom" />

import { t } from "../i18n.js";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";

import type { DesktopApi, TerminalEvent } from "./contracts.js";
import { element } from "./elements.js";
import { compactPath, errorMessage } from "./ui-text.js";

export function mountTerminal(api: DesktopApi) {
  const panel = element("terminal-panel");
  const target = element("terminal-screen");
  const toggle = element<HTMLButtonElement>("toggle-terminal");
  const restart = element<HTMLButtonElement>("terminal-start");
  const stop = element<HTMLButtonElement>("terminal-stop");
  const status = element("terminal-location");
  const shell = new Terminal({
    fontSize: 13,
    fontFamily:
      '"JetBrains Mono Variable", ui-monospace, "SF Mono", Menlo, "Cascadia Mono", Consolas, monospace',
    lineHeight: 1.17,
    scrollback: 4000,
    cursorBlink: true,
    theme: {
      background: "#191b20",
      foreground: "#f0f2f5",
      cursor: "#8ec5ff",
      selectionBackground: "#365476",
    },
  });
  const fit = new FitAddon();
  shell.loadAddon(fit);
  let attached = false;
  let starting = false;
  let busy = false;
  let session: string | undefined;
  let workspace: string | undefined;
  let sessionRoot: string | undefined;
  let location = "";
  let queued: TerminalEvent[] = [];

  function controls() {
    restart.hidden = !attached || !!session;
    stop.hidden = !attached || !session;
    restart.disabled = starting || busy || !workspace;
    stop.disabled = busy || !session;
    const other = !!session && workspace !== sessionRoot;
    shell.options.disableStdin = other;
    if (session) status.textContent = other ? t("其他工作树 · 只读 · ") + location : location;
  }

  function receive(event: TerminalEvent) {
    if (!session && starting) {
      queued.push(event);
      return;
    }
    if (event.id !== session) return;
    if (event.type === "data") {
      shell.write(event.data, () => api.acknowledgeTerminal(event.id, event.data.length));
    } else {
      session = undefined;
      shell.writeln(t("\r\n[终端已退出，代码 {0}]", event.code));
      controls();
    }
  }

  api.onTerminal(receive);
  shell.onData((data) => {
    if (session && workspace === sessionRoot) api.terminalInput(session, data);
  });
  shell.onResize(({ cols, rows }) => {
    if (session) api.resizeTerminal(session, Math.min(cols, 500), Math.min(rows, 200));
  });
  shell.attachCustomKeyEventHandler((event) => {
    if (
      event.type === "keydown" &&
      event.ctrlKey &&
      event.shiftKey &&
      event.key.toLowerCase() === "c" &&
      shell.hasSelection()
    ) {
      void api.copy(shell.getSelection()).catch(() => {});
      return false;
    }
    return true;
  });
  new ResizeObserver(() => {
    if (attached && !panel.hidden) fit.fit();
  }).observe(target);

  async function start(directory?: string) {
    if (!workspace || panel.hidden || starting || session) return;
    if (!attached) {
      element("terminal-open-project").hidden = true;
      target.hidden = false;
      shell.open(target);
      attached = true;
    }
    starting = true;
    sessionRoot = workspace;
    controls();
    target.removeAttribute("data-ready");
    status.title = "";
    status.textContent = t("正在启动…");
    shell.reset();
    try {
      fit.fit();
      const opened = await api.startTerminal(
        {
          cols: Math.min(shell.cols, 500),
          rows: Math.min(shell.rows, 200),
        },
        sessionRoot,
        ...(directory === undefined ? [] : [directory]),
      );
      session = opened.id;
      location = opened.shell + " · " + compactPath(opened.cwd);
      status.title = opened.cwd;
      target.dataset.ready = "true";
    } catch (error) {
      status.textContent = t("终端启动失败");
      shell.writeln(errorMessage(error));
    } finally {
      starting = false;
      queued.forEach(receive);
      queued = [];
      controls();
      if (!panel.hidden) shell.focus();
    }
  }

  toggle.onclick = () => {
    panel.hidden = !panel.hidden;
    toggle.setAttribute("aria-expanded", String(!panel.hidden));
    if (panel.hidden) {
      toggle.focus();
      return;
    }
    if (!attached) void start();
    else {
      fit.fit();
      shell.focus();
    }
  };
  restart.onclick = () => void start();
  stop.onclick = async () => {
    const id = session;
    if (!id || busy) return;
    busy = true;
    controls();
    try {
      await api.stopTerminal(id);
      if (session === id) {
        session = undefined;
        shell.writeln(t("\r\n[终端已结束]"));
      }
    } catch (error) {
      shell.writeln("\r\n" + errorMessage(error));
    } finally {
      busy = false;
      controls();
    }
  };
  element("terminal-hide").onclick = () => toggle.click();
  document.addEventListener("keydown", (event) => {
    if (document.querySelector("dialog[open]")) return;
    if (event.ctrlKey && !event.shiftKey && event.code === "Backquote") {
      event.preventDefault();
      toggle.click();
    }
  });
  return {
    languageChanged: controls,
    openDirectory(directory: string) {
      if (starting || busy) throw new Error(t("终端正在切换，请稍后再试。"));
      panel.hidden = false;
      toggle.setAttribute("aria-expanded", "true");
      if (session) {
        fit.fit();
        shell.focus();
        throw new Error(t("已保留运行中的终端。请先停止当前会话，再从指定目录打开。"));
      }
      void start(directory);
    },
    setWorkspace(root: string | undefined) {
      if (root === workspace) return;
      workspace = root;
      controls();
      // Navigation may select a chat's worktree immediately after the project.
      // Only fulfill a visible panel's first open, never restart a stopped shell.
      if (root && !attached && !panel.hidden) queueMicrotask(() => void start());
    },
  };
}
