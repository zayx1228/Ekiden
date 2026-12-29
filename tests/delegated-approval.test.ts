import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import { unknownQuota, type AgentAdapter } from "../src/adapters/types.js";
import { declaredSpec } from "../src/agents/registry.js";
import { DesktopController } from "../src/desktop/controller.js";
import type { RunEvent } from "../src/desktop/contracts.js";
import { Store } from "../src/store.js";

it.each(["allow", "deny", "cancel"])(
  "binds delegated command approval to the actual worker and honors %s once",
  async (choice) => {
    const dir = mkdtempSync(join(realpathSync.native(tmpdir()), "ekiden-worker-approval-"));
    const cwd = join(dir, "repo");
    mkdirSync(cwd);
    execFileSync("git", ["init", "-q"], { cwd });
    const store = new Store(join(dir, "state"));
    const events: RunEvent[] = [];
    const probe = async () => ({
      version: "fixture",
      authenticated: true,
      models: [],
      quota: unknownQuota,
    });
    const lead = declaredSpec("lead", { command: [], label: "Coordinator", permission: "deny" });
    lead.capabilities.delegate = true;
    lead.capabilities.readOnlyPlanning = true;
    lead.capabilities.shell = false;
    const prompts: string[] = [];
    const coordinator: AgentAdapter = {
      spec: lead,
      probe,
      async run(request) {
        prompts.push(request.prompt);
        expect(request.readOnlyPlanning).toBe(true);
        expect(request.tools).toBeUndefined();
        return JSON.stringify({ kind: "quick", summary: "让 Studio CI 执行批准的测试。" });
      },
    };
    const command = "node --test private-check.test.cjs";
    const decisions: boolean[] = [];
    const worker: AgentAdapter = {
      spec: declaredSpec("studio-ci", {
        label: "Studio CI",
        command: [],
        capabilities: { shellRequiresApproval: true },
      }),
      probe,
      async run(request, _emit, signal) {
        // A worker cannot claim the lead's identity. No command is actually run.
        const approved = await request.confirmCommand!(
          { command, cwd: request.cwd },
          signal,
          "lead",
        );
        decisions.push(approved);
        // A normal reply after refusal must not override the user's decision.
        return JSON.stringify({
          kind: "done",
          answer: approved ? "Checks passed." : "Skipped checks.",
          checks: approved
            ? [{ command: "node --test", status: "passed", detail: "Fixture suite passed" }]
            : [],
        });
      },
    };
    const ui = new DesktopController(
      store,
      { lead: coordinator, "studio-ci": worker },
      { cwd, root: cwd },
      (event) => events.push(event),
    );
    try {
      const run = await ui.start({ task: "请委派 Studio CI 运行测试", primary: "auto" });
      await vi.waitFor(() => expect(ui.awaitingApproval(run)).toBe(true), { timeout: 5000 });
      const pending = ui.detail(run);
      expect(pending.primary).toBe("studio-ci");
      expect(pending.approval).toMatchObject({ agent: "Studio CI", command, cwd });
      expect(ui.view().runs[0]?.awaitingApproval).toBe(true);
      expect(decisions).toEqual([]);
      const choiceId = { run, id: pending.approval!.id, accept: choice === "allow" };
      if (choice === "cancel") ui.cancel(run);
      else ui.decideCommand(choiceId);
      await vi.waitFor(() => expect(ui.detail(run).status).not.toBe("running"), { timeout: 5000 });
      const done = ui.detail(run);
      expect(done.status).toBe(
        choice === "allow" ? "succeeded" : choice === "cancel" ? "cancelled" : "failed",
      );
      if (choice === "deny") expect(done.message).toBe("studio-ci 操作未获授权，已停止自动切换。");
      expect(done.approval).toBeUndefined();
      expect(ui.awaitingApproval(run)).toBe(false);
      expect(() => ui.decideCommand({ ...choiceId, accept: true })).toThrow(/过期/);
      expect(decisions).toEqual([choice === "allow"]);
      expect(events.filter(({ event }) => event === "approval")).toHaveLength(1);
      expect(done.attempts.filter((a) => a.agent === "studio-ci")).toHaveLength(1);
      expect(store.attempts(run).find((attempt) => attempt.agent === "studio-ci")?.state).toBe(
        choice === "allow" ? "succeeded" : choice === "deny" ? "failed" : "interrupted",
      );
      expect(prompts).toHaveLength(1);
      expect(done.attempts.map((attempt) => attempt.phase)).toEqual(["plan", "implement"]);
      if (choice === "allow") expect(store.get(run).answer).toBe("Checks passed.");
      expect(
        JSON.stringify([
          events,
          prompts,
          store.logs(run),
          store.get(run),
          store.attempts(run),
          done,
        ]),
      ).not.toContain("private-check.test.cjs");
    } finally {
      await ui.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
  15_000,
);
