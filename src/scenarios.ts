import { z } from "zod";
import type { DatabaseSync } from "node:sqlite";
import { t } from "./i18n.js";
import { builtinAgentIds } from "./agents/registry.js";
import { teamName } from "./teams.js";

export const scenarioTable =
  "CREATE TABLE IF NOT EXISTS ui_scenarios (id TEXT PRIMARY KEY, data TEXT NOT NULL)";
const action = z.enum([
  "new-project",
  "project-confirm",
  "new-chat",
  "agent",
  "files",
  "file",
  "sidebar",
  "preferences",
  "projects",
  "general",
  "close",
  "archive",
  "restore",
  "project-menu",
  "menu-archive",
  "project-open",
  "routing",
  "team",
  "git",
  "chat",
  "code",
]);
export type StepAction = z.infer<typeof action>;
// The isolated demo only exposes the native registry with all execution disabled.
const agent = z.enum(["auto", ...builtinAgentIds]);
const box = z.tuple([z.number(), z.number(), z.number(), z.number()]);
export const stepCapture = z
  .strictObject({
    action,
    agent: agent.optional(),
    box,
    after: z.number().int().nonnegative().max(65535),
    issue: z
      .enum(["missing", "obscured", "moved", "outcome", "outline", "timeout", "capture", "launch"])
      .optional(),
  })
  .refine((item) => (item.action === "agent" ? !!item.agent : !item.agent));
export type DemoStep = z.infer<typeof stepCapture>;
export type StepIssue = NonNullable<DemoStep["issue"]>;
export interface ScenarioResult {
  build: string;
  revision?: string;
  at: number;
  failed?: { step: number; issue: StepIssue; picture?: string };
  pictures: string[];
}
export interface Scenario {
  id: string;
  name: string;
  enabled: boolean;
  steps: DemoStep[];
  width: number;
  height: number;
  baseline: ScenarioResult;
  latest?: ScenarioResult;
}
export const scenarioRequest = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("record"), name: teamName }),
  z.strictObject({ action: z.literal("run"), id: z.uuid() }),
  z.strictObject({ action: z.literal("set"), id: z.uuid(), enabled: z.boolean() }),
  z.strictObject({ action: z.literal("remove"), id: z.uuid() }),
]);
export type ScenarioRequest = z.infer<typeof scenarioRequest>;

export function readScenario(db: DatabaseSync, id: string): Scenario {
  const row = db.prepare("SELECT data FROM ui_scenarios WHERE id=?").get(z.uuid().parse(id));
  if (!row) throw new Error(t("找不到验收场景。"));
  return JSON.parse(String(row.data)) as Scenario;
}
export function scenarios(db: DatabaseSync) {
  return db
    .prepare(
      "SELECT json_remove(data,'$.baseline.pictures','$.baseline.failed.picture','$.latest.pictures','$.latest.failed.picture') AS info FROM ui_scenarios ORDER BY rowid DESC",
    )
    .all()
    .map(
      (row) =>
        JSON.parse(String(row.info)) as Omit<Scenario, "baseline" | "latest"> & {
          baseline: Omit<ScenarioResult, "pictures">;
          latest?: Omit<ScenarioResult, "pictures">;
        },
    );
}
export function storeScenario(
  db: DatabaseSync,
  id: string,
  patch: Scenario | ScenarioResult | boolean | null,
) {
  if (patch === null) {
    db.prepare("DELETE FROM ui_scenarios WHERE id=?").run(id);
    return;
  }
  if (typeof patch === "object" && "steps" in patch) {
    if (patch.id !== id || !patch.steps.length || patch.steps.length > 24)
      throw new Error(t("请录制 1 至 24 步。"));
    db.prepare("INSERT INTO ui_scenarios(id,data) VALUES(?,?)").run(id, JSON.stringify(patch));
    return;
  }
  const row = readScenario(db, id);
  if (typeof patch === "boolean") row.enabled = patch;
  else row.latest = patch;
  db.prepare("UPDATE ui_scenarios SET data=? WHERE id=?").run(JSON.stringify(row), id);
}
