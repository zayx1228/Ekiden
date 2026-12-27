import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { rewriteRepositoryLinks } from "./repository.mjs";

// Markdown on GitHub and issue templates cannot import a JS constant.
// Synchronize only literal links to our own repository. Never touch remotes.
const cwd = resolve(import.meta.dirname, "..");
const files = execFileSync(
  "git",
  ["ls-files", "-z", "--", "*.md", ".github/ISSUE_TEMPLATE/*.yml"],
  {
    cwd,
    encoding: "utf8",
    timeout: 15000,
    windowsHide: true,
  },
)
  .split("\0")
  .filter(Boolean);
let count = 0;
for (const file of files) {
  const path = resolve(cwd, file);
  const original = readFileSync(path, "utf8");
  const next = rewriteRepositoryLinks(original);
  if (original !== next) {
    if (!process.argv.includes("--check")) writeFileSync(path, next);
    console.log(file);
    count++;
  }
}
if (process.argv.includes("--check") && count) throw Error("Run pnpm docs:links.");
