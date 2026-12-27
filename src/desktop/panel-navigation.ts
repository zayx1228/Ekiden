/** Tracks one real panel's trigger and the project/conversation it was opened
 * from. Closing releases the trigger's expanded state, restores its focus and
 * returns the original context for callers to verify. */
export interface PanelControl {
  focus(): void;
  setAttribute(name: string, value: string): void;
}

export interface PanelContext {
  trigger: PanelControl;
  projectRoot: string | undefined;
  conversationId: string;
}

export interface PanelRestoreView {
  projectRoot: string | undefined;
  selected: string;
  /** Whether the real conversation or unsent draft still exists in this project. */
  hasConversation: (conversationId: string) => boolean;
}

/** Only restore a panel's conversation when the same project is still open and
 * the conversation or draft still exists. A first-send draft that became a real
 * conversation (or another project's id) must never be selected again. */
export function panelRestoreTarget(
  context: PanelContext | undefined,
  view: PanelRestoreView,
): string | undefined {
  if (!context || context.projectRoot !== view.projectRoot) return undefined;
  if (context.conversationId === view.selected) return undefined;
  return view.hasConversation(context.conversationId) ? context.conversationId : undefined;
}

/** Closing a panel returns to an earlier conversation without recording a
 * duplicate history entry; move the pointer to that conversation instead. */
export function historyAfterPanelRestore(
  entries: readonly string[],
  index: number,
  conversationId: string,
): { entries: string[]; index: number } {
  const restored = entries.lastIndexOf(conversationId);
  if (restored >= 0) return { entries: [...entries], index: restored };
  const next = entries.slice(0, index + 1);
  next.push(conversationId);
  return { entries: next, index: next.length - 1 };
}

/** Suppresses the composer focus that normally follows an asynchronous first
 * detail load when a panel close returns focus to its trigger. */
export class ComposerFocusGate {
  private allowNext = true;

  setForSelection(allow: boolean) {
    this.allowNext = allow;
  }

  consume(): boolean {
    const allow = this.allowNext;
    this.allowNext = true;
    return allow;
  }
}

export interface SidebarViewState {
  open: boolean;
  files: boolean;
  filter: string;
}

export interface SidebarViewControls {
  shell: {
    classList: { remove(name: string): unknown; toggle(name: string, force?: boolean): unknown };
  } | null;
  toggle: {
    getAttribute(name: string): string | null;
    setAttribute(name: string, value: string): void;
  };
  historyPanel: { hidden: string | boolean };
  filesPanel: { hidden: string | boolean };
  navFiles: { setAttribute(name: string, value: string): void };
  filter: { value: string };
  tree: { hasChildNodes(): boolean };
}

export function captureSidebarViewState(
  controls: SidebarViewControls,
  files: boolean,
): SidebarViewState {
  return {
    open: controls.toggle.getAttribute("aria-expanded") === "true",
    files,
    filter: controls.filter.value,
  };
}

/** Show the history or files sidebar mode without touching the final open state. */
export function showSidebarView(
  controls: SidebarViewControls,
  files: boolean,
  refreshFiles: () => void,
) {
  controls.shell?.classList.remove("sidebar-closed");
  controls.toggle.setAttribute("aria-expanded", "true");
  controls.historyPanel.hidden = files;
  controls.filesPanel.hidden = !files;
  controls.navFiles.setAttribute("aria-pressed", String(files));
  if (files && !controls.tree.hasChildNodes()) refreshFiles();
}

export function restoreSidebarViewState(
  controls: SidebarViewControls,
  state: SidebarViewState,
  refreshFiles: () => void,
) {
  controls.filter.value = state.filter;
  showSidebarView(controls, state.files, refreshFiles);
  controls.shell?.classList.toggle("sidebar-closed", !state.open);
  controls.navFiles.setAttribute("aria-pressed", String(state.open && state.files));
  controls.toggle.setAttribute("aria-expanded", String(state.open));
}

export class PanelNavigation {
  private active: PanelContext | undefined;

  get context(): PanelContext | undefined {
    return this.active;
  }

  open(trigger: PanelControl, projectRoot: string | undefined, conversationId: string) {
    if (this.active) this.close();
    this.active = { trigger, projectRoot, conversationId };
    trigger.setAttribute("aria-expanded", "true");
  }

  close(): PanelContext | undefined {
    const active = this.active;
    if (!active) return undefined;
    this.active = undefined;
    active.trigger.setAttribute("aria-expanded", "false");
    active.trigger.focus();
    return active;
  }
}
