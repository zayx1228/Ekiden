import { randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import { z } from "zod";
import { t } from "./i18n.js";
import type { Store } from "./store.js";
import { workspaceKey } from "./workspace.js";
import { hashData, localData } from "./project-data.js";
import { readablePath, replaceVerifiedFile, windowsPathAlias } from "./project-files.js";
import { dataTarget } from "./data-targets.js";
import { numericBook, calculate, calculation, type Calculation } from "./data-values.js";
import {
  attribution,
  type Reference,
  type Estimate,
  type DataRequest,
  type DataView,
} from "./data-references.js";

function stale(): never {
  throw new Error(t("文件或关联已变化，请刷新后重新核对。"));
}
function mismatch(): never {
  throw new Error(t("计算结果与原文不一致，无法确认来源。"));
}
function checked(path: string) {
  if (path.split("/").some(windowsPathAlias)) throw new Error(t("无效的项目路径。"));
  return path;
}
const same = (a: string, b: string) => workspaceKey(a) === workspaceKey(b);
const digest = (value: unknown) => hashData(JSON.stringify(value));

function inspection(root: string, signal: AbortSignal) {
  let budget = 64 * 1024 * 1024;
  let expanded = 96 * 1024 * 1024;
  function consume(bytes: number) {
    signal.throwIfAborted();
    expanded -= bytes;
    if (expanded < 0) throw new Error(t("关联文件过多或过大。"));
  }
  const documents = new Map<string, ReturnType<typeof dataTarget>>();
  const books = new Map<string, ReturnType<typeof source>>();
  async function read(path: string) {
    if (budget < 1 || documents.size + books.size >= 32) throw new Error(t("关联文件过多或过大。"));
    const bytes = await localData(root, checked(path), signal, Math.min(budget, 24 * 1024 * 1024));
    budget -= bytes.length;
    return bytes;
  }
  function document(path: string) {
    if (!documents.has(path))
      documents.set(
        path,
        read(path).then((data) => dataTarget(path, data, consume)),
      );
    return documents.get(path)!;
  }
  async function source(path: string) {
    const bytes = await read(path);
    return { book: await numericBook(path, bytes, consume), revision: hashData(bytes) };
  }
  function book(path: string) {
    if (!books.has(path)) books.set(path, source(path));
    return books.get(path)!;
  }
  async function prove(
    target: string,
    index: number,
    revision: string,
    calc: Calculation,
    original?: Reference,
  ) {
    const file = await document(target);
    const fact = file.facts[index];
    if (!fact || revision !== file.revision || (original && fact.value !== original.value)) stale();
    const data = await book(calc.source);
    const { value, inputs } = calculate(data.book, calc, original?.format ?? fact.value);
    const token = digest([target, index, revision, calc, original?.id, data.revision, value]);
    const sheet = calc.sheet ?? data.book.names[0];
    return { value, inputs, token, fact, calc: { ...calc, ...(sheet && { sheet }) } };
  }
  async function estimate(row: Reference): Promise<Estimate> {
    try {
      const { value, inputs, token } = await prove(
        row.target,
        row.index,
        row.revision,
        row.calc,
        row,
      );
      return { ...row, next: value, inputs, token };
    } catch (error) {
      signal.throwIfAborted();
      return { ...row, error: error instanceof Error ? error.message : t("无法确认来源。") };
    }
  }
  return { document, book, prove, estimate };
}

function checkLinks(rows: Reference[]) {
  if (rows.length > 256) throw new Error(t("每个项目最多关联 256 个数字。"));
  if (new Set(rows.flatMap((r) => [r.target, r.calc.source])).size > 32)
    throw new Error(t("关联文件过多或过大。"));
}

/** Import only an agent's explicit, unique claims from this task's own
 * metadata. A coincidental match in a spreadsheet never creates a link. */
export async function importReferences(
  root: string,
  task: string,
  agent: string,
  store: Store,
  signal: AbortSignal,
) {
  const key = workspaceKey(root);
  const path = "Results/.sources-" + z.uuid().parse(task) + ".json";
  const bytes = await localData(root, path, signal, 96 * 1024).catch(() => undefined);
  if (!bytes) {
    signal.throwIfAborted();
    return 0;
  }
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return 0;
  }
  const parsed = attribution.safeParse(value);
  if (!parsed.success) return 0;
  const inspector = inspection(root, signal);
  const rows = store.references(key);
  const candidates = new Map<string, Reference | null>();
  for (const { target, page, value, ...args } of parsed.data) {
    signal.throwIfAborted();
    try {
      const calc = calculation.parse(args);
      const file = await inspector.document(target);
      const matches = file.facts.filter((f) => f.value === value && (!page || f.page === page));
      if (matches.length !== 1) continue;
      const index = matches[0]!.index;
      if (
        rows.some(
          (row) =>
            row.index === index &&
            same(row.target, target) &&
            (!row.author || row.revision === file.revision),
        )
      )
        continue;
      const verified = await inspector.prove(target, index, file.revision, calc);
      if (verified.value !== value) continue;
      const slot = JSON.stringify([workspaceKey(target), index]);
      candidates.set(
        slot,
        candidates.has(slot)
          ? null
          : {
              id: randomUUID(),
              target,
              index,
              page: verified.fact.page,
              value,
              format: value,
              calc: verified.calc,
              revision: file.revision,
              author: { agent, task },
            },
      );
    } catch {
      signal.throwIfAborted();
    }
  }
  const add = [...candidates.values()].filter((row) => row !== null);
  if (!add.length) return 0;
  const next = rows
    .filter(
      (row) => !add.some((other) => same(row.target, other.target) && row.index === other.index),
    )
    .concat(add);
  signal.throwIfAborted();
  checkLinks(next);
  store.saveReferences(key, next);
  return add.length;
}

export async function linkedData(
  store: Store,
  request: DataRequest,
  signal: AbortSignal,
): Promise<DataView> {
  const { root } = request;
  const key = workspaceKey(root);
  const rows = store.references(key);
  const inspector = inspection(root, signal);
  switch (request.action) {
    case "sheets":
      return { rows: [], sheets: (await inspector.book(request.source)).book.names };
    case "estimate":
    case "link": {
      const { target, index, revision, calc, replaces } = request;
      const prior = replaces && rows.find((r) => r.id === replaces && same(r.target, target));
      if (replaces && !prior) stale();
      if (
        rows.some((row) => same(row.target, target) && row.index === index && row.id !== replaces)
      )
        throw new Error(t("这里已有关联。请从原记录选择重新关联。"));
      const {
        inputs,
        value,
        token: proof,
        fact,
        calc: verified,
      } = await inspector.prove(target, index, revision, calc);
      const token = digest([proof, prior]);
      if (request.action === "estimate") return { rows: [], preview: { value, inputs, token } };
      if (request.token !== token) stale();
      if (value !== fact.value) mismatch();
      const filtered = rows.filter((r) => r.id !== replaces);
      filtered.push({
        id: randomUUID(),
        target,
        index,
        page: fact.page,
        value,
        format: value,
        revision,
        calc: verified,
      });
      checkLinks(filtered);
      if (
        hashData(await localData(root, target, signal)) !== revision ||
        hashData(await localData(root, calc.source, signal)) !==
          (await inspector.book(calc.source)).revision
      )
        stale();
      signal.throwIfAborted();
      store.saveReferences(key, filtered);
      return { rows: [] };
    }
    case "remove": {
      store.saveReferences(
        key,
        rows.filter((row) => row.id !== request.id),
      );
      return { rows: [] };
    }
    case "inspect": {
      const view: DataView = { rows: [] };
      const target = request.target;
      if (target && (!request.onlyLinked || rows.some((r) => same(r.target, target)))) {
        try {
          const { revision, facts } = await inspector.document(target);
          view.target = { path: target, revision, facts };
        } catch (error) {
          signal.throwIfAborted();
          // Background refresh still reports broken links per row. Only
          // explicit inspection should fail on an unsupported open document.
          if (!request.onlyLinked) throw error;
        }
      }
      for (const row of rows) {
        signal.throwIfAborted();
        view.rows.push(await inspector.estimate(row));
      }
      return view;
    }
    case "update": {
      const changes = new Map<string, Map<number, string>>();
      const expected = new Map<string, string>();
      for (const { id, token } of request.changes) {
        const row = rows.find((row) => row.id === id);
        if (!row) stale();
        const result = await inspector.estimate(row);
        if (!result.next || result.token !== token || result.value === result.next) stale();
        const patch = changes.get(row.target) ?? new Map<number, string>();
        patch.set(row.index, result.next);
        changes.set(row.target, patch);
        expected.set(row.calc.source, (await inspector.book(row.calc.source)).revision);
      }
      const staged = [];
      for (const [target, patch] of changes) {
        const file = await inspector.document(target);
        const replacement = file.replace(patch);
        const revised = await dataTarget(target, replacement);
        if (
          file.facts.length !== revised.facts.length ||
          file.facts.some((f) => revised.facts[f.index]?.value !== (patch.get(f.index) ?? f.value))
        )
          stale();
        if (/^Inputs\//i.test(target)) throw new Error(t("不会改写原始资料。"));
        const path = await readablePath(root, checked(target));
        const stat = await lstat(path, { bigint: true });
        if (stat.nlink !== 1n || !stat.isFile()) stale();
        staged.push({ file, patch, target, path, stat, replacement, revision: revised.revision });
      }
      for (const [source, hash] of expected) {
        if (hashData(await localData(root, source, signal)) !== hash) stale();
      }
      // All outputs and their input hashes are checked before the first
      // write. A late external edit stops the batch without overwriting it.
      for (const { target, path, file, stat } of staged) {
        if (
          hashData(await localData(root, target, signal)) !== file.revision ||
          (await lstat(path, { bigint: true })).ino !== stat.ino
        )
          stale();
      }
      for (const { file, patch, target, path, stat, replacement, revision } of staged) {
        signal.throwIfAborted();
        await replaceVerifiedFile(path, Number(stat.mode), replacement, async () => {
          const latest = await lstat(path, { bigint: true });
          if (
            latest.dev !== stat.dev ||
            latest.ino !== stat.ino ||
            latest.nlink !== 1n ||
            latest.mode !== stat.mode ||
            hashData(await localData(root, target, signal)) !== file.revision
          )
            stale();
          const sources = new Set(
            rows
              .filter((row) => row.target === target && patch.has(row.index))
              .map((row) => row.calc.source),
          );
          for (const source of sources) {
            if (hashData(await localData(root, source, signal)) !== expected.get(source)) stale();
          }
          signal.throwIfAborted();
        });
        for (const row of rows) {
          if (!same(row.target, target) || row.revision !== file.revision) continue;
          row.revision = revision;
          row.value = patch.get(row.index) ?? row.value;
        }
        store.saveReferences(key, rows);
      }
      return { rows: [] };
    }
  }
}

// Poll metadata only while the project is open. Re-read content on change,
// and always recompute from the files when confirming an update.
export async function dataStamp(store: Store, root: string) {
  const rows = store.references(workspaceKey(root));
  if (!rows.length) return "";
  const paths = new Set(rows.flatMap((row) => [row.target, row.calc.source]));
  const stats = await Promise.all(
    [...paths].map(async (path) => {
      try {
        const s = await lstat(await readablePath(root, checked(path)), { bigint: true });
        return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join("-");
      } catch {
        return "";
      }
    }),
  );
  return digest([rows, stats]);
}
