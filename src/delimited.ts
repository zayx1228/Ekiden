import { t } from "./i18n.js";
export interface GridCell {
  address: string;
  value: string;
  formula?: string;
}
export interface Sheet {
  name: string;
  rows: { id: number; cells: Map<number, GridCell> }[];
  width: number;
  /** Zero-based sheet columns, without hidden columns. Keep original addresses. */
  columns?: number[];
  limited: boolean;
}
export function hiddenColumns(spans: Iterable<readonly [number, number]>) {
  const hidden = new Uint8Array(maxColumns);
  for (const [first, last] of spans) {
    if (
      !Number.isInteger(first) ||
      !Number.isInteger(last) ||
      first < 1 ||
      last < first ||
      first > maxColumns
    )
      continue;
    hidden.fill(1, first - 1, Math.min(last, maxColumns));
  }
  return hidden;
}
export const maxCells = 60000;
export const maxColumns = 1024;

export function columnName(index: number) {
  let name = "";
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26))
    name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  return name;
}

export function columnIndex(ref: string) {
  let result = 0;
  for (const c of ref) result = result * 26 + c.charCodeAt(0) - 64;
  return result - 1;
}

// Keep quoted delimiters, doubled quotes and embedded newlines. CSV formula-like
// strings stay literal, including values beginning with "=" or "+".
export function delimitedSheet(text: string, separator: string, name: string): Sheet {
  const rows: Sheet["rows"] = [];
  const source = text.replace(/^\uFEFF/, "");
  let column = 0,
    start = 0,
    quoted = false,
    value = "",
    width = 0,
    total = 0,
    limited = false;
  let cells = new Map<number, GridCell>();
  const finish = () => {
    if (column >= maxColumns) limited = true;
    else if (value !== "")
      cells.set(column, { address: columnName(column) + (rows.length + 1), value });
    value = "";
    column++;
    total++;
  };
  for (let i = 0; i < source.length; i++) {
    if (total >= maxCells) {
      limited = true;
      break;
    }
    const c = source[i];
    if (c === '"') {
      if (quoted && source[i + 1] === '"') {
        value += '"';
        i++;
      } else if (quoted || i === start) quoted = !quoted;
      else value += c;
    } else if (!quoted && (c === separator || c === "\n" || c === "\r")) {
      finish();
      if (c !== separator) {
        if (c === "\r" && source[i + 1] === "\n") i++;
        width = Math.max(width, column);
        rows.push({ id: rows.length + 1, cells });
        cells = new Map();
        column = 0;
      }
      start = i + 1;
    } else value += c;
  }
  if (quoted) throw new Error(t("表格引号未闭合，请查看源码。"));
  if (value || column > 0) {
    finish();
    width = Math.max(width, column);
    rows.push({ id: rows.length + 1, cells });
  }
  return { rows, width: Math.min(width, maxColumns), name, limited };
}
