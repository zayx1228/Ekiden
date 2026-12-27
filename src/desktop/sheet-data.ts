import { t } from "../i18n.js";
import {
  attr,
  child,
  children,
  descendants,
  first,
  numberAttr,
  readXml,
  relationships,
  relationId,
  type Parts,
} from "./office-xml.js";

import {
  hiddenColumns,
  columnIndex,
  columnName,
  maxColumns,
  maxCells,
  type GridCell,
  type Sheet,
} from "../delimited.js";
export { columnName, delimitedSheet, type GridCell, type Sheet } from "../delimited.js";
export interface Workbook {
  names: string[];
  sheet: (index: number) => Sheet;
}

// A workbook may refer to one large shared string thousands of times. Keep
// complete values for comparison, but never copy them into every grid node.
export function gridText(value: string, limit = 512) {
  if (value.length <= limit) return value;
  const end = value.charCodeAt(limit - 1);
  return value.slice(0, end >= 0xd800 && end <= 0xdbff ? limit - 1 : limit) + "…";
}
export function cellChanged(cell: GridCell, before: GridCell | undefined) {
  return cell.value !== (before?.value ?? "") || cell.formula !== before?.formula;
}

export { hiddenColumns } from "../delimited.js";

function displayNumber(raw: string, format: number, date1904: boolean) {
  const n = Number(raw);
  if (!raw || !Number.isFinite(n)) return raw;
  if (format === 9 || format === 10) return (n * 100).toFixed(format === 9 ? 0 : 2) + "%";
  if (format >= 14 && format <= 17 && n >= 0 && n < 2958466) {
    if (!date1904 && Math.floor(n) === 60) return "1900-02-29";
    const base = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, n < 60 ? 31 : 30);
    return new Date(base + Math.floor(n) * 86400000).toISOString().slice(0, 10);
  }
  return raw;
}

export function workbook(parts: Parts): Workbook {
  const key = "xl/workbook.xml";
  const rels = relationships(parts, key);
  const book = readXml(parts, key);
  const date1904 = ["1", "true"].includes(attr(child(book, "workbookPr"), "date1904"));
  const sheets = descendants(book, "sheet").flatMap((item) => {
    if (["hidden", "veryHidden"].includes(attr(item, "state"))) return [];
    const path = rels.get(relationId(item));
    return path?.startsWith("xl/worksheets/") ? [{ name: attr(item, "name"), path }] : [];
  });
  const strings = children(readXml(parts, "xl/sharedStrings.xml"), "si").map((item) =>
    descendants(item, "t")
      .map((run) => run.textContent)
      .join(""),
  );
  const styles = children(first(readXml(parts, "xl/styles.xml"), "cellXfs"), "xf").map((x) =>
    numberAttr(x, "numFmtId"),
  );
  if (!sheets.length) throw new Error(t("此文件没有可见的工作表。"));
  return {
    names: sheets.map((s) => s.name),
    sheet(index) {
      const entry = sheets[index]!;
      const rows: Sheet["rows"] = [];
      let width = 0,
        total = 0,
        limited = false;
      const page = readXml(parts, entry.path);
      const hidden = hiddenColumns(
        children(page, "cols").flatMap((cols) =>
          children(cols, "col")
            .filter((col) => ["true", "1"].includes(attr(col, "hidden")))
            .map((col) => [numberAttr(col, "min"), numberAttr(col, "max")] as const),
        ),
      );
      const data = first(page, "sheetData");
      for (const row of children(data, "row")) {
        if (["1", "true"].includes(attr(row, "hidden"))) continue;
        const id = numberAttr(row, "r", rows.length + 1);
        if (!Number.isSafeInteger(id) || id < 1 || id > 1048576) continue;
        const cells = new Map<number, GridCell>();
        let next = 0;
        for (const cell of children(row, "c")) {
          if (++total > maxCells) {
            limited = true;
            break;
          }
          const ref = attr(cell, "r").match(/^([A-Z]{1,3})\d+$/);
          const column = ref ? columnIndex(ref[1]!) : next;
          next = column + 1;
          if (column < 0 || column >= maxColumns) {
            limited = true;
            continue;
          }
          if (hidden[column]) continue;
          const raw = child(cell, "v")?.textContent || "";
          const formula = child(cell, "f")?.textContent;
          const type = attr(cell, "t");
          const value =
            type === "s"
              ? raw && (strings[Number(raw)] ?? "")
              : type === "b"
                ? raw === "1"
                  ? "TRUE"
                  : "FALSE"
                : type === "inlineStr"
                  ? descendants(cell, "t")
                      .map((item) => item.textContent)
                      .join("")
                  : type === "" || type === "n"
                    ? displayNumber(raw, styles[numberAttr(cell, "s")] ?? 0, date1904)
                    : raw;
          if (!value && !formula) continue;
          width = Math.max(width, next);
          cells.set(column, {
            address: columnName(column) + id,
            value,
            ...(formula && { formula: "=" + formula }),
          });
        }
        if (cells.size) rows.push({ id, cells });
        if (total > maxCells) break;
      }
      const columns = Array.from({ length: width }, (_, i) => i).filter((n) => !hidden[n]);
      return { rows, width: columns.length, columns, name: entry.name, limited };
    },
  };
}
