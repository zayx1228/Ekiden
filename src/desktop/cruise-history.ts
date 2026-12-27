import { t } from "../i18n.js";
import type { Status } from "../run-status.js";
import type { DesktopCruise, DesktopCruiseRound } from "./contracts.js";
import {
  cruiseRequest,
  normalizeCruiseStatuses,
  openCruiseList,
  type CruiseListState,
} from "./cruise-filter.js";
import { statusLabels } from "./ui-text.js";

/** One cruise's read-only round history in the desktop dialog. It reuses the
 * list's fixed page size, look-ahead paging and multi-status filtering, and
 * keeps the existing list state untouched so returning to the list preserves
 * its page and filters. */
export interface CruiseHistoryState {
  cruiseId: string;
  page: number;
  hasNext: boolean;
  statuses: Status[];
  onlyWithCommit: boolean;
  rounds: DesktopCruiseRound[];
  current?: DesktopCruise | undefined;
  loading: boolean;
  error: string | undefined;
  /** Sequence of the latest accepted request for this history view. */
  requestId: number;
}

export interface CruiseDialogState {
  list: CruiseListState;
  history?: CruiseHistoryState;
  requestId: number;
}

/** Opens the dialog on a fresh list view. Passing the previous state keeps the
 * request sequence monotonic so a pending old response can never match again. */
export function openCruiseDialog(previous?: CruiseDialogState): CruiseDialogState {
  return {
    list: openCruiseList(),
    requestId: (previous?.requestId ?? 0) + 1,
  };
}

export function openCruiseHistory(state: CruiseDialogState, cruiseId: string): CruiseDialogState {
  const requestId = state.requestId + 1;
  return {
    list: state.list,
    requestId,
    history: {
      cruiseId,
      page: 0,
      hasNext: false,
      statuses: [],
      onlyWithCommit: false,
      rounds: [],
      loading: true,
      error: undefined,
      requestId,
    },
  };
}

/** Enable or disable the persisted-commit filter. Like a status change, the
 * selection returns to the first page and starts a fresh request sequence so
 * a late response for the old filter can never overwrite this view. */
export function setCruiseHistoryOnlyWithCommit(
  state: CruiseDialogState,
  enabled: boolean,
): CruiseDialogState {
  const history = state.history;
  if (!history || history.onlyWithCommit === enabled) return state;
  return requestCruiseHistoryPage(state, 0, { onlyWithCommit: enabled });
}

/** Switch the history's status selection. Like the list filter, every change
 * returns to the first page and starts a fresh request sequence so a late
 * response for the previous selection can never overwrite this view. */
export function filterCruiseHistory(
  state: CruiseDialogState,
  requested: Iterable<Status>,
): CruiseDialogState {
  return requestCruiseHistoryPage(state, 0, { statuses: normalizeCruiseStatuses(requested) });
}

export function clearCruiseHistoryFilter(state: CruiseDialogState): CruiseDialogState {
  return requestCruiseHistoryPage(state, 0, { statuses: [], onlyWithCommit: false });
}

/** The list's old rows stay clickable until a reload finishes. Opening history
 * from them would cancel the pending list query and leave its new filter or
 * page without matching rows, so history entry is unavailable while loading. */
export function canOpenCruiseHistory(state: CruiseDialogState, listLoading: boolean): boolean {
  return !listLoading && state.history === undefined;
}

export function openCruiseHistoryFromList(
  state: CruiseDialogState,
  cruiseId: string,
  listLoading: boolean,
): CruiseDialogState {
  return canOpenCruiseHistory(state, listLoading) ? openCruiseHistory(state, cruiseId) : state;
}

export function requestCruiseHistoryPage(
  state: CruiseDialogState,
  page: number,
  filter?: Partial<Pick<CruiseHistoryState, "statuses" | "onlyWithCommit">>,
): CruiseDialogState {
  const history = state.history;
  if (!history) return state;
  const requestId = state.requestId + 1;
  return {
    list: state.list,
    requestId,
    history: {
      ...history,
      ...filter,
      page,
      current: undefined,
      hasNext: false,
      rounds: [],
      loading: true,
      error: undefined,
      requestId,
    },
  };
}

export function completeCruiseHistory(
  state: CruiseDialogState,
  requestId: number,
  page: number,
  rounds: DesktopCruiseRound[],
  hasNext: boolean,
  current?: DesktopCruise,
): CruiseDialogState {
  const history = state.history;
  if (!history || history.requestId !== requestId || history.page !== page) return state;
  return {
    ...state,
    history: {
      ...history,
      page,
      rounds: [...rounds],
      current,
      hasNext,
      loading: false,
      error: undefined,
    },
  };
}

/** A background error must not blank the last successful page. */
export function failCruiseHistory(
  state: CruiseDialogState,
  requestId: number,
  page: number,
  message: string,
  background = false,
): CruiseDialogState {
  const history = state.history;
  if (!history || history.requestId !== requestId || history.page !== page) return state;
  return {
    ...state,
    history: {
      ...history,
      ...(!background && { rounds: [], hasNext: false }),
      loading: false,
      error: message,
    },
  };
}

export function closeCruiseHistory(state: CruiseDialogState): CruiseDialogState {
  if (!state.history) return state;
  return { list: state.list, requestId: state.requestId + 1 };
}

export function cruiseHistoryRequest(history: CruiseHistoryState): {
  cruiseId: string;
  page: number;
  status?: Status[] | undefined;
  onlyWithCommit?: boolean | undefined;
} {
  const request = {
    cruiseId: history.cruiseId,
    ...cruiseRequest(history),
  };
  return history.onlyWithCommit ? { ...request, onlyWithCommit: true } : request;
}

export function cruiseHistoryEmptyText(history: CruiseHistoryState): string {
  const selected = history.statuses.map((status) => statusLabels[status]).join(t("、"));
  const requirements = [
    selected && t("状态为「") + selected + t("」"),
    history.onlyWithCommit && t("已记录提交"),
  ]
    .filter(Boolean)
    .join(t("且"));
  if (history.page > 0)
    return (
      t("此页没有") + (requirements ? requirements + t("的") : "") + t("历史记录，请返回上一页。")
    );
  if (requirements) return t("没有") + requirements + t("的轮次，可以调整筛选条件。");
  return t("这趟巡航暂时没有轮次记录。");
}

/** Missing optional fields are displayed as a plain dash, never guessed. */
export function historyValue(value: string | number | undefined): string {
  if (value === undefined) return "-";
  const text = String(value);
  return text.trim() === "" ? "-" : text;
}
