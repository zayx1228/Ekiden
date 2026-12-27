import type { Element } from "@xmldom/xmldom";
import { z } from "zod";
import { t } from "./i18n.js";
import { columnIndex, delimitedSheet, hiddenColumns, type GridCell } from "./delimited.js";
import { partResolver, partXml, tags } from "./office-content.js";
import { officeParts } from "./office-archive.js";

export const operation = z.enum(["value", "sum", "difference", "ratio", "growth"]);
export type Operation = z.infer<typeof operation>;
const coordinate = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z]{1,3}[1-9]\d{0,6}$/)
  .refine(
    (ref) =>
      columnIndex(ref.replace(/\d+$/, "")) < 16384 && Number(ref.replace(/^[A-Z]+/, "")) <= 1048576,
  );
export const calculation = z
  .strictObject({
    source: z
      .string()
      .min(1)
      .max(4096)
      .regex(/\.(?:xlsx|csv)$/i),
    sheet: z.string().trim().min(1).max(128).optional(),
    cells: z.array(coordinate).min(1).max(64),
    operation,
  })
  .refine(
    ({ cells, operation }) =>
      new Set(cells).size === cells.length &&
      (operation === "sum" || cells.length === (operation === "value" ? 1 : 2)),
  );
export type Calculation = z.infer<typeof calculation>;

function invalid(): never {
  throw new Error(t("无法确认单元格中的数字。请检查工作表、单元格和公式的缓存值。"));
}
function hidden(el: Element) {
  return ["1", "true"].includes(el.getAttribute("hidden") ?? "");
}

export async function numericBook(source: string, data: Buffer, consume?: (bytes: number) => void) {
  if (/\.csv$/i.test(source)) {
    const table = delimitedSheet(
      new TextDecoder("utf-8", { fatal: true }).decode(data),
      ",",
      source,
    );
    const cells = new Map<string, GridCell>();
    for (const row of table.rows)
      for (const cell of row.cells.values()) cells.set(cell.address, cell);
    return {
      names: [] as string[],
      get(name?: string) {
        if (name) invalid();
        return cells;
      },
    };
  }
  const parts = await officeParts("xlsx", data, () => false, consume);
  const book = "xl/workbook.xml";
  const map = new Map<string, string>();
  const resolve = partResolver(parts, book);
  for (const el of tags(partXml(parts, book), "sheet")) {
    if (["hidden", "veryHidden"].includes(el.getAttribute("state") ?? "")) continue;
    const name = el.getAttribute("name");
    if (!name || map.has(name)) invalid();
    const path = resolve(el.getAttribute("r:id") || invalid());
    if (!/^xl\/worksheets\/sheet\d+\.xml$/.test(path)) invalid();
    map.set(name, path);
  }
  if (!map.size) invalid();
  const styles = parts["xl/styles.xml"] ? partXml(parts, "xl/styles.xml") : undefined;
  const cellXfs = styles && tags(styles, "cellXfs")[0];
  const formats = cellXfs
    ? tags(cellXfs, "xf").map((x) => Number(x.getAttribute("numFmtId") || 0))
    : [0];
  const custom = new Map(
    styles
      ? tags(styles, "numFmt").map((el) => [
          Number(el.getAttribute("numFmtId")),
          el.getAttribute("formatCode") ?? "",
        ])
      : [],
  );
  // Only numeric formats are eligible. A date serial, time or unknown
  // number format must not quietly become a sales quantity.
  function isNumeric(index: number) {
    const type = formats[index];
    if (type === undefined || !Number.isInteger(type) || type < 0) return false;
    const code = custom.get(type);
    if (code !== undefined)
      return (
        /[0#?]/.test(code) &&
        !/[ymdhs@]/i.test(code.replace(/"[^"]*"|\\.|\[(?:Red|Blue|Green|Black|Color\d+)\]/gi, ""))
      );
    return type <= 13 || (type >= 37 && type <= 44) || type === 48;
  }
  const loaded = new Map<string, Map<string, GridCell>>();
  return {
    names: [...map.keys()],
    get(name?: string) {
      const key = name ?? (map.size === 1 ? [...map.keys()][0]! : invalid());
      const cached = loaded.get(key);
      if (cached) return cached;
      const page = partXml(parts, map.get(key) ?? invalid());
      const cells = new Map<string, GridCell>();
      const columns = hiddenColumns(
        tags(page, "col")
          .filter(hidden)
          .map((col) => [Number(col.getAttribute("min")), Number(col.getAttribute("max"))]),
      );
      for (const row of tags(page, "row")) {
        if (hidden(row)) continue;
        for (const cell of tags(row, "c")) {
          const address = cell.getAttribute("r");
          const match = address?.match(/^([A-Z]{1,3})([1-9]\d*)$/);
          if (!address || !match || !["", "n"].includes(cell.getAttribute("t") ?? "")) continue;
          if (row.hasAttribute("r") && row.getAttribute("r") !== match[2]) invalid();
          const col = columnIndex(match[1]!);
          if (col >= columns.length || columns[col]) continue;
          if (!isNumeric(Number(cell.getAttribute("s") || 0))) continue;
          const formula = tags(cell, "f")[0];
          const value = tags(cell, "v")[0]?.textContent;
          if (!value || value.length > 64 || (formula && !formula.textContent)) continue;
          if (cells.has(address) || cells.size >= 60000) invalid();
          cells.set(address, {
            address,
            value,
            ...(formula && { formula: "=" + formula.textContent!.slice(0, 240) }),
          });
        }
      }
      loaded.set(key, cells);
      return cells;
    },
  };
}

function decimal(input: string) {
  const value = input.trim();
  const match = /^([+-]?)(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?(?:[Ee]([+-]?\d{1,2}))?([%％]?)$/.exec(
    value,
  );
  if (!match || value.length > 64) invalid();
  const digits = match[2]!.replaceAll(",", "") + (match[3] ?? "");
  const scale = (match[3]?.length ?? 0) - Number(match[4] ?? 0) + (match[5] ? 2 : 0);
  if (Math.abs(scale) > 40 || digits.length > 32) invalid();
  const numerator = BigInt(digits) * (match[1] === "-" ? -1n : 1n);
  return {
    n: numerator * 10n ** BigInt(Math.max(0, -scale)),
    d: 10n ** BigInt(Math.max(0, scale)),
  };
}

// Use exact decimal ratios until rounding once at the precision of the
// target. A spreadsheet formula is never evaluated, only its saved value.
export function calculate(
  book: Awaited<ReturnType<typeof numericBook>>,
  calc: Calculation,
  format: string,
) {
  const sheet = book.get(calc.sheet);
  const inputs = calc.cells.map((ref) => sheet.get(ref) ?? invalid());
  const values = inputs.map((cell) => decimal(cell.value));
  const den = values.reduce((max, v) => (max > v.d ? max : v.d), 1n);
  const amounts = values.map((v) => v.n * (den / v.d));
  const a = amounts[0]!,
    b = amounts[1]!;
  const ratio = calc.operation === "ratio" || calc.operation === "growth";
  const denominator = ratio ? b : den;
  if (!denominator) throw new Error(t("分母为零，无法联动。"));
  let sum =
    calc.operation === "sum"
      ? amounts.reduce((a, b) => a + b, 0n)
      : calc.operation === "difference" || calc.operation === "growth"
        ? a - b
        : a;
  const percent = format.match(/[%％]$/)?.[0] ?? "";
  const precision = format.split(".")[1]?.replace(/[%％]$/, "").length ?? 0;
  if (precision > 10 || format.length > 32) invalid();
  if (percent) sum *= 100n;
  const negative = sum < 0n !== denominator < 0n;
  const positive = denominator < 0n ? -denominator : denominator;
  const abs = (sum < 0n ? -sum : sum) * 10n ** BigInt(precision);
  const digits = ((abs + positive / 2n) / positive).toString().padStart(precision + 1, "0");
  const whole = digits.slice(0, digits.length - precision);
  const integer = format.includes(",") ? whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",") : whole;
  const sign = negative && /[1-9]/.test(digits) ? "-" : format.startsWith("+") ? "+" : "";
  const value = sign + integer + (precision ? "." + digits.slice(-precision) : "") + percent;
  if (value.length > 32) invalid();
  return { value, inputs };
}
