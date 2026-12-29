import { t } from "../i18n.js";
import type { ModelSettings } from "../config.js";
import { sendContextStatus, submittedSessionKey, type SendTicket } from "./composer-send.js";
import { cloneModelSettings, draftAgent, type ComposerDraft } from "./composer-toolbar.js";
import type { DesktopApi, DesktopSnapshot } from "./contracts.js";
import type { DraftTarget } from "./draft-lifecycle.js";
import { settleSubmittedDraft } from "./draft-lifecycle.js";
import type { DraftFlushOptions } from "./draft-flush.js";

export type SendDraft = ComposerDraft;

export function sendWorkspaceKey(workspace: DesktopSnapshot["workspace"]) {
  return JSON.stringify([workspace?.cwd ?? null, workspace?.root ?? null]);
}

export interface SendFlowRuntime {
  settings(open: boolean): void;
  saveDraft(): void;
  draftTarget(): DraftTarget | undefined;
  drafts: Map<string, SendDraft>;
  savedDrafts: Map<string, string>;
  remapHistory(origin: string, key: string): void;
  currentModels(): ModelSettings;
  parentId(): string | undefined;
  localBusy(): boolean;
  notice(message?: string): void;
  updateComposer(): void;
  selected(): string;
  selectionVersion(): number;
  workspaceKey(): string;
  flushDraft(options: DraftFlushOptions): Promise<void>;
  start(input: Parameters<DesktopApi["start"]>[0]): Promise<string>;
  changeChat(input: Parameters<DesktopApi["changeChat"]>[0]): Promise<DesktopSnapshot>;
  snapshot(): Promise<DesktopSnapshot>;
  clearDraftTimer(): void;
  waitDraft(root: string, chat: string): Promise<void>;
  finalizing: Set<string>;
  enterConversation(key: string, finalText: string, sameTurn: boolean): void;
  showSnapshot(next: DesktopSnapshot, options?: { preserveNotice?: boolean }): void;
  readDetail(): Promise<void>;
  errorText(error: unknown): string;
}

type SendOptions =
  | { suiteDigest?: string | undefined; steer?: never }
  | {
      steer: { runId: string; attemptId: string; submit: DesktopApi["steerTask"] };
      suiteDigest?: never;
    };

/** Production submit flow shared by the renderer and its tests. It checks the
 * originating project again after any asynchronous draft flush, refuses to
 * start after a failed preparation, and keeps late results away from a
 * different project/chat/draft. */
export async function performSend(
  ticket: SendTicket,
  runtime: SendFlowRuntime,
  { suiteDigest, steer }: SendOptions = {},
): Promise<void> {
  const origin = ticket.session;
  runtime.settings(false);
  runtime.saveDraft();
  const projectRoot = runtime.draftTarget()?.root;
  const newDraft = origin.startsWith("draft:") ? origin : undefined;
  // Project navigation parks this map and replaces runtime.drafts. Settle the
  // accepted message in its original map even if another project is now open.
  const originDrafts = runtime.drafts;
  const draft = originDrafts.get(origin);
  if (!draft) throw new Error(t("未找到待发送的草稿。"));
  const models = cloneModelSettings(runtime.currentModels());
  const parent = runtime.parentId();
  const isolate = draft.isolated || runtime.localBusy();
  runtime.notice();
  // Finish any pending debounce write before sending so it can neither race
  // start nor restore the cleared draft after success. The input stays
  // editable while the send is being prepared. Save errors reject here so the
  // send controller clears sending state without starting a task.
  await runtime.flushDraft({ rethrow: true });
  if (runtime.workspaceKey() !== ticket.workspace) return;
  let id: string;
  if (steer) {
    // A message bound to a running attempt must never become a new turn,
    // pick up a handoff or follow the executor to a replacement attempt.
    if (
      !projectRoot ||
      newDraft ||
      parent !== steer.runId ||
      runtime.parentId() !== parent ||
      runtime.selected() !== origin ||
      runtime.selectionVersion() !== ticket.selectionVersion ||
      draft.intent === "deliver" ||
      draft.clips?.length ||
      draft.handoff
    )
      throw new Error(t("这次执行已结束或已换人，请核对接收者。"));
    await steer.submit({
      runId: steer.runId,
      attemptId: steer.attemptId,
      action: "steer",
      text: draft.text.trim(),
    });
    id = steer.runId;
  } else
    id = await runtime.start({
      task: draft.text,
      ...(draft.intent && { intent: draft.intent }),
      ...(suiteDigest && { suiteDigest }),
      ...(draft.clips?.length && { clips: draft.clips.map(({ id, share }) => ({ id, share })) }),
      draft: draft.text,
      primary: draftAgent(draft),
      collaboration: draft.intent !== "deliver" && (draft.handoff || draft.solo) ? "solo" : "auto",
      placement: isolate ? "worktree" : "local",
      modelSettings: models,
      ...(parent && { followUp: parent }),
      ...(!draft.handoff &&
        draft.team && { team: { id: draft.team.id, revision: draft.team.revision } }),
      ...(draft.handoff && { handoff: draft.handoff }),
      ...(newDraft && { newDraft }),
    });
  ticket.accepted = true;
  const key = submittedSessionKey(origin, parent, id);
  if (!steer) ticket.destination = key;
  try {
    runtime.finalizing.add(origin);
    runtime.finalizing.add(key);
    runtime.updateComposer();
    const localText = originDrafts.get(origin)?.text ?? draft.text;
    if (runtime.drafts === originDrafts && runtime.selected() === origin) runtime.clearDraftTimer();
    let edited = localText !== draft.text;
    let postError: unknown;
    if (projectRoot) {
      try {
        const settled = await settleSubmittedDraft({
          projectRoot,
          origin,
          key,
          clearSubmitted: !!steer,
          // A refreshed snapshot can already contain a different window's edit.
          // Only text actually submitted or written here is safe to replace.
          persisted: () =>
            runtime.drafts === originDrafts
              ? (runtime.savedDrafts.get(origin) ?? draft.text)
              : draft.text,
          submitted: draft.text,
          local: localText,
          wait: (root, chat) => runtime.waitDraft(root, chat),
          save: async (root, chat, text, afterSend) => {
            await runtime.changeChat({ root, chat, change: { draft: text, afterSend } });
          },
        });
        edited = settled.edited;
      } catch (error) {
        postError = error;
      }
    }
    let next: DesktopSnapshot | undefined;
    try {
      next = await runtime.snapshot();
    } catch (error) {
      postError ??= error;
    }
    // A newer draft saved during send, either here or by another window, stays
    // on the real conversation and becomes the active composer text.
    const saved = next
      ? (next.projects
          .find((project) => project.root === projectRoot)
          ?.runs.find((run) => run.conversationId === key)?.draft ?? "")
      : "";
    const finalText = saved || (edited && localText.trim() ? localText : "");
    const nextDraft = { ...draft, modelSettings: models, text: finalText, isolated: false };
    if (draft.handoff && draft.team) nextDraft.primary = "auto";
    if (draft.intent === "deliver") {
      delete nextDraft.intent;
      delete nextDraft.implementer;
      delete nextDraft.reference;
    }
    delete nextDraft.handoff;
    delete nextDraft.clips;
    originDrafts.delete(origin);
    originDrafts.set(key, nextDraft);
    // The saved-draft cache, history and composer belong to the visible project.
    if (runtime.workspaceKey() !== ticket.workspace || originDrafts !== runtime.drafts) return;
    // A snapshot taken while away must not undo a return to the origin.
    if (next && sendWorkspaceKey(next.workspace) !== ticket.workspace) next = undefined;
    const scope = sendContextStatus(ticket, {
      session: runtime.selected(),
      workspace: runtime.workspaceKey(),
      selectionVersion: runtime.selectionVersion(),
    });
    // Returning to the original draft after visiting another chat changes the
    // selection version, but the composer is still showing the submitted draft.
    // Move it to the real conversation as well so the sent text cannot be
    // submitted a second time, while unrelated chats and projects stay intact.
    const stillOnOrigin = runtime.selected() === origin;
    const followsCurrent = scope === "current" || stillOnOrigin;
    if (newDraft) runtime.savedDrafts.delete(newDraft);
    runtime.savedDrafts.set(key, saved);
    runtime.remapHistory(origin, key);
    let destinationVersion: number | undefined;
    if (followsCurrent) {
      if (runtime.selected() === origin) {
        runtime.enterConversation(key, finalText, !!steer);
        destinationVersion = runtime.selectionVersion();
      }
      if (next) {
        runtime.showSnapshot(next);
        if (runtime.selected() === key) {
          try {
            await runtime.readDetail();
          } catch (error) {
            postError ??= error;
          }
        }
      }
    } else if (next) {
      runtime.showSnapshot(next, { preserveNotice: true });
    }
    if (
      postError !== undefined &&
      runtime.selected() === key &&
      destinationVersion !== undefined &&
      runtime.selectionVersion() === destinationVersion &&
      runtime.workspaceKey() === ticket.workspace
    )
      runtime.notice(t("消息已发送，但刷新会话失败：") + runtime.errorText(postError));
  } finally {
    runtime.finalizing.delete(origin);
    runtime.finalizing.delete(key);
  }
}
