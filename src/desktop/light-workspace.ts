import { randomUUID } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { basename, extname, join, isAbsolute, relative } from "node:path";
import { z } from "zod";
import { t } from "../i18n.js";
import { lightRequest, type LightFile, type LightKind } from "../light-task.js";
import { git, supportedPart } from "./project.js";

const maxBytes = 256 * 1024 * 1024;
const fileIds = lightRequest.shape.files;
interface Source extends LightFile {
  path: string;
  identity: BigIntStats;
}
const unsafe =
  /^(?:\.|~\$|AGENTS\.md$|CLAUDE\.md$|GEMINI\.md$|SKILL\.md$|ekiden\.json$|(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$))|[. ]$|[<>"|?*\u202a-\u202e\u2066-\u2069]/iu;
function sourceError() {
  return new Error(t("请选择普通资料文件。不能使用文件夹、链接、隐藏文件或 Agent 配置。"));
}
function same(a: BigIntStats, b: BigIntStats) {
  return (
    b.isFile() &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}
async function inspect(path: string): Promise<Source> {
  const name = basename(path);
  if (!isAbsolute(path) || !supportedPart(name) || unsafe.test(name)) throw sourceError();
  const identity = await lstat(path, { bigint: true });
  if (!identity.isFile() || identity.isSymbolicLink() || relative(path, await realpath(path)))
    throw sourceError();
  return { path, name, id: randomUUID(), size: Number(identity.size), identity };
}
function checkTotal(entries: Source[]) {
  if (entries.length > 200 || entries.reduce((n, row) => n + row.size, 0) > maxBytes)
    throw new Error(t("一次最多选择 200 个文件，总计不超过 256 MB。"));
}

async function copy(entry: Source, target: string, signal: AbortSignal) {
  const source = await open(entry.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  const changed = () => new Error(t("资料已更改，请重新选择文件。"));
  try {
    if (!same(entry.identity, await source.stat({ bigint: true }))) throw changed();
    const output = await open(target, "wx", 0o600);
    try {
      const chunk = Buffer.alloc(Math.min(entry.size, 512 * 1024));
      let remaining = entry.size;
      while (remaining) {
        signal.throwIfAborted();
        const { bytesRead } = await source.read(chunk, 0, Math.min(remaining, chunk.length), null);
        if (!bytesRead) throw changed();
        await output.writeFile(chunk.subarray(0, bytesRead), { signal });
        remaining -= bytesRead;
      }
      if (!same(entry.identity, await source.stat({ bigint: true }))) throw changed();
    } finally {
      await output.close();
    }
  } finally {
    await source.close();
  }
}

function label(kind: LightKind) {
  return {
    deck: t("演示文稿"),
    sheet: t("数据表格"),
    writing: t("文稿"),
    rename: t("文件整理"),
    other: t("轻任务"),
  }[kind];
}

/** Local dates match the rest of the desktop. Exclusive mkdir also handles
 * two windows starting a task with the same suggested name. */
async function createFolder(base: string, kind: LightKind, signal: AbortSignal) {
  const date = new Date();
  const pair = (n: number) => String(n).padStart(2, "0");
  const stamp =
    [date.getFullYear(), pair(date.getMonth() + 1), pair(date.getDate())].join("-") +
    " " +
    pair(date.getHours()) +
    "." +
    pair(date.getMinutes());
  for (let n = 1; ; n++) {
    signal.throwIfAborted();
    const path = join(base, label(kind) + " " + stamp + (n === 1 ? "" : " (" + n + ")"));
    try {
      await mkdir(path, { mode: 0o700 });
      return path;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
}

/** Owned by one window. Only a native picker or a trusted preload drop may
 * add source paths. Renderer submissions can name only the resulting IDs. */
export class LightSources {
  private readonly files = new Map<string, Source>();
  private busy = false;
  private generation = 0;
  constructor(public destination: string) {}
  clear() {
    this.generation++;
    this.files.clear();
  }
  async add(value: unknown) {
    const paths = z.array(z.string().min(1).max(32768)).max(200).parse(value);
    const generation = this.generation;
    if (this.busy) throw new Error(t("正在准备工作副本…"));
    const batch: Source[] = [];
    for (const path of new Set(paths)) {
      const item = await inspect(path);
      if (generation !== this.generation) return this.list();
      batch.push(item);
    }
    if (this.busy) throw new Error(t("正在准备工作副本…"));
    // No awaits between taking the snapshot and publishing this batch.
    const current = [...this.files.values()];
    const selected = new Set(current.map((row) => row.path));
    const names = new Set(current.map((row) => row.name.normalize("NFC").toLowerCase()));
    const added: Source[] = [];
    for (const entry of batch) {
      const path = entry.path;
      if (selected.has(path)) continue;
      const ext = extname(entry.name);
      let index = 1;
      while (names.has(entry.name.normalize("NFC").toLowerCase()))
        entry.name = basename(path, ext) + " (" + ++index + ")" + ext;
      names.add(entry.name.normalize("NFC").toLowerCase());
      added.push(entry);
    }
    checkTotal([...current, ...added]);
    for (const item of added) this.files.set(item.id, item);
    return this.list();
  }
  list(): LightFile[] {
    return Array.from(this.files.values(), ({ id, name, size }) => ({ id, name, size }));
  }
  remove(value: unknown) {
    this.files.delete(z.uuid().parse(value));
    return this.list();
  }
  async create(ids: string[], kind: LightKind, signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.busy) throw new Error(t("正在准备工作副本…"));
    if (
      process.env.GIT_DIR ||
      process.env.GIT_WORK_TREE ||
      process.env.GIT_INDEX_FILE ||
      process.env.GIT_COMMON_DIR ||
      process.env.GIT_OBJECT_DIRECTORY ||
      process.env.GIT_NAMESPACE
    )
      throw new Error(t("当前 Git 环境指定了外部工作目录，无法安全创建工作副本。"));
    const selected = fileIds.parse(ids).map((id) => this.files.get(id));
    const entries = selected.filter((row): row is Source => !!row);
    if (entries.length !== selected.length || new Set(ids).size !== ids.length)
      throw new Error(t("资料已更改，请重新选择文件。"));
    if (!entries.length && kind === "rename") throw sourceError();
    this.busy = true;
    try {
      const folder = this.destination;
      await mkdir(folder, { recursive: true, mode: 0o700 });
      const base = await realpath(folder);
      if (relative(base, folder)) throw sourceError();
      const path = await createFolder(base, kind, signal);
      const created = await lstat(path, { bigint: true });
      try {
        await git(path, ["init", "--quiet", "--template=", "--initial-branch=main"], signal);
        await mkdir(join(path, "Inputs"));
        await mkdir(join(path, "Results"));
        await mkdir(join(path, ".git", "info"), { recursive: true });
        await writeFile(join(path, ".git", "info", "exclude"), "/Inputs/\n", { flag: "wx" });
        await git(
          path,
          [
            "-c",
            "core.hooksPath=.git/no-hooks",
            "-c",
            "commit.gpgSign=false",
            "-c",
            "user.name=Ekiden",
            "-c",
            "user.email=ekiden@localhost",
            "commit",
            "--quiet",
            "--allow-empty",
            "-m",
            "Start local task",
          ],
          signal,
        );
        for (const item of entries) {
          signal.throwIfAborted();
          await copy(item, join(path, "Inputs", item.name), signal);
        }
        signal.throwIfAborted();
        return path;
      } catch (error) {
        // Only this private, newly created, never-opened directory is ours.
        const current = await lstat(path, { bigint: true }).catch(() => undefined);
        if (
          relative(base, path) === basename(path) &&
          current?.isDirectory() &&
          current.dev === created.dev &&
          current.ino === created.ino &&
          (await realpath(path).catch(() => undefined)) === path
        )
          await rm(path, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
        throw error;
      }
    } finally {
      this.busy = false;
    }
  }
}
