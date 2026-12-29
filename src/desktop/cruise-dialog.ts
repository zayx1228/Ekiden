import type { Status } from "../run-status.js";
import type { DesktopApi, DesktopCruise } from "./contracts.js";
import { errorMessage } from "./ui-text.js";
import {
  clearCruiseFilter,
  clearCruiseWorkspaceFilter,
  cruisePageTarget,
  cruiseRequest,
  filterCruises,
  filterCruiseWorkspace,
  showCruisePage,
  type CruiseListState,
} from "./cruise-filter.js";
import {
  clearCruiseHistoryFilter,
  closeCruiseHistory,
  completeCruiseHistory,
  cruiseHistoryRequest,
  failCruiseHistory,
  filterCruiseHistory,
  openCruiseDialog,
  openCruiseHistory,
  openCruiseHistoryFromList,
  requestCruiseHistoryPage,
  setCruiseHistoryOnlyWithCommit,
  type CruiseDialogState,
} from "./cruise-history.js";

/** The cruise dialog refreshes the visible view at this cadence when enabled.
 * The timer is stopped for every view change and on close. */
export const CRUISE_AUTO_REFRESH_INTERVAL_MS = 10_000;

/** A single history view that is still running or waiting for a retry refreshes
 * faster so a reconnect wait is visible. Lists and finished histories stay at
 * the default cadence. */
export const CRUISE_ACTIVE_AUTO_REFRESH_INTERVAL_MS = 2_000;

export interface CruiseDialogSnapshot {
  state: CruiseDialogState;
  cruises: DesktopCruise[];
  loading: boolean;
  error: string | undefined;
  autoRefresh: boolean;
}

export type CruiseDialogListener = (snapshot: CruiseDialogSnapshot) => void;

type CruiseApi = Pick<DesktopApi, "cruises" | "cruiseHistory">;

/** Headless data controller for the cruise dialog. It reuses the existing
 * read-only desktop API and pure view-state transitions, and keeps manual and
 * automatic refreshes separate so a failed background refresh never clears
 * rows that are already displayed. */
export class CruiseDialogController {
  private state = openCruiseDialog();
  private cruises: DesktopCruise[] = [];
  private loading = false;
  private error: string | undefined;
  private generation = 0;
  private opened = false;
  private autoRefresh = false;
  private timer: { handle?: ReturnType<typeof setTimeout> | undefined } | undefined;
  private timerInterval = 0;
  private pendingList = 0;
  private pendingHistory = 0;

  constructor(
    private readonly api: CruiseApi,
    private readonly listener?: CruiseDialogListener,
  ) {}

  snapshot(): CruiseDialogSnapshot {
    return {
      state: this.state,
      cruises: this.cruises,
      loading: this.loading,
      error: this.error,
      autoRefresh: this.autoRefresh,
    };
  }

  open(autoRefresh = false, cruiseId?: string) {
    if (this.opened && !cruiseId) return;
    this.opened = true;
    this.stopTimer();
    this.generation++;
    this.loading = false;
    this.cruises = [];
    this.error = undefined;
    this.autoRefresh = autoRefresh;
    this.state = openCruiseDialog(this.state);
    if (cruiseId) return this.openHistory(cruiseId);
    if (autoRefresh) this.restartTimer();
    void this.load(0);
  }

  close() {
    if (!this.opened) return;
    this.opened = false;
    this.stopTimer();
    this.generation++;
    this.loading = false;
    this.autoRefresh = false;
    this.state = closeCruiseHistory(this.state);
    this.notify();
  }

  setAutoRefresh(enabled: boolean) {
    if (enabled === this.autoRefresh) return;
    this.autoRefresh = enabled;
    if (enabled && this.opened) this.restartTimer();
    else {
      this.stopTimer();
    }
    this.notify();
  }

  applyListFilter(requested: Iterable<Status>) {
    this.changeFilter(filterCruises(this.state.list, requested));
  }

  applyListWorkspaceFilter(cwd: string | undefined) {
    const next = filterCruiseWorkspace(this.state.list, cwd);
    if (next.cwd === this.state.list.cwd && this.state.list.page === 0) return;
    this.changeFilter(next);
  }

  clearListWorkspaceFilter() {
    if (this.state.list.cwd === undefined && this.state.list.page === 0) return;
    this.changeFilter(clearCruiseWorkspaceFilter(this.state.list));
  }

  clearListFilter() {
    this.changeFilter(clearCruiseFilter(this.state.list));
  }

  previousListPage() {
    if (this.loading || this.state.history) return;
    const target = cruisePageTarget(this.state.list, "previous");
    if (target !== undefined) void this.load(target);
  }

  nextListPage() {
    if (this.loading || this.state.history) return;
    const target = cruisePageTarget(this.state.list, "next");
    if (target !== undefined) void this.load(target);
  }

  refresh() {
    if (this.state.history) {
      this.refreshHistory();
      return;
    }
    if (!this.loading) void this.load(this.state.list.page);
  }

  openHistory(cruiseId: string, direct = false) {
    const next = direct
      ? openCruiseHistory(this.state, cruiseId)
      : openCruiseHistoryFromList(this.state, cruiseId, this.loading);
    if (next === this.state) return;
    this.generation++;
    // A direct jump can interrupt a filter request. Don't restore its stale rows.
    if (this.loading) this.cruises = [];
    this.loading = false;
    this.restartTimer();
    void this.fetchHistory(next);
  }

  backToList() {
    if (!this.state.history) return;
    // Don't flash the previous agent or quota after following a handoff.
    this.syncCruise(this.state.history.current);
    this.state = closeCruiseHistory(this.state);
    this.restartTimer();
    // A newly launched cruise opens straight into history, before any list read.
    if (!this.cruises.length) void this.load(this.state.list.page);
    else this.notify();
  }

  private syncCruise(latest: DesktopCruise | undefined) {
    if (!latest) return;
    // The list never needs a pending command or private intervention text.
    const summary = { ...latest };
    delete summary.live;
    delete summary.features;
    this.cruises = this.cruises.map((item) => (item.cruiseId === latest.cruiseId ? summary : item));
  }

  applyHistoryFilter(requested: Iterable<Status>) {
    void this.fetchHistory(filterCruiseHistory(this.state, requested));
  }

  clearHistoryFilter() {
    void this.fetchHistory(clearCruiseHistoryFilter(this.state));
  }

  setHistoryOnlyWithCommit(enabled: boolean) {
    void this.fetchHistory(setCruiseHistoryOnlyWithCommit(this.state, enabled));
  }

  refreshHistory(retain = false) {
    const history = this.state.history;
    if (!history || history.loading) return;
    if (retain) {
      if (!this.pendingHistory) void this.fetchHistory(this.state, true);
      return;
    }
    this.loadHistory();
  }

  previousHistoryPage() {
    const history = this.state.history;
    if (!history || history.loading) return;
    const target = cruisePageTarget(history, "previous");
    if (target !== undefined) this.loadHistory(target);
  }

  nextHistoryPage() {
    const history = this.state.history;
    if (!history || history.loading) return;
    const target = cruisePageTarget(history, "next");
    if (target !== undefined) this.loadHistory(target);
  }

  private changeFilter(next: CruiseListState) {
    if (this.state.history) return;
    this.state = { ...this.state, list: next };
    void this.load(0);
  }

  /** A manual query supersedes older results. Background responses also belong
   * to the exact timer that launched them, even when auto-refresh is re-enabled. */
  private async load(target: number, background = false) {
    const generation = ++this.generation;
    const timer = this.timer;
    const current = () => generation === this.generation && (!background || timer === this.timer);
    this.pendingList++;
    if (!background) {
      this.loading = true;
      this.notify();
    }
    try {
      const data = await this.api.cruises(cruiseRequest({ ...this.state.list, page: target }));
      if (!current()) return;
      this.state = {
        ...this.state,
        list: showCruisePage(this.state.list, data.page, data.hasNext),
      };
      this.cruises = data.cruises;
      this.error = undefined;
    } catch (error) {
      if (!current()) return;
      if (!background) this.cruises = [];
      this.error = errorMessage(error);
    } finally {
      this.pendingList--;
      if (current()) {
        this.loading = false;
        this.notify();
      }
    }
  }

  private async fetchHistory(next: CruiseDialogState, background = false) {
    if (!next.history || (!background && next === this.state)) return;
    const { page, requestId } = next.history;
    const timer = this.timer;
    const current = () =>
      this.state.history?.requestId === requestId && (!background || timer === this.timer);
    this.pendingHistory++;
    if (!background) {
      this.state = next;
      this.syncTimerInterval();
      this.notify();
    }
    try {
      const data = await this.api.cruiseHistory(cruiseHistoryRequest(next.history));
      if (!current()) return;
      this.state = completeCruiseHistory(
        this.state,
        requestId,
        page,
        data.rounds,
        data.hasNext,
        data.current,
      );
      // Keep the hidden list row in step even while viewing older pages.
      this.syncCruise(this.state.history?.current);
    } catch (error) {
      if (!current()) return;
      this.state = failCruiseHistory(this.state, requestId, page, errorMessage(error), background);
    } finally {
      this.pendingHistory--;
      if (current()) {
        this.syncTimerInterval();
        this.notify();
      }
    }
  }

  private loadHistory(target?: number) {
    const history = this.state.history;
    if (history)
      void this.fetchHistory(requestCruiseHistoryPage(this.state, target ?? history.page));
  }

  private notify() {
    this.listener?.(this.snapshot());
  }

  private hasActiveHistory(): boolean {
    const current = this.state.history?.current;
    return current?.status === "running" || current?.stage?.waiting === true;
  }

  private refreshInterval(): number {
    return this.hasActiveHistory()
      ? CRUISE_ACTIVE_AUTO_REFRESH_INTERVAL_MS
      : CRUISE_AUTO_REFRESH_INTERVAL_MS;
  }

  private restartTimer() {
    this.stopTimer();
    if (!this.autoRefresh || !this.opened) return;
    const timer: { handle?: ReturnType<typeof setTimeout> | undefined } = {};
    this.timer = timer;
    this.scheduleTimer(timer);
  }

  private scheduleTimer(timer: { handle?: ReturnType<typeof setTimeout> | undefined }) {
    if (this.timer !== timer) return;
    const delay = this.refreshInterval();
    this.timerInterval = delay;
    timer.handle = setTimeout(() => {
      if (this.timer !== timer) return;
      const fired = timer.handle;
      const history = this.state.history;
      if (history) {
        if (!history.loading && !this.pendingHistory) void this.fetchHistory(this.state, true);
      } else if (!this.pendingList && !this.loading) {
        void this.load(this.state.list.page, true);
      }
      if (this.timer === timer && timer.handle === fired) this.scheduleTimer(timer);
    }, delay);
  }

  private syncTimerInterval() {
    const timer = this.timer;
    if (!timer || this.timerInterval === this.refreshInterval()) return;
    if (timer.handle !== undefined) clearTimeout(timer.handle);
    this.scheduleTimer(timer);
  }

  private stopTimer() {
    if (this.timer === undefined) return;
    if (this.timer.handle !== undefined) clearTimeout(this.timer.handle);
    this.timer = undefined;
    this.timerInterval = 0;
  }
}
