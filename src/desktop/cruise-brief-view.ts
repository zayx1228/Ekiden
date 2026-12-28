/// <reference lib="dom" />
import { locale, t } from "../i18n.js";
import type {
  CruiseBrief,
  CruiseEvidence,
  CruiseResult,
  DesktopApi,
  DesktopCruise,
} from "./contracts.js";
import { actionButton, element, icon, node } from "./elements.js";
import { outcomeLabels, reportSummary, suggestionOrigin } from "./cruise-records.js";
import { playResults } from "./story-view.js";
import { presentable } from "./storyboard.js";
import { compareRevisions } from "./revision-view.js";
import { mountReplay, endingLabel } from "./cruise-replay.js";
import { noteLabel } from "./cruise-inbox-view.js";
import { formatCruiseDuration } from "./cruise-deadline.js";
import { checkSummary } from "./protection-view.js";
import { resultActions } from "./result-actions.js";
import { acceptanceButton } from "./task-outcome.js";
import { errorMessage, phaseLabel } from "./ui-text.js";

function stageOrder(evidence: CruiseEvidence) {
  if (!evidence.stages.length) return;
  const order = node("p");
  order.className = "brief-order";
  if (evidence.earlierStages) order.append(node("span", "…"));
  for (const { phase, agent, replies } of evidence.stages) {
    const step = node("span");
    step.append(phaseLabel(phase) + " ", node("strong", agent));
    if (replies > 1) step.append(" × " + replies);
    order.append(step);
  }
  return order;
}

function evidenceBody(item: CruiseResult, evidence: CruiseEvidence) {
  const body = node("div");
  const checks =
    item.verification === "passed"
      ? t("已通过配置的检查")
      : item.verification === "failed"
        ? t("验证失败")
        : item.verification === "agent"
          ? t("由 Agent 决定检查方式，未记录托管命令通过。")
          : t("未记录通过的检查");
  const rows: [string, string | HTMLElement | undefined][] = [
    [
      t("工作区"),
      [item.cwd, item.branch?.replace(/^refs\/heads\//, "")].filter(Boolean).join(" · "),
    ],
    [t("接力顺序"), stageOrder(evidence)],
    [
      t("建议来源"),
      item.origin &&
        [
          suggestionOrigin(item.origin),
          evidence.observation?.evidence,
          evidence.observation?.files.join(" · "),
          evidence.observation?.commit.slice(0, 8),
        ]
          .filter(Boolean)
          .join("\n"),
    ],
    [
      t("重复尝试"),
      evidence.progress
        ?.map(({ agent, issue, method }) =>
          [
            agent,
            {
              unchanged: t("没有新的改动"),
              restored: t("回到先前失败的版本"),
              recurring: t("相同错误再次出现"),
              "blocked-again": t("修复后审查仍未通过"),
            }[issue],
            method,
          ]
            .filter(Boolean)
            .join(" · "),
        )
        .join("\n"),
    ],
    [
      t("补充要求"),
      evidence.instructions?.map((note) => noteLabel(note.kind) + " · " + note.text).join("\n"),
    ],
    [t("验收条件"), evidence.criteria.join("\n")],
    [t("验收保护"), checkSummary(evidence.checksByRule)],
    [t("执行摘要"), evidence.summary],
    [t("检查记录"), [checks, evidence.checks].filter(Boolean).join("\n")],
    [t("审查"), evidence.review],
    [t("状态说明"), evidence.note],
  ];
  for (const [title, value] of rows) {
    if (!value) continue;
    const field = node("div");
    field.className = "brief-field";
    field.append(node("span", title), typeof value === "string" ? node("p", value) : value);
    body.append(field);
  }
  return body;
}

async function resultFiles(host: HTMLElement, item: CruiseResult, root: string, api: DesktopApi) {
  if (!item.commit) return;
  try {
    const files = await api.gitFiles(root, { to: item.commit });
    if (!host.isConnected) return;
    const previewable = files.filter((file) => presentable(file.path));
    const list = node("div");
    list.className = "brief-artifacts";
    for (const file of previewable.slice(0, 24)) {
      const type = /\.pptx$/i.test(file.path)
        ? "Presentation"
        : /\.(?:csv|tsv|xlsx)$/i.test(file.path)
          ? "Sheet"
          : "FileText";
      const name = file.status === "D" ? t("已删除 · {0}", file.path) : file.path;
      const action = actionButton(
        name,
        async () => {
          action.disabled = true;
          const issue = list.querySelector("p");
          issue?.remove();
          try {
            const { before, after } = await api.cruiseArtifact({ id: item.runId, path: file.path });
            if (!list.isConnected || !list.closest("details")?.open) return;
            compareRevisions(
              file.path,
              before,
              after,
              { index: 0, row: 0, column: 0 },
              undefined,
              item.commit,
            );
          } catch (error) {
            list.append(node("p", errorMessage(error)));
          } finally {
            action.disabled = false;
          }
        },
        "result-file",
        type,
      );
      action.title = t("预览提交时的版本");
      list.append(action);
    }
    if (files.length > previewable.slice(0, 24).length)
      list.append(
        node(
          "small",
          t("另有 {0} 个文件，详见提交差异。", files.length - Math.min(24, previewable.length)),
        ),
      );
    host.replaceChildren(list);
  } catch {
    /* Preserve the saved record and patch action when the commit is absent locally. */
  }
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
  const title = node("span", item.objective || t("第 {0} 轮", item.round));
  const meta = node(
    "small",
    [
      item.objective && t("第 {0} 轮", item.round),
      item.isolated ? t("保留现场") : item.outcome && outcomeLabels[item.outcome],
      item.verdict === "PASS" && t("审查通过"),
      item.verification === "passed" && t("检查通过"),
      item.verification === "agent" && t("自主检查"),
      item.uncommitted && t("有未提交改动"),
      item.stalled && t("检测到重复尝试"),
      item.repeats && t("共 {0} 轮", item.repeats),
    ]
      .filter(Boolean)
      .join(" · "),
  );
  if (item.commit) meta.title = item.commit;
  title.append(meta);
  summary.append(
    icon(item.commit ? "GitBranch" : item.isolated ? "GitFork" : "Activity"),
    title,
    icon("ChevronRight"),
  );
  const content = node("div");
  content.className = "brief-body";
  row.append(summary, content);
  let loaded = false;
  row.ontoggle = async () => {
    if (!row.open || loaded) return;
    if (!root) {
      content.textContent = t("打开对应项目后可查看详细记录。");
      return;
    }
    loaded = true;
    content.textContent = t("正在读取…");
    try {
      const record = await api.cruiseEvidence(item.runId);
      if (!row.isConnected) return;
      content.replaceChildren(evidenceBody(item, record));
      if (item.commit && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(item.commit)) {
        const files = node("div");
        content.prepend(files);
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
        const marker = node("span");
        const sync = () => {
          marker.textContent = receipt?.feedback === "accepted" ? " · " + t("已验收") : "";
        };
        sync();
        meta.append(marker);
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
          if (onPlan && item.editable && item.objective)
            actions.append(
              actionButton(t("需要调整"), () =>
                onPlan([item.objective, ...record.criteria].join("\n"), item.runId),
              ),
            );
          actions.append(acceptance.host);
        }
        content.append(actions, patch);
      } else if (onPlan && item.editable && item.objective && item.outcome !== "no-change") {
        content.append(
          actionButton(t("带入下次巡航"), () =>
            onPlan([item.objective, ...record.criteria].join("\n"), item.runId),
          ),
        );
      }
      if (item.earlier?.length) {
        const previous = node("details");
        previous.className = "brief-earlier";
        previous.append(node("summary", t("查看之前 {0} 轮的记录", item.earlier.length)));
        previous.ontoggle = () => {
          if (!previous.open || previous.childElementCount !== 1) return;
          previous.append(
            ...item
              .earlier!.slice()
              .reverse()
              .map((earlier) => resultRow(earlier, api, root, onPlan)),
          );
        };
        content.append(previous);
      }
    } catch (error) {
      loaded = false;
      content.textContent = errorMessage(error);
    }
  };
  return row;
}

function mayPlan(report: CruiseBrief) {
  return !report.active && !report.concerns.some((item) => item.outcome === "stop-unconfirmed");
}

function paintReport(
  report: CruiseBrief,
  api: DesktopApi,
  root: string | undefined,
  onPlan: (task: string, repeatRun?: string) => void,
) {
  const { startedAt, stoppedAt } = report;
  const time = new Intl.DateTimeFormat(locale, {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    month: "short",
    day: "numeric",
  });
  const elapsed =
    startedAt && stoppedAt && stoppedAt >= startedAt ? stoppedAt - startedAt : undefined;
  const stamp = element("brief-timing");
  stamp.textContent = [
    endingLabel(report.ending),
    startedAt && stoppedAt && elapsed !== undefined && time.formatRange(startedAt, stoppedAt),
    elapsed !== undefined && (elapsed < 1000 ? t("不足 1 秒") : formatCruiseDuration(elapsed)),
  ]
    .filter(Boolean)
    .join(" · ");
  stamp.title = [startedAt, stoppedAt]
    .filter(Boolean)
    .map((n) => new Date(n!).toLocaleString(locale))
    .join(" – ");
  const summary = reportSummary(report);
  const plan = mayPlan(report) ? onPlan : undefined;
  element("brief-heading").textContent = summary.heading;
  const frequency = (kind: CruiseBrief["events"][number]["kind"]) =>
    report.events.filter((item) => item.kind === kind).length;
  const limits = frequency("quota") + frequency("rate_limit");
  const disconnects = frequency("transport");
  const sessions = frequency("session_missing");
  const counts = [
    t("共 {0} 轮", report.rounds),
    t("本地提交 {0} 次", report.commits),
    limits && t("额度受限 {0} 次", limits),
    disconnects && t("断线 {0} 次", disconnects),
    sessions && t("会话失效 {0} 次", sessions),
    !report.incidents &&
      !report.partial &&
      !frequency("quota_pending") &&
      t("未记录额度或连接异常"),
    report.resumes && t("从检查点恢复 {0} 次", report.resumes),
    report.relays && t("接力成功 {0} 次", report.relays),
    report.recoveries && t("恢复响应 {0} 次", report.recoveries),
  ];
  element("brief-counts").replaceChildren(
    ...counts.flatMap((value) => (value ? [node("span", value)] : [])),
  );
  element("brief-partial").hidden = !report.partial;
  for (const [slot, items, label] of [
    ["brief-concerns", report.concerns, t("待处理")],
    ["brief-results", report.results, t("完成的工作")],
  ] as const) {
    const host = element(slot);
    host.hidden = !items.length;
    const heading = node("div");
    heading.className = "story-header";
    heading.append(node("h3", label));
    if (slot === "brief-results" && root && items.some((item) => item.commit)) {
      const show = actionButton(
        t("播放成果演示"),
        () => {
          const playing = element<HTMLButtonElement>("journey-play");
          if (playing?.ariaPressed === "true") playing.click();
          playResults(report, api, root, plan);
        },
        "button",
        "CirclePlay",
      );
      heading.append(show);
    }
    host.replaceChildren(heading, ...items.map((item) => resultRow(item, api, root, plan)));
  }
  const actions = element("brief-actions");
  actions.replaceChildren();
  const text = node("div");
  if (report.task) {
    const goal = node("span", report.task);
    goal.title = report.task;
    text.append(goal);
  }
  text.append(node("p", summary.next));
  actions.append(text);
  if (root && plan) {
    actions.append(
      actionButton(
        summary.notStarted ? t("补充目标") : t("规划下一趟"),
        () => onPlan(report.task ?? "", report.runId),
        "button",
        "Flag",
      ),
    );
  }
}

/** The report is independent of the per-round filters. Hold the DOM steady
 * across idle refreshes so selecting an event or reading a diff is never lost. */
export function mountCruiseBrief(
  api: DesktopApi,
  root: () => string | undefined,
  onPlan: (task: string, repeatRun?: string) => void,
  onRead: (report: CruiseBrief) => void,
) {
  const panel = element("cruise-brief");
  const toggle = element<HTMLButtonElement>("cruise-view-toggle");
  const history = element("cruise-history-view");
  let key = "";
  let version = 0;
  let report: CruiseBrief | undefined;
  let show = true;
  let replay: ReturnType<typeof mountReplay> | undefined;
  function display() {
    const open = !!report && show;
    panel.hidden = !open;
    history.classList.toggle("show-brief", open);
    toggle.hidden = !report;
    toggle.ariaPressed = String(open);
    toggle.textContent = open ? t("每轮进展") : t("巡航报告");
    element("cruise-history-heading").textContent = open ? t("巡航报告") : t("每轮进展");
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
      root(),
    ]);
    if (nextKey === key) return;
    if (key) clear();
    key = nextKey;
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
        paintReport(data, api, data.currentProject ? root() : undefined, onPlan);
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
    paintReport(report, api, report.currentProject ? root() : undefined, onPlan);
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
  return { clear, update, languageChanged, playRound };
}
