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
    lead.capabilities.shell = false;
    const prompts: string[] = [];
    const coordinator: AgentAdapter = {
      spec: lead,
      probe,
      async run(request) {
        prompts.push(request.prompt);
        if (prompts.length > 1) return "Reviewed the report.";
        const delegate = request.tools!.find((tool) => tool.spec.name === "delegate_agent")!;
        await delegate.invoke({ agent: "studio-ci", role: "implement", task: "运行测试" });
        return "Waiting for the report.";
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
        return approved ? "Checks passed." : "Skipped checks.";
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
      expect(pending.primary).toBe("lead");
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
      if (choice === "deny") expect(done.message).toBe("受委派的 Agent 未获授权，已停止自动执行。");
      expect(done.approval).toBeUndefined();
      expect(ui.awaitingApproval(run)).toBe(false);
      expect(() => ui.decideCommand({ ...choiceId, accept: true })).toThrow(/过期/);
      expect(decisions).toEqual([choice === "allow"]);
      expect(events.filter(({ event }) => event === "approval")).toHaveLength(1);
      expect(done.attempts.filter((a) => a.agent === "studio-ci")).toHaveLength(1);
      expect(store.attempts(run).find((attempt) => attempt.agent === "studio-ci")?.state).toBe(
        choice === "allow" ? "succeeded" : choice === "deny" ? "failed" : "interrupted",
      );
      expect(prompts).toHaveLength(choice === "allow" ? 2 : 1);
      if (choice === "allow") expect(prompts[1]).toContain("Checks passed.");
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
