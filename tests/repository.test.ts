import { readFileSync } from "node:fs";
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

it("keeps website deployment opt-in and outside private and fork builds", () => {
  const pages = parse(readFileSync(".github/workflows/pages.yml", "utf8"));
  expect(Object.keys(pages.on)).toEqual(["workflow_dispatch"]);
  expect(pages.jobs.build.if).toBe(
    "github.ref == 'refs/heads/main' && github.event.repository.private == false && github.repository_id == '1512711347'",
  );
  expect(pages.permissions).toEqual({ contents: "read" });
  expect(pages.jobs.deploy.needs).toBe("build");
  expect(pages.jobs.deploy.permissions).toEqual({ pages: "write", "id-token": "write" });
  expect(pages.jobs.build.steps.at(-1).with.path).toBe("build/site");
});
