/// <reference lib="dom" />
import { t } from "../i18n.js";
import type { DesktopApi } from "./contracts.js";
import type { Operation, Calculation } from "../data-values.js";
import type { Estimate, DataView } from "../data-references.js";
import type { GridCell } from "../delimited.js";
import { field, sheet, confirmAction } from "./sheet.js";
import { node, actionButton, iconButton } from "./elements.js";
import { errorMessage } from "./ui-text.js";

const changed = (row: Estimate) => !!row.next && row.value !== row.next;
export function sourceNotice(rows: Estimate[]) {
  const updates = rows.filter(changed);
  const count = updates.length;
  const failed = rows.filter((row) => row.error).length;
  return [
    count &&
      t("{0} 个文件中的 {1} 个数字有更新", new Set(updates.map((r) => r.target)).size, count),
    failed && t("{0} 处来源需要核对", failed),
  ]
    .filter(Boolean)
    .join(" · ");
}
function place(path: string, page: number) {
  return /\.pptx$/i.test(path) ? t("第 {0} 页", page) : t("第 {0} 行", page);
}
function operationName(operation: Operation) {
  return {
    value: t("直接引用"),
    sum: t("合计"),
    difference: t("相减 · A − B"),
    ratio: t("占比 · A ÷ B"),
    growth: t("增长率 · (A − B) ÷ B"),
  }[operation];
}
function inputList(inputs: GridCell[]) {
  const list = node("div");
  list.className = "cell-proof";
  for (const row of inputs) {
    const line = node("div");
    line.append(node("code", row.address), node("span", row.value));
    if (row.formula) line.append(node("small", row.formula + " · " + t("Excel 保存值")));
    list.append(line);
  }
  return list;
}

export interface SourceHost {
  valid(root: string, files: string[]): boolean;
  updated(root: string, files: string[]): void;
}

async function allTables(api: DesktopApi, root: string) {
  const [files, inputs] = await Promise.all([
    api.fileIndex(root).catch(() => []),
    api
      .files("", root)
      .then(async (directory) =>
        directory.entries.some((f) => f.kind === "directory" && f.name === "Inputs")
          ? (await api.files("Inputs", root)).entries
              .filter((f) => f.kind === "file")
              .map((f) => f.path)
          : [],
      )
      .catch(() => []),
  ]);
  return [...new Set([...inputs, ...files])].filter((name) => /\.(?:csv|xlsx)$/i.test(name));
}

function bind(
  api: DesktopApi,
  root: string,
  doc: NonNullable<DataView["target"]>,
  host: SourceHost,
  refresh: () => void,
  index?: number,
  prior?: Estimate,
) {
  const { dialog, body, footer, status, run } = sheet(
    t("关联数据来源"),
    t("选择一个数字和它的计算方式。结果与原文一致才可以关联。"),
  );
  const number = node("select");
  const { path: target, revision, facts } = doc;
  number.replaceChildren(
    ...facts.map(
      (f) =>
        new Option(
          place(target, f.page) + " · " + f.left + "［" + f.value + "］" + f.right,
          String(f.index),
        ),
    ),
  );
  if (index !== undefined) number.value = String(index);
  else if (prior) {
    // An external edit invalidates old coordinates. Never default to the
    // first matching number when rebinding a stale reference.
    number.prepend(new Option(t("请重新选择原文中的数字"), ""));
    number.value = "";
  }
  const source = node("select");
  const tab = node("select");
  const tabField = field(t("工作表"), tab);
  tabField.hidden = true;
  const formula = node("select");
  for (const op of ["value", "growth", "sum", "difference", "ratio"] as const)
    formula.add(new Option(operationName(op), op));
  const cells = node("input");
  cells.type = "text";
  cells.spellcheck = false;
  cells.placeholder = "B3, B2";
  if (prior) {
    formula.value = prior.calc.operation;
    cells.value = prior.calc.cells.join(", ");
  }
  const proof = node("div");
  const sources = field(t("来源文件"), source);
  body.append(
    field(t("文中的数字"), number),
    sources,
    tabField,
    field(t("计算方式"), formula),
    field(t("单元格"), cells, t("按计算顺序填写，逗号分隔。增长率先填本期，再填上期。")),
    proof,
  );
  let token: string | undefined;
  const clear = () => {
    token = undefined;
    proof.replaceChildren();
    status.textContent = "";
    submit.textContent = t("核对数字");
    submit.disabled = !number.value || !source.value || !cells.value.trim();
  };
  const selectTab = async () => {
    clear();
    tab.replaceChildren();
    tabField.hidden = true;
    if (/\.xlsx$/i.test(source.value)) {
      const data = await api.linkedData({ action: "sheets", root, source: source.value });
      for (const name of data.sheets ?? []) tab.add(new Option(name, name));
      if (source.value === prior?.calc.source && prior.calc.sheet) tab.value = prior.calc.sheet;
      tabField.hidden = !tab.length;
    }
  };
  const submit = actionButton(
    t("核对数字"),
    () =>
      void run(async () => {
        if (!host.valid(root, [source.value, target]))
          throw new Error(t("请先保存相关文件，并确认仍在同一项目。"));
        const calc: Calculation = {
          source: source.value,
          operation: formula.value as Operation,
          cells: cells.value
            .toUpperCase()
            .trim()
            .split(/[,，\s]+/),
          ...(tab.value && { sheet: tab.value }),
        };
        if (
          calc.cells.length > 64 ||
          !calc.cells.every((c) => /^[A-Z]{1,3}[1-9]\d{0,6}$/.test(c)) ||
          calc.cells.length !== new Set(calc.cells).size ||
          (calc.operation !== "sum" && calc.cells.length !== (calc.operation === "value" ? 1 : 2))
        )
          throw new Error(t("请核对单元格数量和地址。每个地址只填一次。"));
        const base = {
          root,
          target,
          revision,
          index: Number(number.value),
          calc,
          ...(prior && { replaces: prior.id }),
        };
        if (token) {
          await api.linkedData({ action: "link", ...base, token });
          dialog.close();
          refresh();
          host.updated(root, []);
          return;
        }
        const { preview } = await api.linkedData({ action: "estimate", ...base });
        if (!preview) return;
        const expected = facts[base.index]!.value;
        const match = preview.value === expected;
        proof.replaceChildren(
          inputList(preview.inputs),
          node("strong", t("计算结果 {0} · 原文 {1}", preview.value, expected)),
        );
        if (match) {
          token = preview.token;
          submit.textContent = t("确认关联");
        } else status.textContent = t("结果不匹配，请检查来源。");
        proof.scrollIntoView({ block: "nearest" });
      }),
    "primary",
  );
  footer.append(
    actionButton(t("取消"), () => dialog.close()),
    submit,
  );
  source.onchange = () => void run(selectTab);
  number.onchange = formula.onchange = tab.onchange = cells.oninput = clear;
  void run(async () => {
    const choices = await allTables(api, root);
    for (const path of choices) source.add(new Option(path, path));
    if (prior && choices.includes(prior.calc.source)) source.value = prior.calc.source;
    await selectTab();
    if (!choices.length) status.textContent = t("项目里没有可读取的 CSV 或 Excel 文件。");
  });
}

export function showSources(
  api: DesktopApi,
  root: string,
  host: SourceHost,
  path?: string,
  id?: string,
) {
  const { dialog, body, footer, run, status } = sheet(
    t("数据来源"),
    path ?? t("核对项目中受影响的数字，再选择要更新的内容。"),
  );
  dialog.classList.add("source-sheet");
  let view: DataView = { rows: [] };
  const request = async () => {
    status.textContent = t("正在核对来源…");
    view = await api.linkedData({ action: "inspect", root, ...(path && { target: path }) });
    if (dialog.open) render();
  };
  const refresh = () => void run(request);
  function render() {
    status.textContent = "";
    const selected = new Set<Estimate>();
    const { target, rows } = view;
    const affected = rows.filter((row) => row.error || changed(row));
    const visible = rows
      .filter((row) => !path || row.target === path || affected.includes(row))
      .sort(
        (a, b) =>
          Number(b.id === id) - Number(a.id === id) || Number(changed(b)) - Number(changed(a)),
      );
    body.replaceChildren();
    const apply = actionButton(
      t("更新已选数字"),
      () =>
        void run(async () => {
          const picked = [...selected];
          const files = [...new Set(picked.map((row) => row.target))];
          if (!host.valid(root, files.concat(picked.map((row) => row.calc.source))))
            throw new Error(t("请先保存相关文件，并确认仍在同一项目。"));
          if (
            !(await confirmAction(
              t("更新已选数字"),
              t("直接更新以下文件中的 {0} 个数字，保留其他内容。", picked.length) +
                "\n" +
                files.join("\n"),
              t("确认更新"),
            ))
          )
            return;
          try {
            await api.linkedData({
              action: "update",
              root,
              changes: picked.map((row) => ({ id: row.id, token: row.token! })),
            });
            await request();
            status.textContent = t("已更新 {0} 个数字", picked.length);
          } catch (error) {
            await request();
            throw new Error(errorMessage(error) + " · " + t("已重新核对磁盘文件。"), {
              cause: error,
            });
          } finally {
            host.updated(root, files);
          }
        }),
      "primary",
    );
    const sync = () => {
      apply.disabled = !selected.size;
      apply.textContent = selected.size ? t("更新 {0} 个数字", selected.size) : t("更新已选数字");
    };
    footer.replaceChildren(iconButton(t("刷新"), "RotateCw", refresh));
    if (target?.facts.length) {
      const link = actionButton(
        t("关联数字"),
        () => bind(api, root, target, host, refresh),
        "button",
        "Link2",
      );
      footer.append(link);
    }
    if (affected.some(changed)) footer.append(apply);
    if (!visible.length)
      body.append(
        node(
          "p",
          target?.facts.length
            ? t("尚未关联数字。选择原文中的数字，再指定表格来源。")
            : t("暂无可以关联的数字。"),
        ),
      );
    else
      body.append(
        node("p", sourceNotice(affected) || t("已核对 {0} 个数字的来源", visible.length)),
      );
    for (const row of visible) {
      const block = node("div");
      block.className = "source-reference";
      if (changed(row)) {
        const choice = node("input");
        choice.type = "checkbox";
        choice.ariaLabel =
          t("更新 {0}", row.value) + " · " + row.target + " · " + place(row.target, row.page);
        choice.checked = !id || row.id === id;
        if (choice.checked) selected.add(row);
        choice.onchange = () => {
          if (choice.checked) selected.add(row);
          else selected.delete(row);
          sync();
        };
        block.append(choice);
      }
      const detail = node("details");
      detail.open = row.id === id || visible.length === 1;
      const summary = node("summary");
      const info = node("div");
      const prior = row.value;
      const indicator = changed(row) ? prior + " → " + row.next : prior;
      const label = node("strong", indicator);
      label.className = row.error ? "invalid" : changed(row) ? "change" : "verified";
      const loc = [row.target, place(row.target, row.page)].join(" · ");
      const proof = [row.calc.source, row.calc.sheet, row.calc.cells.join(", ")]
        .filter(Boolean)
        .join(" · ");
      info.append(label, node("small", loc), node("small", proof));
      summary.append(info);
      detail.append(summary);
      const fact =
        target?.path === row.target && target.revision === row.revision && target.facts[row.index];
      if (fact) {
        const context = node("p");
        context.append(fact.left, node("strong", fact.value), fact.right);
        detail.append(context);
      }
      detail.append(
        node(
          "p",
          [
            operationName(row.calc.operation),
            row.author ? t("来源由 {0} 声明", row.author.agent) : t("手动关联"),
          ].join(" · "),
        ),
      );
      if (row.inputs) detail.append(inputList(row.inputs));
      if (row.error) detail.append(node("p", row.error));
      const menu = node("div");
      menu.className = "inline-actions";
      if (target?.path === row.target && target.facts.length)
        menu.append(
          actionButton(t("重新关联"), () =>
            bind(
              api,
              root,
              target,
              host,
              refresh,
              target.revision === row.revision ? row.index : undefined,
              row,
            ),
          ),
        );
      menu.append(
        actionButton(
          t("解除关联"),
          () =>
            void run(async () => {
              if (!(await confirmAction(t("解除关联"), loc + " · " + indicator, t("解除关联"))))
                return;
              await api.linkedData({ action: "remove", root, id: row.id });
              host.updated(root, []);
              await request();
            }),
        ),
      );
      detail.append(menu);
      block.append(detail);
      body.append(block);
    }
    sync();
  }
  refresh();
}
