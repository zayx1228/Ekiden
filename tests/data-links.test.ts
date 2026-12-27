import { expect, it, onTestFinished } from "vitest";
import { XMLSerializer } from "@xmldom/xmldom";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  realpathSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  linkSync,
} from "node:fs";
import { zipSync, unzipSync } from "fflate";
import { Store } from "../src/store.js";
import { workspaceKey } from "../src/workspace.js";
import { linkedData, dataStamp, importReferences } from "../src/data-links.js";
import { calculation, numericBook, calculate } from "../src/data-values.js";
import { dataTarget } from "../src/data-targets.js";
import { partXml } from "../src/office-content.js";
import type { DataRequest } from "../src/data-references.js";

it.each([
  "<root key=private />",
  "<root><x></root>",
  "<root>&private;</root>",
  "<!DOCTYPE root><root />",
  "<root/><other/>",
])("rejects malformed or unsafe Office XML without relaying parser output (%#)", (xml) => {
  expect(() => partXml({ part: xml }, "part")).toThrow(/^Invalid Office document$/);
});

it("round-trips valid Office XML containing a replacement character", () => {
  const part = new XMLSerializer().serializeToString(
    partXml({ part: "<t>x&#xFFFD;y</t>" }, "part"),
  );
  expect(partXml({ part }, "part").documentElement.textContent).toBe("x\uFFFDy");
  expect(() => partXml({ part: "<t x=1>\uFFFD</t>" }, "part")).toThrow(/^Invalid Office document$/);
});

const ask = (source: string, cells: string[], operation: string) =>
  calculation.parse({ source, cells, operation });
const source = "Inputs/sales.csv",
  target = "Results/report.md",
  deck = "Results/talk.pptx";
const csv = 'Name,Sales\r\n"Prior, year",1000\r\n"This\nyear","1,326"\r\n';
const title = "Sales rose by 32.6%";
const report = "\uFEFF# Sales\r\n" + title + "\r\nOther: 32.6%\r\n";
const calc = ask(source, ["B3", "B2"], "growth");
const zip = (parts: Record<string, string>) =>
  Buffer.from(
    zipSync(Object.fromEntries(Object.entries(parts).map(([p, t]) => [p, Buffer.from(t)]))),
  );
const rel = (path: string) =>
  '<Relationships><Relationship Id="rId1" Target="' + path + '"/></Relationships>';
function slides(extra: Record<string, string> = {}) {
  return zip({
    "ppt/presentation.xml":
      '<p:presentation xmlns:p="p" xmlns:r="r"><p:sldIdLst><p:sldId r:id="rId1"/></p:sldIdLst></p:presentation>',
    "ppt/_rels/presentation.xml.rels": rel("slides/slide4.xml"),
    "ppt/slides/slide4.xml":
      '<p:sld xmlns:p="p" xmlns:a="a"><a:p><a:r><a:rPr sz="2300"/><a:t>' +
      title +
      "</a:t></a:r></a:p></p:sld>",
    "ppt/media/image1.png": "opaque",
    ...extra,
  });
}

function setup() {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "linked-"));
  mkdirSync(join(root, "Inputs"));
  mkdirSync(join(root, "Results"));
  const store = new Store(join(root, "state"));
  onTestFinished(() => {
    store.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 6 });
  });
  const signal = AbortSignal.timeout(15000);
  const write = (path: string, bytes: string | Buffer) => writeFileSync(join(root, path), bytes);
  const read = (path: string) => readFileSync(join(root, path));
  const send = (request: DataRequest) => linkedData(store, request, signal);
  write(source, csv);
  write(target, report);
  write(deck, slides());
  const task = randomUUID();
  const submit = (refs: unknown[]) => {
    write("Results/.sources-" + task + ".json", JSON.stringify(refs));
    return importReferences(root, task, "opencode", store, signal);
  };
  return { root, task, store, write, read, send, submit };
}

it("binds only explicit, unambiguous references and refreshes selected facts without changing other content", async () => {
  const { root, task, store, write, read, send, submit } = setup();
  const record = { ...calc, target, value: "32.6%" };
  expect(await submit([record])).toBe(0);
  expect(await submit([record, { ...record, target: deck }, { ...record, page: 2 }])).toBe(2);
  const original = await dataStamp(store, root);
  write(source, csv.replace("1,326", "1,342"));
  expect(await dataStamp(store, root)).not.toEqual(original);
  const { rows } = await send({ action: "inspect", root });
  expect(rows.map((row) => row.next)).toEqual(["34.2%", "34.2%"]);
  expect(rows[0]?.author).toEqual({ agent: "opencode", task });
  expect(rows[0]?.inputs?.[0]?.address).toBe("B3");
  const change = (ext: string) =>
    rows.filter((r) => r.target.endsWith(ext)).map(({ id, token }) => ({ id, token: token! }));
  await send({ action: "update", root, changes: change("md") });
  expect(read(target).toString()).toBe(report.replace("32.6%", "34.2%"));
  expect(Buffer.from(unzipSync(read(deck))["ppt/slides/slide4.xml"]!).toString()).toContain(
    "32.6%",
  );
  await send({ action: "update", root, changes: change("pptx") });
  const archive = unzipSync(read(deck));
  expect(Buffer.from(archive["ppt/slides/slide4.xml"]!).toString()).toContain(
    'sz="2300"/><a:t>Sales rose by 34.2%',
  );
  expect(Buffer.from(archive["ppt/media/image1.png"]!).toString()).toBe("opaque");
  expect((await send({ action: "inspect", root })).rows.every((r) => r.next === r.value)).toBe(
    true,
  );
  expect(store.references(workspaceKey(root))).toHaveLength(2);
  await expect(send({ action: "update", root, changes: change("md") })).rejects.toThrow();
});

it("checks manual links, rejects stale previews, missing cells and concurrent edits", async () => {
  const { root, send, write, read } = setup();
  const doc = (await send({ action: "inspect", root, target })).target!;
  const base = { root, target, revision: doc.revision, calc, index: 0 };
  const preview = (await send({ ...base, action: "estimate" })).preview!;
  expect(preview.value).toBe("32.6%");
  await send({ ...base, action: "link", token: preview.token });
  const before = await send({ root, action: "inspect" });
  const changes = before.rows.map((row) => ({ id: row.id, token: row.token! }));
  write(source, csv.replace("1,326", "1,300"));
  await expect(send({ action: "update", root, changes })).rejects.toThrow();
  await expect(send({ ...base, action: "link", token: preview.token })).rejects.toThrow();
  await expect(
    send({ ...base, action: "estimate", calc: { ...calc, cells: ["X1", "X3"] } }),
  ).rejects.toThrow();
  write(target, "user edit\n" + report);
  expect((await send({ root, action: "inspect" })).rows[0]?.error).toBeTruthy();
  expect(read(target).toString()).toBe("user edit\n" + report);
  await send({ root, action: "remove", id: changes[0]!.id });
  expect((await send({ root, action: "inspect" })).rows).toHaveLength(0);
});

it("moves one stale link and never overwrites another source by accident", async () => {
  const { root, send, write } = setup();
  const bind = async (index: number, replaces?: string) => {
    const revision = (await send({ action: "inspect", root, target })).target!.revision;
    const base = { root, target, revision, calc, index, ...(replaces && { replaces }) };
    const preview = (await send({ ...base, action: "estimate" })).preview!;
    await send({ ...base, action: "link", token: preview.token });
  };
  await bind(0);
  const first = (await send({ root, action: "inspect" })).rows[0]!;
  await expect(bind(0)).rejects.toThrow();
  write(target, "A 9\n" + report);
  await bind(1, first.id);
  await expect(bind(2, first.id)).rejects.toThrow();
  const rows = (await send({ root, action: "inspect" })).rows;
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ index: 1, next: "32.6%" });
  await bind(2);
  await expect(bind(2, rows[0]!.id)).rejects.toThrow();
  expect((await send({ root, action: "inspect" })).rows).toHaveLength(2);
});

it("does not open unrelated files on refresh and keeps unresolved sources in the project view", async () => {
  const { root, submit, send, write } = setup();
  expect(await submit([{ ...calc, target, value: "32.6%", page: 2 }])).toBe(1);
  const background = { action: "inspect" as const, root, target: deck, onlyLinked: true };
  write(deck, Buffer.from("not a PowerPoint file"));
  const report = await send(background);
  expect(report.target).toBeUndefined();
  expect(report.rows[0]?.next).toBe("32.6%");
  await expect(send({ ...background, onlyLinked: false })).rejects.toThrow();
  write(target, "\0");
  expect((await send({ ...background, target })).rows[0]?.error).toBeTruthy();
});

it("refuses unsafe metadata, duplicate claims, linked targets and signed Office packages", async () => {
  const { root, send, write, submit } = setup();
  const rec = { target, page: 2, ...calc, value: "32.6%" };
  for (const source of ["../secret.csv", "Inputs/../secret.csv", "Inputs/nul.csv"]) {
    expect(await submit([{ ...rec, source }])).toBe(0);
  }
  expect(await submit([{ ...rec, value: "32%" }])).toBe(0);
  expect(await submit([rec, rec])).toBe(0);
  expect(await submit([rec])).toBe(1);
  write(source, csv.replace("1,326", "1,227"));
  const changes = (await send({ action: "inspect", root })).rows.map(({ id, token }) => ({
    id,
    token: token!,
  }));
  linkSync(join(root, target), join(root, "other.md"));
  await expect(send({ action: "update", root, changes })).rejects.toThrow();
  await expect(dataTarget(deck, slides({ "_xmlsignatures/sig1.xml": "signed" }))).rejects.toThrow();
});

it("matches nested outputs but never portions of a number split across slide runs", async () => {
  const { root, submit, write, send, read } = setup();
  mkdirSync(join(root, "Results", "final"));
  const nested = "Results/final/report.md";
  write(nested, report);
  const rec = { target: nested, page: 2, ...calc, value: "32.6%" };
  expect(await submit([{ ...rec, target: "Results/final/../report.md" }])).toBe(0);
  expect(await submit([rec])).toBe(1);
  write(source, csv.replace("1,326", "1,332"));
  const { rows } = await send({ action: "inspect", root });
  await send({
    action: "update",
    root,
    changes: rows.map(({ id, token }) => ({ id, token: token! })),
  });
  expect(read(nested).toString()).toBe(report.replace("32.6%", "33.2%"));
  const doc = slides({
    "ppt/slides/slide4.xml":
      '<p:sld xmlns:p="p" xmlns:a="a"><a:p>' +
      ["12.", "", "25", "% and 45", "", "%", " so 52,", "000 and 14.6%"]
        .map((text) => "<a:r><a:t>" + text + "</a:t></a:r>")
        .join("") +
      "</a:p></p:sld>",
  });
  const parsed = await dataTarget(deck, doc);
  expect(parsed.facts.map((f) => f.value)).toEqual(["14.6%"]);
  const updated = parsed.replace(new Map([[0, "16.2%"]]));
  expect((await dataTarget(deck, updated)).facts[0]?.value).toBe("16.2%");
});

it("uses cached Excel values without executing formulas or reading hidden columns", async () => {
  const sheet = "Totals";
  const book = await numericBook(
    "sales.xlsx",
    zip({
      "xl/workbook.xml":
        '<workbook xmlns:r="r"><sheets><sheet name="Totals" r:id="rId1"/></sheets></workbook>',
      "xl/_rels/workbook.xml.rels": rel("worksheets/sheet1.xml"),
      "xl/styles.xml":
        '<styleSheet><numFmts><numFmt numFmtId="166" formatCode="yyyy-mm-dd"/><numFmt numFmtId="167" formatCode="#,##0.00"/></numFmts><cellXfs><xf numFmtId="0"/><xf numFmtId="166"/><xf numFmtId="167"/></cellXfs></styleSheet>',
      "xl/worksheets/sheet1.xml":
        '<worksheet><cols><col min="2" max="2" hidden="1"/></cols><sheetData><row r="1"><c r="A1"><f>SUM(C1:C2)</f><v>1.005</v></c><c r="B1"><v>8</v></c><c r="C1"><f>3+1</f></c><c r="D1" s="1"><v>44444</v></c><c r="E1" s="2"><v>44444</v></c><c r="F1" s="8"><v>44444</v></c></row></sheetData></worksheet>',
    }),
  );
  const get = (key: string) =>
    calculate(book, { ...ask("sales.xlsx", [key], "value"), sheet }, "0.00");
  expect(get("A1")).toMatchObject({ value: "1.01", inputs: [{ formula: "=SUM(C1:C2)" }] });
  expect(() => get("B1")).toThrow();
  expect(() => get("C1")).toThrow();
  expect(() => get("D1")).toThrow();
  expect(get("E1").value).toBe("44444.00");
  expect(() => get("F1")).toThrow();
});

it("uses exact ratios, keeps formatting, and skips Markdown metadata, markup and code", async () => {
  const book = await numericBook(source, Buffer.from("0,100,1000,-2.334,7.5%,=1+1"));
  const compute = (ids: string[], op: string, format: string) =>
    calculate(book, ask(source, ids, op), format).value;
  expect(compute(["B1", "C1"], "sum", "1,000.00")).toBe("1,100.00");
  expect(compute(["B1", "C1"], "ratio", "0.0%")).toBe("10.0%");
  expect(compute(["D1", "B1"], "difference", "0.00")).toBe("-102.33");
  expect(compute(["E1"], "value", "0.00％")).toBe("7.50％");
  expect(() => compute(["C1", "A1"], "ratio", "0.0")).toThrow();
  expect(() => compute(["F1"], "value", "2")).toThrow();
  const example = "---\ncount: 1\n---\n[2](url)\n~~~\n3\n~~~\nGrowth 4.5% and 6.";
  const { facts, replace } = await dataTarget(target, Buffer.from(example));
  expect(facts.map((item) => item.value)).toEqual(["4.5%", "6"]);
  expect(
    replace(
      new Map([
        [0, "123.5%"],
        [1, "17"],
      ]),
    ).toString(),
  ).toContain("Growth 123.5% and 17.");
});
