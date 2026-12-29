/// <reference lib="dom" />
import { DECISION_MAX_LENGTH, countCodePoints } from "../cruise-task.js";
import { t } from "../i18n.js";
import type { DesktopApi, DesktopCruise } from "./contracts.js";
import type { CruiseDialogController } from "./cruise-dialog.js";
import { element } from "./elements.js";
import { confirmAction } from "./sheet.js";
import { errorMessage, phaseLabel } from "./ui-text.js";

/** Acknowledging a stop never starts work. A separate click confirms the
 * specific round and cancellation version that were visible before the sheet. */
export function mountCruiseRecovery(
  host: HTMLElement,
  api: Pick<DesktopApi, "resumeCruise" | "acknowledge">,
  controller: CruiseDialogController,
) {
  const button = element<HTMLButtonElement>("cruise-resume");
  const title = element("cruise-resume-stage");
  const hint = element("cruise-resume-hint");
  const answer = element<HTMLInputElement>("cruise-answer");
  const error = element("cruise-stop-error");
  const history = () => controller.snapshot().state.history;
  let busy = false;
  let target: string | undefined;
  const key = (current: DesktopCruise) =>
    JSON.stringify([
      current.runId,
      current.resumeVersion,
      current.decision?.index,
      current.decision?.question,
      current.decision?.phase,
    ]);
  function validate() {
    const length = countCodePoints(answer.value.trim());
    const over = length > DECISION_MAX_LENGTH;
    answer.ariaInvalid = String(over);
    answer.disabled = busy;
    button.disabled =
      busy || !!history()?.loading || !!history()?.error || (!answer.hidden && (!length || over));
    if (!answer.hidden)
      hint.textContent = over
        ? t("请将答复缩短至 {0} 个字符以内。", DECISION_MAX_LENGTH)
        : t("答复适用于本轮和后续轮次。请勿填写敏感信息。");
  }
  answer.oninput = validate;
  answer.onkeydown = (event) => {
    if (event.key === "Enter" && !event.isComposing && !button.disabled) {
      event.preventDefault();
      button.click();
    }
  };

  function show(current?: DesktopCruise) {
    host.hidden = !current?.locked && current?.resumeVersion === undefined;
    if (!current) return;
    const next = key(current);
    if (target !== next) {
      answer.value = "";
      target = next;
    }
    if (host.hidden) return;
    answer.hidden = !current.decision || !!current.locked;
    validate();
    if (!answer.hidden && current.decision) {
      title.textContent = title.title = current.decision.question;
      button.textContent = busy ? t("正在检查…") : t("答复并继续");
      return;
    }
    const point = phaseLabel(current.stage?.phase);
    const state = current.locked
      ? t("停止未确认")
      : current.round && current.stage?.phase !== "done"
        ? t("第 {0} 轮 · {1}", current.round, point)
        : point;
    const goal = current.stage?.objective || current.stage?.task;
    title.textContent = [state, goal].filter(Boolean).join(" · ");
    title.title = title.textContent;
    if (current.locked) {
      hint.textContent = t("请先检查工作区并停止残留进程。确认后仍会保持暂停。");
      button.textContent = t("确认已停止");
    } else {
      hint.textContent = t("保留已有进度和原截止时间。临时授权不会沿用。");
      button.textContent = busy ? t("正在检查…") : t("从检查点继续");
    }
  }

  button.onclick = async () => {
    const current = history()?.current;
    if (!current || busy || button.disabled || host.hidden) return;
    const { runId, locked, resumeVersion, decision } = current;
    const identity = key(current);
    if (target !== identity) return;
    const reply =
      decision && !locked ? { index: decision.index, text: answer.value.trim() } : undefined;
    if (!locked && resumeVersion === undefined) return;
    const question = locked
      ? t("已检查工作区并停止残留进程？确认后会采用当前文件作为检查点，任务仍保持暂停。")
      : reply && decision
        ? t(
            "将“{0}”交给原团队，继续本轮{1}。沿用原工作区和截止时间，可能消耗额度。临时授权不会沿用。",
            reply.text,
            phaseLabel(decision.phase),
          )
        : t("将按原任务和团队继续巡航。通过独立审查后可在本机提交，到点仅完成正在进行的这一轮。");
    if (
      !(await confirmAction(title.textContent!, question, button.textContent!, {
        ...(current.cwd && { path: current.cwd, directory: true }),
        danger: !!locked,
      }))
    )
      return;
    const latest = history()?.current;
    if (
      !latest ||
      key(latest) !== identity ||
      target !== identity ||
      (reply && reply.text !== answer.value.trim()) ||
      latest.locked !== locked ||
      latest.stage?.phase !== current.stage?.phase ||
      history()?.loading ||
      history()?.error ||
      busy
    )
      return;
    busy = true;
    error.hidden = true;
    show(latest);
    try {
      if (locked) await api.acknowledge(runId);
      else {
        await api.resumeCruise({
          runId,
          cancelVersion: resumeVersion!,
          ...(reply && { answer: reply }),
        });
        if (target === identity) answer.value = "";
      }
    } catch (reason) {
      if (history()?.current?.runId === runId) {
        error.textContent = errorMessage(reason);
        error.hidden = false;
      }
    } finally {
      busy = false;
      if (history()?.current?.runId === runId) controller.refreshHistory();
      else show(history()?.current);
    }
  };
  return show;
}
