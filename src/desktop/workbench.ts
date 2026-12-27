/// <reference lib="dom" />

import { t } from "../i18n.js";
import { confirmAction } from "./sheet.js";
import type { EditorState } from "@codemirror/state";
import { EditorView } from "codemirror";

import { containsPath, mountExplorer, replacePath } from "./explorer-view.js";
import { mountRepository } from "./git-view.js";
import type { DesktopApi, FilePreview, ProjectEntry, TextPreview } from "./contracts.js";
import { createSourceState, localizeSourceState, sourceLanguage } from "./editor.js";
import {
  DOCUMENT_IMAGE_LIMIT,
  DocumentImageReadState,
  loadDocumentImages,
  type MarkdownImage,
} from "./document-images.js";
import { mountSources } from "./link-marks.js";
import { mountLayout } from "./workspace-layout.js";
import { compareRevisions } from "./revision-view.js";
import { annotations, type Markup } from "./annotation-view.js";
import { renderArtifact, plainDocument } from "./artifact-view.js";
import type { ArtifactPosition } from "./artifact-navigation.js";
import { htmlPreview } from "./html-preview.js";
import { ImagePreview } from "./image-preview.js";
import { LineJumpWorkspace } from "./line-jump.js";
import { element, icon, node } from "./elements.js";
import { markdownDocumentBody } from "./markup.js";
import { errorMessage } from "./ui-text.js";
import {
  captureSidebarViewState,
  restoreSidebarViewState,
  showSidebarView,
  type SidebarViewState,
} from "./panel-navigation.js";
import { UnsavedCloseController } from "./unsaved-close.js";

function message(text: string) {
  const item = node("p", text);
  item.className = "empty";
  return item;
}

const DOCUMENT_HEADING_OFFSET = 12;

function scrollPreviewToHeading(container: HTMLElement, heading: HTMLElement) {
  const max = Math.max(0, container.scrollHeight - container.clientHeight);
  const next =
    container.scrollTop +
    heading.getBoundingClientRect().top -
    container.getBoundingClientRect().top -
    DOCUMENT_HEADING_OFFSET;
  container.scrollTop = Math.min(max, Math.max(0, next));
}

function documentImageFallback(alt: string | undefined, reason: string) {
  const fallback = node("span");
  fallback.className = "document-image document-image-fallback";
  fallback.setAttribute("role", "note");
  fallback.textContent = alt
    ? t("图片「{0}」无法显示：{1}", alt, reason)
    : t("图片无法显示：{0}", reason);
  return fallback;
}

interface DocumentImageRender {
  path: string;
  text: string;
  article: HTMLElement;
  images: MarkdownImage[];
  placeholders: Map<number, HTMLElement>;
  read: DocumentImageReadState;
  status: "paused" | "loading" | "complete";
  mounted: boolean;
}

interface DocumentImageReadCache {
  path: string;
  text: string;
  read: DocumentImageReadState;
}

interface SourceDraft {
  original: TextPreview;
  text: string;
  needsRefresh?: boolean;
}

interface ActiveSave {
  root: string;
  path: string;
  queuedText?: string;
}

function fileIcon(path: string) {
  if (/\.(?:png|gif|jpe?g|bmp|webp|ico|svg|avif)$/i.test(path)) return "FileImage";
  if (
    /\.(?:tsx?|jsx?|[cm]js|vue|py|rs|go|java|cs|c|cpp|h|swift|php|rb|sql|sh|ps1|css|scss|html?)$/i.test(
      path,
    )
  )
    return "FileCode";
  if (/\.(?:csv|tsv|xlsx?)$/i.test(path)) return "Sheet";
  if (/\.(?:pptx?|key)$/i.test(path)) return "Presentation";
  if (/\.(?:md|markdown|txt|pdf|docx?)$/i.test(path)) return "FileText";
  if (/\.(?:jsonc?|toml|ya?ml|ini|config|gitignore|editorconfig|env)$/i.test(path))
    return "FileCog";
  return "File";
}

function fileButton(text: string, path: string, action: () => void) {
  const button = node("button");
  const kind = fileIcon(path);
  button.type = "button";
  button.className = "file-row";
  button.dataset.mark = kind;
  button.append(icon(kind), text);
  button.title = path;
  button.onclick = action;
  return button;
}

function tabLabels(tabs: string[]) {
  const byName = new Map<string, string[]>();
  for (const path of tabs) {
    const name = path.split("/").at(-1) ?? path;
    const group = byName.get(name);
    if (group) group.push(path);
    else byName.set(name, [path]);
  }
  const labels = new Map<string, { name: string; directory?: string }>();
  for (const [name, paths] of byName) {
    if (paths.length === 1) {
      labels.set(paths[0]!, { name });
      continue;
    }
    const parents = paths.map((path) => path.split("/").slice(0, -1));
    const depths = parents.map((parent) => Math.min(1, parent.length));
    while (true) {
      const suffixes = parents.map((parent, index) => parent.slice(-depths[index]!).join("/"));
      const counts = new Map<string, number>();
      for (const suffix of suffixes) counts.set(suffix, (counts.get(suffix) ?? 0) + 1);
      let changed = false;
      for (const [index, suffix] of suffixes.entries()) {
        if ((counts.get(suffix) ?? 0) < 2 || depths[index]! >= parents[index]!.length) continue;
        depths[index] = depths[index]! + 1;
        changed = true;
      }
      if (!changed) break;
    }
    paths.forEach((path, index) => {
      const directory = parents[index]!.slice(-depths[index]!).join("/");
      labels.set(path, directory ? { name, directory } : { name });
    });
  }
  return labels;
}

export function mountWorkbench(
  api: DesktopApi,
  openTerminal?: (directory: string) => void,
  feedback?: () => Markup,
) {
  const tree = element("file-tree");
  const filter = element<HTMLInputElement>("file-filter");
  const preview = element("preview-body");
  const source = element<HTMLButtonElement>("toggle-source");
  const save = element<HTMLButtonElement>("save-file");
  const filePanel = element("file-panel");
  const fileTabs = element("file-tabs");
  const editorStatus = element("editor-status");
  const commitMessage = element<HTMLTextAreaElement>("git-commit-message");
  const jumpTrigger = element<HTMLButtonElement>("jump-to-line");
  let workspace: string | undefined;
  let generation = 0;
  let filterRequest = 0;
  let previewRequest = 0;
  let documentVersion = 0;
  let loadingPreviewPath: string | undefined;
  let documentRequest = 0;
  let documentAbort: AbortController | undefined;
  let documentImages: DocumentImageRender | undefined;
  let documentImageRead: DocumentImageReadCache | undefined;
  let fileIndex: Promise<string[]> | undefined;
  let filesVisible = false;
  const compact = typeof matchMedia === "function" ? matchMedia("(max-width: 960px)") : undefined;
  let sidebarSuspended = false;
  let split = false;
  let view: "chat" | "git" | "file" = "chat";
  let beforeGit: "chat" | "file" = "chat";
  let current: string | undefined;
  let openedFile: FilePreview | undefined;
  let editor: EditorView | undefined;
  let imagePreview: ImagePreview | undefined;
  let imageObserver: ResizeObserver | undefined;
  let disposeArtifact: (() => void) | undefined;
  const positions = new Map<string, ArtifactPosition>();
  let previous: { path: string; file: FilePreview } | undefined;
  let manual = false;
  const layout = feedback
    ? mountLayout((mode) => {
        manual = mode !== "auto";
        split = true;
        show(view);
      })
    : undefined;
  let updateComparison: (() => void) | undefined;
  const compareArtifact = feedback ? element<HTMLButtonElement>("compare-artifact") : undefined;
  const marks = feedback
    ? annotations(api, preview, feedback, setFileNotice, () => {
        split = true;
        show("chat");
        queueMicrotask(() => element("task").focus());
      })
    : undefined;
  const sources = feedback
    ? mountSources(api, preview, {
        valid: (root, paths) =>
          workspace === root && !paths.some((path) => isDirty(path) || isSaving(path)),
        updated: (root, paths) => {
          if (root !== workspace) return;
          for (const path of paths) {
            if (isDirty(path) || isSaving(path)) continue;
            if (path === current) reloadFile(path);
            else {
              drafts.delete(path);
              editorStates.delete(path);
            }
          }
        },
      })
    : undefined;
  function positionFor(path: string) {
    const position = positions.get(path) ?? { index: 0, row: 0, column: 0 };
    positions.set(path, position);
    return position;
  }
  let saving: ActiveSave | undefined;
  let fallbackNotice = "";
  let tabs: string[] = [];
  let lastActiveTab: string | undefined;
  let tabBarWidth = fileTabs.clientWidth;
  let drafts = new Map<string, SourceDraft>();
  let sourceModes = new Set<string>();
  let editorStates = new Map<
    string,
    {
      state: EditorState;
      scroll: ReturnType<EditorView["scrollSnapshot"]>;
    }
  >();
  const workspaces = new Map<
    string,
    {
      tabs: string[];
      drafts: typeof drafts;
      sourceModes: typeof sourceModes;
      editorStates: typeof editorStates;
      commitMessage: string;
    }
  >();
  const lineJump = new LineJumpWorkspace(
    {
      panel: element("line-jump"),
      input: element<HTMLInputElement>("line-jump-input"),
      error: element("line-jump-error"),
      confirm: element<HTMLButtonElement>("line-jump-confirm"),
      cancel: element<HTMLButtonElement>("line-jump-cancel"),
      trigger: jumpTrigger,
    },
    () => (current && editor ? { path: current, view: editor } : undefined),
  );
  const unsavedClose = new UnsavedCloseController(
    {
      dialog: element<HTMLDialogElement>("unsaved-dialog"),
      path: element("unsaved-path"),
      error: element("unsaved-error"),
      save: element<HTMLButtonElement>("unsaved-save"),
      discard: element<HTMLButtonElement>("unsaved-discard"),
      cancel: element<HTMLButtonElement>("unsaved-cancel"),
    },
    {
      save: async (target) => {
        if (target.root !== workspace)
          throw new Error(t("工作区已切换，请重新打开该文件后再保存。"));
        await saveTarget(target.root, target.path);
      },
      closeSaved: (target) => closeTargetTab(target.root, target.path),
      discard: (target) => closeTargetTab(target.root, target.path),
      restoreFocus: (target) => {
        if (target.root === workspace && target.path === current) editor?.focus();
      },
    },
  );

  function isDirty(path: string) {
    return isDirtyIn(drafts, path);
  }

  function draftsFor(root: string | undefined) {
    if (!root) return undefined;
    if (root === workspace) return drafts;
    return workspaces.get(root)?.drafts;
  }

  function isDirtyIn(map: typeof drafts, path: string) {
    const draft = map.get(path);
    return !!draft && draft.original.text !== draft.text;
  }

  function isSaving(path: string) {
    return !!saving && saving.root === workspace && saving.path === path;
  }

  function filePreviewVisible() {
    return view === "file" || (split && !!current && view !== "git");
  }

  function cancelDocumentImages() {
    ++documentRequest;
    documentAbort?.abort();
    documentAbort = undefined;
    if (documentImages?.status === "loading") documentImages.status = "paused";
  }

  function startDocumentImages(state: DocumentImageRender) {
    if (documentImages !== state || current !== state.path || !state.mounted) return;
    if (state.status === "loading" || state.status === "complete") return;
    if (!filePreviewVisible()) {
      state.status = "paused";
      return;
    }
    for (const index of [...state.placeholders.keys()]) {
      if (index < DOCUMENT_IMAGE_LIMIT) continue;
      const placeholder = state.placeholders.get(index);
      if (!placeholder) continue;
      state.placeholders.delete(index);
      placeholder.replaceWith(
        documentImageFallback(
          state.images[index]?.alt,
          t("单篇文档最多显示 {0} 张图片。", DOCUMENT_IMAGE_LIMIT),
        ),
      );
    }
    const entries = [...state.placeholders.keys()]
      .filter((index) => index >= 0 && index < state.images.length)
      .sort((left, right) => left - right);
    if (!entries.length) {
      state.status = "complete";
      return;
    }
    const request = ++documentRequest;
    const abort = new AbortController();
    documentAbort = abort;
    state.status = "loading";
    const isCurrent = () =>
      request === documentRequest &&
      documentImages === state &&
      current === state.path &&
      state.mounted &&
      !abort.signal.aborted &&
      state.article.isConnected !== false &&
      filePreviewVisible();
    const settle = () => {
      if (request !== documentRequest || documentImages !== state) return;
      if (documentAbort === abort) documentAbort = undefined;
      if (state.status === "loading")
        state.status = state.placeholders.size ? "paused" : "complete";
    };
    void loadDocumentImages({
      images: entries.map((index) => state.images[index]!),
      documentPath: state.path,
      root: workspace,
      preview: (target, root, maxBytes) => api.preview(target, root, maxBytes),
      signal: abort.signal,
      isCurrent,
      readState: state.read,
      onImage(entryIndex, resolved) {
        if (!isCurrent()) return;
        const index = entries[entryIndex];
        if (index === undefined) return;
        const placeholder = state.placeholders.get(index);
        const image = state.images[index];
        if (!placeholder || !image) return;
        state.placeholders.delete(index);
        const wrapper = node("span");
        wrapper.className = "document-image document-image-loaded";
        const img = node("img");
        img.className = "project-image markdown-image";
        img.alt = image.alt || t("文档图片");
        img.onerror = () => {
          wrapper.replaceWith(documentImageFallback(image.alt, t("图片解码失败。")));
        };
        img.src = resolved.src;
        wrapper.append(img);
        placeholder.replaceWith(wrapper);
      },
      onFallback(entryIndex, reason) {
        if (!isCurrent()) return;
        const index = entries[entryIndex];
        if (index === undefined) return;
        const placeholder = state.placeholders.get(index);
        if (!placeholder) return;
        state.placeholders.delete(index);
        placeholder.replaceWith(documentImageFallback(state.images[index]?.alt, reason));
      },
    }).then(settle, settle);
  }

  function disposeEditor() {
    lineJump.close();
    if (current && editor) {
      editorStates.set(current, { state: editor.state, scroll: editor.scrollSnapshot() });
    }
    editor?.destroy();
    editor = undefined;
  }

  function disposeImagePreview() {
    sources?.reset();
    marks?.reset();
    if (compareArtifact) {
      compareArtifact.hidden = true;
      compareArtifact.onclick = null;
      updateComparison = undefined;
    }
    disposeArtifact?.();
    disposeArtifact = undefined;
    imageObserver?.disconnect();
    imageObserver = undefined;
    imagePreview?.dispose();
    imagePreview = undefined;
  }

  function focusPreview() {
    if (imagePreview) imagePreview.focus();
    else editor?.focus();
  }

  function setFileNotice(text = "", error = false) {
    const notice = element("file-notice");
    notice.hidden = !text;
    notice.textContent = text;
    notice.dataset.error = String(error);
  }

  function show(viewId: typeof view) {
    if (view !== viewId) element("main-scroll").scrollTop = 0;
    if (viewId === "git" && view !== "git") beforeGit = view;
    view = viewId;
    element("editor-area").hidden = view === "git";
    element("main-scroll").classList.toggle("git-view", view === "git");
    const splitVisible = split && !!current && view !== "git";
    if (!filePreviewVisible()) cancelDocumentImages();
    const toggle = element("split-view");
    toggle.hidden = !current || view === "git";
    toggle.setAttribute("aria-pressed", String(splitVisible));
    layout?.update(view === "git" ? undefined : current, splitVisible);
    element("editor-area").classList.toggle("split", splitVisible);
    element("editor-area").classList.toggle("file-only", view === "file" && !splitVisible);
    for (const panel of ["chat", "file", "git"] as const) {
      element(panel + "-panel").hidden = view !== panel && !(splitVisible && panel !== "git");
      const button = document.getElementById("view-" + panel);
      button?.setAttribute("aria-pressed", String(view === panel));
    }
    if (view === "git" || (view === "chat" && !splitVisible)) lineJump.close();
    if (filePreviewVisible() && documentImages) startDocumentImages(documentImages);
    renderTabs();
  }

  function sidebarControls() {
    return {
      shell: document.querySelector<HTMLElement>(".shell"),
      toggle: element("sidebar-toggle"),
      historyPanel: element("history-panel"),
      filesPanel: element("files-panel"),
      navFiles: element("nav-files"),
      filter,
      tree,
    };
  }

  function sidebar(files: boolean) {
    if (compact?.matches) setQuota(false);
    filesVisible = files;
    showSidebarView(sidebarControls(), files, refreshTree);
  }

  const explorer = mountExplorer(api, tree, filter, {
    root: () => workspace,
    dirty: (parent) =>
      tabs.some((path) => containsPath(parent, path) && (isDirty(path) || isSaving(path))),
    open(path, how) {
      if (how === "openSide") split = true;
      if (how === "source" || how === "preview") {
        if (how === "source") sourceModes.add(path);
        else sourceModes.delete(path);
        if (current === path && openedFile) {
          disposeEditor();
          renderPreview();
        }
      }
      void openFile(path);
    },
    terminal: (directory) => openTerminal?.(directory),
    refresh() {
      fileIndex = undefined;
      refreshTree();
    },
    changed(root, edit, result) {
      if (root === workspace && view === "git") void refreshGit();
      if (edit.action !== "rename" && edit.action !== "move" && edit.action !== "trash") return;
      const state =
        root === workspace ? { tabs, drafts, sourceModes, editorStates } : workspaces.get(root);
      if (!state) return;
      const affected = state.tabs.filter((path) => containsPath(edit.path, path));
      if (edit.action === "trash") {
        // Close the active tab last so a deleted sibling is never opened.
        for (const path of affected)
          if (path !== current || root !== workspace) closeTargetTab(root, path);
        if (root === workspace && current && affected.includes(current)) closeTab(current);
        return;
      }
      const visible =
        root === workspace && current && affected.includes(current) ? current : undefined;
      if (visible) disposeEditor();
      for (const path of affected) {
        const next = replacePath(path, edit.path, result);
        if (root === workspace) {
          positions.delete(path);
          marks?.forget(path);
          if (previous?.path === path) previous = undefined;
        }
        state.tabs[state.tabs.indexOf(path)] = next;
        if (state.sourceModes.delete(path)) state.sourceModes.add(next);
        // Re-detect the language and revision after moving a file or folder.
        state.editorStates.delete(path);
        state.drafts.delete(path);
      }
      if (visible) void openFile(replacePath(visible, edit.path, result), true);
      if (root === workspace) renderTabs();
    },
  });

  // Directory loading adapts OpenCode's tree-store.ts and tree-machine.ts (desktop/LICENSE-OPENCODE.txt).
  // Keep a loaded listing on collapse and ignore asynchronous results for a removed directory or workspace.
  async function loadDirectory(target: HTMLElement, path: string) {
    const epoch = generation;
    target.replaceChildren(message(t("正在读取目录…")));
    try {
      const { entries, truncated } = await api.files(path, workspace);
      if (epoch !== generation || !target.isConnected) return;
      target.replaceChildren(...entries.map(createTreeEntry));
      if (!entries.length) target.append(message(t("空目录")));
      if (truncated) target.append(message(t("显示前 600 项。可通过查找定位文件。")));
    } catch (error) {
      if (epoch === generation && target.isConnected)
        target.replaceChildren(message(errorMessage(error)));
      throw error;
    }
  }

  function createTreeEntry(entry: ProjectEntry): HTMLElement {
    if (entry.kind !== "directory") {
      const button = fileButton(entry.name, entry.path, () => void openFile(entry.path));
      button.dataset.file = entry.path;
      explorer.decorate(button, entry);
      button.disabled = entry.kind === "link";
      if (entry.kind === "link") button.title += t(" · 符号链接");
      return button;
    }
    const folder = node("details");
    const summary = node("summary");
    summary.append(icon("FolderClosed"), entry.name);
    summary.title = entry.path;
    explorer.decorate(summary, entry);
    const items = node("div");
    items.className = "folder-children";
    folder.append(summary, items);
    let state: "idle" | "loading" | "ready" = "idle";
    folder.ontoggle = () => {
      if (!folder.isConnected) return;
      if (folder.open) explorer.expanded.add(entry.path);
      else explorer.expanded.delete(entry.path);
      if (!folder.open || state !== "idle") return;
      state = "loading";
      void loadDirectory(items, entry.path).then(
        () => {
          state = "ready";
        },
        () => {
          state = "idle";
        },
      );
    };
    if (explorer.expanded.has(entry.path)) folder.open = true;
    return folder;
  }

  function refreshTree() {
    const request = ++filterRequest;
    if (!workspace) {
      tree.replaceChildren(message(t("打开 Git 工作区后可浏览项目文件。")));
      return;
    }
    const query = filter.value.trim().toLowerCase();
    const target = node("div");
    tree.replaceChildren(target);
    if (!query) {
      void loadDirectory(target, "").catch(() => {});
      return;
    }
    target.append(message(t("正在查找文件…")));
    fileIndex ??= api.fileIndex(workspace).catch((error: unknown) => {
      if (request === filterRequest) fileIndex = undefined;
      throw error;
    });
    const words = query.split(/\s+/);
    void fileIndex.then(
      (paths) => {
        if (request !== filterRequest) return;
        const matches = paths
          .filter((path) => words.every((word) => path.toLowerCase().includes(word)))
          .slice(0, 100);
        target.replaceChildren(
          ...matches.map((path) => {
            const button = fileButton(path, path, () => void openFile(path));
            button.dataset.file = path;
            explorer.decorate(button, { path, kind: "file" });
            return button;
          }),
        );
        if (!matches.length) target.append(message(t("没有匹配的文件")));
      },
      (error: unknown) => {
        if (request === filterRequest) {
          fileIndex = undefined;
          target.replaceChildren(message(errorMessage(error)));
        }
      },
    );
  }

  function activeTabPath() {
    return current && (view === "file" || (split && view === "chat")) ? current : undefined;
  }

  function scrollTabsTo(bar: HTMLElement, left: number) {
    const max = Math.max(0, bar.scrollWidth - bar.clientWidth);
    bar.scrollLeft = Math.min(max, Math.max(0, left));
  }

  function revealTab(bar: HTMLElement, row: HTMLElement) {
    const barRect = bar.getBoundingClientRect();
    const rowRect = row.getBoundingClientRect();
    const left = barRect.left;
    const right = left + bar.clientWidth;
    if (rowRect.left < left) scrollTabsTo(bar, bar.scrollLeft - (left - rowRect.left));
    else if (rowRect.right > right) scrollTabsTo(bar, bar.scrollLeft + (rowRect.right - right));
  }

  function revealActiveTab() {
    const path = activeTabPath();
    const index = path ? tabs.indexOf(path) : -1;
    const row = index >= 0 ? (fileTabs.children[index] as HTMLElement | undefined) : undefined;
    if (row) revealTab(fileTabs, row);
  }

  function renderTabs() {
    const scrollLeft = fileTabs.scrollLeft;
    const activePath = activeTabPath();
    explorer.highlight(activePath);
    const labels = tabLabels(tabs);
    let activeRow: HTMLElement | undefined;
    const rows = tabs.map((path) => {
      const tab = node("div");
      tab.className = "file-tab";
      const active = activePath === path;
      tab.dataset.active = String(active);
      const label = labels.get(path) ?? { name: path.split("/").at(-1) ?? path };
      const open = fileButton("", path, () => void openFile(path));
      if (label.directory) {
        const directory = node("span", label.directory + "/");
        directory.className = "file-tab-dir";
        open.append(directory);
      }
      const name = node("span", label.name);
      name.className = "file-tab-name";
      open.append(name);
      tab.dataset.dirty = String(isDirty(path));
      if (isDirty(path)) open.title += t(" · 未保存");
      open.setAttribute("aria-label", open.title);
      open.setAttribute("aria-pressed", String(active));
      const close = node("button");
      close.append(icon("X"));
      close.type = "button";
      close.setAttribute("aria-label", t("关闭 ") + path);
      close.onclick = () => requestCloseFile(path);
      tab.onauxclick = (event) => {
        if (event.button === 1) {
          event.preventDefault();
          requestCloseFile(path);
        }
      };
      tab.append(open, close);
      if (active) activeRow = tab;
      return tab;
    });
    fileTabs.replaceChildren(...rows);
    scrollTabsTo(fileTabs, scrollLeft);
    if (activeRow && activePath !== lastActiveTab) revealTab(fileTabs, activeRow);
    lastActiveTab = activeRow ? activePath : undefined;
  }

  function requestCloseFile(path: string) {
    if (!tabs.includes(path) || isSaving(path)) return;
    if (!workspace) {
      closeTab(path);
      return;
    }
    if (!isDirty(path)) {
      closeTab(path);
      return;
    }
    unsavedClose.request({ root: workspace, path });
  }

  function closeTab(path: string) {
    const index = tabs.indexOf(path);
    if (index < 0) return;
    drafts.delete(path);
    tabs.splice(index, 1);
    positions.delete(path);
    marks?.forget(path);
    if (previous?.path === path) previous = undefined;
    if (path === current) {
      cancelDocumentImages();
      documentImages = undefined;
      documentImageRead = undefined;
      loadingPreviewPath = undefined;
      disposeEditor();
      disposeImagePreview();
      jumpTrigger.hidden = true;
      filePanel.classList.remove("source-pane");
      editorStatus.hidden = true;
      const wasSplit = split;
      current = undefined;
      const adjacent = tabs[Math.min(index, tabs.length - 1)];
      if (adjacent && (view === "file" || (wasSplit && view === "chat"))) {
        void openFile(adjacent);
      } else show(view === "file" ? "chat" : view);
    }
    sourceModes.delete(path);
    editorStates.delete(path);
    renderTabs();
  }

  function closeTargetTab(root: string, path: string) {
    if (root === workspace) {
      closeTab(path);
      return;
    }
    const saved = workspaces.get(root);
    if (!saved) return;
    const index = saved.tabs.indexOf(path);
    if (index >= 0) saved.tabs.splice(index, 1);
    saved.drafts.delete(path);
    saved.editorStates.delete(path);
    saved.sourceModes.delete(path);
  }

  function renderMarkdownAnchors(article: HTMLElement, path: string, version: number) {
    const headings = new Map<string, HTMLElement>();
    for (const heading of article.querySelectorAll<HTMLElement>("[data-document-heading]")) {
      const slug = heading.dataset.documentHeading;
      if (slug) headings.set(slug, heading);
    }
    for (const link of article.querySelectorAll<HTMLButtonElement>(".document-anchor")) {
      const anchor = link.dataset.documentAnchor;
      const heading = anchor ? headings.get(anchor) : undefined;
      if (!heading) continue;
      link.onclick = (event) => {
        if (path !== current || version !== documentVersion || article.parentElement !== preview)
          return;
        event.preventDefault();
        scrollPreviewToHeading(filePanel, heading);
      };
    }
  }

  // Only replace a live editor when the file actually changed. Preserve CodeMirror's
  // selection, scroll and undo history while an agent works elsewhere in the project.
  async function refreshDraft(path: string, draft: SourceDraft) {
    if (!draft.needsRefresh || isDirty(path) || isSaving(path)) return;
    const request = ++previewRequest;
    const original = draft.original;
    const canReplace = () =>
      request === previewRequest &&
      path === current &&
      draft === drafts.get(path) &&
      original === draft.original &&
      !isDirty(path) &&
      !isSaving(path);
    try {
      const result = await api.preview(path, workspace);
      if (!canReplace()) return;
      draft.needsRefresh = false;
      if (result.kind !== "text" || result.revision !== original.revision) {
        const focused = editor?.hasFocus;
        reloadFile(path, result);
        if (focused) focusPreview();
      }
    } catch (error) {
      if (canReplace()) setFileNotice(errorMessage(error), true);
    }
  }

  async function openFile(path: string, refresh = false, snapshot?: FilePreview) {
    const prior = path === current ? openedFile : undefined;
    const existingDraft = drafts.get(path);
    if (!refresh && path === current && openedFile) {
      lineJump.close();
      show("file");
      focusPreview();
      return;
    }
    if (!refresh && path === current && loadingPreviewPath === path) {
      lineJump.close();
      show("file");
      return;
    }
    ++documentVersion;
    if (!refresh && !tabs.includes(path)) tabs.push(path);
    disposeEditor();
    disposeImagePreview();
    setFileNotice();
    current = path;
    openedFile = undefined;
    loadingPreviewPath = undefined;
    cancelDocumentImages();
    documentImages = undefined;
    documentImageRead = undefined;
    if (!refresh) show("file");
    const request = ++previewRequest;
    const pathHeading = element("preview-path");
    pathHeading.textContent = path;
    pathHeading.title = path;
    pathHeading.dataset.nested = String(path.includes("/"));
    source.hidden = true;
    save.hidden = true;
    jumpTrigger.hidden = true;
    filePanel.classList.remove("source-pane");
    editorStatus.hidden = true;
    if (existingDraft) {
      openedFile = existingDraft.original;
      renderPreview();
      if (!refresh) focusPreview();
      void refreshDraft(path, existingDraft);
      return;
    }
    preview.replaceChildren(message(t("正在读取文件…")));
    loadingPreviewPath = path;
    try {
      const result = snapshot ?? (await api.preview(path, workspace));
      if (request !== previewRequest || current !== path) return;
      loadingPreviewPath = undefined;
      if (
        prior &&
        prior.kind !== "unavailable" &&
        prior.revision &&
        result.kind !== "unavailable" &&
        result.revision &&
        prior.revision !== result.revision
      )
        previous = { path, file: prior };
      openedFile = result;
      renderPreview();
      if (!refresh && filePreviewVisible()) focusPreview();
    } catch (error) {
      if (request === previewRequest && current === path) {
        loadingPreviewPath = undefined;
        preview.replaceChildren(message(errorMessage(error)));
      }
    }
  }

  function renderPreview() {
    const file = openedFile;
    if (!file || !current) return;
    const version = ++documentVersion;
    disposeImagePreview();
    const path = current;
    cancelDocumentImages();
    const language = sourceLanguage(path)?.label;
    const isText = file.kind === "text";
    const isMarkdown = isText && language === "Markdown";
    const isHtml = isText && language === "HTML";
    const draftText = file.kind === "text" ? (drafts.get(path)?.text ?? file.text) : "";
    let htmlElement: HTMLElement | undefined;
    let htmlFallback: string | undefined;
    if (isHtml) {
      const result = htmlPreview(draftText);
      if (!result.ok) {
        htmlFallback = result.reason;
        if (!sourceModes.has(path)) sourceModes.add(path);
      } else if (!sourceModes.has(path)) {
        htmlElement = result.element;
      }
    }
    const renderMarkdown = isMarkdown && !sourceModes.has(path);
    const renderHtml = htmlElement !== undefined;
    const isSheet = isText && !file.truncated && /\.(csv|tsv)$/i.test(path);
    const renderSheet = isSheet && !sourceModes.has(path);
    const isPlain = isText && !file.truncated && /\.txt$/i.test(path);
    const renderPlain = isPlain && !sourceModes.has(path);
    const showSource = isText && !renderMarkdown && !renderHtml && !renderSheet && !renderPlain;
    if (showSource && file.revision && !drafts.has(path)) {
      drafts.set(path, { original: file, text: file.text });
    }
    const draft = drafts.get(path);
    save.hidden = !draft || (!showSource && !isDirty(path));
    save.disabled = !draft || !isDirty(path) || !!saving;
    source.hidden = !isMarkdown && !isHtml && !isSheet && !isPlain;
    source.setAttribute("aria-pressed", String(!source.hidden && showSource));
    source.textContent = showSource ? t("渲染预览") : isPlain ? t("编辑") : t("源码");
    filePanel.classList.toggle("source-pane", showSource);
    editorStatus.hidden = !showSource;
    jumpTrigger.hidden = !showSource;
    if (!showSource) lineJump.close();
    const nextFallbackNotice = htmlFallback ?? "";
    if (nextFallbackNotice) setFileNotice(nextFallbackNotice);
    else if (fallbackNotice) setFileNotice();
    fallbackNotice = nextFallbackNotice;
    const baseline =
      file.kind !== "unavailable" && file.revision
        ? marks?.recent.before(path, file.revision)
        : undefined;
    const before = baseline?.file ?? (previous?.path === path ? previous.file : undefined);
    if (
      !showSource &&
      workspace &&
      file.kind !== "unavailable" &&
      file.revision &&
      !isDirty(path)
    ) {
      sources?.bind(path, file.revision);
      marks?.bind(workspace, path, file, positionFor(path));
      if (
        compareArtifact &&
        before &&
        before.kind !== "unavailable" &&
        before.revision &&
        file.revision !== before.revision
      ) {
        updateComparison = () => {
          const mark = baseline?.marks.at(-1);
          compareArtifact.hidden = false;
          compareArtifact.dataset.marked = String(!!mark);
          compareArtifact.title = compareArtifact.ariaLabel = mark
            ? t("对比圈改")
            : t("对比上个版本");
          compareArtifact.querySelector("span:last-child")!.textContent = mark ? t("对比圈改") : "";
          compareArtifact.onclick = () =>
            compareRevisions(
              path,
              before,
              file,
              mark?.position ?? positionFor(path),
              baseline?.marks,
            );
        };
        updateComparison();
      }
    }
    if (renderSheet || file.kind === "office" || file.kind === "pdf") {
      documentImages = undefined;
      documentImageRead = undefined;
      disposeArtifact = renderArtifact(
        preview,
        path,
        file.kind === "text" ? { ...file, text: draftText } : file,
        positionFor(path),
        before,
      );
      return;
    }
    if (isText) {
      if (renderPlain) {
        documentImages = undefined;
        documentImageRead = undefined;
        preview.replaceChildren(plainDocument(draftText));
        return;
      }
      if (renderMarkdown) {
        const text = draft?.text ?? file.text;
        const { article, images } = markdownDocumentBody(text);
        const placeholders = new Map<number, HTMLElement>();
        for (const placeholder of Array.from(
          article.querySelectorAll<HTMLElement>("[data-document-image]"),
        )) {
          const index = Number(
            placeholder.dataset.documentImage ?? placeholder.getAttribute("data-document-image"),
          );
          if (!Number.isInteger(index) || index < 0 || index >= images.length) continue;
          placeholders.set(index, placeholder);
          placeholder.textContent = images[index]?.alt
            ? t("正在加载图片：") + images[index]!.alt
            : t("正在加载图片…");
        }
        let read: DocumentImageReadState;
        if (images.length) {
          if (
            documentImageRead &&
            documentImageRead.path === path &&
            documentImageRead.text === text
          ) {
            read = documentImageRead.read;
          } else {
            read = new DocumentImageReadState();
            documentImageRead = { path, text, read };
          }
        } else {
          documentImageRead = undefined;
          read = new DocumentImageReadState();
        }
        const state: DocumentImageRender = {
          path,
          text,
          article,
          images,
          placeholders,
          read,
          status: "paused",
          mounted: true,
        };
        documentImages = state;
        preview.replaceChildren(state.article);
        if (file.truncated) preview.prepend(message(t("显示文件前 256 KB。")));
        renderMarkdownAnchors(state.article, path, version);
        startDocumentImages(state);
        return;
      }
      if (htmlElement) {
        documentImages = undefined;
        documentImageRead = undefined;
        preview.replaceChildren(htmlElement);
        if (file.truncated) preview.prepend(message(t("显示文件前 256 KB。")));
        return;
      }
      if (isMarkdown && documentImages?.path === path) {
        documentImages.mounted = false;
        if (documentImageRead?.path !== path) documentImageRead = undefined;
      } else {
        documentImages = undefined;
        documentImageRead = undefined;
      }
      const surface = node("div");
      surface.className = "editor-surface";
      preview.replaceChildren(surface);
      const saved = editorStates.get(path);
      const state = saved
        ? localizeSourceState(saved.state, path)
        : createSourceState(
            path,
            draft?.text ?? file.text,
            !draft,
            (event) => {
              if (event.selectionSet || event.docChanged)
                updateEditorStatus(event.state, language, file.truncated);
              if (!event.docChanged || !draft) return;
              const wasDirty = isDirty(path);
              draft.text = event.state.sliceDoc();
              if (!wasDirty && !isSaving(path)) setFileNotice(fallbackNotice);
              save.disabled = !isDirty(path) || !!saving;
              if (isDirty(path) !== wasDirty) renderTabs();
            },
            () => {
              if (current === path) lineJump.open();
            },
          );
      editor = new EditorView({ state, parent: surface, ...(saved && { scrollTo: saved.scroll }) });
      updateEditorStatus(state, language, file.truncated);
    } else if (file.kind === "image") {
      documentImages = undefined;
      documentImageRead = undefined;
      const view = new ImagePreview(path, file.src);
      imagePreview = view;
      preview.replaceChildren(view.element);
      view.resize();
      if (typeof ResizeObserver !== "undefined") {
        imageObserver = new ResizeObserver(() => view.resize());
        imageObserver.observe(view.stage);
      }
    } else {
      documentImages = undefined;
      documentImageRead = undefined;
      preview.replaceChildren(message(file.reason));
    }
  }

  function updateEditorStatus(
    state: EditorState,
    language: string | undefined,
    truncated: boolean,
  ) {
    const cursor = state.selection.main.head;
    const line = state.doc.lineAt(cursor);
    editorStatus.replaceChildren(
      node("span", truncated ? t("只读 · 显示前 256 KB") : (language ?? t("纯文本"))),
      node("span", t("行 {0}，列 {1}", line.number, cursor - line.from + 1)),
    );
  }

  function reloadFile(path: string, snapshot?: FilePreview) {
    disposeEditor();
    drafts.delete(path);
    editorStates.delete(path);
    renderTabs();
    void openFile(path, true, snapshot);
  }

  async function saveTarget(root: string, path: string) {
    if (saving) throw new Error(t("正在保存文件，请稍候重试。"));
    const map = draftsFor(root);
    const draft = map?.get(path);
    if (!map || !draft?.original.revision || !isDirtyIn(map, path)) return;
    let text = draft.text;
    const target: ActiveSave = { root, path };
    saving = target;
    if (root === workspace) {
      save.disabled = true;
      if (path === current) setFileNotice(t("正在保存…"));
    }
    try {
      // Coalesce repeated explicit saves, never edits made after the last shortcut.
      while (draft.original.revision && text !== draft.original.text) {
        const revision = draft.original.revision;
        const saved = await api.saveFile({ root, path, revision, text });
        if (root === workspace && saved.revision !== revision)
          previous = { path, file: draft.original };
        draft.original = saved;
        draft.needsRefresh = false;
        if (root === workspace && path === current) openedFile = saved;
        if (target.queuedText === undefined) break;
        text = target.queuedText;
        delete target.queuedText;
      }
      if (root !== workspace) return;
      if (path === current) {
        if (!sourceModes.has(path) && !editor) renderPreview();
        setFileNotice(isDirty(path) ? fallbackNotice : t("已保存"));
      }
      fileIndex = undefined;
      if (view === "git") void refreshGit();
    } catch (error) {
      if (root === workspace && path === current) setFileNotice(errorMessage(error), true);
      throw error;
    } finally {
      if (saving === target) saving = undefined;
      save.disabled = !current || !isDirty(current) || !!saving;
      renderTabs();
    }
  }

  async function saveCurrent() {
    const root = workspace;
    const path = current;
    if (!root || !path) return;
    if (saving) {
      const draft = drafts.get(path);
      if (isSaving(path) && draft) saving.queuedText = draft.text;
      else if (isDirty(path)) setFileNotice(t("正在保存文件，请稍候重试。"), true);
      return;
    }
    try {
      await saveTarget(root, path);
    } catch {
      // saveTarget already reports visible failures in the file notice.
    }
  }

  let repo: ReturnType<typeof mountRepository> | undefined;
  function refreshGit(preferred?: "branches" | "history") {
    repo ??= mountRepository(api, {
      root: () => workspace,
      dirty: (path) => !!saving || (path ? isDirty(path) : tabs.some(isDirty)),
      openFile: (path) => void openFile(path),
      changed() {
        fileIndex = undefined;
        if (filesVisible) refreshTree();
        ++previewRequest;
        cancelDocumentImages();
        if (current && !isDirty(current)) {
          disposeEditor();
          disposeImagePreview();
          current = undefined;
          openedFile = undefined;
          loadingPreviewPath = undefined;
          documentImages = undefined;
          documentImageRead = undefined;
          preview.replaceChildren();
        }
        for (const path of tabs) {
          if (!isDirty(path)) {
            drafts.delete(path);
            editorStates.delete(path);
          }
        }
        show("git");
      },
    });
    return repo.refresh(preferred);
  }
  document.getElementById("open-branches")?.addEventListener("click", () => {
    show("git");
    void refreshGit("branches");
  });
  element("view-chat").onclick = () => show("chat");
  element("view-git").onclick = () => {
    if (view === "git") {
      show(beforeGit === "file" && current ? "file" : "chat");
      return;
    }
    show("git");
    void refreshGit();
  };
  element("nav-files").onclick = () => {
    if (workspace) sidebar(!filesVisible || !sidebarOpen());
  };
  element("split-view").onclick = () => {
    manual = true;
    split = !split;
    show(view);
  };
  element("refresh-files").onclick = () => {
    fileIndex = undefined;
    refreshTree();
  };
  element("refresh-preview").onclick = async () => {
    const path = current;
    if (!path || isSaving(path)) return;
    if (isDirty(path)) {
      const root = workspace;
      const draft = drafts.get(path);
      const text = draft?.text;
      if (
        !(await confirmAction(
          t("放弃改动并重新加载？"),
          t("将从磁盘重新读取文件。未保存的改动会丢失。"),
          t("放弃并重新加载"),
          { danger: true, cancel: t("继续编辑"), path },
        ))
      )
        return;
      if (
        root !== workspace ||
        current !== path ||
        isSaving(path) ||
        drafts.get(path) !== draft ||
        draft?.text !== text
      )
        return;
    }
    reloadFile(path);
  };
  source.onclick = () => {
    if (!current) return;
    disposeEditor();
    if (sourceModes.has(current)) sourceModes.delete(current);
    else sourceModes.add(current);
    renderPreview();
    editor?.focus();
  };
  save.onclick = () => void saveCurrent();
  filter.oninput = refreshTree;
  filter.onkeydown = (event) => {
    if (event.key === "Enter") tree.querySelector<HTMLButtonElement>("button[data-file]")?.click();
  };
  function sidebarOpen() {
    return element("sidebar-toggle").getAttribute("aria-expanded") === "true";
  }
  function setSidebar(open: boolean) {
    document.querySelector(".shell")?.classList.toggle("sidebar-closed", !open);
    element("sidebar-toggle").setAttribute("aria-expanded", String(open));
    element("nav-files").setAttribute("aria-pressed", String(open && filesVisible));
  }
  // On smaller displays the two side panels share space. Keep a manually hidden sidebar hidden.
  function fitPanels() {
    if (compact?.matches && !element("quota").hidden) {
      if (sidebarOpen()) {
        sidebarSuspended = true;
        setSidebar(false);
      }
    } else if (sidebarSuspended) {
      sidebarSuspended = false;
      setSidebar(true);
    }
  }
  compact?.addEventListener("change", fitPanels);
  function setQuota(visible: boolean) {
    element("quota").hidden = !visible;
    element("toggle-quota").setAttribute("aria-expanded", String(visible));
    document.querySelector(".shell")?.classList.toggle("quota-closed", !visible);
    fitPanels();
  }
  function toggleSidebar() {
    const open = !sidebarOpen();
    if (open && compact?.matches) setQuota(false);
    setSidebar(open);
  }
  document.addEventListener("keydown", (event) => {
    if (event.isComposing || event.keyCode === 229 || document.querySelector("dialog[open]"))
      return;
    if (
      event.defaultPrevented ||
      document.getElementById("terminal-screen")?.contains(event.target as Node) ||
      event.altKey ||
      (api.isMac ? !event.metaKey : !event.ctrlKey && !event.metaKey)
    )
      return;
    const key = event.key.toLowerCase();
    if (event.shiftKey && key === "e") {
      event.preventDefault();
      element("nav-files").click();
    }
    if (!event.shiftKey && key === "p") {
      event.preventDefault();
      if (!workspace) return;
      sidebar(true);
      filter.focus();
      filter.select();
    }
    if (event.shiftKey && key === "g") {
      event.preventDefault();
      element("view-git").click();
    }
    if (!event.shiftKey && key === "s" && !filePanel.hidden) {
      event.preventDefault();
      void saveCurrent();
    }
  });
  function isWriting() {
    return !!(saving || repo?.busy || explorer.busy);
  }
  function hasUnsavedFiles() {
    const otherDirty = [...workspaces.values()].some(({ drafts }) =>
      [...drafts.values()].some(({ original, text }) => text !== original.text),
    );
    return isWriting() || tabs.some(isDirty) || otherDirty;
  }

  if (typeof ResizeObserver !== "undefined") {
    new ResizeObserver(() => {
      const width = fileTabs.clientWidth;
      if (width < tabBarWidth) revealActiveTab();
      tabBarWidth = width;
    }).observe(fileTabs);
  }

  return {
    discardMark(id: string) {
      marks?.recent.discard(id);
      updateComparison?.();
    },
    openArtifact(path: string, automatic = false) {
      if (
        automatic &&
        (manual ||
          view === "git" ||
          !workspace ||
          hasUnsavedFiles() ||
          document.querySelector("dialog[open]") ||
          (current && view === "file" && !current.startsWith("Results/")))
      )
        return;
      if (automatic && current === path) return;
      split = true;
      void openFile(path);
    },
    hasUnsavedFiles,
    isWriting,
    languageChanged() {
      sources?.update();
      renderTabs();
      layout?.update(view === "git" ? undefined : current, split && !!current && view !== "git");
      if (openedFile) {
        disposeEditor();
        renderPreview();
      }
      if (filesVisible) refreshTree();
      if (view === "git" && !repo?.busy) void refreshGit();
    },
    hasUnsaved(root: string) {
      if (saving?.root === root) return true;
      if (root === workspace) return isWriting() || tabs.some(isDirty);
      return [...(workspaces.get(root)?.drafts.values() ?? [])].some(
        ({ original, text }) => text !== original.text,
      );
    },
    history() {
      sidebar(false);
    },
    chat() {
      if (filesVisible && sidebarOpen()) sidebar(false);
      show("chat");
    },
    captureSidebarState(): SidebarViewState {
      return captureSidebarViewState(sidebarControls(), filesVisible);
    },
    restoreSidebarState(state: SidebarViewState) {
      filesVisible = state.files;
      restoreSidebarViewState(sidebarControls(), state, refreshTree);
      fitPanels();
    },
    toggleSidebar,
    setQuota,
    openGraph() {
      show("git");
      void refreshGit("history");
    },
    setWorkspace(root: string | undefined) {
      if (root === workspace) return;
      unsavedClose.reset();
      explorer.reset();
      disposeEditor();
      disposeImagePreview();
      if (workspace) {
        workspaces.set(workspace, {
          tabs,
          drafts,
          sourceModes,
          editorStates,
          commitMessage: commitMessage.value,
        });
      }
      const saved = root ? workspaces.get(root) : undefined;
      if (root) workspaces.delete(root);
      workspace = root;
      sources?.project(root);
      positions.clear();
      marks?.clear();
      previous = undefined;
      ++generation;
      repo?.reset();
      ++previewRequest;
      cancelDocumentImages();
      documentImages = undefined;
      documentImageRead = undefined;
      loadingPreviewPath = undefined;
      ++filterRequest;
      tabs = saved?.tabs ?? [];
      current = undefined;
      fileTabs.scrollLeft = 0;
      lastActiveTab = undefined;
      openedFile = undefined;
      split = false;
      manual = false;
      layout?.reset();
      drafts = saved?.drafts ?? new Map();
      editorStates = saved?.editorStates ?? new Map();
      sourceModes = saved?.sourceModes ?? new Set();
      commitMessage.value = saved?.commitMessage ?? "";
      fallbackNotice = "";
      preview.replaceChildren();
      jumpTrigger.hidden = true;
      element("git-commit-form").hidden = true;
      fileIndex = undefined;
      filter.value = "";
      tree.replaceChildren();
      if (filesVisible) refreshTree();
      show("chat");
    },
    refreshAfterRun(root = workspace) {
      // Recheck inactive tabs on demand instead of rereading every file on every turn.
      for (const draft of draftsFor(root)?.values() ?? []) draft.needsRefresh = true;
      if (root !== workspace) return;
      sources?.refresh();
      fileIndex = undefined;
      if (filesVisible) refreshTree();
      if (view === "git") void refreshGit();
      if (current && !isDirty(current) && !isSaving(current)) {
        const draft = drafts.get(current);
        if (draft && editor) void refreshDraft(current, draft);
        else reloadFile(current);
      }
    },
  };
}
