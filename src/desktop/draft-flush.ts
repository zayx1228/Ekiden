import type { DraftTarget } from "./draft-lifecycle.js";

export interface DraftFlushOptions {
  rethrow?: boolean | undefined;
}

export interface DraftFlushRuntime {
  clearTimer(): void;
  draftTarget(): DraftTarget | undefined;
  draftText(): string;
  knownDraft(id: string): string;
  savedDrafts: Map<string, string>;
  write(target: DraftTarget, needed: () => boolean, save: () => Promise<void>): Promise<void>;
  changeChat(input: { root: string; chat: string; change: { draft: string } }): Promise<unknown>;
  contextKey(): string;
  showError(error: unknown): void;
}

/** Flush the pending composer draft before a send or navigation. A save error
 * is only shown when the original chat/project is still current, and a send
 * caller can ask for the failure to propagate so it never starts afterwards. */
export async function flushComposerDraft(
  runtime: DraftFlushRuntime,
  options: DraftFlushOptions = {},
): Promise<void> {
  runtime.clearTimer();
  const target = runtime.draftTarget();
  if (!target) return;
  const text = runtime.draftText();
  const context = runtime.contextKey();
  await runtime.write(
    target,
    () => runtime.knownDraft(target.id) !== text,
    async () => {
      try {
        await runtime.changeChat({ root: target.root, chat: target.id, change: { draft: text } });
        // A late save from an old project or session must not repopulate the
        // current project's known-draft cache after it has been cleared.
        if (runtime.contextKey() === context) runtime.savedDrafts.set(target.id, text);
      } catch (error) {
        if (options.rethrow) throw error;
        if (runtime.contextKey() === context) runtime.showError(error);
      }
    },
  );
}
