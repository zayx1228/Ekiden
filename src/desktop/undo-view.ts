/// <reference lib="dom" />
import { t } from "../i18n.js";
import type { DesktopApi } from "./contracts.js";
import { actionButton, node } from "./elements.js";
import { sheet, confirmAction } from "./sheet.js";
import { renderDiff } from "./diff-navigation.js";

export function undoResult(api: DesktopApi, id: string) {
  const { dialog, body, footer, status, run, report } = sheet(
    t("按需求撤销"),
    t("先在独立工作区验证。确认后只增加一条本地提交，保留其他改动。"),
  );
  dialog.classList.add("undo-sheet");
  const tasks = node("details");
  const paths = node("details");
  const result = node("div");
  const picked = new Set([id]);
  let files: string[] | undefined;
  let token: string | undefined;
  let caution = "";
  const preview = actionButton(t("重新预览"), () => void inspect());
  const apply = actionButton(
    t("确认撤销"),
    async () => {
      const current = token;
      if (
        !current ||
        !(await confirmAction(
          t("确认撤销"),
          t("将预览中的改动应用到当前分支。此操作不会推送到远程。") + caution,
          t("应用到本地"),
        ))
      )
        return;
      void run(async () => {
        reset();
        status.textContent = t("正在应用…");
        const commit = await api.acceptUndo(current);
        body.replaceChildren(node("strong", t("已创建本地提交 · {0}", commit.slice(0, 8))));
        footer.replaceChildren(actionButton(t("完成"), () => dialog.close(), "primary"));
        report();
      });
    },
    "primary",
  );
  apply.disabled = true;
  footer.append(preview, apply);
  body.append(tasks, paths, result);
  function reset() {
    token = undefined;
    caution = "";
    apply.disabled = true;
    preview.disabled = !picked.size || picked.size > 32 || files?.length === 0;
    result.replaceChildren();
    report();
    if (picked.size > 32) status.textContent = t("一次最多可选择 32 项需求。");
  }
  function checkbox(
    target: HTMLElement,
    label: string,
    value: boolean,
    toggle: (state: boolean) => void,
  ) {
    const line = node("label");
    line.className = "option-line";
    const input = node("input");
    input.type = "checkbox";
    input.checked = value;
    input.onchange = () => toggle(input.checked);
    line.append(input, node("span", label));
    target.append(line);
  }
  function inspect(commands?: string) {
    return run(async () => {
      reset();
      status.textContent = t("正在独立工作区验证…");
      const view = await api.previewUndo({
        ids: [...picked],
        ...(files && { paths: files }),
        ...(commands && { commands }),
      });
      report();
      tasks.open = false;
      const summary = node("summary");
      const caption = () =>
        (summary.textContent = t(
          "涉及 {0} 个文件，选中 {1} 个",
          view.paths.length,
          files?.length ?? view.paths.length,
        ));
      caption();
      paths.replaceChildren(summary);
      for (const path of view.paths)
        checkbox(paths, path, !files || files.includes(path), (on) => {
          const selected = new Set(files ?? view.paths);
          if (on) selected.add(path);
          else selected.delete(path);
          files = Array.from(selected);
          reset();
          caption();
        });
      paths.open = view.conflicts.length > 0;
      result.append(node("p", t("当前分支 {0} · {1}", view.branch, view.head.slice(0, 8))));
      if (view.overlaps.length) {
        const later = node("details");
        later.append(
          node("summary", t("后续修改过相同文件的提交")),
          node("p", view.overlaps.join("\n")),
        );
        result.append(later);
      }
      const risk = view.references;
      if (risk && (risk.hits.length || risk.partial)) {
        const notice = node("div");
        notice.className = "reference-risk";
        if (risk.hits.length) {
          notice.append(
            node("strong", t("以下文件可能仍在引用将删除的内容")),
            node("p", risk.hits.join("\n")),
          );
          caution =
            "\n" + t("请确认已核对可能受影响的引用。") + "\n" + risk.hits.slice(0, 3).join("\n");
        }
        if (risk.partial)
          notice.append(node("small", t("未能检查全部引用，请同时核对功能或运行项目检查。")));
        result.append(notice);
      }
      for (const check of view.checks) result.append(node("small", check));
      if (view.blockers.length) {
        const error = node("p", [...view.blockers, ...view.conflicts].join("\n"));
        error.className = "undo-blocker";
        result.append(error);
      }
      if (view.suite && !commands && !view.conflicts.length) {
        const configured = view.suite;
        result.append(
          actionButton(t("额外运行项目检查"), async () => {
            if (
              await confirmAction(
                t("在独立工作区运行以下命令？"),
                configured.commands,
                t("运行检查"),
              )
            )
              void inspect(configured.digest);
          }),
        );
      }
      if (view.patch) {
        const parts = view.patch.split(/^(?=diff --git )/m);
        if (parts.length !== view.changed.length)
          result.append(node("p", view.changed.join("\n")), renderDiff(view.patch).pre);
        else
          parts.forEach((patch, index) => {
            const panel = node("details");
            panel.open = parts.length <= 4 || index === 0;
            const title = node("summary", view.changed[index]!);
            const render = () => {
              if (panel.open && panel.children.length === 1) panel.append(renderDiff(patch).pre);
            };
            panel.append(title);
            panel.ontoggle = render;
            render();
            result.append(panel);
          });
      }
      token = view.token;
      apply.disabled = !token;
    });
  }
  preview.disabled = true;
  status.textContent = t("正在读取…");
  void api
    .undoChoices(id)
    .then((rows) => {
      if (!dialog.open) return;
      const title = node("summary");
      const summary = () => {
        const selected = rows.filter((row) => picked.has(row.id));
        title.textContent =
          selected.length === 1
            ? t("第 {0} 轮", selected[0]!.round) + " · " + selected[0]!.title.split(/\r?\n/)[0]
            : t("撤销 {0} 项需求", picked.size);
      };
      summary();
      tasks.append(title);
      for (const row of rows)
        checkbox(
          tasks,
          t("第 {0} 轮", row.round) + " · " + row.title + " · " + row.commit.slice(0, 8),
          row.id === id,
          (on) => {
            if (on) picked.add(row.id);
            else picked.delete(row.id);
            files = undefined;
            paths.replaceChildren();
            reset();
            summary();
          },
        );
      return inspect();
    })
    .catch(report);
}
