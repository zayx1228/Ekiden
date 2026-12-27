import {
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  mkdirSync,
  symlinkSync,
  truncateSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { expect, it, vi, onTestFinished } from "vitest";
import { sampleFiles, existingOutputs, taskFiles } from "../src/personal-tools.js";
import { LightSources } from "../src/desktop/light-workspace.js";
import { lightInstructions, lightRequest } from "../src/light-task.js";
import { inferTask, lightAssignment } from "../src/desktop/light-view.js";
import { git } from "../src/desktop/project.js";
import { DesktopController } from "../src/desktop/controller.js";
import { Store } from "../src/store.js";
import { workspaceKey } from "../src/workspace.js";
import { registered } from "./helpers/agents.js";

function fixture() {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "ekiden-light-"));
  const sources = new LightSources(join(root, "Tasks"));
  onTestFinished(() =>
    rmSync(root, { force: true, recursive: true, maxRetries: 6, retryDelay: 50 }),
  );
  const file = (name: string, text: string) => {
    const path = join(root, name);
    writeFileSync(path, text);
    return path;
  };
  return { root, sources, file, signal: AbortSignal.timeout(15_000) };
}

it("restores a missing tool assignment on retry without silently falling back to auto", () => {
  const binding = { primary: "codex", model: "saved-model", skills: ["saved-skill"] };
  const other = [{ id: "other", label: "Other" }];
  const both = [...other, { id: "codex", label: "Codex" }];
  const missing = { value: "", reuse: false };
  expect(lightAssignment(binding, undefined, [], [])).toEqual(missing);
  expect(lightAssignment(binding, undefined, other, [])).toEqual(missing);
  expect(lightAssignment(binding, undefined, both, [])).toEqual({ value: "codex", reuse: true });
  expect(lightAssignment(binding, "auto", both, [])).toEqual({ value: "auto", reuse: false });
  expect(lightAssignment(binding, "other", both, [])).toEqual({ value: "other", reuse: false });
  const team = { id: "team", revision: 1, name: "Original" };
  const saved = { team, skills: [] };
  expect(lightAssignment(saved, undefined, both, [{ ...team, revision: 2 }])).toEqual(missing);
  expect(lightAssignment(saved, undefined, both, [{ ...team, invalidMounts: true }])).toEqual(
    missing,
  );
  expect(lightAssignment(saved, undefined, both, [team])).toEqual({
    value: "team:team",
    reuse: true,
  });
});

it("suggests a representative sample in both languages without dispatch", () => {
  expect(inferTask("把文稿做成幻灯片", ["source.csv"])).toBe("deck");
  expect(inferTask("Rename these files", ["source.xlsx"])).toBe("rename");
  expect(inferTask("翻译", ["source.csv"])).toBe("writing");
  expect(inferTask("Organize my spreadsheet", [])).toBe("sheet");
  expect(inferTask("整理", ["Q4.XLSX"])).toBe("sheet");
  expect(lightInstructions({ kind: "deck", trial: true, count: 0 })).toContain(
    "one representative slide",
  );
  expect(lightInstructions({ kind: "writing", trial: true, count: 0 })).toContain("paragraph");
  expect(lightInstructions({ kind: "rename", trial: true, count: 3 })).toContain("Do not rename");
  expect(
    lightRequest.safeParse({
      primary: "auto",
      task: "x",
      trial: true,
      kind: "rename",
      files: ["C:/secrets"],
    }).success,
  ).toBe(false);
});

it("rejects unsafe sources and leaves no partially copied folder if a source changed", async () => {
  const { root, sources, file, signal } = fixture();
  const first = file("intake.csv", "a,b\n");
  for (const item of [
    root,
    file("AGENTS.md", "stop"),
    file(".env", "do not copy"),
    file("Ekiden.json", "config"),
  ]) {
    await expect(sources.add([first, item])).rejects.toThrow();
    expect(sources.list()).toEqual([]);
  }
  const link = join(root, "link");
  symlinkSync(root, link, process.platform === "win32" ? "junction" : "dir");
  await expect(sources.add([join(link, "intake.csv")])).rejects.toThrow();
  const large = file("huge.bin", "");
  truncateSync(large, 257 * 1024 * 1024);
  await expect(sources.add([large])).rejects.toThrow(/256/);
  const selected = await sources.add([first, file("second.csv", "ok")]);
  const ids = selected.map((row) => row.id);
  writeFileSync(join(root, "second.csv"), "changed");
  await expect(sources.create(ids, "sheet", signal)).rejects.toThrow(/更改/);
  expect(readdirSync(sources.destination)).toEqual([]);
  expect(readFileSync(first, "utf8")).toBe("a,b\n");
  await expect(sources.create([randomUUID()], "sheet", signal)).rejects.toThrow();
  await expect(sources.create(ids, "sheet", AbortSignal.abort())).rejects.toThrow();
  expect(sources.remove(ids[1])).toHaveLength(1);
  sources.clear();
  await expect(sources.create(ids, "sheet", signal)).rejects.toThrow();
});

it("copies only selected material, keeps Git private and requires approval for full delivery", async () => {
  const { root, sources, file, signal } = fixture();
  mkdirSync(join(root, "more"));
  const privateName = file("财务.csv", "code,count\na,1");
  const other = file("more/财务.csv", "code,count\nb,5");
  const selected = await sources.add([privateName, other, privateName]);
  expect(selected.map((item) => item.name)).toEqual(["财务.csv", "财务 (2).csv"]);
  expect(JSON.stringify(selected)).not.toContain("more");
  const files = selected.map((item) => item.id);
  const cwd = await sources.create(files, "sheet", signal);
  expect(await git(cwd, ["status", "--porcelain"], signal)).toBe("");
  expect(await git(cwd, ["ls-files"], signal)).toBe("");
  expect(readFileSync(join(cwd, "Inputs", "财务 (2).csv"), "utf8")).toBe("code,count\nb,5");
  const calls: string[] = [];
  const controller = new DesktopController(
    new Store(join(root, "state")),
    registered({
      codex: {
        probe: async () => ({
          version: "mock",
          models: [],
          authenticated: true,
          quota: { status: "ok", windows: [] },
        }),
        run: async ({ prompt, cwd, role }) => {
          calls.push(prompt);
          if (role !== "implement") return "Reviewed the sample";
          writeFileSync(
            join(cwd, "Results", calls.length === 1 ? "sample.csv" : "final.csv"),
            "checked",
          );
          return "See Results/";
        },
      },
    }),
  );
  try {
    await controller.select(cwd);
    const id = await controller.startLight({
      primary: "codex",
      files,
      task: "Classify 1000 rows",
      kind: "sheet",
      trial: true,
    });
    await vi.waitFor(() => expect(controller.detail(id).status).toBe("succeeded"), {
      timeout: 5000,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("ten data rows");
    expect(calls[0]).not.toContain(privateName);
    expect(controller.detail(id).light).toMatchObject({ trial: true, count: 2 });
    expect(readdirSync(join(cwd, "Results"))).toEqual(["sample.csv"]);
    const handoff = { from: id, recipient: "codex", mounts: [], body: "", readOnly: true };
    const inspected = await controller.start({
      followUp: id,
      primary: "codex",
      task: "Examine the trial.",
      handoff,
    });
    await vi.waitFor(() => expect(controller.detail(inspected).status).toBe("succeeded"), {
      timeout: 5000,
    });
    expect(controller.detail(inspected)).toMatchObject({
      trialReadOnly: true,
      light: { trial: true, count: 2 },
    });
    expect(calls[1]).toContain("Inspect existing files");
    expect(calls[1]).not.toMatch(/Put finished files|Process at most|Complete the requested/);
    expect(readdirSync(join(cwd, "Results"))).toEqual(["sample.csv"]);
    expect(calls[1]).not.toContain("1000");
    expect(() => controller.approveTrial({ id: inspected, primary: "codex" })).toThrow(/只读/);
    const revised = await controller.start({
      followUp: inspected,
      primary: "codex",
      task: "Amend the trial rows first.\nKeep the blue columns.\nAsk me about missing values.",
    });
    await vi.waitFor(() => expect(controller.detail(revised).status).toBe("succeeded"), {
      timeout: 5000,
    });
    expect(calls[2]).toContain("ten data rows");
    await expect(controller.approveTrial({ id: revised, primary: "missing" })).rejects.toThrow();
    const full = await controller.approveTrial({ id: revised, primary: "codex" });
    await vi.waitFor(() => expect(controller.detail(full).status).toBe("succeeded"), {
      timeout: 5000,
    });
    expect(controller.detail(full).light?.trial).toBe(false);
    expect(calls[3]).toContain("Complete the requested deliverable");
    expect(calls[3]).not.toContain("at most ten");
    expect(calls[3]).not.toContain("1000");
    await expect(controller.approveTrial({ id, primary: "codex" })).rejects.toThrow();
    expect(calls).toHaveLength(4);
    await expect(controller.toolSuggestion(id)).rejects.toThrow();
    const { draft, binding } = await controller.toolSuggestion(full);
    expect(binding.primary).toBe("codex");
    expect(draft.inputs).toEqual(["csv"]);
    expect(draft.outputs).toEqual(["csv"]);
    expect(draft.recipe).not.toContain("1000");
    expect(draft.recipe).toContain("Amend the trial rows first.\nKeep the blue columns.");
    expect(draft.decisions).toContain("Ask me about missing values.");
    expect(draft.recipe).not.toContain("See Results/");
    const input = {
      action: "save",
      draft: { ...draft, name: "Monthly", recipe: "Summarize the data" },
      source: full,
      reuse: true,
    };
    const tool = await controller.editPersonalTool(input);
    expect(tool?.check).toBe("matched");
    const ref = { id: tool!.id, revision: tool!.revision };
    const next = controller.personalTools(undefined)[0]!;
    expect(next.prepared).toContain("Summarize");
    expect(JSON.stringify(next)).not.toContain("财务");
    expect(JSON.stringify(next)).not.toContain(root);
    const launch = {
      tool: ref,
      task: next.prepared,
      kind: "sheet" as const,
      trial: false,
      reuse: true,
      primary: "codex",
      files,
    };
    expect(() => controller.checkToolFiles(launch, [])).toThrow();
    controller.checkToolFiles(launch, selected);
    // The trial and final turn both write final.csv with identical content.
    // An existing sample of the right type must not satisfy a new delivery.
    const retry = await sources.create(files, "sheet", AbortSignal.timeout(5000));
    await controller.select(retry);
    const repeat = await controller.startLight({ ...launch, trial: true });
    await vi.waitFor(() => expect(controller.detail(repeat).status).toBe("succeeded"), {
      timeout: 5000,
    });
    const stale = await controller.approveTrial({ id: repeat, primary: "codex" });
    await vi.waitFor(() => expect(controller.detail(stale).status).toBe("failed"), {
      timeout: 5000,
    });
    expect(controller.detail(stale).message).toContain("csv");
    await controller.select(cwd);
    writeFileSync(join(cwd, "Results", "final.csv"), "updated by user");
    const revisedTool = await controller.editPersonalTool({ ...input, ref });
    expect(revisedTool?.check).toBe("changed");
    expect(controller.personalTools(ref.id).map((row) => row.revision)).toEqual([2, 1]);
    writeFileSync(join(cwd, "Results", ".sources-" + randomUUID() + ".json"), "[]");
    expect((await controller.toolSuggestion(full)).draft.outputs).toEqual(["csv"]);
    expect(() => controller.checkToolFiles(launch, selected)).toThrow();
    await expect(controller.editPersonalTool({ ...input, ref })).rejects.toThrow();
    await controller.editPersonalTool({ action: "delete", ref: { ...ref, revision: 2 } });
    expect(controller.personalTools(undefined)).toEqual([]);
    expect(calls).toHaveLength(6);
    expect(readFileSync(privateName, "utf8")).toBe("code,count\na,1");
    expect(readFileSync(other, "utf8")).toBe("code,count\nb,5");
  } finally {
    await controller.close();
  }
}, 20000);

it("keeps a branched sample in trial mode until that branch receives its own approval", async () => {
  const { root, sources, signal } = fixture();
  const cwd = await sources.create([], "writing", signal);
  const calls: string[] = [];
  const agent = {
    probe: async () => ({
      version: "local",
      models: [],
      authenticated: true,
      quota: { status: "ok" as const, windows: [] },
    }),
    run: async ({ prompt }: { prompt: string }) => {
      calls.push(prompt);
      return "reply " + calls.length;
    },
  };
  const controller = new DesktopController(
    new Store(join(root, "state")),
    registered({ codex: agent, opencode: agent }),
  );
  const done = (id: string) =>
    vi.waitFor(() => expect(controller.detail(id).status).toBe("succeeded"), { timeout: 5000 });
  try {
    await controller.select(cwd);
    const chat = await controller.startLight({
      primary: "codex",
      files: [],
      task: "Draft a training manual",
      kind: "writing",
      trial: true,
    });
    await done(chat);
    const full = await controller.approveTrial({ id: chat, primary: "codex" });
    await done(full);
    const { id } = controller.forkChat({ root: workspaceKey(cwd), chat, from: chat });
    expect(controller.detail(id).light?.trial).toBe(true);
    expect(() => controller.approveTrial({ id, primary: "codex" })).toThrow();
    const draft = { primary: "opencode", task: "Try a different voice", followUp: id };
    await expect(controller.start({ ...draft, placement: "worktree" })).rejects.toThrow(/轻任务/);
    const revised = await controller.start(draft);
    await done(revised);
    expect(calls).toHaveLength(3);
    expect(calls[2]).toContain("one representative paragraph");
    expect(calls[2]).toContain("Do not change them");
    expect(calls[2]).toContain("Draft a training manual");
    expect(calls[2]).not.toMatch(/reply 2|Complete the requested deliverable|试稿已确认/);
    expect(controller.detail(revised).light?.trial).toBe(true);
    const approved = await controller.approveTrial({ id: revised, primary: "opencode" });
    await done(approved);
    expect(controller.detail(approved).light?.trial).toBe(false);
    expect(calls[3]).toContain("Complete the requested deliverable");
    expect(calls[3]).not.toContain("reply 2");
  } finally {
    await controller.close();
  }
}, 15000);

it("checks large files without treating empty placeholders or internal metadata as output", async () => {
  const { root, file, signal } = fixture();
  mkdirSync(join(root, "Inputs"));
  mkdirSync(join(root, "Results"));
  const source = file("Inputs/records.xlsx", "sample");
  truncateSync(source, 25 * 1024 * 1024);
  file("Results/empty.csv", "");
  file("Results/.sources-example.json", "[]");
  file("Results/report.md", "checked");
  const sample = await sampleFiles(root, signal);
  expect(sample).toMatchObject({ inputs: ["xlsx"], outputs: ["md"], digest: expect.any(String) });
  expect((await existingOutputs(root, signal)).has("empty.csv")).toBe(true);
  file("Inputs/records.xlsx", "different");
  expect((await sampleFiles(root, signal)).digest).not.toBe(sample.digest);
});

it("finds delivered subfolders without attesting to linked or hidden files", async () => {
  const { root, file, signal } = fixture();
  mkdirSync(join(root, "Inputs"));
  mkdirSync(join(root, "Results", "Final", "2026"), { recursive: true });
  file("Results/Final/2026/report.md", "reconciled");
  file("Results/.index.csv", "private");
  file("Inputs/source.csv", "copy");
  const path = "Final/2026/report.md";
  expect(await taskFiles(root, "Results", signal)).toEqual({ names: [path], complete: true });
  expect((await existingOutputs(root, signal)).has(path)).toBe(true);
  const first = await sampleFiles(root, signal);
  expect(first).toMatchObject({ inputs: ["csv"], outputs: ["md"], digest: expect.any(String) });
  file("Results/Final/2026/report.md", "revised");
  expect((await sampleFiles(root, signal)).digest).not.toEqual(first.digest);
  symlinkSync(
    join(root, "Inputs"),
    join(root, "Results", "Final", "more"),
    process.platform === "win32" ? "junction" : "dir",
  );
  expect(await taskFiles(root, "Results", signal)).toEqual({ names: [path], complete: false });
  await expect(existingOutputs(root, signal)).rejects.toThrow();
  expect((await sampleFiles(root, signal)).digest).toBeUndefined();
});

it("reserves unique names across overlapping file drops and ignores late picker results after closing", async () => {
  const { sources, root, file } = fixture();
  mkdirSync(join(root, "copies"));
  const first = file("page.md", "a");
  const next = file("copies/page.md", "b");
  await Promise.all([sources.add([first, next]), sources.add([first])]);
  expect(sources.list().map((f) => f.name)).toEqual(["page.md", "page (2).md"]);
  sources.clear();
  const pending = sources.add([first]);
  sources.clear();
  await pending;
  expect(sources.list()).toEqual([]);
});
