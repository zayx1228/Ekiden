/// <reference lib="dom" />

/** Marks the result the keyboard currently targets. */
export const SEARCH_SELECTED_ATTRIBUTE = "data-search-selected";

export interface SearchMountOptions {
  filter: HTMLInputElement;
  projects: HTMLElement;
  archives: HTMLElement;
  toggle: HTMLButtonElement;
  /** Optional scoped results share the filter, selection and Escape behavior. */
  scoped?: HTMLElement;
  announce?: HTMLElement;
  /** Re-render the sidebar for the current filter value. */
  onQueryChange: () => void;
  /** Capture UI state before onOpen changes it. The returned cleanup restores it
   * when the search is cancelled (Escape or toggle), but not when a result opens. */
  beforeOpen?: () => (() => void) | void;
  /** Prepare the sidebar and main view before the search input takes focus. */
  onOpen?: () => void;
  /** Control focused after closing when the original trigger is unavailable. */
  fallbackFocus: () => HTMLElement | undefined;
}

export interface SearchController {
  open(trigger?: HTMLElement): void;
  close(restoreFocus?: boolean): void;
  sync(): void;
  isOpen(): boolean;
}

type SearchKeyEvent = Pick<
  KeyboardEvent,
  | "key"
  | "isComposing"
  | "keyCode"
  | "repeat"
  | "ctrlKey"
  | "metaKey"
  | "altKey"
  | "preventDefault"
  | "stopPropagation"
>;

function isVisibleResult(element: HTMLElement): boolean {
  if (element.isConnected === false) return false;
  for (let current: HTMLElement | null = element; current; current = current.parentElement) {
    if (current.hidden === true) return false;
    if (
      current.tagName?.toLowerCase() === "details" &&
      (current as HTMLDetailsElement).open !== true
    )
      return false;
  }
  const rects = (element as { getClientRects?: () => ArrayLike<unknown> }).getClientRects;
  return typeof rects !== "function" || rects.call(element).length > 0;
}

/** Existing visible project and chat rows in visual order, with archives last.
 * Hidden groups (pinned/recent copies or collapsed archives) and duplicate
 * identities are excluded so each visible result is targeted once. */
export function collectSearchResults(
  projects: HTMLElement,
  archives: HTMLElement,
): HTMLButtonElement[] {
  const results: HTMLButtonElement[] = [];
  const seenElements = new Set<HTMLButtonElement>();
  const seenKeys = new Set<string>();
  for (const element of [
    ...projects.querySelectorAll<HTMLButtonElement>(".project-title, .chat-row"),
    ...archives.querySelectorAll<HTMLButtonElement>(".chat-row"),
  ]) {
    if (seenElements.has(element) || !isVisibleResult(element)) continue;
    const key = searchResultKey(element);
    if (key !== undefined) {
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
    }
    seenElements.add(element);
    results.push(element);
  }
  return results;
}

/** Identity includes the project root so same-name projects and chats stay distinct. */
export function searchResultKey(element: HTMLElement): string | undefined {
  const { root, chat, result } = element.dataset;
  if (result) return result;
  if (chat !== undefined && chat !== "") return "chat:" + (root ?? "") + ":" + chat;
  if (root !== undefined && root !== "") return "project:" + root;
  return undefined;
}

/** Keep the previous Enter target: a chat row when one exists, otherwise a project. */
export function defaultSearchResult(
  results: readonly HTMLButtonElement[],
): HTMLButtonElement | undefined {
  return results.find((element) => element.dataset.chat !== undefined) ?? results[0];
}

function usableFocus(target: HTMLElement | undefined): target is HTMLElement {
  if (!target || target.isConnected === false) return false;
  if ((target as { disabled?: boolean }).disabled === true) return false;
  if (target.hidden === true) return false;
  const rects = (target as { getClientRects?: () => ArrayLike<unknown> }).getClientRects;
  if (typeof rects === "function" && rects.call(target).length === 0) return false;
  return typeof target.focus === "function";
}

export function mountSearch(options: SearchMountOptions): SearchController {
  const { filter, projects, archives, toggle, onQueryChange } = options;
  let open = false;
  let composing = false;
  let opener: HTMLElement | undefined;
  let selectedKey: string | undefined;
  let selectedElement: HTMLButtonElement | undefined;
  let results: HTMLButtonElement[] = [];
  let activating = false;
  let restoreState: (() => void) | undefined;

  function select(element: HTMLButtonElement | undefined) {
    if (selectedElement && selectedElement !== element)
      selectedElement.removeAttribute(SEARCH_SELECTED_ATTRIBUTE);
    selectedElement = element;
    if (element) element.setAttribute(SEARCH_SELECTED_ATTRIBUTE, "true");
    if (options.announce) {
      const next =
        element?.getAttribute("aria-label") || element?.title || element?.textContent || "";
      if (options.announce.textContent !== next) options.announce.textContent = next;
    }
  }

  function resolve(ensureVisible: boolean) {
    results =
      options.scoped && !options.scoped.hidden
        ? Array.from(
            options.scoped.querySelectorAll<HTMLButtonElement>("button[data-result]"),
          ).filter(isVisibleResult)
        : filter.value.trim() === ""
          ? []
          : collectSearchResults(projects, archives).filter(
              (element) => searchResultKey(element) !== undefined,
            );
    if (!results.length) {
      selectedKey = undefined;
      select(undefined);
      return;
    }
    let next = selectedKey
      ? results.find((element) => searchResultKey(element) === selectedKey)
      : undefined;
    if (!next) {
      next = defaultSearchResult(results);
      selectedKey = next ? searchResultKey(next) : undefined;
    }
    const previous = selectedElement;
    const changed =
      next !== previous || (!!next && next.getAttribute(SEARCH_SELECTED_ATTRIBUTE) !== "true");
    select(next);
    if (ensureVisible && changed && next) next.scrollIntoView?.({ block: "nearest" });
  }

  function move(delta: -1 | 1) {
    resolve(false);
    if (!results.length) return;
    const currentIndex = selectedElement ? results.indexOf(selectedElement) : -1;
    const index =
      currentIndex < 0 ? 0 : Math.max(0, Math.min(results.length - 1, currentIndex + delta));
    const next = results[index];
    if (!next) return;
    selectedKey = searchResultKey(next);
    select(next);
    next.scrollIntoView?.({ block: "nearest" });
  }

  function activate() {
    if (activating) return;
    resolve(false);
    const target = selectedElement;
    if (!target) return;
    activating = true;
    try {
      target.click();
    } finally {
      activating = false;
    }
  }

  function openSearch(trigger?: HTMLElement) {
    const wasOpen = open;
    if (!wasOpen) {
      const active =
        typeof document !== "undefined" &&
        document.activeElement &&
        document.activeElement !== filter &&
        document.activeElement !== document.body &&
        document.activeElement !== document.documentElement &&
        typeof (document.activeElement as HTMLElement).focus === "function"
          ? (document.activeElement as HTMLElement)
          : undefined;
      const candidate = trigger && trigger !== filter ? trigger : active;
      opener = usableFocus(candidate) ? candidate : undefined;
      composing = false;
      const cleanup = options.beforeOpen?.();
      restoreState = typeof cleanup === "function" ? cleanup : undefined;
    }
    open = true;
    filter.hidden = false;
    toggle.setAttribute("aria-expanded", "true");
    options.onOpen?.();
    filter.focus();
    filter.select();
    resolve(true);
  }

  function closeSearch(restoreFocus = true) {
    if (!open && filter.hidden) return;
    const target = opener;
    const restore = restoreState;
    open = false;
    composing = false;
    opener = undefined;
    restoreState = undefined;
    filter.hidden = true;
    toggle.setAttribute("aria-expanded", "false");
    filter.value = "";
    selectedKey = undefined;
    results = [];
    select(undefined);
    onQueryChange();
    if (restoreFocus) restore?.();
    const fallback = options.fallbackFocus();
    const focusTarget =
      restoreFocus && usableFocus(target)
        ? target
        : usableFocus(fallback)
          ? fallback
          : usableFocus(toggle)
            ? toggle
            : undefined;
    focusTarget?.focus();
  }

  function onKeyDown(event: KeyboardEvent) {
    if (!open) return;
    const keyEvent = event as SearchKeyEvent;
    if (composing || keyEvent.isComposing || keyEvent.keyCode === 229) return;
    if (keyEvent.key === "Escape") {
      keyEvent.preventDefault();
      keyEvent.stopPropagation();
      closeSearch(true);
      return;
    }
    if (keyEvent.altKey || keyEvent.ctrlKey || keyEvent.metaKey) return;
    if (keyEvent.key === "ArrowDown" || keyEvent.key === "ArrowUp") {
      keyEvent.preventDefault();
      keyEvent.stopPropagation();
      move(keyEvent.key === "ArrowDown" ? 1 : -1);
      return;
    }
    if (keyEvent.key === "Enter") {
      keyEvent.preventDefault();
      keyEvent.stopPropagation();
      if (keyEvent.repeat) return;
      activate();
    }
  }

  filter.addEventListener("input", () => {
    if (!open) return;
    onQueryChange();
    resolve(true);
  });
  filter.addEventListener("keydown", onKeyDown);
  filter.addEventListener("compositionstart", () => {
    composing = true;
  });
  filter.addEventListener("compositionend", () => {
    composing = false;
  });
  toggle.addEventListener("click", () => {
    if (open) closeSearch(true);
    else openSearch(toggle);
  });

  return {
    open: openSearch,
    close: closeSearch,
    sync() {
      if (!open) return;
      resolve(true);
    },
    isOpen: () => open,
  };
}
