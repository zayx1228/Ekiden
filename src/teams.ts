import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { workflowRoles } from "./agents/roles.js";
import { agentId } from "./adapters/types.js";
import { t } from "./i18n.js";
import { mountSelection } from "./relay.js";
import { ACCEPTANCE_MAX_LENGTH } from "./cruise-task.js";
import { clean } from "./run-logs.js";

export const teamsTable =
  "CREATE TABLE IF NOT EXISTS agent_teams(id TEXT PRIMARY KEY, data TEXT NOT NULL)";
const plainText = (length: number) =>
  z
    .string()
    .trim()
    .overwrite((text) => text.replaceAll("\r\n", "\n"))
    .max(length)
    .refine((value) => !value.includes("\0") && clean(value) === value);
export const acceptanceText = plainText(ACCEPTANCE_MAX_LENGTH);
export const teamName = plainText(48).refine((text) => text.length > 0 && !/[\r\n]/u.test(text));
export const teamRef = z.strictObject({ id: z.uuid(), revision: z.number().int().positive() });
const member = z.strictObject({
  agent: agentId,
  model: z.string().max(200),
  effort: z.string().min(1).max(120).optional(),
  fallbacks: z.array(agentId).max(32),
});
// Deliberately no config spread, session, command line, billing identity,
// workspace path, user task, chat history or skill contents.
export const teamProfile = z.strictObject({
  name: teamName,
  members: z.record(z.enum(workflowRoles), member),
  acceptance: acceptanceText,
  madRun: z.boolean(),
  mounts: mountSelection.optional(),
});
const record = teamProfile.extend(teamRef.shape);
export type AgentTeam = z.infer<typeof record>;
export type TeamRef = z.infer<typeof teamRef>;
export type TeamProfile = z.infer<typeof teamProfile>;

/** The renderer previews the role order against current adapter capabilities.
 * Dispatch still resolves the saved revision, never an order supplied by the UI. */
export function teamSelection({
  id,
  revision,
  name,
  members,
}: Pick<AgentTeam, "id" | "revision" | "name" | "members">) {
  const { agent, fallbacks } = members.plan;
  return { id, revision, name, planners: [agent, ...fallbacks] };
}

export function readTeams(db: DatabaseSync) {
  return db
    .prepare("SELECT data FROM agent_teams ORDER BY rowid DESC")
    .all()
    .map((row) => record.parse(JSON.parse(String(row.data))));
}

export function requireTeam(teams: AgentTeam[], ref: TeamRef) {
  const item = teams.find((row) => row.id === ref.id && row.revision === ref.revision);
  if (!item) throw new Error(t("团队已更改，请重新选择。"));
  return item;
}

export function changeTeam(db: DatabaseSync, profile?: TeamProfile, ref?: TeamRef) {
  const teams = readTeams(db);
  const previous = ref && requireTeam(teams, ref);
  if (!profile) {
    if (!previous) throw new Error(t("团队已更改，请重新选择。"));
    db.prepare("DELETE FROM agent_teams WHERE id=?").run(previous.id);
    return;
  }
  const value = teamProfile.safeParse(profile);
  if (!value.success) throw new Error(t("请核对团队名称、验收习惯和分工，不要填写凭据。"));
  const key = (name: string) => name.normalize("NFC").toLowerCase();
  if (teams.some((item) => item.id !== previous?.id && key(item.name) === key(value.data.name)))
    throw new Error(t("已有同名团队，请换一个名称。"));
  const team = {
    ...value.data,
    id: previous?.id ?? randomUUID(),
    revision: (previous?.revision ?? 0) + 1,
  };
  db.prepare(
    "INSERT INTO agent_teams(id,data) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
  ).run(team.id, JSON.stringify(team));
  return team;
}
