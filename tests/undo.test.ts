import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { referenceRisk } from "../src/desktop/undo-references.js";
import { DesktopController } from "../src/desktop/controller.js";
import { Store } from "../src/store.js";
import { snapshot } from "../src/workspace.js";
import { optionsSchema, configSchema } from "../src/config.js";
import { cruiseRepository } from "./helpers/cruise-repository.js";
import { registered } from "./helpers/agents.js";

vi.setConfig({ testTimeout: 30000 });
async function example(conflict = false) {
  const f = cruiseRepository("Demo");
  const signal = AbortSignal.timeout(28000);
  const store = new Store(join(f.root, "state"));
  const app = new DesktopController(store, registered({}));
  onTestFinished(() => app.close());
  await app.select(f.cwd);
  f.write("style.css", "old\n1\n2\n3\n4\n5\n6\n7\nfooter\n");
  f.git("add", ".");
  f.git("commit", "-m", "base");
  const id = randomUUID();
  let round = 0;
  async function commit(name: string, edit: () => void) {
    const current = await snapshot(f.cwd, signal);
    const run = store.create(
      f.cwd,
      current,
      name,
      optionsSchema.parse({ config: configSchema.parse({}) }),
      undefined,
      undefined,
      { id, branch: f.git("symbolic-ref", "HEAD"), round: ++round, deadline: Date.now() + 60000 },
    );
    edit();
    f.git("add", ".");
    f.git("commit", "-m", name);
    run.autopilot!.commit = f.git("rev-parse", "HEAD");
    run.status = "succeeded";
    run.phase = "done";
    run.review = "PASS";
    store.save(run);
    store.release(run);
    return run.id;
  }
  const first = await commit("Redesign sidebar", () => {
    f.write("style.css", "new\n1\n2\n3\n4\n5\n6\n7\nfooter\n");
    f.write("extra.md", "extra\n");
  });
  const last = await commit("Later feature", () => {
    f.write("style.css", (conflict ? "later" : "new") + "\n1\n2\n3\n4\n5\n6\n7\nnew footer\n");
    f.write("keep.md", "keep\n");
  });
  return { ...f, app, first, last, head: f.git("rev-parse", "HEAD") };
}
it("reverses one requirement while retaining a later change in the same file", async () => {
  const f = await example();
  const preview = await f.app.previewUndo({ ids: [f.first] });
  expect(preview.blockers).toEqual([]);
  expect(preview.overlaps.join(" ")).toContain("Later feature");
  expect(preview.patch).toContain("+old");
  expect(preview.changed).toEqual(["extra.md", "style.css"]);
  expect(f.git("rev-parse", "HEAD")).toBe(f.head);
  expect(f.git("status", "--porcelain")).toBe("");
  const commit = await f.app.acceptUndo(preview.token);
  expect(f.git("rev-parse", "HEAD")).toBe(commit);
  expect(f.git("rev-parse", "HEAD^")).toBe(f.head);
  expect(f.git("show", "HEAD:style.css")).toContain("old\n1\n2\n3\n4\n5\n6\n7\nnew footer");
  expect(f.git("show", "HEAD:keep.md")).toBe("keep");
  expect(f.git("ls-files", "extra.md")).toBe("");
  expect(f.git("worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
  expect(() => f.app.acceptUndo(preview.token)).toThrow();
});
it("flags references in the resulting tree even when later edits never touched the original file", async () => {
  const f = await example();
  f.write("docs/usage.md", "[download](../extra.md#intro)\n[something else](./extra.md)\n");
  f.write("docs/client.ts", "import {get} from '../lib.js'\n// import './ignored'\n");
  f.write("client.ts", "import './docs'\nimport('./lib')\n");
  f.git("add", ".");
  f.git("commit", "-m", "Add a dependent document");
  const view = await f.app.previewUndo({ ids: [f.first], paths: ["extra.md"] });
  expect(view.overlaps).toEqual([]);
  expect(view.references).toEqual({ hits: ["docs/usage.md:1 → extra.md"], partial: false });
  expect(view.changed).toEqual(["extra.md"]);
  expect(f.git("status", "--porcelain")).toBe("");
  const deps = await referenceRisk(
    f.cwd,
    ["lib.ts", "docs/ignored.ts", "docs/index.ts"],
    AbortSignal.timeout(8000),
  );
  expect(deps.hits.sort()).toEqual([
    "client.ts:1 → docs/index.ts",
    "client.ts:2 → lib.ts",
    "docs/client.ts:1 → lib.ts",
  ]);
});

it("allows an independent file subset but rejects conflicts, drift and forged file selections", async () => {
  const f = await example(true);
  const blocked = await f.app.previewUndo({ ids: [f.first] });
  expect(blocked.conflicts).toContain("style.css");
  expect(blocked.token).toBeUndefined();
  await expect(f.app.previewUndo({ ids: [f.first], paths: ["keep.md"] })).rejects.toThrow();
  const partial = await f.app.previewUndo({ ids: [f.first], paths: ["extra.md"] });
  expect(partial.token).toBeTruthy();
  f.write("keep.md", "my edit");
  await expect(f.app.acceptUndo(partial.token)).rejects.toThrow();
  expect(f.git("rev-parse", "HEAD")).toBe(f.head);
  expect(readFileSync(f.path("keep.md"), "utf8")).toBe("my edit");
  expect(f.git("worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
});
it("reverses several related commits in reverse dependency order", async () => {
  const f = await example(true);
  const preview = await f.app.previewUndo({ ids: [f.first, f.last] });
  expect(preview.blockers).toEqual([]);
  await f.app.acceptUndo(preview.token);
  expect(f.git("rev-parse", "HEAD^{tree}")).toBe(f.git("rev-parse", f.head + "~2^{tree}"));
});

it("honors nested project commands only with explicit consent and revalidates ignored settings", async () => {
  const f = await example();
  mkdirSync(f.path(".git/info"), { recursive: true });
  f.write(".git/info/exclude", "docs/ekiden.json\n");
  f.write(
    "docs/ekiden.json",
    JSON.stringify({
      testCommands: [
        [
          process.execPath,
          "-e",
          "if(!require('node:fs').existsSync('HANDOFF.md')) process.exit(1)",
        ],
      ],
    }),
  );
  await f.app.select(f.path("docs"));
  const { root, suite } = f.app.protectionSettings();
  await f.app.updateProtection({
    root,
    digest: suite!.digest,
    change: { action: "add", rule: { kind: "suite", title: "Nested project" } },
  });
  const [rule] = f.app.protectionSettings().rules;
  const reapprove = (digest: string) =>
    f.app.updateProtection({ root, change: { action: "approve", id: rule!.id, digest } });
  const request = { ids: [f.first, f.last], paths: ["extra.md"] };
  const preview = await f.app.previewUndo(request);
  expect(preview.token).toBeUndefined();
  expect(preview.commits).toEqual([f.git("rev-parse", "HEAD^")]);
  expect(preview.suite?.digest).toBe(suite!.digest);
  const approved = await f.app.previewUndo({ ...request, commands: preview.suite!.digest });
  expect(approved.blockers).toEqual([]);
  expect(approved.token).toBeTruthy();
  f.write(
    "docs/ekiden.json",
    JSON.stringify({ testCommands: [[process.execPath, "-e", "process.exit(2)"]] }),
  );
  await expect(f.app.acceptUndo(approved.token)).rejects.toThrow();
  await expect(reapprove(suite!.digest)).rejects.toThrow();
  const updated = f.app.protectionSettings().suite!;
  expect(updated.digest).not.toBe(suite!.digest);
  expect((await reapprove(updated.digest))[0]?.digest).toBe(updated.digest);
  expect(f.git("rev-parse", "HEAD")).toBe(f.head);
  expect(f.git("worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
});

it("invalidates the preview when the branch or enabled acceptance rules change", async () => {
  const f = await example();
  const request = { ids: [f.first] };
  const preview = await f.app.previewUndo(request);
  f.git("switch", "-c", "identical-tip");
  await expect(f.app.acceptUndo(preview.token)).rejects.toThrow();
  const retry = await f.app.previewUndo(request);
  const { root } = f.app.protectionSettings();
  await f.app.updateProtection({
    root,
    change: { action: "add", rule: { kind: "preserve", title: "Keep this", path: "extra.md" } },
  });
  await expect(f.app.acceptUndo(retry.token)).rejects.toThrow();
  expect(f.git("rev-parse", "HEAD")).toBe(f.head);
});
