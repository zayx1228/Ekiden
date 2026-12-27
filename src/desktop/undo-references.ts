import { posix } from "node:path";
import { supportedPart } from "../project-files.js";
import { gitResult } from "../worktree.js";

export interface ReferenceRisk {
  hits: string[];
  partial: boolean;
}

const moduleFile = /\.(?:[cm]?[jt]sx?)$/i;

function aliases(removed: string[]) {
  const map = new Map<string, string>();
  for (const name of removed) {
    map.set(name, name);
    if (!moduleFile.test(name)) continue;
    const base = name.replace(moduleFile, "");
    map.set(base, name);
    if (base.endsWith("/index")) map.set(posix.dirname(base), name);
    if (/\.tsx?$/.test(name)) map.set(base + ".js", name);
    if (/\.mts$/.test(name)) map.set(base + ".mjs", name);
    if (/\.cts$/.test(name)) map.set(base + ".cjs", name);
  }
  return map;
}

function* paths(line: string, code: boolean) {
  if (code) {
    for (const match of line.matchAll(
      /\b(?:from\s*|import\s*(?:\(\s*)?|require\s*\(\s*)["'](\.{1,2}\/[^"'\r\n]+)["']/g,
    ))
      yield match[1]!;
  } else {
    for (const match of line.matchAll(
      /(?:\]\(\s*<?|\b(?:src|href)\s*=\s*["']|url\(\s*["']?)([^"'<>)\s?#]+)/gi,
    )) {
      const path = match[1]!;
      if (path.startsWith("/") || path.includes(":")) continue;
      try {
        yield decodeURIComponent(path);
      } catch {
        /* A malformed link is not evidence. */
      }
    }
  }
}

/** Search the staged result, not the original branch. A deleted importer
 * must not produce a warning. Only return paths and line numbers, never
 * source text. Results are clues, not proof of module resolution. */
export async function referenceRisk(
  dir: string,
  removed: string[],
  signal: AbortSignal,
): Promise<ReferenceRisk> {
  if (!removed.length) return { hits: [], partial: false };
  const targets = aliases(removed);
  const needles = new Set<string>();
  let partial = false;
  for (const path of targets.keys()) {
    const name = posix.basename(path);
    if (!name || name.length > 128 || needles.size >= 48) {
      partial = true;
      continue;
    }
    needles.add(name);
    if (name.includes(" ")) needles.add(name.replaceAll(" ", "%20"));
  }
  if (!needles.size) return { hits: [], partial: true };
  const result = await gitResult(
    dir,
    [
      "grep",
      "--cached",
      "--no-textconv",
      "--no-color",
      "--no-column",
      "--threads=2",
      "-n",
      "-z",
      "-I",
      "-F",
      ...[...needles].flatMap((needle) => ["-e", needle]),
      "--",
    ],
    signal,
    true,
  );
  if (result.code === 1) return { hits: [], partial };
  if (result.code !== 0) return { hits: [], partial: true };
  const lines = result.stdout.toString().split("\n");
  if (lines.pop()) partial = true;
  const hits = new Set<string>();
  for (const line of lines) {
    const [file, n, text] = line.split("\0");
    if (!file || !n || !text || !file.split("/").every(supportedPart) || !/^\d+$/.test(n)) continue;
    const code = moduleFile.test(file);
    if (!code && !/\.(?:md|markdown|html?|css|scss|vue|svelte)$/i.test(file)) continue;
    if (/^\s*(?:\/\/|\/\*|<!--)/.test(text)) continue;
    for (const path of paths(text, code)) {
      const dest = targets.get(posix.join(posix.dirname(file), path));
      if (!dest) continue;
      if (hits.size >= 24) return { hits: [...hits], partial: true };
      hits.add(file + ":" + n + " → " + dest);
    }
  }
  return { hits: [...hits], partial };
}
