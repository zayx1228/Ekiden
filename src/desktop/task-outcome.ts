/// <reference lib="dom" />
import { t } from "../i18n.js";
import type { ChatHead } from "../run-history.js";
import type { AcceptanceReceipt, DesktopApi, DesktopSnapshot, RunDetail } from "./contracts.js";
import { actionButton, element, icon, node } from "./elements.js";
import { compareRevisions } from "./revision-view.js";
import { sheet } from "./sheet.js";
import { chatTitle, errorMessage, phaseLabel, statusLabels } from "./ui-text.js";

export interface OutcomeActions {
  api: Pick<DesktopApi, "resultFeedback" | "preview">;
  review(): void;
  revise(task: string, separate?: boolean): void;
  changed?(): void;
}

/** Follow-ups can push the last delivery outside the loaded page. Fetch its
 * original receipt only on demand and never attach it to a later reply. */
export function mountPendingTask(actions: OutcomeActions & { api: Pick<DesktopApi, "task"> }) {
  const button = element<HTMLButtonElement>("pending-task");
  const label = node("span");
  button.append(icon("PackageOpen"), label);
  let active: string | undefined;
  let panel: HTMLDialogElement | undefined;
  return (head: ChatHead | undefined, desktop: DesktopSnapshot) => {
    if (head?.id !== active) {
      panel?.close();
      panel = undefined;
      active = head?.id;
    }
    const id = head?.pendingTask;
    label.textContent = t("待验收");
    button.title = t("查看成果");
    button.hidden = !id;
    if (!id) {
      button.onclick = null;
      return;
    }
    button.onclick = () => {
      const { body, dialog, run } = sheet(t("任务成果"));
      panel = dialog;
      dialog.onclose = () => {
        if (panel === dialog) panel = undefined;
      };
      void run(async () => {
        const view = await actions.api.task(id);
        if (!dialog.open) return;
        if (view.id !== id || view.conversationId !== head.conversationId || !view.outcome?.receipt)
          throw new Error(t("这个版本没有完整的验收记录。"));
        const label = (agent: string) =>
          view.accountLabels?.[agent] ?? desktop.agents.find((a) => a.id === agent)?.label ?? agent;
        const result = taskOutcome(
          view,
          label,
          {
            ...actions,
            review() {
              dialog.close();
              actions.review();
            },
            revise(request) {
              dialog.close();
              actions.revise(request);
            },
          },
          desktop.workspace?.root,
        );
        if (result) body.append(node("p", chatTitle(view.request)), result);
      });
    };
  };
}

export function acceptanceButton(
  api: Pick<DesktopApi, "resultFeedback">,
  id: string,
  receipt: AcceptanceReceipt,
  manual = false,
  changed?: () => void,
) {
  const host = node("span");
  host.className = "result-acceptance";
  const status = node("small");
  status.setAttribute("role", "status");
  const button = actionButton("", async () => {
    button.disabled = true;
    status.textContent = "";
    try {
      const vote = receipt.feedback === "accepted" ? null : "accepted";
      set(await api.resultFeedback({ id, vote, checkpoint: receipt.checkpoint }));
    } catch (error) {
      status.textContent = errorMessage(error);
    } finally {
      button.disabled = false;
    }
  });
  function set(value: AcceptanceReceipt["feedback"]) {
    receipt.feedback = value;
    status.textContent = "";
    update();
    changed?.();
  }
  function update() {
    const accepted = receipt.feedback === "accepted";
    button.className = accepted ? "button" : "primary";
    button.ariaPressed = String(accepted);
    button.replaceChildren(
      icon("Check"),
      accepted ? t("已验收") : manual ? t("仅人工验收") : t("确认验收"),
    );
    button.title = accepted
      ? t("撤回这次验收反馈，保留文件和提交。")
      : t("记录对这个版本的采纳，用于本机分工建议。不会提交或推送。");
  }
  update();
  host.append(button, status);
  return { host, set };
}

function artifact(path: string, root: string, api: OutcomeActions["api"]) {
  const button = actionButton(
    path,
    async () => {
      button.disabled = true;
      issue.textContent = "";
      try {
        const file = await api.preview(path, root);
        if (button.isConnected)
          compareRevisions(path, undefined, file, { index: 0, row: 0, column: 0 });
      } catch (error) {
        issue.textContent = errorMessage(error);
      } finally {
        button.disabled = false;
      }
    },
    "result-file",
    "File",
  );
  button.title = t("预览当前版本");
  const issue = node("small");
  issue.setAttribute("role", "status");
  return [button, issue];
}

/** Keep the checkpoint summary distinct from a preview of today's files. */
export function taskOutcome(
  view: RunDetail,
  agentLabel: (id: string) => string,
  actions?: OutcomeActions,
  project?: string,
) {
  const outcome = view.outcome;
  if (!outcome) return;
  const { receipt, verdict } = outcome;
  const paused =
    view.phase !== "done" && (view.status === "blocked" || view.status === "cancelled");
  const card = node("section");
  card.className = "task-outcome";
  const header = node("div");
  const title = node("strong");
  function update() {
    const accepted = receipt?.feedback === "accepted";
    card.dataset.state = accepted ? "accepted" : receipt ? "ready" : "blocked";
    title.textContent = accepted
      ? t("已验收完成时的版本")
      : receipt
        ? t("待你验收")
        : verdict === "BLOCK"
          ? t("审查未通过")
          : statusLabels[view.status];
  }
  update();
  const summary = [
    !outcome.changed && t("未检测到新的工作区改动"),
    outcome.headMoved && t("本地提交发生变化"),
    outcome.changes &&
      t("结束时有 {0} 项未提交改动", outcome.changes === 60 ? "60+" : outcome.changes),
    outcome.hadChanges && t("开始时已有改动，请逐项核对"),
  ]
    .filter(Boolean)
    .join(" · ");
  header.append(icon("PackageOpen"), title);
  if (summary) header.append(node("small", summary));
  card.append(header);
  if (paused) {
    card.append(
      node(
        "small",
        view.locked
          ? t("请先检查工作区并停止残留进程。确认后仍会保持暂停。")
          : t("停在「{0}」。继续任务会保留进度，终端命令需重新申请授权。", phaseLabel(view.phase)),
      ),
    );
  }
  const last = (review: boolean) =>
    view.attempts.findLast(
      (a) =>
        a.state === "succeeded" &&
        a.agent &&
        (review ? a.phase === "review" : a.phase === "implement" || a.phase === "repair"),
    )?.agent;
  const executor = last(false);
  const reviewer = last(true);
  const proof = node("div");
  proof.className = "task-evidence";
  const checked = view.verification === "passed";
  for (const [label, ok] of [
    [executor ? t("{0} 实施", agentLabel(executor)) : t("未记录实施完成"), !!executor],
    [
      checked
        ? t("检查通过")
        : view.verification === "failed"
          ? t("验证失败")
          : t("未记录通过的检查"),
      checked,
    ],
    [
      verdict === "PASS"
        ? reviewer
          ? t("{0} 审查通过", agentLabel(reviewer))
          : t("审查通过")
        : verdict === "BLOCK"
          ? t("审查未通过")
          : t("审查未完成"),
      verdict === "PASS",
    ],
  ] as const) {
    const item = node("span");
    item.append(icon(ok ? "Check" : "Info"), label);
    if (!ok) item.className = "pending";
    proof.append(item);
  }
  card.append(proof);
  if (!actions || view.locked) return card;
  const root = outcome.worktree ?? project;
  if (root && outcome.previews.length) {
    const files = node("div");
    files.className = "brief-artifacts";
    files.append(
      node("small", t("预览当前版本")),
      ...outcome.previews.flatMap((path) => artifact(path, root, actions.api)),
    );
    card.append(files);
  }
  const controls = node("div");
  controls.className = "task-actions";
  controls.append(actionButton(t("查看当前改动"), actions.review, "button", "Files"));
  if (view.phase === "done")
    controls.append(actionButton(t("需要调整"), () => actions.revise(view.request)));
  if (paused)
    controls.append(actionButton(t("另开草稿"), () => actions.revise(view.request, true)));
  if (receipt)
    controls.append(
      acceptanceButton(actions.api, view.id, receipt, !checked, () => {
        update();
        actions.changed?.();
      }).host,
    );
  card.append(controls);
  return card;
}
