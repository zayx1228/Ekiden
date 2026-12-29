import { lstat, opendir, realpath } from "node:fs/promises";

import { z } from "zod";

import { pathInput, readablePath, supportedPart } from "../project-files.js";
import { cleanExcerpt } from "../run-logs.js";
import { localText } from "../skill-files.js";
import type { RunRequest } from "./types.js";

const fileLimit = 256 * 1024;
const resultLimit = 12_000;
const maxEntries = 10_000;

// A literal resource must never become a wildcard or a home alias in OpenCode.
// Keep the same exclusions when listing, searching and opening a path directly.
function planningPart(part: string) {
  return (
    supportedPart(part) &&
    !/[*?]|^(?:~|\$HOME|[.](?!github$|gitignore$|editorconfig$))/i.test(part) &&
    !/^(?:dist|build|coverage|target|vendor|__pycache__|tmp)$/i.test(part) &&
    !/^(?:id_(?:rsa|dsa|ecdsa|ed25519)|credentials?|secrets?)(?:[.]|$)|^(?:auth|opencode|mcp)[.]jsonc?$|[.](?:env(?:[.].*)?|pem|key|p12|pfx|jks|keystore|mobileprovision|p8|(?:db|sqlite3?)(?:-wal|-shm|-journal)?|log)$/i.test(
      part,
    )
  );
}

async function locate(root: string, path: string, directory = false) {
  if (path && !path.split("/").every(planningPart)) throw new Error();
  const target = await readablePath(root, path, directory);
  const stat = await lstat(target);
  if (directory ? !stat.isDirectory() : !stat.isFile() || stat.size > fileLimit || stat.nlink !== 1)
    throw new Error();
  return target;
}

/** Inspect the live checkout, including untracked edits. Do not launch git, a
 * shell, search helpers or project-controlled filters from a planning tool. */
async function* walk(
  root: string,
  start: string,
  signal: AbortSignal,
  recursive: boolean,
  limit = maxEntries,
) {
  const pending = [start === "." ? "" : start];
  let visited = 0;
  for (const directory of pending) {
    signal.throwIfAborted();
    const target = await locate(root, directory, true);
    for await (const entry of await opendir(target)) {
      signal.throwIfAborted();
      if (++visited > limit) {
        yield null;
        return;
      }
      if (!planningPart(entry.name) || (!entry.isDirectory() && !entry.isFile())) continue;
      const path = directory ? directory + "/" + entry.name : entry.name;
      if (entry.isDirectory()) {
        if (recursive) pending.push(path);
        yield { path, directory: true };
      } else {
        const file = await locate(root, path).catch(() => undefined);
        if (file) yield { path, directory: false };
      }
    }
  }
}

/** OpenCode permissions match literal path strings. Never grant read:* or a
 * directory wildcard which would also grant uninspected links and secrets. */
export async function planningResources(cwd: string, signal: AbortSignal, limit = maxEntries) {
  const root = await realpath(cwd);
  const resources = ["."];
  for await (const entry of walk(root, "", signal, true, limit)) {
    if (!entry) return { resources, truncated: true };
    resources.push(entry.path);
  }
  return { resources, truncated: false };
}

async function textFile(root: string, path: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const target = await locate(root, path);
  const { text } = await localText(target, root, fileLimit, signal);
  return cleanExcerpt(text);
}

type Tool = NonNullable<RunRequest["tools"]>[number];

export function planningTools(cwd: string, signal: AbortSignal): Tool[] {
  function tool<S extends z.ZodType>(
    name: string,
    description: string,
    schema: S,
    run: (root: string, input: z.output<S>) => Promise<string>,
  ): Tool {
    return {
      spec: { type: "function", name, description, inputSchema: z.toJSONSchema(schema) },
      async invoke(raw) {
        try {
          signal.throwIfAborted();
          const text = await run(await realpath(cwd), schema.parse(raw));
          signal.throwIfAborted();
          return { success: true, text: text || "(empty)" };
        } catch {
          return {
            success: false,
            text: "Unavailable. Use a relative project path and a regular text file up to 256 KiB.",
          };
        }
      },
    };
  }
  const directory = pathInput.optional();
  return [
    tool(
      "list_directory",
      "List readable entries in a project directory. Omit directory for the project root.",
      z.strictObject({ directory }),
      async (root, input) => {
        let text = "";
        for await (const entry of walk(root, input.directory ?? "", signal, false)) {
          if (!entry) return text + "[truncated]";
          text += entry.path + (entry.directory ? "/" : "") + "\n";
          if (text.length > resultLimit) return text.slice(0, resultLimit) + "\n[truncated]";
        }
        return text;
      },
    ),
    tool(
      "read_file",
      "Read numbered lines from a relative project path. startLine is one-based.",
      z.strictObject({ path: pathInput.min(1), startLine: z.int().positive().optional() }),
      async (root, input) => {
        const lines = (await textFile(root, input.path, signal)).split("\n");
        let text = "";
        for (let i = (input.startLine ?? 1) - 1; i < lines.length; i++) {
          const value = lines[i]!;
          const line =
            String(i + 1) +
            ": " +
            value.slice(0, 2000) +
            (value.length > 2000 ? " [truncated]" : "") +
            "\n";
          if (text.length + line.length > resultLimit)
            return text + "[continue at line " + (i + 1) + "]";
          text += line;
        }
        return text;
      },
    ),
    tool(
      "search_code",
      "Find literal text in project files. Optionally restrict to a relative directory. No regular expressions.",
      z.strictObject({ directory, query: z.string().trim().min(1).max(256) }),
      async (root, input) => {
        let text = "";
        let remaining = 16 * 1024 * 1024;
        for await (const entry of walk(root, input.directory ?? "", signal, true)) {
          if (!entry) return text + "\n[truncated; narrow the directory]";
          if (entry.directory) continue;
          const { path } = entry;
          const content = await textFile(root, path, signal).catch(() => undefined);
          if (!content) continue;
          remaining -= Buffer.byteLength(content);
          if (remaining < 0) break;
          for (const [index, line] of content.split("\n").entries()) {
            const column = line.indexOf(input.query);
            if (column === -1) continue;
            text +=
              path +
              ":" +
              (index + 1) +
              ": " +
              line.slice(Math.max(0, column - 100), column + 300) +
              "\n";
            if (text.length > resultLimit) break;
          }
          if (text.length > resultLimit) break;
        }
        return text.length > resultLimit || remaining < 0
          ? text.slice(0, resultLimit) + "\n[truncated; narrow the directory]"
          : text;
      },
    ),
  ];
}
