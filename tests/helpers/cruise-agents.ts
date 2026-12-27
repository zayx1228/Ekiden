import type { AgentStatus } from "../../src/adapters/types.js";
import { configSchema } from "../../src/config.js";

export const signedIn: AgentStatus = {
  version: "fixture",
  authenticated: true,
  models: ["opencode-go/deepseek-v4.1-flash"],
  quota: { status: "ok", windows: [] },
};

export const plan = (objective: string, acceptanceCriteria: string[] = []) =>
  JSON.stringify({ subtasks: [{ id: "one", objective, dependencies: [], acceptanceCriteria }] });

export function config(extra: object = {}) {
  return configSchema.parse({
    roles: { plan: "zcode", implement: "opencode", review: "codex" },
    models: { zcode: "glm-5.3", opencode: signedIn.models[0] },
    testCommands: [[process.execPath, "--version"]],
    ...extra,
  });
}
