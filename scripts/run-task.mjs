import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";

// pnpm ships as either a standalone executable or a script. Keep both paths
// shell-free and use the version that invoked this project.
export function runTask(task, env = process.env) {
  const runner = process.env.npm_execpath;
  if (!runner || !existsSync(runner))
    throw new Error("Run this task through pnpm at the repository root.");
  const nativeRunner =
    process.platform === "win32" ? /\.exe$/i.test(runner) : !/\.[mc]?js$/i.test(runner);
  const args = ["run", task];
  if (!nativeRunner) args.unshift(runner);
  execFileSync(nativeRunner ? runner : process.execPath, args, {
    env,
    stdio: "inherit",
    windowsHide: true,
    timeout: 2100000,
  });
}
