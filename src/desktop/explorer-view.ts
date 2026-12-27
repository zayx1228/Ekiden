/// <reference lib="dom" />
import { t } from "../i18n.js";
import type { DesktopApi, ProjectEntry } from "./contracts.js";
import { mountExplorerCompare } from "./explorer-compare.js";
import type { ExplorerEdit } from "./explorer-files.js";
import { explorerShortcut, type ExplorerCommand, type ExplorerMenuInput } from "./explorer-menu.js";
import { element, node } from "./elements.js";
import { errorMessage } from "./ui-text.js";

const parentOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
export const containsPath = (parent: string, child: string) =>
  parent === child || child.startsWith(parent + "/");
export function replacePath(path: string, from: string, to: string) {
  return containsPath(from, path) ? to + path.slice(from.length) : path;
}

interface ExplorerHost {
  root(): string | undefined;
  dirty(path: string): boolean;
  open(path: string, how: "open" | "openSide" | "preview" | "source"): void;
  terminal(directory: string): void;
  refresh(): void;
  changed(root: string, edit: ExplorerEdit, result: string): void;
}

interface Selection {
  kind: ExplorerMenuInput["kind"];
  path: string;
  row: HTMLElement;
  directory: string;
}

/** Keep cut/copy scoped to this workspace. Only explicit path commands write
 * text to the OS clipboard. Never treat external clipboard text as a file. */
export function mountExplorer(
  api: DesktopApi,
  tree: HTMLElement,
  filter: HTMLInputElement,
  host: ExplorerHost,
) {
  const status = element("file-tree-status");
  let clipboard: { path: string; cut: boolean } | undefined;
  let active: string | undefined;
  let compare: ReturnType<typeof mountExplorerCompare> | undefined;
  let selected: string | undefined;
  let epoch = 0;
  let busy = false;
  let cancelName: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expanded = new Set<string>();
  let reveal: string | undefined;

  function notice(text: string, error = false) {
    clearTimeout(timer);
    if (!status) return;
    status.hidden = !text;
    status.textContent = text;
    status.dataset.error = String(error);
    if (text)
      timer = setTimeout(
        () => {
          status.hidden = true;
        },
        error ? 8500 : 3500,
      );
  }
  function decorateState(row: HTMLElement) {
    const path = row.dataset.entry;
    row.classList.toggle("cut-entry", !!clipboard?.cut && clipboard.path === path);
    if (selected && selected === path) row.dataset.compare = "";
    else delete row.dataset.compare;
    if (active && active === path) row.setAttribute("aria-current", "true");
    else row.removeAttribute("aria-current");
  }
  function markEntries() {
    for (const row of tree.querySelectorAll<HTMLElement>("[data-entry]")) decorateState(row);
  }
  function selection(target: EventTarget | null): Selection {
    const row =
      target instanceof Element
        ? (target.closest<HTMLElement>("[data-entry]") ??
          target
            .closest<HTMLElement>(".folder-children")
            ?.parentElement?.querySelector("summary") ??
          tree)
        : tree;
    const path = row.dataset.entry ?? "";
    const kind = (row.dataset.kind ?? "root") as Selection["kind"];
    return { row, path, kind, directory: kind === "directory" ? path : parentOf(path) };
  }
  function requestName(command: "rename" | "createFolder" | "createFile", target: Selection) {
    cancelName?.();
    const { path, row, kind } = target;
    const rename = command === "rename";
    const label = rename
      ? t("重命名")
      : command === "createFolder"
        ? t("新建文件夹")
        : t("新建文件");
    const input = node("input");
    input.className = "file-tree-name";
    input.setAttribute("aria-label", label);
    input.autocomplete = "off";
    input.spellcheck = false;
    input.placeholder = label;
    input.value = rename ? path.split("/").at(-1)! : "";
    const parent =
      kind === "directory" && !rename ? (row.parentElement as HTMLDetailsElement) : null;
    if (parent) {
      parent.open = true;
      row.after(input);
    } else if (row === tree) row.prepend(input);
    else row.before(input);
    if (rename) row.hidden = true;
    const dot = input.value.lastIndexOf(".");
    input.focus();
    input.setSelectionRange(0, kind === "file" && dot > 0 ? dot : input.value.length);
    return new Promise<string | undefined>((resolve) => {
      const finish = (name?: string) => {
        cancelName = undefined;
        input.onblur = null;
        input.remove();
        if (rename) row.hidden = false;
        resolve(name);
      };
      cancelName = () => finish();
      input.onblur = () => finish();
      input.onkeydown = (event) => {
        event.stopPropagation();
        if (event.isComposing) return;
        if (event.key === "Escape") {
          event.preventDefault();
          finish();
          row.focus();
        } else if (event.key === "Enter") {
          event.preventDefault();
          if (!input.value.trim() || /[\\/]/.test(input.value)) {
            notice(t("请输入单个文件或文件夹的名称。"), true);
            return;
          }
          finish(input.value);
        }
      };
    });
  }

  async function edit(input: ExplorerEdit) {
    if (busy || input.root !== host.root()) return;
    const modifying =
      input.action === "rename" || input.action === "move" || input.action === "trash";
    if (modifying && host.dirty(input.path))
      throw new Error(t("请先保存或关闭此处未保存的文件，再继续操作。"));
    const request = epoch;
    busy = true;
    const panel = element("file-panel");
    if (modifying) panel.inert = true;
    tree.setAttribute("aria-busy", "true");
    try {
      const result = await api.editExplorer(input);
      if (result === null) return;
      host.changed(input.root, input, result);
      if (request !== epoch) return;
      if (modifying) {
        if (clipboard && containsPath(input.path, clipboard.path)) clipboard = undefined;
        if (selected && containsPath(input.path, selected))
          selected =
            input.action === "trash" ? undefined : replacePath(selected, input.path, result);
        for (const dir of [...expanded]) {
          if (!containsPath(input.path, dir)) continue;
          expanded.delete(dir);
          if (input.action !== "trash") expanded.add(replacePath(dir, input.path, result));
        }
      }
      if (input.action !== "trash") {
        reveal = result;
        for (let parent = parentOf(result); parent; parent = parentOf(parent)) expanded.add(parent);
        filter.value = "";
      }
      host.refresh();
      if (input.action === "createFile") host.open(result, "source");
      notice(
        input.action === "trash"
          ? api.isMac
            ? t("已移到废纸篓")
            : t("已移到回收站")
          : t("已更新 ") + result,
      );
    } finally {
      panel.inert = false;
      tree.removeAttribute("aria-busy");
      busy = false;
    }
  }

  async function execute(command: ExplorerCommand, target: Selection) {
    const root = host.root();
    if (!root || busy) return;
    const request = epoch;
    const { row, kind, path, directory } = target;
    const file = kind === "file";
    const item = file || kind === "directory";
    switch (command) {
      case "open":
      case "openSide":
      case "preview":
      case "source":
        if (file) host.open(path, command);
        return;
      case "expand":
      case "fold":
        if (kind === "directory")
          (row.parentElement as HTMLDetailsElement).open = command === "expand";
        return;
      case "find":
        filter.value = directory ? directory + "/" : "";
        host.refresh();
        filter.focus();
        return;
      case "collapse":
        expanded.clear();
        filter.value = "";
        host.refresh();
        return;
      case "refresh":
        host.refresh();
        return;
      case "terminal":
        host.terminal(directory);
        return;
      case "reveal":
        return api.revealEntry({ root, path });
      case "copyName":
      case "relative":
      case "absolute": {
        const text =
          command === "absolute"
            ? await api.absolutePath({ root, path })
            : command === "copyName"
              ? path.split("/").at(-1)!
              : path || ".";
        if (request !== epoch) return;
        await api.copy(text);
        clipboard = undefined;
        markEntries();
        notice(t("已复制 ") + text);
        return;
      }
      case "selectCompare":
        if (file) {
          selected = path;
          markEntries();
          notice(t("已选中 ") + path + t("。右键另一个文件，选择“与所选项比较”。"));
        }
        return;
      case "clearCompare":
        selected = undefined;
        markEntries();
        notice("");
        return;
      case "compare":
        if (!file || !selected || selected === path) return;
        if (host.dirty(selected) || host.dirty(path))
          throw new Error(t("比较使用磁盘上的内容，请先保存这两个文件的改动。"));
        compare ??= mountExplorerCompare(api);
        return compare.open(root, selected, path);
      case "copy":
      case "cut":
        if (!item) return;
        clipboard = { path, cut: command === "cut" };
        markEntries();
        notice((clipboard.cut ? t("已剪切 ") : t("已复制 ")) + path + t("，可在项目内粘贴"));
        return;
      case "paste":
        if (clipboard && kind !== "link")
          await edit({
            root,
            path: clipboard.path,
            action: clipboard.cut ? "move" : "copy",
            directory,
          });
        return;
      case "duplicate":
        if (item) await edit({ root, path, action: "copy", directory: parentOf(path) });
        return;
      case "trash":
        if (item) await edit({ root, path, action: "trash" });
        return;
      case "rename":
      case "createFile":
      case "createFolder": {
        if (kind === "link" || (command === "rename" && !item)) return;
        const name = await requestName(command, target);
        if (!name || request !== epoch) return;
        await edit({ root, path: command === "rename" ? path : directory, action: command, name });
        return;
      }
    }
  }
  function run(command: ExplorerCommand, target: Selection) {
    const request = epoch;
    void execute(command, target).catch((error) => {
      if (request === epoch) notice(errorMessage(error), true);
    });
  }
  async function menu(target: Selection, x: number, y: number) {
    if (!host.root() || busy) return;
    const request = epoch;
    const { row, kind, path } = target;
    row.focus({ preventScroll: true });
    row.classList.add("context-entry");
    try {
      const command = await api.explorerMenu({
        x,
        y,
        kind,
        expanded: kind === "directory" && (row.parentElement as HTMLDetailsElement).open,
        document: /\.(?:md|markdown|mdown|html?)$/i.test(path),
        canPaste: !!clipboard,
        comparison: !selected ? undefined : selected === path ? "selected" : "ready",
      });
      if (command && request === epoch && row.isConnected) run(command, target);
    } catch (error) {
      if (request === epoch) notice(errorMessage(error), true);
    } finally {
      row.classList.remove("context-entry");
    }
  }
  tree.oncontextmenu = (event) => {
    if (event.target instanceof HTMLInputElement) return;
    event.preventDefault();
    void menu(selection(event.target), event.clientX, event.clientY);
  };
  tree.onkeydown = (event) => {
    if (event.defaultPrevented || event.isComposing || event.target instanceof HTMLInputElement)
      return;
    if (event.key === "Escape" && (clipboard || selected)) {
      clipboard = undefined;
      selected = undefined;
      markEntries();
      notice("");
      event.preventDefault();
      return;
    }
    const target = selection(event.target);
    if (
      !event.shiftKey &&
      !event.altKey &&
      !event.metaKey &&
      !event.ctrlKey &&
      ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)
    ) {
      event.preventDefault();
      const { row, kind } = target;
      if (event.key === "ArrowLeft") {
        const folder = row.parentElement as HTMLDetailsElement;
        if (kind === "directory" && folder.open) folder.open = false;
        else row.closest(".folder-children")?.parentElement?.querySelector("summary")?.focus();
        return;
      }
      if (event.key === "ArrowRight" && row !== tree) {
        if (kind !== "directory") return;
        const folder = row.parentElement as HTMLDetailsElement;
        if (!folder.open) folder.open = true;
        else
          folder
            .querySelector<HTMLElement>(".folder-children [data-entry]:not(:disabled)")
            ?.focus();
        return;
      }
      const rows = Array.from(
        tree.querySelectorAll<HTMLElement>("[data-entry]:not(:disabled)"),
      ).filter((entry) => entry.getClientRects().length);
      const index = rows.indexOf(row);
      const next =
        event.key === "Home"
          ? 0
          : event.key === "End"
            ? rows.length - 1
            : event.key === "ArrowUp"
              ? Math.max(0, index - 1)
              : Math.min(rows.length - 1, index + 1);
      rows[next]?.focus();
      return;
    }
    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      event.preventDefault();
      const rect = target.row.getBoundingClientRect();
      void menu(target, Math.max(0, rect.left + 12), Math.max(0, rect.top + 18));
      return;
    }
    const action = explorerShortcut(event, api.isMac);
    if (!action) return;
    event.stopPropagation();
    event.preventDefault();
    if (!event.repeat) run(action, target);
  };

  return {
    get busy() {
      return busy;
    },
    expanded,
    highlight(path: string | undefined) {
      if (active === path) return;
      active = path;
      markEntries();
    },
    decorate(row: HTMLElement, entry: Pick<ProjectEntry, "path" | "kind">) {
      row.dataset.entry = entry.path;
      row.dataset.kind = entry.kind;
      decorateState(row);
      if (reveal === entry.path) {
        reveal = undefined;
        queueMicrotask(() => {
          if (row.isConnected) row.scrollIntoView({ block: "nearest" });
        });
      }
    },
    reset() {
      epoch++;
      cancelName?.();
      compare?.close();
      active = selected = undefined;
      clipboard = undefined;
      reveal = undefined;
      expanded.clear();
      notice("");
    },
  };
}
