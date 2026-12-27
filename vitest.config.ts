import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { availableParallelism } from "node:os";
import { delimiter, dirname, join, relative } from "node:path";
import { configDefaults, defineConfig } from "vitest/config";

import { findExecutable } from "./src/process.js";

// Resolve Git for Windows once per test run. Its cmd and bin launchers
// otherwise start a second process for every Git call. Only use a binary
// from the same installation, leaving custom launchers and overrides alone.
function gitEnvironment(): Record<string, string> {
  const path = process.env.PATH;
  if (process.platform !== "win32" || !path || process.env.GIT_EXEC_PATH) return {};
  const launcher = findExecutable("git", process.cwd(), true);
  if (!launcher || !/\\(?:cmd|bin)\\git\.exe$/i.test(launcher)) return {};
  const result = spawnSync(launcher, ["--exec-path"], {
    encoding: "utf8",
    timeout: 5000,
    windowsHide: true,
  });
  if (result.status !== 0) return {};
  const core = result.stdout.trim();
  const inside = relative(dirname(dirname(launcher)), core);
  if (!/^[\w-]+\\libexec\\git-core$/i.test(inside) || !existsSync(join(core, "git.exe"))) return {};
  return { PATH: core + delimiter + path };
}

const env = gitEnvironment();

// Run process-level crashes separately from in-process resume. The three
// cruise suites share a Windows runner with the compiled command line.
// A new test file automatically belongs to the complementary project.
const cruiseCore = [
  "tests/autopilot.test.ts",
  "tests/autopilot-resume.test.ts",
  "tests/autopilot-supervisor.test.ts",
];

export const projects = [
  { test: { name: "cruise-core", environment: "node", env, include: cruiseCore } },
  {
    test: {
      name: "remaining",
      env,
      environment: "node",
      include: ["tests/**/*.test.ts"],
      exclude: [...configDefaults.exclude, ...cruiseCore],
    },
  },
];

// Leave a core for the desktop and put a ceiling on simultaneous Git/CLI
// subprocesses. Hosted jobs already split the suites across runners.
const workers = process.env.CI ? 2 : Math.min(4, Math.max(1, availableParallelism() - 1));
export default defineConfig({ test: { projects, maxWorkers: workers } });
