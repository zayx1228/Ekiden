import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { zipSync, strToU8 } from "fflate";
import { expect, it, onTestFinished } from "vitest";
import {
  prepareProtection,
  assessProtections,
  ruleInput,
  appendProtections,
  projectSuite,
} from "../src/protections.js";
import { Store } from "../src/store.js";
import { snapshot } from "../src/workspace.js";
import { configSchema, optionsSchema } from "../src/config.js";
import { cruiseRepository } from "./helpers/cruise-repository.js";

it("requires real before and after evidence and persists rules at the project boundary", async () => {
  const f = cruiseRepository("Initial");
  const signal = AbortSignal.timeout(20000);
  f.write("view.css", "button{outline:blue}");
  f.git("add", ".");
  f.git("commit", "-m", "before");
  f.write("view.css", "button:focus-visible{outline:gray}");
  f.git("commit", "-am", "fix");
  const state = await snapshot(f.cwd, signal);
  const draft = ruleInput.parse({
    title: "Keyboard only",
    kind: "excludes",
    path: "view.css",
    value: "button{outline:blue}",
  });
  const rule = await prepareProtection(f.cwd, draft, state.head, undefined, signal);
  expect(rule.comparison).toMatchObject({ before: "failed", after: "passed" });
  const folder = join(f.root, "local");
  const first = new Store(folder);
  try {
    first.changeProtection(state.root, rule);
  } finally {
    first.close();
  }
  const store = new Store(folder);
  onTestFinished(() => store.close());
  expect(store.protections(f.root)).toEqual([]);
  const options = optionsSchema.parse({ mode: "agent", config: configSchema.parse({}) });
  const start = () => store.create(f.cwd, state, "test", options);
  const run = start();
  expect(appendProtections(run, "task")).toContain(draft.title);
  expect(await assessProtections(run, signal)).toBeUndefined();
  f.write("view.css", "button{outline:blue}");
  expect(await assessProtections(run, signal)).toContain("Keyboard only");
  store.release(run);
  const second = start();
  expect(second.protections).toEqual([rule]);
  store.changeProtection(state.root, { action: "enable", enabled: false, id: rule.id });
  rmSync(f.path("view.css"));
  expect(await assessProtections(second, signal)).toContain("Keyboard only");
  expect(second.ruleChecks?.[0]?.state).toBe("missing");
  store.release(second);
  const last = start();
  expect(last.protections).toBeUndefined();
  store.release(last);
  expect(store.changeProtection(state.root, { action: "remove", id: rule.id })).toEqual([]);
}, 30000);

it("fails before dispatch when a command or its working directory changes", async () => {
  const f = cruiseRepository("Initial");
  const signal = AbortSignal.timeout(12000);
  const state = await snapshot(f.cwd, signal);
  const store = new Store(f.root);
  onTestFinished(() => store.close());
  const suite = [["npm", "test"]];
  const options = optionsSchema.parse({ config: configSchema.parse({ testCommands: suite }) });
  const rule = await prepareProtection(
    f.cwd,
    { title: "Check app", kind: "suite" },
    undefined,
    suite,
    signal,
  );
  store.changeProtection(state.root, rule);
  const nested = f.path("docs");
  const start = () => store.create(nested, state, "test", options);
  expect(start).toThrow();
  const change = {
    action: "approve" as const,
    id: rule.id,
    digest: projectSuite(f.cwd, nested, suite)!.digest,
  };
  store.changeProtection(state.root, change);
  const run = start();
  expect(await assessProtections(run, signal)).toBeUndefined();
  store.release(run);
  options.config.testCommands = [["npm", "run", "other"]];
  expect(start).toThrow();
  options.config.testCommands = [];
  expect(start).toThrow();
  expect(store.recent()).toHaveLength(1);
  options.mode = "agent";
  const chat = start();
  expect(await assessProtections(chat, signal)).toBeUndefined();
  expect(chat.ruleChecks?.[0]?.state).toBe("manual");
  store.release(chat);
}, 20000);

it("rejects unsafe paths, linked files, deleted files and unverified samples", async () => {
  const f = cruiseRepository("Initial");
  const signal = AbortSignal.timeout(10000);
  for (const path of ["../a", ".git/config", "C:\\private", "p//a", "/a"])
    expect(ruleInput.safeParse({ title: "Test", kind: "preserve", path }).success).toBe(false);
  if (process.platform === "win32") {
    for (const path of ["dir./x", "AUX.txt", "folder/nul", "lpt1", "git~1/config", "temp "])
      expect(ruleInput.safeParse({ title: "Test", kind: "preserve", path }).success).toBe(false);
  }
  const outside = join(f.root, "other");
  mkdirSync(outside);
  writeFileSync(join(outside, "a"), "private");
  symlinkSync(outside, f.path("link"), "junction");
  for (const path of ["link/a", "missing"])
    await expect(
      prepareProtection(
        f.cwd,
        { title: "Test", kind: "preserve", path },
        undefined,
        undefined,
        signal,
      ),
    ).rejects.toThrow();
  await expect(
    prepareProtection(
      f.cwd,
      { title: "Test", kind: "contains", path: "docs/HANDOFF.md", value: "absent" },
      undefined,
      undefined,
      signal,
    ),
  ).rejects.toThrow();
});

it("checks the first slide in presentation order and enforces a character limit", async () => {
  const f = cruiseRepository("Initial");
  const deck = zipSync({
    "ppt/presentation.xml": strToU8('<d xmlns:r="r"><sldId r:id="second"/></d>'),
    "ppt/_rels/presentation.xml.rels": strToU8(
      '<Relationships><Relationship Id="second" Target="slides/slide2.xml"/></Relationships>',
    ),
    "ppt/slides/slide1.xml": strToU8("<d><t>Too much text</t></d>"),
    "ppt/slides/slide2.xml": strToU8("<d><t>报告</t></d>"),
  });
  writeFileSync(f.path("deck.pptx"), deck);
  const draft = ruleInput.parse({
    title: "Keep it short",
    kind: "cover",
    path: "deck.pptx",
    value: "2",
  });
  const prepare = (value: string) =>
    prepareProtection(f.cwd, { ...draft, value }, undefined, undefined, AbortSignal.timeout(5000));
  expect((await prepare("2")).comparison).toEqual({ before: "manual", after: "passed" });
  await expect(prepare("1")).rejects.toThrow();
});
