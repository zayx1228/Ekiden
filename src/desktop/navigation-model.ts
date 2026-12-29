import { t } from "../i18n.js";
import type { ChatHead } from "../store.js";
import type { DesktopSnapshot, ProjectChats } from "./contracts.js";
import { isNewChatDraftKey } from "./new-chat-layout.js";
import { projectNames } from "./ui-text.js";

/** Unsent text markers for unsaved new chats and real chats with a draft.
 * Local composer text wins over the last persisted snapshot for the same id. */
export function sidebarDraftMarkers(
  projects: readonly ProjectChats[],
  localDrafts: ReadonlyMap<string, { text: string }>,
): Map<string, string> {
  const markers = new Map<string, string>();
  for (const project of projects)
    for (const run of project.runs) {
      const text = run.draft?.trim();
      if (text && !localDrafts.has(run.conversationId))
        markers.set(run.conversationId, text.slice(0, 100));
    }
  for (const [id, draft] of localDrafts) {
    const text = draft.text.trim();
    if (text) markers.set(id, text.slice(0, 100));
  }
  return markers;
}

export type SidebarRowScope = "project" | "pinned" | "recent" | "archive";

export interface SidebarChatRow {
  project: ProjectChats;
  key: string;
  title: string;
  chat?: ChatHead;
  rounds?: SidebarChatRow[];
  draft: boolean;
  selected: boolean;
  scope: SidebarRowScope;
}

/** Show one status per row. An unsent steer is still a draft, but it does not
 * replace the live task or a decision the user needs to make. */
export function sidebarStatus(row: Pick<SidebarChatRow, "chat" | "rounds" | "draft">) {
  const heads = row.rounds?.map((round) => round.chat) ?? [row.chat];
  const approval = heads.some((head) => head?.awaitingApproval);
  if (approval) return { label: t("待授权"), state: "approval" };
  if (heads.some((head) => head?.locked)) return { label: t("核对停止状态"), state: "blocked" };
  if (heads.some((head) => head?.awaitingAcceptance))
    return { label: t("待验收"), state: "review" };
  if (heads.some((head) => !head?.pendingFork && (head?.cruising || head?.status === "running")))
    return { label: t("运行中"), state: "running" };
  if (heads.some((head) => head?.status === "blocked"))
    return { label: t("待处理"), state: "blocked" };
  if (heads.some((head) => head?.status === "failed")) return { label: t("失败"), state: "failed" };
  if (row.draft || row.chat?.pendingFork) return { label: t("草稿"), state: "draft" };
  if (row.rounds?.length)
    return {
      label: row.rounds.length === 1 ? t("1 轮") : t("{0} 轮", row.rounds.length),
      state: "rounds",
    };
  return undefined;
}

export interface SidebarProjectGroup {
  project: ProjectChats;
  name: string;
  current: boolean;
  heads: SidebarChatRow[];
  scratch: SidebarChatRow[];
}

export interface SidebarView {
  projects: SidebarProjectGroup[];
  pinned: SidebarChatRow[];
  recents: SidebarChatRow[];
  archives: SidebarChatRow[];
}

export const SIDEBAR_RECENT_LIMIT = 15;

/** Group chats by their project root, never by a display name, and keep the
 * selected state bound to the current project so same-named projects, chats
 * or draft ids cannot mark another row as selected. */
export function buildSidebarView(
  snapshot: DesktopSnapshot,
  selected: string,
  markers: ReadonlyMap<string, string>,
  query: string,
): SidebarView {
  const needle = query.trim().toLowerCase();
  const matches = (text: string) => text.toLowerCase().includes(needle);
  const projects = [...snapshot.projects].sort((a, b) => Number(b.current) - Number(a.current));
  const names = projectNames(projects);
  const groups: SidebarProjectGroup[] = [];
  const pinned: SidebarChatRow[] = [];
  const recents: SidebarChatRow[] = [];
  const archives: SidebarChatRow[] = [];

  const makeRow = (
    project: ProjectChats,
    key: string,
    title: string,
    scope: SidebarRowScope,
    chat?: ChatHead,
  ): SidebarChatRow => ({
    project,
    key,
    title,
    ...(chat && { chat }),
    draft: markers.has(key),
    selected: project.current && selected === key,
    scope,
  });

  for (const project of projects) {
    const name = names.get(project.cwd)!;
    const projectMatches = !needle || matches(name);
    const matching = project.runs.filter((run) => projectMatches || matches(run.conversationTitle));
    for (const run of matching) {
      if (run.archived)
        archives.push(makeRow(project, run.conversationId, run.conversationTitle, "archive", run));
    }
    const rows = matching
      .filter((run) => !run.archived)
      .map((run) => makeRow(project, run.conversationId, run.conversationTitle, "project", run));
    // A long cruise should occupy one place in a project and in Recents.
    // Keep the original rows accessible to search and individual chat actions.
    const heads: SidebarChatRow[] = [];
    const cruises = new Map<string, SidebarChatRow>();
    for (const row of rows) {
      const id = row.chat?.cruiseId;
      if (needle || !id || row.chat?.pinned) {
        heads.push(row);
        continue;
      }
      const group = cruises.get(id);
      if (group) {
        group.rounds!.push(row);
        group.selected ||= row.selected;
        group.draft ||= row.draft;
      } else {
        const entry = { ...row, rounds: [row] };
        cruises.set(id, entry);
        heads.push(entry);
      }
    }
    const scratch = project.current
      ? [...markers]
          .filter(([id, text]) => isNewChatDraftKey(id) && (projectMatches || matches(text)))
          .map(([id, text]) => makeRow(project, id, text, "project"))
      : [];
    for (const row of heads) {
      if (row.chat?.pinned) pinned.push({ ...row, scope: "pinned" });
      else recents.push({ ...row, scope: "recent" });
    }
    if (!projectMatches && !heads.length && !scratch.length) continue;
    groups.push({ project, name, current: project.current, heads, scratch });
  }

  pinned.sort((a, b) => (b.chat?.order ?? 0) - (a.chat?.order ?? 0));
  recents.sort((a, b) => (b.chat?.order ?? 0) - (a.chat?.order ?? 0));
  return {
    projects: groups,
    pinned,
    recents: recents.slice(0, SIDEBAR_RECENT_LIMIT),
    archives,
  };
}
