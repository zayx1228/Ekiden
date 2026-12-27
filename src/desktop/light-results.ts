/// <reference lib="dom" />
import { t, locale } from "../i18n.js";
import type { DesktopApi, RunDetail } from "./contracts.js";
import { element, node, actionButton, iconButton } from "./elements.js";
import { kindTitle } from "./light-view.js";
import { primaryOutput, filePurpose } from "./workspace-layout.js";
import { errorMessage } from "./ui-text.js";

export function mountLightResults(
  api: DesktopApi,
  host: {
    open(path: string, automatic?: boolean): void;
    revise(): void;
    approve(id: string): void;
    error(error: unknown): void;
  },
) {
  const panel = element("light-results");
  let key = "";
  let version = 0;
  const previewed = new Set<string>();
  function update(view: RunDetail | undefined, root: string | undefined, readonly: boolean) {
    const task = view?.light;
    const next = JSON.stringify([view?.id, view?.status, root, readonly, locale]);
    if (next === key) return;
    key = next;
    const current = ++version;
    panel.replaceChildren();
    panel.hidden = true;
    if (!task || !view || view.fork?.pending || !root || view.status === "running") return;
    panel.hidden = false;
    const heading = node("header");
    const title = node(
      "strong",
      task.trial
        ? view.status === "succeeded" && !view.trialReadOnly && !readonly
          ? t("试稿 · 待确认")
          : t("试稿")
        : kindTitle(task.kind),
    );
    const results = node("div");
    const reveal = (path: string) => void api.revealEntry({ root, path }).catch(host.error);
    let read = 0;
    const fileButton = (file: { name: string; path: string }) => {
      const type = filePurpose(file.path);
      return actionButton(
        file.name,
        () => host.open(file.path),
        "result-file",
        type === "sheet" ? "Sheet" : type === "deck" ? "Presentation" : "FileText",
      );
    };
    async function list() {
      const request = ++read;
      try {
        const { names, complete } = await api.resultFiles(root!);
        if (version !== current || request !== read) return;
        const rows = names.map((name) => ({ name, path: "Results/" + name }));
        const path =
          task &&
          primaryOutput(
            rows.map((file) => file.path),
            task.kind,
            task.trial,
          );
        rows.sort((a, b) => Number(b.path === path) - Number(a.path === path));
        results.replaceChildren(...rows.slice(0, 12).map(fileButton));
        if (view?.status === "succeeded" && task && !readonly && !previewed.has(view.id)) {
          if (path) {
            previewed.add(view.id);
            host.open(path, true);
          }
        }
        if (!rows.length && complete)
          results.append(
            node("p", t("成果目录里还没有文件，请核对回复或告诉 Agent 需要的文件格式。")),
          );
        if (rows.length > 12 || !complete)
          results.append(actionButton(t("查看全部文件"), () => reveal("Results")));
      } catch (error) {
        if (version === current && request === read) results.textContent = errorMessage(error);
      }
    }
    const sources = node("div");
    sources.className = "result-sources";
    sources.hidden = true;
    const access = actionButton(
      t("资料副本 · {0}", task.count),
      async () => {
        sources.hidden = !sources.hidden;
        access.ariaExpanded = String(!sources.hidden);
        if (sources.hidden || sources.childElementCount) return;
        try {
          const { entries } = await api.files("Inputs", root);
          if (version !== current) return;
          const inputs = entries.filter((f) => f.kind === "file" && !f.name.startsWith("."));
          sources.replaceChildren(
            ...inputs.slice(0, 12).map(fileButton),
            actionButton(t("打开资料文件夹"), () => reveal("Inputs"), "button mini", "FolderOpen"),
          );
        } catch (error) {
          if (version === current) sources.textContent = errorMessage(error);
        }
      },
      "button mini",
    );
    access.ariaExpanded = "false";
    heading.append(
      title,
      ...(task.count ? [access] : []),
      iconButton(t("在文件管理器中查看成果"), "FolderOpen", () => reveal("Results")),
      iconButton(t("刷新成果"), "RotateCw", () => void list()),
    );
    panel.append(heading, sources, results);
    void list();
    if (view.status === "succeeded" && task.trial && !readonly) {
      const actions = node("footer");
      if (view.trialReadOnly)
        panel.append(node("p", t("上次交接请求只读。请先让 Agent 根据意见调整试稿。")));
      actions.append(actionButton(t("调整试稿"), host.revise));
      if (!view.trialReadOnly)
        actions.append(
          actionButton(t("确认试稿，继续全部"), () => host.approve(view.id), "primary"),
        );
      panel.append(actions);
    }
  }
  return { update };
}
