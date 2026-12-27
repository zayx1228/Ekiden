import { t } from "../i18n.js";
/** Pure layout decisions for the conversation pane's new-chat starter. */

export type ChatPanelLayout = "welcome" | "start" | "thread" | "loading";

export interface ChatPanelIdentity {
  workspace: boolean;
  selected: string;
  detail: boolean;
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

export const START_TITLE = "开始新会话";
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

export interface StarterContext {
  title: string;
  projectName: string;
  branch: BranchLabel;
}

export function starterContext(
  projectName: string,
  branch: string | undefined | null,
): StarterContext {
  return { title: t(START_TITLE), projectName, branch: branchLabel(branch) };
}
