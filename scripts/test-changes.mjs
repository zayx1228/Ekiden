// An edit loop only. The full test and main verification never use this filter.
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { runTask } from "./run-task.mjs";
import { docs, selectTests } from "./test-selection.ts";

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8", windowsHide: true, timeout: 15000 });
}

function changedFiles(base) {
  const revision = git("rev-parse", "--verify", "--end-of-options", base + "^{commit}").trim();
  return (
    git("diff", "--name-only", "--no-renames", "-z", revision, "--") +
    git("ls-files", "-zo", "--exclude-standard")
  )
    .split("\0")
    .filter(Boolean);
}

async function main() {
  if (process.argv.length > 3) throw new Error("Usage: pnpm test:changed [base]");
  const base = process.argv[2] ?? "HEAD";
  const files = base === "--docs" ? docs : changedFiles(base);
  if (!files.length) {
    console.log("No local changes. Pass a base such as origin/main to include commits.");
    return;
  }
  const { desktop, args } = await selectTests(files);
  if (desktop) {
    const headless =
      process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;
    if (headless) console.warn("No graphical session. Checking the build only for Electron.");
    runTask(headless ? "build" : "test:desktop");
  }
  const entry = new URL("vitest.mjs", import.meta.resolve("vitest/package.json"));
  const result = spawnSync(process.execPath, [fileURLToPath(entry), ...args], {
    stdio: "inherit",
    windowsHide: true,
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
if (import.meta.main) await main();
