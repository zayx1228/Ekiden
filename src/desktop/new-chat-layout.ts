import { t } from "../i18n.js";
/** Pure layout decisions for the conversation pane's new-chat starter. */

export type ChatPanelLayout = "welcome" | "start" | "thread" | "loading";

export interface ChatPanelIdentity {
  workspace: boolean;
  selected: string;
  detail: boolean;
}

// The existing draft ID travels with the text through SQLite. A saved goal
// must reopen at setup, even if other drafts were opened more recently.
const goalPrefix = "draft:cruise:";
export function newDraftId(goal = false) {
  return (goal ? goalPrefix : "draft:") + crypto.randomUUID();
}
export function isGoalDraft(id: string) {
  return id.startsWith(goalPrefix);
}

export function isNewChatDraftKey(key: string): boolean {
  return key.startsWith("draft:");
}

/** The starter belongs only to an unsent draft in an open project. Composer
 * text never changes this identity, and a real chat keeps the conversation
 * layout even while its history is still loading. */
export function chatPanelLayout({
  workspace,
  selected,
  detail,
}: ChatPanelIdentity): ChatPanelLayout {
  if (!workspace) return "welcome";
  if (detail) return "thread";
  if (isNewChatDraftKey(selected)) return "start";
  return "loading";
}

export const UNAVAILABLE_BRANCH = "未检测到分支";

export interface BranchLabel {
  text: string;
  available: boolean;
}

/** Show a real branch verbatim; missing data is reported, never filled in. */
export function branchLabel(branch: string | undefined | null): BranchLabel {
  const text = typeof branch === "string" ? branch.trim() : "";
  return text ? { text, available: true } : { text: t(UNAVAILABLE_BRANCH), available: false };
}

/** A conversation's worktree owns its branch; without one the project branch applies. */
export function sessionBranch(
  workspaceBranch: string | undefined | null,
  worktree: { branch?: string | undefined } | undefined,
): BranchLabel {
  return branchLabel(worktree ? worktree.branch : workspaceBranch);
}
