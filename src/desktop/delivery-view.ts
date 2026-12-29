/// <reference lib="dom" />
import { locale, t } from "../i18n.js";
import type { Delivery, DesktopApi, DesktopCruise } from "./contracts.js";
import { actionButton, icon, node } from "./elements.js";
import { errorMessage } from "./ui-text.js";

export function mountDelivery(
  host: HTMLElement,
  api: DesktopApi,
  playRound?: (runId: string) => boolean,
) {
  let version = 0;
  let key = "";
  function clear() {
    version++;
    key = "";
    host.hidden = true;
    host.replaceChildren();
  }
  function action(item: Delivery, finished: boolean) {
    const row = node("div");
    const copy = node("div");
    const status = node("small");
    const title = node("strong", item.late ? t("截止后版本") : t("截止前版本"));
    title.title = item.commit;
    copy.append(
      title,
      node(
        "span",
        [
          t("第 {0} 轮", item.round),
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
    row.append(icon("PackageOpen"), copy);
    if (finished && playRound)
      row.append(
        actionButton(
          t("回放本轮"),
          () => {
            status.textContent = playRound(item.runId) ? "" : t("正在读取交付记录…");
          },
          "button",
          "CirclePlay",
        ),
      );
    row.append(button);
    return row;
  }
  function update(current: DesktopCruise | undefined, root: string | undefined, force = false) {
    if (!current || !root) return clear();
    const finished = current.status !== "running" && !current.stage?.waiting;
    const next = JSON.stringify([
      current.cruiseId,
      root,
      current.commits,
      current.status,
      finished,
      locale,
    ]);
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
        if (onTime) host.append(action(onTime, finished));
        else if (!otherProject && !after && current.commits)
          host.append(node("small", t("未确认可取出的版本，请核对提交和审查记录。")));
        if (after) host.append(action(after, finished));
        host.hidden = !host.hasChildNodes();
      })
      .catch(() => {
        if (ticket === version) clear();
      });
  }
  return { clear, update };
}
