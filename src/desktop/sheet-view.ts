import { t } from "../i18n.js";
import { iconButton, node } from "./elements.js";
import {
  gridText,
  cellChanged,
  columnName,
  type GridCell,
  type Sheet,
  type Workbook,
} from "./sheet-data.js";
import { unavailable, type ArtifactPosition } from "./artifact-navigation.js";

const rowsPerPage = 100,
  columnsPerPage = 30;

function cellValue(cell: GridCell | undefined, limit = 4096) {
  if (!cell) return "";
  const value = gridText(cell.value, limit);
  return cell.formula ? gridText(cell.formula, limit) + " → " + (value || t("无缓存结果")) : value;
}

export function sheetView(book: Workbook, position: ArtifactPosition, previous?: Workbook) {
  const root = node("div");
  root.className = "artifact-view sheet-view";
  const formula = node("div");
  formula.className = "sheet-formula";
  const viewport = node("div");
  viewport.className = "sheet-viewport";
  const footer = node("div");
  footer.className = "artifact-toolbar";
  const list = node("select");
  list.ariaLabel = t("工作表");
  for (const [i, name] of book.names.entries()) {
    const option = node("option", name);
    option.value = String(i);
    list.append(option);
  }
  list.onchange = () => {
    position.row = position.column = 0;
    select(Number(list.value));
  };
  let selected: HTMLElement | undefined;
  function select(index: number) {
    position.index = index;
    list.value = String(index);
    const title = node("span", book.names[index]);
    title.className = "sheet-title";
    footer.replaceChildren(book.names.length > 1 ? list : title);
    try {
      const sheet = book.sheet(index);
      const oldIndex = previous?.names.indexOf(sheet.name) ?? -1;
      let before: Sheet | undefined;
      if (oldIndex >= 0)
        try {
          before = previous?.sheet(oldIndex);
        } catch {
          /* comparison is optional */
        }
      grid(sheet, before);
    } catch {
      viewport.replaceChildren(unavailable());
      formula.replaceChildren();
    }
  }
  function grid(sheet: Sheet, before?: Sheet) {
    const prior = new Map(before?.rows.map((row) => [row.id, row.cells]));
    const table = node("table");
    table.dataset.artifact = sheet.name;
    table.className = "sheet-grid";
    table.ariaLabel = sheet.name;
    const update = (td: HTMLElement, cell: GridCell, old?: GridCell) => {
      if (selected) selected.removeAttribute("aria-selected");
      selected = td;
      td.setAttribute("aria-selected", "true");
      const line = node("span", cellValue(cell) || t("空白"));
      line.title = line.textContent ?? "";
      formula.replaceChildren(node("strong", cell.address), line);
      if (cell.formula) line.title += " · " + t("显示原文件的缓存值，不重新计算公式。");
      if (td.dataset.changed) {
        const former = node("del", t("之前为 {0}", cellValue(old) || t("空白")));
        former.title = former.textContent ?? "";
        formula.append(former);
      }
    };
    function page() {
      formula.replaceChildren(node("span", t("选择单元格查看地址、公式和文件中的值。")));
      selected = undefined;
      viewport.replaceChildren(table);
      viewport.scrollTop = viewport.scrollLeft = 0;
      table.replaceChildren();
      const header = node("tr");
      header.append(node("th"));
      const start = position.column;
      const stop = Math.min(start + columnsPerPage, sheet.width);
      const columns = Array.from(
        { length: stop - start },
        (_, n) => sheet.columns?.[n + start] ?? n + start,
      );
      for (const c of columns) header.append(node("th", columnName(c)));
      const head = node("thead");
      head.append(header);
      table.append(head);
      const body = node("tbody");
      let changes = 0;
      for (const row of sheet.rows.slice(position.row, position.row + rowsPerPage)) {
        const tr = node("tr");
        tr.append(node("th", String(row.id)));
        for (const c of columns) {
          const cell = row.cells.get(c) ?? { address: columnName(c) + row.id, value: "" };
          const td = node("td", gridText(cell.value || cell.formula || ""));
          const old = prior.get(row.id)?.get(c);
          td.dataset.cell = cell.address;
          if (cell.formula) td.dataset.formula = gridText(cell.formula);
          if (before && cellChanged(cell, old)) {
            td.dataset.changed = "true";
            changes++;
          }
          td.title = cell.address + "  " + cellValue(cell, 512);
          td.tabIndex = c === columns[0] && !body.children.length ? 0 : -1;
          td.onfocus = () => {
            const tab = table.querySelector<HTMLElement>('td[tabindex="0"]');
            if (tab) tab.tabIndex = -1;
            td.tabIndex = 0;
            update(td, cell, old);
          };
          td.onclick = () => {
            td.focus();
          };
          td.onkeydown = (event) => {
            if (event.altKey || event.ctrlKey || event.metaKey) return;
            const dx = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
            const dy = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
            if (!dx && !dy) return;
            const el = body.rows[tr.sectionRowIndex + dy]?.cells[td.cellIndex + dx];
            if (el?.localName === "td") {
              event.preventDefault();
              el.focus();
            }
          };
          tr.append(td);
        }
        body.append(tr);
      }
      table.append(body);
      if (!sheet.rows.length)
        viewport.replaceChildren(unavailable(t("工作表里没有可显示的数据。")));
      while (footer.childElementCount > 1) footer.lastElementChild!.remove();
      if (sheet.limited) footer.append(node("span", t("仅显示部分数据")));
      if (changes) footer.append(node("span", t("本页 {0} 处变化", changes)));
      const row = position.row;
      const move = (key: "row" | "column", delta: number) => {
        position[key] = Math.max(0, position[key] + delta);
        page();
      };
      const addRange = (label: string, axis: "row" | "column", step: number, count: number) => {
        const group = node("div");
        group.className = "artifact-pagination";
        const prev = iconButton(axis === "row" ? t("上一页") : t("前一组列"), "ChevronLeft", () =>
          move(axis, -step),
        );
        const next = iconButton(axis === "row" ? t("下一页") : t("后一组列"), "ChevronRight", () =>
          move(axis, step),
        );
        prev.disabled = position[axis] === 0;
        next.disabled = position[axis] + step >= count;
        group.append(prev, node("span", label), next);
        footer.append(group);
      };
      if (sheet.width > columnsPerPage)
        addRange(
          columnName(columns[0]!) + "–" + columnName(columns.at(-1)!),
          "column",
          columnsPerPage,
          sheet.width,
        );
      if (sheet.rows.length > rowsPerPage)
        addRange(
          row +
            1 +
            "–" +
            Math.min(row + rowsPerPage, sheet.rows.length) +
            " / " +
            sheet.rows.length,
          "row",
          rowsPerPage,
          sheet.rows.length,
        );
      else footer.append(node("span", t("{0} 行 · {1} 列", sheet.rows.length, sheet.width)));
    }
    if (position.row >= sheet.rows.length) position.row = 0;
    if (position.column >= sheet.width) position.column = 0;
    page();
  }
  root.append(formula, viewport, footer);
  select(Math.min(book.names.length - 1, position.index));
  return root;
}
