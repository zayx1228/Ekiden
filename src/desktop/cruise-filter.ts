import { t } from "../i18n.js";
import { runStatuses, type Status } from "../run-status.js";
import { statusLabels } from "./ui-text.js";

/** Deduplicate a status selection and keep the project's canonical order. */
export function normalizeCruiseStatuses(requested: Iterable<Status>): Status[] {
  const wanted = new Set(requested);
  return runStatuses.filter((status) => wanted.has(status));
}

/** Pure state transitions for the read-only cruise dialog's multi-status filter
 * and fixed-size paging. Keeping them outside the DOM lets tests cover filter
 * switching, clearing, refresh and page moves without an Electron window. */
export interface CruiseListState {
  page: number;
  hasNext: boolean;
  statuses: Status[];
  /** Exact persisted newest-round workspace path; omitted means all workspaces. */
  cwd?: string;
}

export function openCruiseList(): CruiseListState {
  return { page: 0, hasNext: false, statuses: [] };
}

export function filterCruises(
  current: CruiseListState,
  requested: Iterable<Status>,
): CruiseListState {
  return {
    page: 0,
    hasNext: false,
    statuses: normalizeCruiseStatuses(requested),
    ...(current.cwd !== undefined && { cwd: current.cwd }),
  };
}

/** A blank workspace input clears the workspace filter; any other value is
 * kept verbatim for an exact persisted-path match. */
export function filterCruiseWorkspace(
  current: CruiseListState,
  cwd: string | undefined,
): CruiseListState {
  const normalized = cwd === undefined || cwd.trim() === "" ? undefined : cwd;
  return {
    page: 0,
    hasNext: false,
    statuses: [...current.statuses],
    ...(normalized !== undefined && { cwd: normalized }),
  };
}

export function clearCruiseWorkspaceFilter(current: CruiseListState): CruiseListState {
  return filterCruiseWorkspace(current, undefined);
}

export function clearCruiseFilter(_current: CruiseListState): CruiseListState {
  return openCruiseList();
}

export function showCruisePage(
  current: CruiseListState,
  page: number,
  hasNext: boolean,
): CruiseListState {
  return {
    page,
    hasNext,
    statuses: [...current.statuses],
    ...(current.cwd !== undefined && { cwd: current.cwd }),
  };
}

export function cruisePageTarget(
  current: Pick<CruiseListState, "page" | "hasNext">,
  direction: "previous" | "next",
): number | undefined {
  if (direction === "previous") return current.page > 0 ? current.page - 1 : undefined;
  return current.hasNext ? current.page + 1 : undefined;
}

export function cruiseRequest(state: CruiseListState): {
  page: number;
  status?: Status[] | undefined;
  cwd?: string | undefined;
} {
  return {
    page: state.page,
    ...(state.statuses.length > 0 && { status: [...state.statuses] }),
    ...(state.cwd !== undefined && { cwd: state.cwd }),
  };
}

/** Clear empty-state text for the list, including the exact workspace filter
 * and its intersection with the multi-status filter. */
export function cruiseListEmptyText(state: CruiseListState): string {
  const selected = state.statuses.map((status) => statusLabels[status]).join(t("、"));
  const workspace = state.cwd;
  if (state.page > 0) {
    if (workspace === undefined)
      return selected === ""
        ? t("此页没有巡航，请返回上一页。")
        : t("此页没有状态为「") + selected + t("」的巡航，请返回上一页。");
    return selected === ""
      ? t("此页没有最新轮工作区路径为「") + workspace + t("」的巡航，请返回上一页。")
      : t("此页没有状态为「") +
          selected +
          t("」且最新轮工作区路径为「") +
          workspace +
          t("」的巡航，请返回上一页。");
  }
  if (workspace !== undefined) {
    return selected === ""
      ? t("没有最新轮工作区路径为「") + workspace + t("」的巡航。")
      : t("没有状态为「") + selected + t("」且最新轮工作区路径为「") + workspace + t("」的巡航。");
  }
  if (selected !== "") return t("没有状态为「") + selected + t("」的巡航。");
  return t("暂无巡航。");
}
