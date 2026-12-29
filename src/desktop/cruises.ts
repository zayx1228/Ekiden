/// <reference lib="dom" />

import { t } from "../i18n.js";
import { confirmAction } from "./sheet.js";
import { runStatuses, type Status } from "../run-status.js";
import type { DesktopApi, ProjectChats } from "./contracts.js";
import { CruiseDeadlineClock, cruiseWaitActive } from "./cruise-deadline.js";
import type { CruiseSeed } from "./relay-compose.js";
import { mountCruiseForm } from "./cruise-create.js";
import { CruiseDialogController, type CruiseDialogSnapshot } from "./cruise-dialog.js";
import { cruiseListEmptyText } from "./cruise-filter.js";
import { canOpenCruiseHistory, cruiseHistoryEmptyText } from "./cruise-history.js";
import { cruiseRow, deadlineLabel, historyEntries, roundLabel } from "./cruise-records.js";
import { mountFeatureMap } from "./cruise-features.js";
import { mountCruiseInbox } from "./cruise-inbox-view.js";
import { mountCruiseLive } from "./cruise-live-view.js";
import { mountCruiseRecovery } from "./cruise-recovery-view.js";
import { mountDelivery } from "./delivery-view.js";
import { mountCruiseBrief } from "./cruise-brief-view.js";
import { mountCruiseScene } from "./cruise-scene.js";
import { element, node } from "./elements.js";
import type { QuotaReading } from "./quota-remaining.js";
import { errorMessage, folderName, statusLabels as states } from "./ui-text.js";

function optionalElement<T extends HTMLElement = HTMLElement>(id: string): T | null {
  return (document.getElementById(id) as T | null) ?? null;
}

export interface CruiseMountOptions {
  onOpen?: () => void;
  openProject?: () => void;
  draft?: () => CruiseSeed;
  onRead?: (runId: string) => void;
  onClose?: () => void;
  /** Live current-project context; historical cruise records are never used. */
  workspace?: () =>
    | { cwd?: string | undefined; root?: string | undefined; branch?: string | undefined }
    | null
    | undefined;
  projects?: () => readonly Pick<ProjectChats, "cwd" | "current">[];
  now?: () => number;
}

export interface CruiseDialogHandle {
  (cruiseId?: string): void;
  create(seed: CruiseSeed): void;
  /** Called when the open project or its branch changes so previews never leak. */
  workspaceChanged(): void;
  languageChanged(): void;
  updateQuota(reading: QuotaReading | undefined): void;
  updateApproval(cruiseId: string | undefined, activeId?: string): void;
}

function showReadError(target: HTMLElement, error: string | undefined, retained: boolean) {
  target.hidden = error === undefined;
  target.title = error ?? "";
  target.textContent = target.hidden
    ? ""
    : retained
      ? t("暂时无法更新。下方是上次读取的记录，请稍后刷新。")
      : t("暂时读不到巡航记录，请稍后重试。");
}

export function mountCruises(
  api: DesktopApi,
  options: CruiseMountOptions = {},
): CruiseDialogHandle {
  const now = options.now ?? (() => Date.now());
  const dialog = element<HTMLDialogElement>("cruise-dialog");
  const heading = optionalElement("cruise-heading");
  const listView = element("cruise-list-view");
  const rows = element("cruise-rows");
  const empty = element("cruise-empty");
  const status = element("cruise-status");
  const pageLabel = element("cruise-page");
  const previous = element<HTMLButtonElement>("cruise-prev");
  const next = element<HTMLButtonElement>("cruise-next");
  const refresh = element<HTMLButtonElement>("cruise-refresh");
  const autoRefresh = element<HTMLInputElement>("cruise-auto-refresh");
  const autoRefreshLabel = optionalElement("cruise-auto-refresh-label");
  const close = element<HTMLButtonElement>("cruise-close");
  const filter = element("cruise-filter");
  const clearFilter = element<HTMLButtonElement>("cruise-filter-clear");
  const workspaceFilter = element<HTMLInputElement>("cruise-workspace-filter");
  const projectFilter = optionalElement<HTMLSelectElement>("cruise-project-filter");
  const clearWorkspaceFilter = element<HTMLButtonElement>("cruise-workspace-clear");
  const createEntry = optionalElement<HTMLButtonElement>("cruise-create");
  const openProject = optionalElement<HTMLButtonElement>("cruise-open-project");
  const createView = optionalElement("cruise-create-view");
  const createBack = optionalElement<HTMLButtonElement>("cruise-create-back");
  const historyView = element("cruise-history-view");
  const historyId = element("cruise-history-id");
  const historyFilter = element("cruise-history-filter");
  const historyOnlyWithCommit = element<HTMLInputElement>("cruise-history-with-commit");
  const historyClearFilter = element<HTMLButtonElement>("cruise-history-filter-clear");
  const historyRows = element("cruise-history-rows");
  const historyEmpty = element("cruise-history-empty");
  const historyStatus = element("cruise-history-status");
  const historyPageLabel = element("cruise-history-page");
  const historyPrevious = element<HTMLButtonElement>("cruise-history-prev");
  const historyNext = element<HTMLButtonElement>("cruise-history-next");
  const historyRefresh = element<HTMLButtonElement>("cruise-history-refresh");
  const historyBack = element<HTMLButtonElement>("cruise-history-back");
  const historyRetry = element<HTMLButtonElement>("cruise-history-retry");
  const sheet = optionalElement("cruise-sheet");
  const stop = optionalElement<HTMLButtonElement>("cruise-stop");
  const stopError = optionalElement("cruise-stop-error");
  const technical = optionalElement<HTMLDetailsElement>("cruise-technical");
  const listFilters = bindFilters("cruise");
  const historyFilters = bindFilters("cruise-history");
  const controller = new CruiseDialogController(api, render);
  const recovery = optionalElement("cruise-resume-card");
  const showRecovery = recovery && mountCruiseRecovery(recovery, api, controller);
  const deadlineClock = new CruiseDeadlineClock(now);
  let quota: QuotaReading | undefined;
  const scene = optionalElement("cruise-scene") && mountCruiseScene(() => quota);
  let dialogVisible = false;
  let createOpen = false;
  let fromProject = false;
  let teamEditor: "new" | "edit" | undefined;
  let followOnReturn = false;
  let listScroll = 0;
  const form = createView && mountCruiseForm(api, now, followNewCruise);
  function planAgain(task: string, repeatRun?: string, question?: string) {
    controller.backToList();
    openCreateView({ task, ...(repeatRun && { repeatRun }), ...(question && { question }) });
  }
  const featureHost = optionalElement<HTMLDetailsElement>("cruise-features");
  const features = featureHost && mountFeatureMap(featureHost);
  const inbox =
    optionalElement("cruise-inbox") &&
    mountCruiseInbox(api, () => controller.refreshHistory(), planAgain);
  const liveHost = optionalElement("cruise-live");
  const live =
    liveHost && mountCruiseLive(liveHost, api, () => controller.refreshHistory(true), now);
  const jump = optionalElement<HTMLButtonElement>("cruise-command-jump");
  const jumpLabel = optionalElement("cruise-jump-label");
  let approvalCruise: string | undefined;
  let activeCruise: string | undefined;
  function showJump() {
    if (!jump) return;
    const here = controller.snapshot().state.history?.cruiseId;
    jump.hidden = createOpen || (!approvalCruise && (!activeCruise || activeCruise === here));
    jump.dataset.active = String(!approvalCruise);
    if (jumpLabel) jumpLabel.textContent = approvalCruise ? t("待授权") : t("当前巡航");
  }
  function showCruise(target?: string) {
    if (!target || createOpen) return;
    const current = controller.snapshot().state.history?.current;
    const command = liveHost?.querySelector("pre");
    if (current?.cruiseId === target) {
      if (command) {
        command.scrollIntoView({ block: "center" });
        command.focus({ preventScroll: true });
      } else {
        if (sheet) sheet.scrollTop = 0;
        controller.refreshHistory(true);
      }
    } else openHistory(target, true);
  }
  if (jump) jump.onclick = () => showCruise(approvalCruise ?? activeCruise);
  const deliveryHost = optionalElement("cruise-delivery");
  const brief =
    optionalElement("cruise-brief") &&
    mountCruiseBrief(
      api,
      () => options.workspace?.()?.root,
      planAgain,
      (report) => {
        if (report.currentProject) options.onRead?.(report.runId);
      },
    );
  const delivery = deliveryHost && mountDelivery(deliveryHost, api, brief?.playRound);
  let stopping: string | undefined;
  const toggles = filterOptions(filter, () => applyFilter());
  const historyToggles = filterOptions(historyFilter, () => applyHistoryFilter());

  function bindFilters(prefix: string) {
    const panel = optionalElement(prefix + "-filters");
    const toggle = optionalElement<HTMLButtonElement>(prefix + "-filter-toggle");
    const label = optionalElement(prefix + "-filter-text");
    const pager = optionalElement(prefix + "-pager");
    function expand(open: boolean) {
      if (panel) panel.hidden = !open;
      if (toggle) toggle.ariaExpanded = String(open);
    }
    if (toggle && panel) toggle.onclick = () => expand(!!panel.hidden);
    return {
      reset: () => expand(false),
      update(count: number, paged: boolean) {
        if (label) label.textContent = count ? t("筛选 · ") + count : t("筛选");
        if (pager) pager.hidden = !paged;
      },
    };
  }

  function filterOptions(container: HTMLElement, onChange: () => void) {
    const options = new Map<Status, HTMLInputElement>();
    for (const status of runStatuses) {
      const label = node("label");
      label.className = "cruise-filter-option";
      const toggle = node("input");
      toggle.type = "checkbox";
      toggle.value = status;
      toggle.onchange = () => onChange();
      label.append(toggle, node("span", states[status]));
      container.append(label);
      options.set(status, toggle);
    }
    return options;
  }

  function selectedStatuses(options: Map<Status, HTMLInputElement>) {
    return runStatuses.filter((status) => options.get(status)?.checked);
  }

  function syncHistoryToggles(statuses: readonly Status[]) {
    const selected = new Set(statuses);
    for (const [status, toggle] of historyToggles) toggle.checked = selected.has(status);
  }

  function openCreateView(seed: CruiseSeed = options.draft?.() ?? { task: "" }, direct = false) {
    fromProject = direct;
    listScroll = sheet?.scrollTop ?? 0;
    createOpen = true;
    teamEditor = seed.editTeam ? (seed.teamId ? "edit" : "new") : undefined;
    createView?.classList?.toggle("team-editing", !!teamEditor);
    followOnReturn = controller.snapshot().autoRefresh;
    if (followOnReturn) controller.setAutoRefresh(false);
    else render(controller.snapshot());
    if (sheet) sheet.scrollTop = 0;
    form?.open(options.workspace?.(), seed);
  }

  function backToListFromCreate() {
    if (!createOpen) return;
    if (fromProject) return dialog.close();
    hideCreateView();
    if (followOnReturn) controller.setAutoRefresh(true);
    else render(controller.snapshot());
    if (sheet) sheet.scrollTop = listScroll;
    createEntry?.focus?.({ preventScroll: true });
  }

  function hideCreateView() {
    createOpen = false;
    teamEditor = undefined;
    form?.reset();
    if (createView) createView.hidden = true;
  }

  function followNewCruise(id: string) {
    hideCreateView();
    listScroll = 0;
    workspaceFilter.value = "";
    for (const toggle of toggles.values()) toggle.checked = false;
    listFilters.reset();
    historyFilters.reset();
    if (technical) technical.open = false;
    if (stopError) stopError.hidden = true;
    controller.open(followOnReturn, id);
    if (sheet) sheet.scrollTop = 0;
    historyBack.focus?.({ preventScroll: true });
  }

  function workspaceChanged() {
    live?.clear();
    inbox?.clear();
    features?.();
    delivery?.clear();
    brief?.clear();
    if (createOpen) form?.open(options.workspace?.(), undefined, true);
  }

  function updateList(snapshot: CruiseDialogSnapshot) {
    const list = snapshot.state.list;
    previous.disabled = snapshot.loading || list.page === 0;
    next.disabled = snapshot.loading || !list.hasNext;
    listFilters.update(list.statuses.length + Number(!!list.cwd), list.page > 0 || list.hasNext);
    refresh.disabled = snapshot.loading;
    clearWorkspaceFilter.disabled = snapshot.loading || list.cwd === undefined;
    clearFilter.disabled =
      snapshot.loading || (list.statuses.length === 0 && list.cwd === undefined);
    const enabled = canOpenCruiseHistory(snapshot.state, snapshot.loading);
    for (const button of rows.querySelectorAll<HTMLButtonElement>("button"))
      button.disabled = !enabled;
    pageLabel.textContent = snapshot.loading ? t("正在读取…") : t("第 {0} 页", list.page + 1);
  }

  function updateHistory(history: NonNullable<CruiseDialogSnapshot["state"]["history"]>) {
    historyId.textContent = history.cruiseId;
    historyFilters.update(
      history.statuses.length + Number(history.onlyWithCommit),
      history.page > 0 || history.hasNext,
    );
    historyPrevious.disabled = history.loading || history.page === 0;
    historyNext.disabled = history.loading || !history.hasNext;
    historyRefresh.disabled = history.loading;
    historyRetry.hidden = history.error === undefined || history.loading;
    historyRetry.disabled = history.loading;
    historyClearFilter.disabled =
      history.loading || (history.statuses.length === 0 && !history.onlyWithCommit);
    refresh.disabled = history.loading;
    historyPageLabel.textContent = history.loading
      ? t("正在读取…")
      : t("第 {0} 页", history.page + 1);
  }

  function renderList(snapshot: CruiseDialogSnapshot) {
    live?.clear();
    inbox?.clear();
    features?.();
    delivery?.clear();
    brief?.update();
    const list = snapshot.state.list;
    const focused = (document.activeElement as HTMLElement | null)?.dataset?.cruise;
    const rendered = snapshot.cruises.map((cruise) => cruiseRow(cruise, openHistory));
    rows.replaceChildren(...rendered.map((item) => item.row));
    const now = Date.now();
    const running = snapshot.cruises.filter(
      (row) =>
        row.status === "running" || (!row.cancelRequested && cruiseWaitActive(row.stage, now)),
    );
    const cwd = options.workspace?.()?.cwd;
    const featured =
      running.find((row) => row.cwd && row.cwd === cwd) ?? running[0] ?? snapshot.cruises[0];
    const initial =
      !list.page && !list.cwd && !list.statuses.length && snapshot.error === undefined && !featured;
    const targets =
      scene?.show(snapshot.error === undefined ? featured : undefined, openHistory) ?? [];
    if (dialogVisible)
      deadlineClock.replace([...targets, ...rendered.map((item) => item.deadline)]);
    else deadlineClock.stop();
    if (document.activeElement !== workspaceFilter) workspaceFilter.value = list.cwd ?? "";
    if (openProject && createEntry) {
      createEntry.hidden = !!options.openProject && !cwd;
      openProject.hidden = !createEntry.hidden;
    }
    empty.hidden = snapshot.error !== undefined || snapshot.cruises.length > 0;
    if (!empty.hidden)
      empty.textContent = snapshot.loading
        ? t("正在读取巡航记录…")
        : initial
          ? t("还没有巡航记录")
          : cruiseListEmptyText(list);
    listView.dataset.empty = String(initial);
    showReadError(status, snapshot.error, snapshot.cruises.length > 0);
    updateList(snapshot);
    if (focused)
      rendered
        .find((item) => item.row.dataset.cruise === focused)
        ?.row.focus({ preventScroll: true });
  }

  function renderHistory(snapshot: CruiseDialogSnapshot) {
    const history = snapshot.state.history;
    if (!history) return;
    syncHistoryToggles(history.statuses);
    historyOnlyWithCommit.checked = history.onlyWithCommit;
    const expanded = new Set(
      Array.from(
        historyRows.querySelectorAll<HTMLDetailsElement>("details[open]"),
        (row) => row.dataset.run,
      ),
    );
    const focused = (document.activeElement as HTMLElement | null)?.parentElement?.dataset.run;
    const rendered = historyEntries(history.rounds);
    for (const row of rendered) row.open = expanded.has(row.dataset.run);
    historyRows.replaceChildren(...rendered);
    if (focused)
      rendered
        .find((row) => row.dataset.run === focused)
        ?.querySelector("summary")
        ?.focus({ preventScroll: true });
    const latest =
      history.current ?? snapshot.cruises.find((item) => item.cruiseId === history.cruiseId);
    if (stop) {
      const current = history.current;
      const task = latest?.stage?.task;
      const canStop = current?.canCancel && !current.cancelRequested && !history.error;
      element("cruise-mission").hidden = !task && !canStop;
      element("cruise-mode").textContent = latest?.stage?.madRun ? t("自动恢复") : t("自主巡航");
      const target = element("cruise-task");
      target.textContent = target.title = task ?? "";
      const relay = optionalElement("cruise-relay-now");
      if (relay) {
        const lineup = latest?.stage?.lineup;
        relay.hidden = !lineup?.length;
        relay.replaceChildren(
          ...(lineup ?? []).map(({ phase, agent, active, responded }) => {
            const step = document.createElement("span");
            step.textContent = [
              { plan: t("规划"), implement: t("执行"), review: t("审查") }[phase],
              agent,
            ].join(" ");
            if (active) step.setAttribute("aria-current", "step");
            else if (responded) step.dataset.replied = "true";
            return step;
          }),
        );
      }
      stop.hidden = !canStop;
      stop.disabled = history.loading || stopping === history.cruiseId;
    }
    const current = history.error === undefined ? history.current : undefined;
    showRecovery?.(current);
    inbox?.update(current, history.cruiseId);
    features?.(current);
    delivery?.update(latest, options.workspace?.()?.root);
    brief?.update(current, history.cruiseId);
    const targets = [...(scene?.show(current) ?? []), ...(live?.update(current) ?? [])];
    if (dialogVisible) deadlineClock.replace(targets);
    if (technical && latest) {
      element("cruise-history-run").textContent = latest.runId;
      element("cruise-history-path").textContent = latest.cwd ?? t("未记录");
      element("cruise-history-progress").textContent = roundLabel(latest);
      element("cruise-history-deadline").textContent = deadlineLabel(latest.deadline);
    }
    historyEmpty.hidden = history.error !== undefined || history.rounds.length > 0;
    if (!historyEmpty.hidden)
      historyEmpty.textContent = history.loading
        ? t("正在读取每轮进展…")
        : cruiseHistoryEmptyText(history);
    showReadError(historyStatus, history.error, history.rounds.length > 0);
    updateHistory(history);
  }

  function render(snapshot: CruiseDialogSnapshot) {
    autoRefresh.checked = snapshot.autoRefresh;
    const history = snapshot.state.history;
    historyRefresh.hidden = createOpen || !history;
    historyBack.hidden = historyRefresh.hidden;
    showJump();
    if (createOpen) {
      deadlineClock.stop();
      scene?.show(undefined);
      listView.hidden = true;
      historyView.hidden = true;
      if (createView) createView.hidden = false;
      if (createBack) createBack.textContent = fromProject ? t("返回项目") : t("返回列表");
      if (heading)
        heading.textContent = teamEditor
          ? teamEditor === "edit"
            ? t("编辑团队")
            : t("新建团队")
          : t("新建巡航");
      if (autoRefreshLabel) autoRefreshLabel.hidden = true;
      refresh.hidden = true;
      return;
    }
    if (heading)
      heading.textContent = history
        ? brief?.visible()
          ? t("巡航报告")
          : t("巡航历程")
        : t("自主巡航");
    if (autoRefreshLabel) autoRefreshLabel.hidden = false;
    refresh.hidden = !!history;
    if (createView) createView.hidden = true;
    listView.hidden = history !== undefined;
    historyView.hidden = history === undefined;
    if (history) {
      deadlineClock.stop();
      rows.replaceChildren();
      renderHistory(snapshot);
    } else renderList(snapshot);
  }

  function openHistory(cruiseId: string, direct = false) {
    if (!controller.snapshot().state.history) listScroll = sheet?.scrollTop ?? 0;
    historyFilters.reset();
    if (technical) technical.open = false;
    if (stopError) stopError.hidden = true;
    controller.openHistory(cruiseId, direct);
    if (sheet) sheet.scrollTop = 0;
    historyBack.focus?.({ preventScroll: true });
  }

  function applyFilter() {
    controller.applyListFilter(selectedStatuses(toggles));
  }

  function applyHistoryFilter() {
    controller.applyHistoryFilter(selectedStatuses(historyToggles));
  }

  function applyWorkspaceFilter() {
    controller.applyListWorkspaceFilter(workspaceFilter.value);
  }

  function loadProjectOptions() {
    if (!projectFilter) return;
    const projects = options.projects?.() ?? [];
    const names = projects.map(({ cwd }) => folderName(cwd));
    const choices = projects.map(({ cwd, current }, i) => {
      const name = names[i]!;
      const unique = names.indexOf(name) === names.lastIndexOf(name);
      const option = new Option((current ? t("当前项目 · ") : "") + (unique ? name : cwd), cwd);
      option.title = cwd;
      return option;
    });
    projectFilter.replaceChildren(
      new Option(t("所有项目"), ""),
      ...choices,
      new Option(t("输入其他路径…"), "manual"),
    );
  }

  if (projectFilter)
    projectFilter.onchange = () => {
      if (projectFilter.value === "manual") {
        workspaceFilter.focus();
        workspaceFilter.select();
        return;
      }
      workspaceFilter.value = projectFilter.value;
      applyWorkspaceFilter();
    };
  workspaceFilter.onchange = applyWorkspaceFilter;
  workspaceFilter.onkeydown = (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    applyWorkspaceFilter();
  };
  clearWorkspaceFilter.onclick = () => {
    if (projectFilter) projectFilter.value = "";
    workspaceFilter.value = "";
    controller.clearListWorkspaceFilter();
  };
  clearFilter.onclick = () => {
    if (projectFilter) projectFilter.value = "";
    for (const toggle of toggles.values()) toggle.checked = false;
    workspaceFilter.value = "";
    controller.clearListFilter();
  };
  historyClearFilter.onclick = () => {
    for (const toggle of historyToggles.values()) toggle.checked = false;
    historyOnlyWithCommit.checked = false;
    controller.clearHistoryFilter();
  };
  previous.onclick = () => controller.previousListPage();
  next.onclick = () => controller.nextListPage();
  refresh.onclick = () => controller.refresh();
  autoRefresh.onchange = () => controller.setAutoRefresh(autoRefresh.checked);
  historyOnlyWithCommit.onchange = () =>
    controller.setHistoryOnlyWithCommit(historyOnlyWithCommit.checked);
  historyRefresh.onclick = () => controller.refreshHistory();
  historyRetry.onclick = () => controller.refreshHistory();
  historyPrevious.onclick = () => controller.previousHistoryPage();
  historyNext.onclick = () => controller.nextHistoryPage();
  historyBack.onclick = () => {
    const id = controller.snapshot().state.history?.cruiseId;
    controller.backToList();
    if (sheet) sheet.scrollTop = listScroll;
    Array.from(rows.querySelectorAll("button"))
      .find((row) => row.dataset.cruise === id)
      ?.focus?.({ preventScroll: true });
  };
  if (createEntry) createEntry.onclick = () => openCreateView();
  if (openProject)
    openProject.onclick = () => {
      dialog.close();
      options.openProject?.();
    };
  if (createBack) createBack.onclick = backToListFromCreate;
  if (stop)
    stop.onclick = async () => {
      const current = controller.snapshot().state.history?.current;
      if (!current?.canCancel || current.cancelRequested || stop.disabled) return;
      if (
        !(await confirmAction(
          t("停止这趟巡航？"),
          t("已提交的改动和未完成的工作都会保留。"),
          t("停止巡航"),
          { danger: true },
        ))
      )
        return;
      const history = controller.snapshot().state.history;
      const latest = history?.current;
      if (
        !dialogVisible ||
        history?.error ||
        !latest?.canCancel ||
        latest.cancelRequested ||
        latest.cruiseId !== current.cruiseId ||
        latest.runId !== current.runId ||
        stopping
      )
        return;
      stopping = current.cruiseId;
      stop.disabled = true;
      if (stopError) stopError.hidden = true;
      try {
        await api.cancel(current.runId);
      } catch (error) {
        if (stopError && controller.snapshot().state.history?.cruiseId === current.cruiseId) {
          stopError.hidden = false;
          stopError.textContent = errorMessage(error);
        }
      } finally {
        stopping = undefined;
        if (controller.snapshot().state.history?.cruiseId === current.cruiseId)
          controller.refreshHistory();
      }
    };

  function hideDeadlineDisplay() {
    live?.clear();
    inbox?.clear();
    features?.();
    delivery?.clear();
    brief?.clear();
    deadlineClock.stop();
    scene?.show(undefined);
    rows.replaceChildren();
    historyRows.replaceChildren();
  }
  const teamBack = optionalElement<HTMLButtonElement>("team-editor-back");
  if (teamBack) teamBack.onclick = () => dialog.close();
  close.onclick = () => {
    dialogVisible = false;
    hideCreateView();
    controller.close();
    dialog.close();
    hideDeadlineDisplay();
  };
  dialog.onclose = () => {
    dialogVisible = false;
    hideCreateView();
    controller.close();
    hideDeadlineDisplay();
    options.onClose?.();
  };
  const open: CruiseDialogHandle = Object.assign(
    (cruiseId?: string) => {
      if (dialog.open) return showCruise(cruiseId);
      hideCreateView();
      for (const toggle of toggles.values()) toggle.checked = false;
      workspaceFilter.value = "";
      loadProjectOptions();
      for (const toggle of historyToggles.values()) toggle.checked = false;
      historyOnlyWithCommit.checked = false;
      listFilters.reset();
      dialogVisible = true;
      options.onOpen?.();
      dialog.showModal();
      controller.open(autoRefresh.defaultChecked, cruiseId);
      if (sheet) sheet.scrollTop = 0;
    },
    {
      create(seed: CruiseSeed) {
        if (dialog.open) return;
        open();
        openCreateView(seed, true);
      },
      workspaceChanged,
      languageChanged() {
        brief?.languageChanged();
        if (!dialogVisible) return;
        if (createOpen) form?.languageChanged();
        else inbox?.languageChanged();
        render(controller.snapshot());
      },
      updateApproval(cruiseId: string | undefined, activeId?: string) {
        approvalCruise = cruiseId;
        activeCruise = activeId;
        showJump();
      },
      updateQuota(reading: QuotaReading | undefined) {
        quota = reading;
        deadlineClock.refresh();
      },
    },
  );
  return open;
}
