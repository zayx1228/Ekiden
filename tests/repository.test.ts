import { readFileSync } from "node:fs";
import { matchesGlob } from "node:path";
import { expect, it } from "vitest";
import { parse } from "yaml";
import { officialRepository, repository } from "../src/repository.js";

it("accepts only the exact official public update destination", () => {
  expect(repository).toBe("zayx1228/Ekiden");
  expect(officialRepository("github:" + repository)).toBe(repository);
  for (const value of [
    undefined,
    "github:fork/Ekiden",
    "github:" + repository + "_fork",
    "github:" + repository + "/../fork",
    "https://github.com/" + repository,
  ]) {
    expect(() => officialRepository(value)).toThrow("Unrecognized");
  }
  expect(JSON.parse(readFileSync("package.json", "utf8")).repository).toBe("github:" + repository);
});

const pages = parse(readFileSync(".github/workflows/pages.yml", "utf8"));

it("publishes site inputs on main and keeps manual rebuilds available", () => {
  expect(Object.keys(pages.on).sort()).toEqual(["push", "workflow_dispatch"]);
  expect(pages.on.push.branches).toEqual(["main"]);
  const triggers = (file: string) =>
    pages.on.push.paths.some((pattern: string) => matchesGlob(file, pattern));

  for (const file of [
    "site/site.css",
    "site/previews/branch-en.webp",
    "docs/guide/chats.zh-CN.md",
    "docs/assets/ekiden-relay.webp",
    "docs/MAINTAINERS.md",
    "docs/DESKTOP.zh-CN.md",
    "README.md",
    "CHANGELOG.zh-CN.md",
    "examples/README.md",
    "examples/feature-map.json",
    "site/media/ekiden-zh-CN.mp4",
    "desktop/agent-marks.svg",
    "scripts/build-site.mjs",
    "src/markdown-heading.ts",
    "package.json",
  ])
    expect(triggers(file), file).toBe(true);

  for (const file of [
    "src/desktop/main.ts",
    "desktop/preload.cjs",
    "tests/repository.test.ts",
    "docs/HANDOFF.md",
    "docs/DESKTOP_PLAN.md",
    "examples/agent.json",
    ".github/workflows/desktop.yml",
  ])
    expect(triggers(file), file).toBe(false);
});

it("keeps website deployment outside private and fork builds", () => {
  expect(pages.jobs.build.if).toBe(
    "github.ref == 'refs/heads/main' && github.event.repository.private == false && github.repository_id == '1512711347'",
  );
  expect(pages.permissions).toEqual({ contents: "read" });
  expect(pages.jobs.deploy.needs).toBe("build");
  expect(pages.jobs.deploy.permissions).toEqual({ pages: "write", "id-token": "write" });
  expect(pages.jobs.build.steps.at(-1).with.path).toBe("build/site");
});
