/// <reference lib="dom" />
import {
  Activity,
  Archive,
  ArchiveRestore,
  BookOpen,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Bug,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  Clock3,
  Copy,
  Cable,
  Ellipsis,
  Files,
  Flag,
  FolderClosed,
  FolderOpen,
  FolderPlus,
  Gauge,
  GitBranch,
  Split,
  GitFork,
  GitMerge,
  GitPullRequest,
  History,
  Map as MapIcon,
  MessagesSquare,
  Monitor,
  FilePlus2,
  FileCode,
  FileImage,
  FileCog,
  File,
  PackageOpen,
  Presentation,
  ShieldCheck,
  Info,
  LockKeyhole,
  Sparkles,
  Check,
  Repeat2,
  RotateCcw,
  Link2,
  CirclePlay,
  Sheet,
  FileText,
  Scan,
  Columns2,
  MousePointer2,
  PanelLeft,
  Pause,
  Pencil,
  Pin,
  Play,
  Plus,
  RotateCw,
  Search,
  Settings,
  SlidersHorizontal,
  Square,
  SquarePen,
  SquareTerminal,
  Trash2,
  Workflow,
  X,
  createElement,
} from "lucide";

export function element<T extends HTMLElement = HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

// Chromium can mark a mouse-opened dialog's trigger :focus-visible when Esc
// restores focus. Keep the actual focus and only change how it is drawn.
export function trackFocusInput(doc: Document) {
  const root = doc.documentElement;
  doc.addEventListener("pointerdown", () => root.setAttribute("data-pointer-focus", ""), true);
  doc.addEventListener(
    "keydown",
    (event) => {
      if (event.isComposing) return;
      const { key } = event;
      const navigation = key === "Tab" || key === "F6";
      const movement = key.startsWith("Arrow") || key === "Home" || key === "End";
      if (
        navigation ||
        (movement && !doc.activeElement?.matches("input:read-write, textarea, [contenteditable]"))
      )
        root.removeAttribute("data-pointer-focus");
    },
    true,
  );
}

export function node<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  text?: string,
): HTMLElementTagNameMap[K] {
  const child = document.createElement(tag);
  if (text !== undefined) child.textContent = text;
  return child;
}

const icons = {
  Activity,
  Archive,
  ArchiveRestore,
  BookOpen,
  Cable,
  Settings,
  Trash2,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Bug,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  Clock3,
  Copy,
  Ellipsis,
  Files,
  Flag,
  FolderClosed,
  FolderOpen,
  FolderPlus,
  Gauge,
  GitBranch,
  Split,
  GitFork,
  GitMerge,
  GitPullRequest,
  History,
  Map: MapIcon,
  MessagesSquare,
  Monitor,
  FilePlus2,
  FileCode,
  FileImage,
  FileCog,
  File,
  PackageOpen,
  Presentation,
  ShieldCheck,
  Info,
  LockKeyhole,
  Sparkles,
  Check,
  Repeat2,
  RotateCcw,
  Link2,
  CirclePlay,
  Sheet,
  FileText,
  Scan,
  Columns2,
  MousePointer2,
  PanelLeft,
  Pause,
  Pencil,
  Pin,
  Play,
  Plus,
  RotateCw,
  Search,
  SlidersHorizontal,
  Square,
  SquarePen,
  SquareTerminal,
  Workflow,
  X,
};

export function icon(name: keyof typeof icons) {
  return createElement(icons[name], {
    width: 18,
    height: 18,
    "stroke-width": 1.7,
    "aria-hidden": "true",
  });
}

export function actionButton(
  label: string,
  action: () => void,
  className = "button",
  mark?: keyof typeof icons,
) {
  const button = node("button");
  button.type = "button";
  button.className = className;
  if (mark) button.append(icon(mark));
  button.append(label);
  button.onclick = action;
  return button;
}

export function iconButton(label: string, mark: keyof typeof icons, action: () => void) {
  const button = actionButton("", action, "icon", mark);
  button.title = button.ariaLabel = label;
  return button;
}

export function installIcons() {
  for (const target of document.querySelectorAll<HTMLElement>("[data-icon]")) {
    target.append(icon(target.dataset.icon as keyof typeof icons));
  }
}
