import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Command } from "commander";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { registerHistory } from "../src/cli-history.js";
import { diagnostics } from "../src/diagnostics.js";
import { diagnosticText } from "../src/desktop/about-view.js";
import { t } from "../src/i18n.js";
import { Store, type Run } from "../src/store.js";
import { options, workspace } from "./helpers/cruise-history.js";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ekiden-diagnostics-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, "state");
  const print = vi.spyOn(console, "log").mockImplementation(() => {});
  const status = async (...args: string[]) => {
    const cli = new Command().version("0.5.1");
    registerHistory(cli, () => directory);
    await cli.parseAsync(["status", ...args], { from: "user" });
    return String(print.mock.calls.at(-1)?.[0]);
  };
  return { root, directory, status, print };
}

afterEach(() => vi.restoreAllMocks());

it("prints environment diagnostics without opening history or creating state", async () => {
  const f = fixture();
  const report = await f.status("--diagnostics");
  expect(JSON.parse(report)).toEqual({
    schema: 1,
    ekiden: "0.5.1",
    platform: process.platform,
    arch: process.arch,
    node: process.versions.node,
  });
  expect(await f.status("--diagnostics", "--json")).toBe(report);
  await expect(f.status("--diagnostics", "--cruises")).rejects.toThrow("list filters");
  await expect(f.status("private-id", "--diagnostics")).rejects.toThrow(
    /^Cannot read this run\. Check the run ID and local state\.$/,
  );
  expect(f.print).toHaveBeenCalledTimes(2);
  expect(existsSync(f.directory)).toBe(false);
});

it("keeps raw status local and only shares finite task facts, never checkpoint fields", async () => {
  const f = fixture();
  const store = new Store(f.directory);
  const setup = options();
  setup.config.agents = {
    "private-server": {
      command: ["private-command"],
      env: { TOKEN: "private-secret" },
    },
  };
  let id: string;
  try {
    const task = store.create(f.root, workspace(f.root), "private-question", setup);
    id = task.id;
    task.answer = "private-reply";
    task.message = "private-error";
    task.failureKind = "transport";
    task.status = "blocked";
    task.phase = "review";
    const attempt = store.begin(task, "private-server", "private-reason");
    store.checkpoint(task, { ...attempt, state: "failed", sessionId: "private-session" });
    store.release(task);
  } finally {
    store.close();
  }
  const raw = await f.status(id, "--json");
  expect(raw).toContain("private-secret");
  expect(raw).toContain("private-session");
  const report = await f.status(id, "--diagnostics");
  expect(report).not.toContain("private-");
  expect(report).not.toContain(id);
  expect(JSON.parse(report).run).toEqual({
    autopilot: false,
    phase: "review",
    status: "blocked",
    verification: "pending",
    failure: "transport",
    attempts: 1,
    uncertain: false,
  });
  expect(await f.status(id, "--json", "--diagnostics")).toBe(report);
  expect(await f.status(id, "--json")).toBe(raw);
});

it("reports an unconfirmed stop only after the owner of a running attempt exits", async () => {
  const f = fixture();
  const store = new Store(f.directory);
  try {
    const task = store.create(f.root, workspace(f.root), "private-question", options());
    const attempt = store.begin(task, "private-agent");
    const report = () =>
      diagnostics({ version: "0.5.1" }, store.recent(f.root)[0], store.attempts(task.id));
    const cli = async () => JSON.parse(await f.status(task.id, "--diagnostics")).run;
    const warning = t("有操作尚未确认停止");

    expect(await cli()).toMatchObject({ status: "running", uncertain: false });
    expect(diagnosticText(report())).not.toContain(warning);
    store.release(task);
    expect(store.attempts(task.id)[0]?.state).toBe("running");
    expect(await cli()).toMatchObject({ status: "blocked", uncertain: true });
    expect(diagnosticText(report())).toContain(warning);
    expect(diagnosticText(report())).not.toContain("private-");

    store.saveAttempt(task.id, { ...attempt, state: "interrupted" });
    expect(await cli()).toMatchObject({ status: "blocked", uncertain: false });
    expect(diagnosticText(report())).not.toContain(warning);
  } finally {
    store.close();
  }
});

it("rejects free text in enum-shaped legacy fields before it reaches a diagnostic preview", () => {
  const run = JSON.parse(
    JSON.stringify({
      phase: "private-phase",
      status: "private-status",
      failureKind: "private-category",
      verification: "private-check",
      autopilot: { id: "private-cruise" },
    }),
  ) as Run;
  const report = diagnostics({ version: "private-version", number: NaN }, run, [
    { id: "private-attempt", phase: "implement", state: "uncertain", agent: "private-user" },
  ]);
  expect(report.run).toEqual({
    autopilot: true,
    phase: null,
    status: null,
    verification: null,
    attempts: 1,
    uncertain: true,
  });
  expect(report.ekiden).toBeNull();
  expect(report).not.toHaveProperty("build");
  expect(JSON.stringify(report)).not.toContain("private-");
  expect(diagnosticText(report)).not.toContain("private-");
});
