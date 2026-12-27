/** Per-project, per-conversation reading position and follow state for the chat pane. */

export interface ScrollMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

export interface ReadingState {
  /** Whether later content should keep the viewport pinned to the latest message. */
  follow: boolean;
  /** Last known scroll position, restored when returning to a paused conversation. */
  scrollTop: number;
  /** New content arrived while the reader was away from the bottom. */
  hasNew: boolean;
  /** Whether this conversation has displayed its history at least once. */
  loaded: boolean;
  /** Visible content fingerprint, used to ignore repeated refreshes and late first loads. */
  signature: string;
}

/** Only sub-pixel rounding counts as the bottom; any real upward scroll pauses follow. */
export const BOTTOM_TOLERANCE = 2;

/** Project root and conversation identity together isolate reading state. */
export function readingKey(projectRoot: string, conversationId: string): string {
  return projectRoot + "\u0000" + conversationId;
}

export function isNearBottom({ scrollTop, scrollHeight, clientHeight }: ScrollMetrics): boolean {
  return scrollHeight - scrollTop - clientHeight <= BOTTOM_TOLERANCE;
}

/** Content shorter than one screen has nowhere useful to jump. */
export function canScroll({ scrollHeight, clientHeight }: ScrollMetrics): boolean {
  return scrollHeight > clientHeight + 1;
}

export function jumpButtonVisible(
  state: ReadingState | undefined,
  metrics: ScrollMetrics,
): boolean {
  return !!state && state.loaded && !state.follow && state.hasNew && canScroll(metrics);
}

/** Fingerprint only what the reader can see, so polling unchanged history is not "new". */
export function contentSignature(conversation: unknown, status: string, stream = ""): string {
  return JSON.stringify([conversation, status, stream]);
}

/** Tracks the newest history load so a late response from an older request is ignored. */
export class DetailLoadGuard {
  private latest = 0;

  begin(): number {
    this.latest += 1;
    return this.latest;
  }

  isCurrent(load: number): boolean {
    return load === this.latest;
  }
}

export class ChatReadingTracker {
  private readonly sessions = new Map<string, ReadingState>();

  get(key: string): ReadingState | undefined {
    return this.sessions.get(key);
  }

  keys(): string[] {
    return [...this.sessions.keys()];
  }

  /** First display of a conversation positions at its latest message with no hint. */
  openFresh(key: string, signature: string): ReadingState {
    const state: ReadingState = {
      follow: true,
      scrollTop: 0,
      hasNew: false,
      loaded: true,
      signature,
    };
    this.sessions.set(key, state);
    return state;
  }

  /** Record the actual scroll position. Reaching the bottom resumes follow and clears the hint. */
  recordScroll(key: string, metrics: ScrollMetrics): ReadingState | undefined {
    const state = this.sessions.get(key);
    if (!state) return undefined;
    const bottom = isNearBottom(metrics);
    state.follow = bottom;
    state.scrollTop = metrics.scrollTop;
    if (bottom) state.hasNew = false;
    return state;
  }

  /** Explicitly jump to the latest message, resuming follow immediately. */
  followToBottom(key: string, metrics: ScrollMetrics): ReadingState | undefined {
    const state = this.sessions.get(key);
    if (!state) return undefined;
    state.follow = true;
    state.hasNew = false;
    state.scrollTop = metrics.scrollTop;
    return state;
  }

  /** Compare displayed content with the previous render of a loaded conversation. */
  observeContent(
    key: string,
    signature: string,
  ): { changed: boolean; state: ReadingState | undefined } {
    const state = this.sessions.get(key);
    if (!state || !state.loaded) return { changed: false, state };
    const changed = state.signature !== signature;
    state.signature = signature;
    return { changed, state };
  }

  /** Record new streaming output or a finished reply. Returns whether the reader follows. */
  contentArrived(key: string): boolean {
    const state = this.sessions.get(key);
    if (!state || !state.loaded) return false;
    if (state.follow) return true;
    state.hasNew = true;
    return false;
  }

  clear(key: string): void {
    this.sessions.delete(key);
  }

  clearAll(): void {
    this.sessions.clear();
  }
}
