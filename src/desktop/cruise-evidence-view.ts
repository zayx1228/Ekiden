/// <reference lib="dom" />
import { t } from "../i18n.js";
import { messageSummary } from "../cruise-events.js";
import type { CruiseEvidence, CruiseResult, DesktopApi, GitFileStat } from "./contracts.js";
import { actionButton, node } from "./elements.js";
import { renderDiff } from "./diff-navigation.js";
import { presentable } from "./storyboard.js";
import { compareRevisions } from "./revision-view.js";
import {
  roundOutcomeLabel,
  stopReasonLabel,
  stopStageLabel,
  suggestionOrigin,
} from "./cruise-records.js";
import { handoffLabel } from "./cruise-replay.js";
import { noteLabel } from "./cruise-inbox-view.js";
import { checkSummary } from "./protection-view.js";
import { errorMessage, phaseLabel } from "./ui-text.js";

export function cruiseResultMeta(item: CruiseResult) {
  return [
    item.round !== undefined && t("第 {0} 轮", item.round),
    roundOutcomeLabel(item),
    item.isolated && t("保留现场"),
    item.verdict === "PASS" && t("审查通过"),
    item.verification === "passed" && t("检查通过"),
    item.verification === "agent" && t("自主检查"),
    item.uncommitted && t("有未提交改动"),
    item.stalled && t("检测到重复尝试"),
    item.repeats && t("共 {0} 轮", item.repeats),
  ]
    .filter(Boolean)
    .join(" · ");
}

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

/** Put the relevant part of the final record first. Keep the source, including
 * verdict markers and older attempts, available unedited under Round details. */
function diagnosis(item: CruiseResult, evidence: CruiseEvidence) {
  const reason = evidence.stop?.reason ?? item.stop?.reason;
  if (reason === "review-blocked" || reason === "review-unavailable") {
    const review = evidence.review?.replace(
      /^\s*BLOCK\s*\r?\n(?:\s*(?:VERIFY_ONLY|CANNOT_INSPECT)\s*\r?\n)?/iu,
      "",
    );
    return review?.trim() || evidence.note;
  }
  if (reason === "checks-failed") return evidence.checks || evidence.note;
  if (reason === "repair-failed") return evidence.note || evidence.correction;
  if (item.outcome !== "committed" && item.outcome !== "no-change") return evidence.note;
}

export function evidenceBody(item: CruiseResult, evidence: CruiseEvidence, files?: HTMLElement) {
  const body = node("div");
  const issue = diagnosis(item, evidence);
  if (issue) {
    const lead = node("p", issue.trim().split(/\r?\n\s*\r?\n/u, 1)[0]);
    lead.className = "brief-diagnosis";
    body.append(lead);
  }
  if (evidence.checklist?.length) {
    const title = node("h4", evidence.acceptance ? t("你的验收条件") : t("本轮验收条件"));
    const list = node("ol");
    list.className = "brief-checklist";
    list.append(
      ...evidence.checklist.map((entry) => {
        const row = node("li");
        const note = node(
          "p",
          entry.kind === "missing"
            ? t("审查者未提供逐项依据，请核对。")
            : entry.kind === "manual"
              ? t("需手动核对 · {0}", entry.note)
              : t("审查依据 · {0}", entry.note),
        );
        if (entry.kind === "observed") {
          const proof = node("details");
          proof.append(node("summary", entry.criterion), note);
          row.append(proof);
        } else {
          note.className = "brief-review-needed";
          row.append(node("strong", entry.criterion), note);
        }
        return row;
      }),
    );
    body.append(title, list);
  }
  if (files) body.append(files);
  const order = stageOrder(evidence);
  if (order) body.append(order);
  if (item.relay?.handoff) body.append(node("p", handoffLabel(item.relay.handoff)));
  const details = node("details");
  details.className = "brief-technical";
  details.append(node("summary", t("本轮记录")));
  const meta = node("p", cruiseResultMeta(item));
  meta.className = "brief-meta";
  details.append(meta);
  body.append(details);
  const checks =
    item.verification === "passed"
      ? t("已通过配置的检查")
      : item.verification === "failed"
        ? item.stop && item.stop.reason !== "checks-failed"
          ? t("此前的检查记录为未通过；最终停止原因见本轮停止原因。")
          : t("验证失败")
        : item.verification === "agent"
          ? t("由 Agent 决定检查方式，未记录托管命令通过。")
          : t("未记录通过的检查");
  const rows: [string, string | HTMLElement | undefined][] = [
    [t("停止阶段"), stopStageLabel(evidence.stop?.phase)],
    [t("停止原因"), evidence.stop && stopReasonLabel(evidence.stop.reason)],
    [t("状态说明"), evidence.note],
    [t("审查"), evidence.review],
    [t("检查记录"), [checks, evidence.checks].filter(Boolean).join("\n")],
    [t("提交"), item.commit],
    [t("本轮任务"), evidence.objective || item.objective],
    [
      t("工作区"),
      [item.cwd, item.branch?.replace(/^refs\/heads\//, "")].filter(Boolean).join(" · "),
    ],
    [t("你的决定"), evidence.decisions?.join("\n")],
    [t("协作消息"), evidence.messages && messageSummary(evidence.messages)],
    [
      t("上一轮交付"),
      evidence.priorDelivery &&
        [
          evidence.priorDelivery.commit.slice(0, 8),
          evidence.priorDelivery.checks === "passed" ? t("检查通过") : t("自主检查"),
          evidence.priorDelivery.objective,
          evidence.priorDelivery.manualChecks?.length &&
            t("需人工核对的条件序号 {0}", evidence.priorDelivery.manualChecks.join(", ")),
          evidence.priorDelivery.missingEvidence?.length &&
            t("缺少依据的条件序号 {0}", evidence.priorDelivery.missingEvidence.join(", ")),
        ]
          .filter(Boolean)
          .join(" · "),
    ],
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
    [t("你的验收条件"), evidence.checklist ? undefined : evidence.acceptance],
    [
      t("本轮验收条件"),
      evidence.checklist && !evidence.acceptance ? undefined : evidence.criteria.join("\n"),
    ],
    [t("验收保护"), checkSummary(evidence.checksByRule)],
    [t("执行摘要"), evidence.summary],
    [
      t("退回原因"),
      evidence.correction ??
        (item.relay?.correction &&
          (item.relay.correction === "verify" ? t("审查要求补充验证") : t("审查要求修复"))),
    ],
  ];
  for (const [title, value] of rows) {
    if (!value) continue;
    const field = node("div");
    field.className = "brief-field";
    field.append(node("span", title), typeof value === "string" ? node("p", value) : value);
    details.append(field);
  }
  return body;
}

/** Load only the chosen patch. Always compare the saved commit with its
 * parent, even when the worktree has moved or the source file was deleted. */
function codeChange(api: DesktopApi, root: string, commit: string, file: GitFileStat) {
  const entry = node("details");
  entry.className = "brief-file";
  const name = file.status === "D" ? t("已删除 · {0}", file.path) : file.path;
  const summary = node("summary");
  summary.append(node("span", name));
  if (file.added !== null && file.deleted !== null)
    summary.append(node("code", "+" + file.added + "  −" + file.deleted));
  entry.append(summary);
  entry.ontoggle = async () => {
    if (!entry.open || entry.childElementCount > 1) return;
    const status = node("p", t("正在读取…"));
    entry.append(status);
    try {
      const diff = await api.gitPatch(root, { kind: "history", to: commit, path: file.path });
      if (!entry.isConnected) return;
      if (!diff) status.textContent = t("未找到对应提交里的文件。");
      else status.replaceWith(renderDiff(diff).pre);
    } catch (error) {
      status.textContent = errorMessage(error);
      entry.addEventListener("toggle", () => status.remove(), { once: true });
    }
  };
  return entry;
}

export async function resultFiles(
  host: HTMLElement,
  item: CruiseResult,
  root: string,
  api: DesktopApi,
) {
  if (!item.commit) return;
  try {
    const files = await api.gitFiles(root, { to: item.commit });
    if (!host.isConnected) return;
    if (!files.length) return;
    const list = node("div");
    list.className = "brief-artifacts";
    const visible = files.slice(0, 24);
    for (const file of visible) {
      if (!presentable(file.path)) {
        list.append(codeChange(api, root, item.commit, file));
        continue;
      }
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
          const issue = list.querySelector(":scope > p");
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
    if (files.length > visible.length)
      list.append(
        node("small", t("另有 {0} 个文件，详见提交差异。", files.length - visible.length)),
      );
    host.replaceChildren(node("h4", t("改动文件 · ") + files.length), list);
  } catch {
    /* Preserve the saved record and patch action when the commit is absent locally. */
  }
}
