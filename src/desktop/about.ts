import { readFile, lstat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { repository, repositoryUrl } from "../repository.js";
import type { AccountPreferences } from "../accounts.js";
import type { DataOverview, DesktopBuild, UpdateResult } from "./contracts.js";

const latest = "/releases/latest";
export const releaseUrl = repositoryUrl + latest;
const maxReleaseBytes = 256 * 1024;
const requiredAssets = [
  "Ekiden-windows-x64-setup.exe",
  "Ekiden-windows-x64.zip",
  "Ekiden-macos-arm64.zip",
  "SHA256SUMS",
  "FFmpeg-source.tar.gz",
  "Windows-installer-source.tar.gz",
];
const semver = /^(?:0|[1-9]\d{0,14})(?:\.(?:0|[1-9]\d{0,14})){2}$/;
const buildSchema = z
  .object({
    version: z.string().regex(semver),
    repository: z.literal(repository).optional(),
    revision: z
      .string()
      .regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/)
      .optional(),
    number: z.number().int().positive().max(9999999999).optional(),
    notes: z.object({ en: z.array(z.string()), "zh-CN": z.array(z.string()) }),
  })
  .transform(({ version, revision, number, notes }): DesktopBuild => ({
    version,
    edition: "public",
    ...(revision && { revision }),
    ...(number && { number }),
    notes,
    platform: process.platform + " " + process.arch,
  }));

export async function installedBuild() {
  return buildSchema.parse(
    JSON.parse(await readFile(join(import.meta.dirname, "build.json"), "utf8")),
  );
}

const marker = "<!-- ekiden-desktop -->";
const release = z.object({
  name: z.string(),
  tag_name: z.string(),
  target_commitish: z.string().regex(/^[a-f0-9]{40}$/),
  draft: z.literal(false),
  prerelease: z.literal(false),
  author: z.object({ login: z.literal("github-actions[bot]") }),
  body: z.string().startsWith(marker),
  assets: z.array(
    z.object({
      name: z.string(),
      state: z.literal("uploaded"),
      size: z.number().int().positive(),
    }),
  ),
});

function versionOrder(candidate: string, installed: string) {
  const components = installed.split(".");
  for (const [index, value] of candidate.split(".").entries()) {
    const difference = Number(value) - Number(components[index]);
    if (difference) return difference;
  }
  return 0;
}

/** Workflow numbers restart at 1 in a new repository. Compare stable product
 * versions first, then use the number only within the same release channel. */
export function compareRelease(current: DesktopBuild, value: unknown): UpdateResult {
  const parsed = release.safeParse(value);
  if (!parsed.success) return { status: "invalid" };
  const data = parsed.data;
  const assets = new Set(data.assets.map((asset) => asset.name));
  const tag = /^desktop-([1-9]\d{0,9})-([a-f0-9]{12})$/.exec(data.tag_name);
  const name = /^Ekiden v(\d+\.\d+\.\d+) · #([1-9]\d*) · ([a-f0-9]{12})$/.exec(data.name);
  if (
    !tag ||
    !name ||
    tag[1] !== name[2] ||
    tag[2] !== name[3] ||
    !data.target_commitish.startsWith(tag[2]!) ||
    !semver.test(current.version) ||
    !name[1] ||
    !semver.test(name[1]) ||
    data.body.split(/\r?\n\r?\n/, 2)[1] !==
      "Ekiden v" + name[1] + " · #" + tag[1] + " · main · " + data.target_commitish ||
    assets.size !== data.assets.length ||
    !requiredAssets.every((file) => assets.has(file))
  )
    return { status: "invalid" };

  const number = Number(tag[1]);
  const version = name[1];
  const published = { number, version };
  if (!current.number) return { ...published, status: "local" };
  const sameSource = current.edition !== "private";
  if (sameSource && number === current.number) {
    if (current.revision !== data.target_commitish || current.version !== version)
      return { status: "invalid" };
    return { ...published, status: "current" };
  }
  const order = versionOrder(version, current.version);
  if (!order && !sameSource) return { ...published, status: "other-edition" };
  return { ...published, status: (order || number - current.number) > 0 ? "available" : "ahead" };
}

async function publicUpdate(current: DesktopBuild, signal: AbortSignal): Promise<UpdateResult> {
  const response = await fetch("https://api.github.com/repos/" + repository + latest, {
    headers: { accept: "application/vnd.github+json", "user-agent": "Ekiden" },
    credentials: "omit",
    redirect: "error",
    signal,
  });
  if (
    !response.ok ||
    !response.body ||
    Number(response.headers.get("content-length")) > maxReleaseBytes
  ) {
    await response.body?.cancel();
    if (response.status === 404) return { status: "unpublished" };
    if (
      response.status === 429 ||
      (response.status === 403 && response.headers.get("x-ratelimit-remaining") === "0")
    )
      return { status: "rate-limited" };
    return { status: response.ok ? "invalid" : "unavailable" };
  }
  // Bound the decoded response as well as its advertised wire length.
  const reader = response.body.getReader();
  const buffer = Buffer.alloc(maxReleaseBytes);
  let size = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      signal.throwIfAborted();
      if (chunk.done) break;
      if (size + chunk.value.byteLength > maxReleaseBytes) return { status: "invalid" };
      buffer.set(chunk.value, size);
      size += chunk.value.byteLength;
    }
    try {
      return compareRelease(current, JSON.parse(buffer.toString("utf8", 0, size)));
    } catch {
      return { status: "invalid" };
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** Only the main process requests updates. Never pass API output, remote
 * links, login details or command errors to the renderer. */
export async function checkUpdate(
  current: DesktopBuild,
  signal: AbortSignal,
): Promise<UpdateResult> {
  try {
    signal.throwIfAborted();
    return await publicUpdate(current, signal);
  } catch {
    return { status: signal.reason?.name === "TimeoutError" ? "timeout" : "unavailable" };
  }
}

export async function dataOverview(
  directory: string,
  accounts: AccountPreferences,
): Promise<DataOverview> {
  const sizes = await Promise.all(
    ["runs.sqlite", "runs.sqlite-wal", "runs.sqlite-shm"].map(async (file) => {
      try {
        const info = await lstat(join(directory, file));
        return info.isFile() ? info.size : null;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ENOENT" && file !== "runs.sqlite"
          ? 0
          : null;
      }
    }),
  );
  return {
    directory,
    databaseBytes: sizes.includes(null)
      ? null
      : sizes.reduce<number>((total, size) => total + (size ?? 0), 0),
    accounts: Object.entries(accounts).map(([provider, pool]) => ({
      provider,
      count: pool.order.length,
      automatic: pool.automatic,
    })),
  };
}

/** The renderer chooses a resource, never an arbitrary path or URL. */
export function guideEntry(name: unknown, language: "en" | "zh-CN") {
  const key = z.enum(["manual", "setup", "privacy", "security", "changes", "licenses"]).parse(name);
  const file = {
    manual: "index",
    setup: "docs/guide/quickstart",
    privacy: "PRIVACY",
    security: "SECURITY",
    changes: "CHANGELOG",
    licenses: "docs/guide/licenses",
  }[key];
  return file + (language === "en" ? "" : ".zh-CN") + ".html";
}
