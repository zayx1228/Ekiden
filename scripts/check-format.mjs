// Keep Prettier as the sole verdict. Unattended writers cannot run --write
// during a read-only check, so show where a failed file needs attention.
import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const cli = new URL("bin/prettier.cjs", import.meta.resolve("prettier/package.json"));
const check = spawnSync(
  process.execPath,
  [fileURLToPath(cli), "--check", ".", "--cache", "--cache-strategy", "content", "--no-color"],
  { encoding: "utf8", stdio: ["ignore", "inherit", "pipe"], windowsHide: true, timeout: 300_000 },
);
if (check.stderr) process.stderr.write(check.stderr);
if (check.error) throw check.error;
process.exitCode = check.status ?? 1;

// Keep the first locations together in the bounded project-check output.
const hints = [];
const layout = /^[ \t\r\n,;()|&]*/;
function locate(name, source, formatted) {
  let from = 0;
  let to = 0;
  while (hints.length < 12) {
    while (from < source.length && source[from] === formatted[to]) {
      from++;
      to++;
    }
    if (from === source.length && to === formatted.length) return;
    const lines = source.slice(0, from).split("\n");
    const position = name + ":" + lines.length + ":" + (lines.at(-1).length + 1);
    // Report layout only. Stop on other edits rather than guessing an alignment
    // or copying arbitrary source into verification logs and repair prompts.
    let before = layout.exec(source.slice(from))[0];
    let after = layout.exec(formatted.slice(to))[0];
    from += before.length;
    to += after.length;
    if (before.length + after.length > 100 || source[from] !== formatted[to]) {
      hints.push(position + " Check formatting here.");
      return;
    }
    while (before && after && before.at(-1) === after.at(-1)) {
      before = before.slice(0, -1);
      after = after.slice(0, -1);
    }
    hints.push(position + " Replace " + JSON.stringify(before) + " with " + JSON.stringify(after));
  }
}

if (check.status === 1) {
  const { format } = await import("prettier");
  const root = realpathSync(".");
  const options = JSON.parse(readFileSync(new URL("../.prettierrc.json", import.meta.url), "utf8"));
  let count = 0;
  for (const [, name] of check.stderr.matchAll(/^\[warn\] (.+\.[a-z0-9]+)$/gim)) {
    if (++count > 5 || hints.length >= 12) break;
    const filepath = resolve(root, name);
    if (!filepath.startsWith(root + sep)) continue;
    try {
      if (realpathSync(filepath) !== filepath) continue;
      const info = statSync(filepath);
      if (!info.isFile() || info.size > 1024 * 1024) continue;
      const source = readFileSync(filepath, "utf8");
      locate(name, source, await format(source, { ...options, filepath }));
    } catch {
      // Missing files and unsupported parsers leave the original diagnostic intact.
    }
  }
  for (const hint of hints) console.error(hint);
}
