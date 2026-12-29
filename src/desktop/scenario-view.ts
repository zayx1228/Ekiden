/// <reference lib="dom" />
import { locale, t } from "../i18n.js";
import { actionButton, node, iconButton } from "./elements.js";
import { sheet, field, confirmAction } from "./sheet.js";
import { stepName, issueText } from "./scenario-steps.js";
import type { DesktopApi } from "./contracts.js";
import type { ScenarioRequest, Scenario } from "../scenarios.js";
import { errorMessage } from "./ui-text.js";

export function scenarioPictures(item: Scenario) {
  const { dialog, body, footer } = sheet(item.name);
  dialog.classList.add("capture-sheet");
  const result = item.latest;
  let index = Math.max(0, (result?.failed?.step ?? 1) - 1);
  const render = () => {
    const step = item.steps[index]!;
    const title = node(
      "strong",
      t("第 {0} 步", index + 1) +
        " · " +
        stepName(step.action) +
        (step.agent ? " · " + step.agent : ""),
    );
    const failed = result?.failed?.step === index + 1 ? result.failed : undefined;
    body.replaceChildren(title);
    if (failed) body.append(node("p", issueText(failed.issue)));
    const media = node("div");
    media.className = "capture-comparison";
    const add = (label: string, picture?: string) => {
      if (!picture) return;
      const group = node("figure");
      const image = node("img");
      image.alt = label;
      image.src = picture;
      group.append(node("figcaption", label), image);
      media.append(group);
    };
    add(t("录制时"), item.baseline.pictures[index]);
    add(t("最近验收"), failed?.picture ?? result?.pictures[index]);
    if (media.childElementCount) body.append(media);
    else body.append(node("p", t("没有可用的截图。")));
    const back = iconButton(t("上一步"), "ChevronLeft", () => {
      index--;
      render();
    });
    back.disabled = index === 0;
    const next = iconButton(t("下一步"), "ChevronRight", () => {
      index++;
      render();
    });
    next.disabled = index === item.steps.length - 1;
    footer.replaceChildren(back, node("small", index + 1 + " / " + item.steps.length), next);
  };
  render();
}

export function showScenarios(host: HTMLElement, api: DesktopApi) {
  if (!host || api.inScenario) return;
  const title = node("div");
  title.className = "settings-subhead";
  const hint = node("p", t("在示例项目中录制。更新后首次启动时自动回放已启用的场景。"));
  const list = node("div");
  const status = node("p");
  status.role = "status";
  let busy = false;
  const change = async (request: ScenarioRequest) => {
    if (busy) return;
    busy = true;
    list.inert = record.disabled = true;
    status.textContent =
      request.action === "record" ? t("请在示例窗口演示操作。关闭窗口可取消。") : t("正在处理…");
    try {
      await api.changeScenario(request);
      await load();
    } catch (e) {
      status.textContent = errorMessage(e);
    } finally {
      busy = false;
      list.inert = record.disabled = false;
    }
  };
  const record = actionButton(
    t("录制验收场景"),
    () => {
      const { dialog, body, footer } = sheet(
        t("录制验收场景"),
        t("只在独立的示例窗口中录制，最多 24 步。保存步骤、控件位置和截图。不会调用模型。"),
      );
      const name = node("input");
      name.maxLength = 48;
      name.placeholder = t("例如，归档并恢复项目");
      const start = actionButton(
        t("开始演示"),
        () => {
          if (!name.value.trim()) return;
          dialog.close();
          void change({ action: "record", name: name.value.trim() });
        },
        "primary",
      );
      start.disabled = true;
      name.oninput = () => {
        start.disabled = !name.value.trim();
      };
      name.onkeydown = (e) => {
        if (e.key === "Enter" && !e.isComposing) start.click();
      };
      body.append(
        field(t("场景名称"), name),
        node(
          "small",
          t(
            "支持项目、会话、Agent 选择、示例文件、Git 和设置。演示时请使用按钮，完成后关闭弹窗并保存。",
          ),
        ),
      );
      footer.append(
        actionButton(t("取消"), () => dialog.close()),
        start,
      );
      name.focus();
    },
    "button",
    "CirclePlay",
  );
  title.append(node("h3", t("客户端操作")), record);
  host.replaceChildren(title, hint, status, list);
  async function load() {
    const items = await api.scenarios();
    status.textContent = "";
    list.replaceChildren();
    for (const item of items) {
      const row = node("article");
      row.className = "library-row";
      const copy = node("div");
      const latest = item.latest;
      const statusText = latest?.failed
        ? t("第 {0} 步", latest.failed.step) + " · " + issueText(latest.failed.issue)
        : latest
          ? t("通过")
          : t("待确认");
      const detail = actionButton(
        item.name,
        async () => {
          try {
            scenarioPictures(await api.scenario(item.id));
          } catch (e) {
            status.textContent = errorMessage(e);
          }
        },
        "scenario-name",
      );
      copy.append(
        detail,
        node(
          "small",
          [
            t("共 {0} 步", item.steps.length),
            statusText,
            latest && new Date(latest.at).toLocaleString(locale),
          ]
            .filter(Boolean)
            .join(" · "),
        ),
      );
      const toggle = node("input");
      toggle.type = "checkbox";
      toggle.checked = item.enabled;
      toggle.role = "switch";
      toggle.ariaLabel = toggle.title = t("更新后自动验收");
      toggle.onchange = () => {
        const enabled = toggle.checked;
        toggle.checked = !enabled;
        void change({ action: "set", id: item.id, enabled });
      };
      row.append(
        copy,
        toggle,
        actionButton(t("立即验收"), () => void change({ action: "run", id: item.id })),
        iconButton(t("删除场景"), "Trash2", async () => {
          if (await confirmAction(t("删除场景"), item.name, t("删除"), { danger: true }))
            void change({ action: "remove", id: item.id });
        }),
      );
      list.append(row);
    }
  }
  void load().catch((error) => {
    status.textContent = errorMessage(error);
  });
}
