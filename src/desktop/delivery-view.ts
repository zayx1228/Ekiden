/// <reference lib="dom" />
import { locale, t } from "../i18n.js";
import type { Delivery, DesktopApi, DesktopCruise } from "./contracts.js";
import { actionButton, icon, node } from "./elements.js";
import { errorMessage } from "./ui-text.js";

export function mountDelivery(host: HTMLElement, api: DesktopApi) {
  let version = 0;
  let key = "";
  function clear() {
    version++;
    key = "";
    host.hidden = true;
    host.replaceChildren();
  }
  function action(item: Delivery) {
    const row = node("div");
    const copy = node("div");
    const status = node("small");
    const title = node("strong", item.late ? t("到点后完成") : t("保底版本"));
    copy.append(
      title,
      node(
        "span",
        [
          t("第 {0} 轮", item.round),
          item.commit.slice(0, 8),
          new Date(item.at).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" }),
          item.checks === "passed" ? t("检查和审查通过") : t("自主检查 · 审查通过"),
          !item.late && !item.retained && t("未能固定提交，请及时取出"),
        ]
          .filter(Boolean)
          .join(" · "),
      ),
      status,
    );
    const button = actionButton(t("取出副本"), async () => {
      button.disabled = true;
      status.textContent = t("正在准备副本…");
      try {
        status.textContent = (await api.exportDelivery(item.runId)) ?? "";
      } catch (error) {
        status.textContent = errorMessage(error);
      } finally {
        button.disabled = false;
      }
    });
    button.title = t("导出提交时的文件，不含未提交的修改和 Git 历史。");
    row.append(icon("PackageOpen"), copy, button);
    return row;
  }
  function update(current: DesktopCruise | undefined, root: string | undefined, force = false) {
    if (!current || !root) return clear();
    const next = JSON.stringify([current.cruiseId, root, current.commits, current.status, locale]);
    if (next === key && !force) return;
    clear();
    key = next;
    const ticket = version;
    void api
      .deliveryWindow(current.cruiseId)
      .then(({ onTime, after, otherProject }) => {
        if (ticket !== version) return;
        if (otherProject)
          host.append(node("small", t("切回这次巡航所在的项目，即可查看和取出交付版本。")));
        else if (onTime) host.append(action(onTime));
        else if (current.canCancel || current.commits || after || current.stage?.branch) {
          const explain = node(
            "small",
            current.status === "running"
              ? t("完成审查并提交后会自动保留一份。到点后，本轮仍可收尾。")
              : t("没有可确认的保底版本。需在截止前通过审查，并核对实际提交。"),
          );
          host.append(explain);
        }
        if (after) host.append(action(after));
        host.hidden = !host.childElementCount;
      })
      .catch(() => {
        if (ticket === version) clear();
      });
  }
  return { clear, update };
}
