import { expect, it } from "vitest";
import { selectTests } from "../scripts/test-selection.js";

it("checks the workflow that owns each published surface", async () => {
  expect((await selectTests([".github/workflows/pages.yml"])).args).toContain(
    "tests/repository.test.ts",
  );
  expect((await selectTests([".github/workflows/desktop.yml"])).args).toContain(
    "tests/release-policy.test.ts",
  );
});

it("includes real worker recovery across the subprocess import boundary", async () => {
  const { args } = await selectTests(["src/cruise-login.ts", "tests/brand.test.ts"]);
  expect(args).toEqual(
    expect.arrayContaining([
      "related",
      "src/cruise-login.ts",
      "tests/autopilot-supervisor.test.ts",
      "tests/brand.test.ts",
    ]),
  );
});

it("exercises runtime-only UI changes even when other modules have direct tests", async () => {
  const graph = "src/desktop/git-graph.ts";
  expect((await selectTests([graph])).desktop).toBe(false);
  const mixed = await selectTests([graph, "src/desktop/terminal.ts"]);
  expect(mixed.desktop).toBe(true);
  expect(mixed.args).toContain("tests/developer-contracts.test.ts");
  expect((await selectTests(["src/desktop/fonts.css"])).desktop).toBe(true);
});

it("keeps deleted sources and unclassified changes on the full suite", async () => {
  for (const path of ["src/missing-example.ts", "pnpm-lock.yaml"])
    expect((await selectTests(["README.md", path])).args).toEqual(["run"]);
});
