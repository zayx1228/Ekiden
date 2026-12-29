/// <reference lib="dom" />
import { locale, t } from "../i18n.js";
import type { CruiseBrief, CruiseResult, DesktopApi, DesktopCruise } from "./contracts.js";
import { actionButton, element, icon, node } from "./elements.js";
import {
  reportSummary,
  nextCruiseDraft,
  cruiseTitle,
  resultStatus,
  priorityConcerns,
  resultWarning,
  splitResults,
  unconfirmedStop,
} from "./cruise-records.js";
import { playResults } from "./story-view.js";
import { evidenceBody, resultFiles } from "./cruise-evidence-view.js";
import { mountReplay, endingLabel } from "./cruise-replay.js";
import { cruiseUsageLabels } from "../cruise-usage.js";
import { formatCruiseDuration } from "./cruise-deadline.js";
import { resultActions } from "./result-actions.js";
import { acceptanceButton } from "./task-outcome.js";
import { errorMessage } from "./ui-text.js";

function deferredRows(label: string, render: () => HTMLElement[], open = false) {
  const list = node("details");
  list.className = "brief-deferred";
  list.append(node("summary", label));
  if (open) {
    list.open = true;
    list.append(...render());
  } else {
    list.ontoggle = () => {
      if (!list.open) return;
      list.ontoggle = null;
      list.append(...render());
    };
  }
  return list;
}

function inspectionLabel(item: CruiseResult) {
  if (item.stop?.reason === "review-blocked" || (!item.stop && item.outcome === "review-blocked"))
    return t("查看审查");
  if (
    item.stop?.reason === "checks-failed" ||
    (!item.stop && item.outcome === "verification-failed")
  )
    return t("查看检查");
  return t("查看记录");
}

function resultRow(
  item: CruiseResult,
  api: DesktopApi,
  root: string | undefined,
  onPlan?: (task: string, repeatRun?: string) => void,
) {
  const row = node("details");
  row.className = "brief-row";
  row.dataset.run = item.runId;
  const summary = node("summary");
  const label = node("span");
  label.className = "brief-label";
  const round = item.round === undefined ? t("巡航记录") : t("第 {0} 轮", item.round);
  const title = node("span", cruiseTitle(item.objective) || round);
  title.className = "brief-title";
  if (item.objective) title.title = item.objective;
  const attention = item.outcome !== "committed" && item.outcome !== "no-change";
  const warning = resultWarning(item);
  const status = resultStatus(item);
  const notes = [
    attention && status,
    warning,
    item.isolated && t("保留现场"),
    item.uncommitted && t("曾有未提交改动"),
    item.repeats && t("共 {0} 轮", item.repeats),
  ].filter(Boolean);
  const simple = !notes.length && item.outcome === "committed" && !!item.objective;
  label.append(title);
  if (!simple && item.objective) notes.unshift(round);
  if (notes.length) {
    const subline = node("span", notes.join(" · "));
    subline.className = "brief-context";
    label.append(subline);
  }
  const aside = node("span", simple ? round : status);
  if (attention) aside.textContent = root ? inspectionLabel(item) : "";
  aside.className = "brief-aside";
  if (attention || warning) row.dataset.attention = "true";
  summary.append(
    icon(attention || warning ? "CircleAlert" : item.commit ? "GitBranch" : "Check"),
    label,
    aside,
    icon("ChevronRight"),
  );
  const content = node("div");
  content.className = "brief-body";
  row.append(summary, content);
  let loaded = false;
  async function load() {
    if (!row.open || loaded || !row.isConnected) return;
    if (!root) {
      content.textContent = t("打开对应项目后可查看详细记录。");
      return;
    }
    loaded = true;
    content.textContent = t("正在读取…");
    try {
      const record = await api.cruiseEvidence(item.runId);
      if (!row.isConnected) return;
      const files =
        item.commit && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(item.commit)
          ? node("div")
          : undefined;
      content.replaceChildren(evidenceBody(item, record, files));
      const objective = record.objective || item.objective;
      if (files && item.commit) {
        void resultFiles(files, item, root, api);
        const patch = node("pre");
        patch.hidden = true;
        const toggle = actionButton(t("查看提交差异"), async () => {
          if (!patch.hidden) {
            patch.hidden = true;
            toggle.textContent = t("查看提交差异");
            return;
          }
          toggle.disabled = true;
          try {
            patch.textContent = await api.commit(item.commit!, root);
          } catch (e) {
            patch.textContent = errorMessage(e);
          } finally {
            toggle.disabled = false;
          }
          patch.hidden = false;
          toggle.textContent = t("收起差异");
        });
        const actions = node("div");
        actions.className = "inline-actions";
        const receipt = record.receipt;
        const original = aside.textContent;
        const sync = () => {
          aside.textContent = receipt?.feedback === "accepted" ? t("已验收") : original;
        };
        sync();
        const acceptance = receipt && acceptanceButton(api, item.runId, receipt, false, sync);
        actions.append(
          toggle,
          resultActions(
            api,
            {
              id: item.runId,
              title: item.objective ?? "",
              commit: item.commit,
              root,
            },
            false,
            acceptance?.set,
          ),
        );
        if (acceptance) {
          if (onPlan && item.editable && objective)
            actions.append(
              actionButton(t("需要调整"), () =>
                onPlan([objective, ...record.criteria].join("\n"), item.runId),
              ),
            );
          actions.append(acceptance.host);
        }
        content.append(actions, patch);
      } else if (onPlan && item.editable && objective && item.outcome !== "no-change") {
        content.append(
          actionButton(t("带入下次巡航"), () =>
            onPlan([objective, ...record.criteria].join("\n"), item.runId),
          ),
        );
      }
      const earlier = item.earlier;
      if (earlier?.length) {
        content.append(
          deferredRows(t("查看之前 {0} 轮的记录", earlier.length), () =>
            earlier
              .slice()
              .reverse()
              .map((entry) => resultRow(entry, api, root, onPlan)),
          ),
        );
      }
    } catch (error) {
      if (!row.isConnected) return;
      loaded = false;
      content.replaceChildren(node("p", errorMessage(error)), actionButton(t("重试"), load));
    }
  }
  row.ontoggle = load;
  return row;
}

function mayPlan(report: CruiseBrief) {
  return !report.active && !report.concerns.some(unconfirmedStop);
}

export function cruiseCountLabels(report: CruiseBrief): string[] {
  const frequency = (kind: CruiseBrief["events"][number]["kind"]) =>
    report.events.filter((item) => item.kind === kind).length;
  const limits = frequency("quota") + frequency("rate_limit");
  const disconnects = frequency("transport");
  const sessions = frequency("session_missing");
  const labels = [
    t("共 {0} 轮", report.rounds),
    t("本地提交 {0} 次", report.commits),
    limits && t("额度受限 {0} 次", limits),
    disconnects && t("断线 {0} 次", disconnects),
    sessions && t("会话失效 {0} 次", sessions),
    report.resumes && t("从检查点恢复 {0} 次", report.resumes),
    report.relays && t("接手方已回复 {0} 次", report.relays),
    report.recoveries && t("恢复响应 {0} 次", report.recoveries),
  ];
  return labels.filter((value): value is string => typeof value === "string" && value.length > 0);
}

function paintReport(
  report: CruiseBrief,
  api: DesktopApi,
  root: string | undefined,
  onPlan: (task: string, repeatRun?: string, question?: string) => void,
  canAnswer: boolean,
) {
  const { startedAt, stoppedAt } = report;
  const replyHere = canAnswer && !!report.needsInput;
  const time = new Intl.DateTimeFormat(locale, {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    month: "short",
    day: "numeric",
  });
  const elapsed =
    startedAt && stoppedAt && stoppedAt >= startedAt ? stoppedAt - startedAt : undefined;
  const [rounds, commits, ...activity] = cruiseCountLabels(report);
  const duration =
    elapsed !== undefined && (elapsed < 1000 ? t("不足 1 秒") : formatCruiseDuration(elapsed));
  const counts = element("brief-counts");
  counts.replaceChildren();
  for (const value of [rounds, commits, duration]) if (value) counts.append(node("span", value));
  const facts = element("brief-facts");
  facts.replaceChildren();
  const range =
    startedAt && stoppedAt && elapsed !== undefined && time.formatRange(startedAt, stoppedAt);
  const timing = [range, !report.needsInput && endingLabel(report.ending)]
    .filter(Boolean)
    .join(" · ");
  for (const [label, value, expandable] of [
    [t("运行时间"), timing],
    [t("接力与恢复"), activity.join(" · ")],
    [t("用量"), !report.active && report.usage && cruiseUsageLabels(report.usage).join(" · ")],
    [t("原始目标"), report.task, true],
  ] as const) {
    if (!value) continue;
    const field = node("div");
    field.className = "brief-field";
    field.append(node("span", label));
    const text = node("p", value);
    if (expandable && value.length > 160) {
      const full = node("details");
      full.append(node("summary", cruiseTitle(value)), text);
      field.append(full);
    } else field.append(text);
    facts.append(field);
  }
  const summary = reportSummary(report);
  const plan = mayPlan(report)
    ? (focus: string, runId?: string) => onPlan(nextCruiseDraft(report, focus), runId)
    : undefined;
  element("cruise-brief").dataset.reply = String(replyHere);
  element("brief-heading").textContent = summary.heading;
  element("brief-heading").hidden = replyHere;
  element("brief-partial").hidden = !report.partial;
  const { visible, more } = splitResults(report.results);
  const render = (item: CruiseResult) => resultRow(item, api, root, plan);
  for (const [slot, items, label] of [
    ["brief-concerns", priorityConcerns(report.concerns), t("待处理")],
    ["brief-results", visible, t("巡航成果")],
  ] as const) {
    const host = element(slot);
    host.hidden = !items.length;
    const heading = node("div");
    heading.className = "brief-section";
    heading.hidden = slot === "brief-concerns" && !report.needsInput;
    heading.append(node("h3", label));
    if (slot === "brief-results" && root && report.results.some((item) => item.commit)) {
      const show = actionButton(
        t("播放成果演示"),
        () => {
          const playing = element<HTMLButtonElement>("journey-play");
          if (playing?.ariaPressed === "true") playing.click();
          playResults(report, api, root, plan);
        },
        "brief-play",
        "CirclePlay",
      );
      heading.append(show);
    }
    const expanded = !!host.querySelector(":scope > .brief-deferred[open]");
    host.replaceChildren(heading, ...items.map(render));
    if (slot === "brief-results" && more.length)
      host.append(
        deferredRows(t("其余 {0} 项成果", more.length), () => more.map(render), expanded),
      );
  }
  const actions = element("brief-actions");
  actions.replaceChildren();
  const next = element("brief-next");
  next.dataset.decision = String(!!report.needsInput && !replyHere);
  next.textContent = replyHere ? "" : summary.next;
  // Don't narrate controls already visible in the list. Keep questions, risks and empty states.
  next.hidden =
    replyHere ||
    !!(
      plan &&
      root &&
      report.currentProject &&
      !report.needsInput &&
      !report.missingHistory &&
      !report.pendingTasks &&
      !report.noTaskReason &&
      (report.concerns.length || report.results.length)
    );
  if (root && plan) {
    actions.append(
      actionButton(
        replyHere
          ? t("从当前项目另开草稿")
          : summary.notStarted || report.needsInput
            ? t("补充目标")
            : t("规划下一趟"),
        () => onPlan(nextCruiseDraft(report), report.runId, report.needsInput),
        replyHere ? "brief-draft" : report.needsInput ? "primary" : "button",
      ),
    );
  }
}

/** The report is independent of the per-round filters. Hold the DOM steady
 * across idle refreshes so selecting an event or reading a diff is never lost. */
export function mountCruiseBrief(
  api: DesktopApi,
  root: () => string | undefined,
  onPlan: (task: string, repeatRun?: string, question?: string) => void,
  onRead: (report: CruiseBrief) => void,
) {
  const panel = element("cruise-brief");
  const toggle = element<HTMLButtonElement>("cruise-view-toggle");
  const history = element("cruise-history-view");
  let key = "";
  let canAnswer = false;
  let version = 0;
  let report: CruiseBrief | undefined;
  let show = true;
  let replay: ReturnType<typeof mountReplay> | undefined;
  function display() {
    const open = !!report && show;
    panel.hidden = !open;
    element("brief-replay").hidden = !open || !!(report?.needsInput && report.events.length <= 2);
    history.classList.toggle("show-brief", open);
    toggle.hidden = !report;
    toggle.ariaPressed = String(open);
    toggle.textContent = open ? t("每轮进展") : t("巡航报告");
    element("cruise-history-heading").textContent = t("每轮进展");
    if (!history.hidden)
      element("cruise-heading").textContent = open ? t("巡航报告") : t("巡航历程");
    if (!open) replay?.pause();
    if (report && open) onRead(report);
  }
  toggle.onclick = () => {
    show = !show;
    display();
    element("cruise-sheet").scrollTop = 0;
  };
  function clear() {
    replay?.dispose();
    replay = undefined;
    key = "";
    version++;
    report = undefined;
    show = true;
    display();
    element("brief-results").replaceChildren();
    element("brief-concerns").replaceChildren();
    element("brief-actions").replaceChildren();
    element<HTMLDetailsElement>("brief-replay").open = false;
    element<HTMLDetailsElement>("brief-overview").open = false;
    for (const id of ["brief-heading", "brief-next", "brief-counts", "brief-facts"])
      element(id).replaceChildren();
  }
  function update(current?: DesktopCruise, browsing?: string) {
    if (!current && report && report.cruiseId === browsing) return;
    if (!current || current.status === "running" || current.stage?.waiting) {
      if (key) clear();
      return;
    }
    const nextKey = JSON.stringify([
      current.runId,
      current.status,
      current.commits,
      current.locked,
      current.resumeVersion,
      current.decision,
      current.stage?.needsInput,
      root(),
    ]);
    if (nextKey === key) return;
    if (key) clear();
    key = nextKey;
    canAnswer = !!current.decision && current.resumeVersion !== undefined && !current.locked;
    const ticket = ++version;
    void api
      .cruiseBrief(current.cruiseId)
      .then((data) => {
        if (ticket !== version) return;
        if (!data || data.runId !== current.runId || data.active) {
          key = "";
          return;
        }
        report = data;
        paintReport(data, api, data.currentProject ? root() : undefined, onPlan, canAnswer);
        replay = mountReplay(data);
        display();
      })
      .catch((error) => {
        if (ticket !== version) return;
        key = "";
        report = undefined;
        display();
        const status = element("cruise-history-status");
        status.hidden = false;
        status.textContent = errorMessage(error);
      });
  }
  function languageChanged() {
    if (!report) return display();
    const open = new Set(
      Array.from(
        panel.querySelectorAll<HTMLDetailsElement>(".brief-row[open]"),
        (row) => row.dataset.run,
      ),
    );
    const position = replay?.position();
    replay?.dispose();
    paintReport(report, api, report.currentProject ? root() : undefined, onPlan, canAnswer);
    for (const row of panel.querySelectorAll<HTMLDetailsElement>(".brief-row")) {
      if (open.has(row.dataset.run)) row.open = true;
    }
    replay = mountReplay(report, position);
    display();
  }
  function playRound(runId: string) {
    const project = root();
    if (!report?.currentProject || !project) return false;
    replay?.pause();
    playResults(report, api, project, mayPlan(report) ? onPlan : undefined, runId);
    return true;
  }
  return { clear, update, languageChanged, playRound, visible: () => !panel.hidden };
}
