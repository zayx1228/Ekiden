import { existsSync, globSync, readFileSync } from "node:fs";

export const docs = [
  "tests/developer-contracts.test.ts",
  "tests/guide.test.ts",
  "tests/publish-desktop.test.ts",
  "tests/repository.test.ts",
];

function desktopAsset(file: string) {
  return (
    file.startsWith("desktop/") ||
    (file.startsWith("src/desktop/") && !file.endsWith(".ts")) ||
    /^scripts\/(?:build-site|check-desktop|build-renderer)\.mjs$/.test(file)
  );
}

// Most UI components are loaded through the application, outside Vitest's
// graph. Skip the slow Electron launch only for directly tested modules.
async function needsDesktop(files: string[]) {
  if (
    files.some(
      (file) => desktopAsset(file) || /^(?:site\/|src\/desktop\/(?:main|renderer)\.ts$)/.test(file),
    )
  )
    return true;
  const ui = files.filter((file) => file.startsWith("src/desktop/"));
  if (!ui.length) return false;
  if (ui.some((file) => !existsSync(file))) return true;
  const ts = (await import("typescript")).default;
  const remaining = new Set(ui.map((file) => "../" + file.slice(0, -3) + ".js"));
  for (const test of globSync("tests/*.test.ts")) {
    const source = readFileSync(test, "utf8");
    if (!source.includes("../src/desktop/")) continue;
    const ast = ts.createSourceFile(test, source, ts.ScriptTarget.Latest);
    for (const entry of ast.statements) {
      if (
        ts.isImportDeclaration(entry) &&
        !entry.importClause?.isTypeOnly &&
        ts.isStringLiteral(entry.moduleSpecifier)
      )
        remaining.delete(entry.moduleSpecifier.text);
    }
    if (!remaining.size) return false;
  }
  return true;
}

export async function selectTests(files: string[]) {
  const desktop = await needsDesktop(files);
  return { desktop, args: selectSuites(files, desktop) };
}

function selectSuites(files: string[], desktop: boolean) {
  // Documentation and workflows are read via fs, outside the import graph.
  const tests = new Set<string>();
  if (desktop) tests.add("tests/developer-contracts.test.ts");
  const modules: string[] = [];
  for (const file of files) {
    if (/^(?:[^/]+\.md$|docs\/|examples\/.*\.md$|site\/)/.test(file)) {
      for (const test of docs) tests.add(test);
    } else if (file === ".github/workflows/pages.yml") {
      tests.add("tests/repository.test.ts");
    } else if (file.startsWith(".github/workflows/")) {
      tests.add("tests/release-policy.test.ts");
    } else if (desktopAsset(file)) {
      tests.add("tests/brand.test.ts");
    } else if (file.match(/^tests\/[^/]+\.test\.ts$/) && existsSync(file)) {
      tests.add(file);
    } else if (/^(src|tests\/helpers)\/.+\.ts$/.test(file) && existsSync(file)) {
      if (/^src\/desktop\/(window-decisions|contracts)\.ts$/.test(file))
        tests.add("tests/developer-contracts.test.ts");
      if (file === "src/cli.ts" || /^src\/(?:autopilot|cruise-|worktree|workflow)/.test(file))
        tests.add("tests/autopilot-supervisor.test.ts");
      if (file === "src/cli.ts" || file === "src/cruise-supervisor.ts") {
        tests.add("tests/doctor.test.ts");
        tests.add("tests/desktop-cruise-launch.test.ts");
      }
      modules.push(file);
    } else {
      // Deleted modules, non-module fixtures and tooling can affect any suite.
      return ["run"];
    }
  }
  if (files.some((file) => file.startsWith("desktop/")))
    for (const test of globSync("tests/desktop*.test.ts")) tests.add(test.replaceAll("\\", "/"));
  // Bound the child command line even for a large Windows checkout.
  if ([...modules, ...tests].join(" ").length > 24000) return ["run"];
  return modules.length ? ["related", "--run", ...modules, ...tests] : ["run", ...tests];
}
