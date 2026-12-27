import { t } from "../i18n.js";
import type { ProjectEntry } from "./contracts.js";

export interface ExplorerMenuInput {
  kind: ProjectEntry["kind"] | "root";
  expanded: boolean;
  document: boolean;
  canPaste: boolean;
  comparison?: "selected" | "ready" | undefined;
  x: number;
  y: number;
}

const titles = {
  get open() {
    return t("打开");
  },
  get openSide() {
    return t("在对话旁打开");
  },
  get source() {
    return t("打开源文件");
  },
  get preview() {
    return t("打开预览");
  },
  get expand() {
    return t("展开文件夹");
  },
  get fold() {
    return t("折叠文件夹");
  },
  get createFile() {
    return t("新建文件…");
  },
  get createFolder() {
    return t("新建文件夹…");
  },
  get reveal() {
    return t("在文件管理器中显示");
  },
  get terminal() {
    return t("在集成终端中打开");
  },
  get find() {
    return t("在文件夹中查找文件");
  },
  get selectCompare() {
    return t("选择以进行比较");
  },
  get compare() {
    return t("与所选项比较");
  },
  get clearCompare() {
    return t("取消选择比较文件");
  },
  get cut() {
    return t("剪切");
  },
  get copy() {
    return t("复制");
  },
  get paste() {
    return t("粘贴");
  },
  get duplicate() {
    return t("创建副本");
  },
  get copyName() {
    return t("复制名称");
  },
  get relative() {
    return t("复制相对路径");
  },
  get absolute() {
    return t("复制绝对路径");
  },
  get rename() {
    return t("重命名…");
  },
  get trash() {
    return t("删除…");
  },
  get refresh() {
    return t("刷新");
  },
  get collapse() {
    return t("全部折叠");
  },
} as const;
export type ExplorerCommand = keyof typeof titles;

/** Shared command groups for the native menu and focus-scoped shortcuts. */
export function explorerGroups(input: ExplorerMenuInput, platform: string) {
  const { kind, expanded, document, canPaste } = input;
  const root = kind === "root",
    file = kind === "file",
    link = kind === "link";
  const mac = platform === "darwin";
  const labels = {
    ...titles,
    reveal: mac
      ? t("在访达中显示")
      : platform === "win32"
        ? t("在文件资源管理器中显示")
        : titles.reveal,
    trash: mac ? t("移到废纸篓…") : t("删除…"),
  };
  const shortcuts: Partial<Record<ExplorerCommand, string>> = {
    openSide: "CommandOrControl+Enter",
    rename: mac ? "Enter" : "F2",
    trash: mac ? "Command+Backspace" : "Delete",
    cut: "CommandOrControl+X",
    copy: "CommandOrControl+C",
    paste: "CommandOrControl+V",
    duplicate: "CommandOrControl+D",
    absolute: "Alt+Shift+C",
    relative: "CommandOrControl+Shift+C",
    refresh: "F5",
  };
  const groups: ExplorerCommand[][] = [
    file
      ? ["open", "openSide", ...(document ? (["source", "preview"] as const) : [])]
      : kind === "directory"
        ? [expanded ? "fold" : "expand"]
        : [],
    link ? [] : ["createFile", "createFolder"],
    link ? [] : file ? ["reveal", "terminal"] : ["reveal", "terminal", "find"],
    file
      ? input.comparison === "selected"
        ? ["clearCompare"]
        : input.comparison === "ready"
          ? ["compare", "selectCompare"]
          : ["selectCompare"]
      : [],
    link ? [] : root ? ["paste"] : ["cut", "copy", "paste", "duplicate"],
    link
      ? ["copyName", "relative"]
      : root
        ? ["absolute", "relative"]
        : ["copyName", "absolute", "relative"],
    root || link ? [] : ["rename", "trash"],
    ["refresh", "collapse"],
  ];
  return groups
    .filter((group) => group.length)
    .map((group) =>
      group.map((command) => ({
        command,
        label: labels[command],
        enabled: command !== "paste" || canPaste,
        accelerator: shortcuts[command],
      })),
    );
}

export function explorerShortcut(
  event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">,
  mac: boolean,
): ExplorerCommand | undefined {
  const key = event.key.toLowerCase();
  const mod = mac ? event.metaKey : event.ctrlKey;
  if (event.altKey && event.shiftKey && !mod && key === "c") return "absolute";
  if (event.altKey || (mac ? event.ctrlKey : event.metaKey)) return;
  if (mod) {
    if (event.shiftKey) return key === "c" ? "relative" : undefined;
    if (mac && key === "backspace") return "trash";
    return new Map<string, ExplorerCommand>([
      ["c", "copy"],
      ["x", "cut"],
      ["v", "paste"],
      ["d", "duplicate"],
      ["enter", "openSide"],
    ]).get(key);
  }
  if (event.shiftKey) return;
  if (key === "f2" || (mac && key === "enter")) return "rename";
  if (key === "delete") return "trash";
  if (key === "f5") return "refresh";
}
