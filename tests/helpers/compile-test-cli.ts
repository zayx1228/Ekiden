import { copyFileSync, globSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { buildSync } from "esbuild";

// Each test starts a real CLI, watcher and fresh workers. Transpile the current
// checkout once per suite instead of loading tsx in every process. Leave dist/
// alone: only full verification has just built that directory with tsc.
export function compileTestCli() {
  if (process.env.EKIDEN_TEST_BUILT_CLI === "1")
    return { entry: resolve("dist/cli.js"), dispose: () => undefined };

  mkdirSync("tmp", { recursive: true });
  const root = mkdtempSync(resolve("tmp/cruise-cli-"));
  const dispose = () => rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  try {
    // Keep native ESM resolution, package-relative paths and one Store instance
    // shared by the worker and fault injector. No bundling or dependency mocks.
    copyFileSync("package.json", join(root, "package.json"));
    buildSync({
      entryPoints: globSync("src/**/*.ts"),
      outbase: "src",
      outdir: join(root, "src"),
      platform: "node",
      target: "node24",
      format: "esm",
    });
    return { entry: join(root, "src/cli.js"), dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}
