import { z } from "zod";
import { createHash } from "node:crypto";
import { t } from "../i18n.js";
import type { Adapters } from "../adapters/types.js";
import { workflowRoles } from "../agents/roles.js";
import { knownSpec, specOf } from "../agents/registry.js";
import { previewEffort, previewLabel, previewModel, unsafe } from "./agent-preview.js";
import { fallbackProviders } from "../autopilot-round.js";
import { providerOf } from "../accounts.js";
import { modelEffort, type RunOptions } from "../config.js";
import { mountSelection } from "../relay.js";
import type { SkillInfo } from "../skills.js";
import type { Run, Store } from "../store.js";
import {
  acceptanceText,
  requireTeam,
  teamName,
  teamRef,
  teamSelection,
  type AgentTeam,
  type TeamProfile,
} from "../teams.js";
import type { CruiseAssignments, TeamCatalog, TeamSummary } from "./contracts.js";
import { applyCruiseChoices, assignments, type PreparedTeam } from "./cruise-launch.js";

const changeSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("save"),
    token: z.uuid(),
    name: teamName,
    ref: teamRef.optional(),
    assignments: assignments.optional(),
    acceptance: acceptanceText,
    madRun: z.boolean(),
    mounts: mountSelection.optional(),
  }),
  z.strictObject({ action: z.literal("rename"), ref: teamRef, name: teamName }),
  z.strictObject({ action: z.literal("remove"), ref: teamRef }),
]);

function portable(
  options: Pick<RunOptions, "config" | "cruiseModels" | "madRun" | "mounts" | "acceptance">,
  plan: PreparedTeam,
) {
  const { config, cruiseModels, acceptance, madRun, mounts } = options;
  const members = {} as TeamProfile["members"];
  for (const role of workflowRoles) {
    const agent = providerOf(config, config.roles[role]);
    const override = cruiseModels?.[role];
    const model = (override ? override.model : config.models[agent]) ?? "";
    const effort = override
      ? override.effort
      : modelEffort(agent, plan.adapters[agent]?.spec, config);
    const fallbacks = fallbackProviders(config, role).filter((id) => id !== agent);
    if (
      [agent, ...fallbacks].some(unsafe) ||
      (model && previewModel(model) !== model) ||
      (effort && previewEffort(effort) !== effort)
    )
      throw new Error(t("存在不可保存的模型或 Agent，请重新选择。"));
    members[role] = { agent, model, ...(effort && { effort }), fallbacks };
  }
  return { members, acceptance: acceptance ?? "", madRun: !!madRun, ...(mounts && { mounts }) };
}

function choices(
  plan: PreparedTeam,
  profile: Omit<TeamProfile, "name">,
  skills: TeamCatalog["skills"],
) {
  const assignments: CruiseAssignments = {};
  const { members, acceptance, madRun, mounts } = profile;
  let unavailable = false;
  for (const role of workflowRoles) {
    const member = members[role];
    const agent = plan.providers.indexOf(member.agent);
    const fallbacks = member.fallbacks.map((id) => plan.providers.indexOf(id));
    if (agent < 0 || fallbacks.includes(-1)) unavailable = true;
    const configured = plan.preview.choices.agents[agent]?.queues[role][0];
    const same =
      !!configured &&
      (configured.model ?? "") === member.model &&
      configured.effort === member.effort;
    assignments[role] = {
      agent,
      fallbacks,
      ...(!same && { model: member.model, ...(member.effort && { effort: member.effort }) }),
    };
  }
  if (mounts?.some((ref) => !skills.some((s) => s.id === ref.id && s.version === ref.version)))
    unavailable = true;
  return {
    assignments,
    madRun,
    acceptance,
    ...(mounts && { mounts }),
    ...(unavailable && { unavailable: true }),
  };
}
export function teamSummaries(
  store: Store,
  adapters: Adapters,
  teams: AgentTeam[] = store.teams(),
  available: Pick<SkillInfo, "id" | "version" | "name" | "manualOnly">[] = store.skills.available(
    teams.flatMap((team) => team.mounts ?? []),
  ),
): TeamSummary[] {
  const known = new Map(available.map((info) => [info.id, info]));
  // Project declarations can replace a built-in. The catalog is a fallback
  // for saved members no longer installed in this workspace.
  const label = (id: string) =>
    previewLabel((specOf(adapters, id) ?? knownSpec(id))?.label ?? id, id);
  return teams.map((team) => {
    const { acceptance, madRun, members, mounts } = team;
    const roles = {} as TeamSummary["members"];
    for (const role of workflowRoles) {
      const { agent, model, effort, fallbacks } = members[role];
      const first = [label(agent), model, effort].filter(Boolean).join(" · ");
      roles[role] = [first, ...fallbacks.map(label)].join(" → ");
    }
    let invalidMounts = false;
    const skills: string[] = [];
    for (const ref of mounts ?? []) {
      const info = known.get(ref.id);
      if (info?.version === ref.version && !info.manualOnly) skills.push(info.name);
      else {
        invalidMounts = true;
        skills.push(info?.manualOnly ? info.name + " · " + t("仅限手动选择") : t("技能已变化"));
      }
    }
    return {
      ...teamSelection(team),
      acceptance,
      madRun,
      members: roles,
      skills,
      ...(invalidMounts && { invalidMounts }),
    };
  });
}
export function teamCatalog(store: Store, plan: PreparedTeam, run?: Run): TeamCatalog {
  const teams = store.teams();
  const skills = store.skills.options();
  const summaries = teamSummaries(store, plan.adapters, teams, skills);
  const presets = teams.map((team, i) => ({ ...summaries[i]!, ...choices(plan, team, skills) }));
  const orderKey = createHash("sha256")
    .update(JSON.stringify([plan.providers, plan.preview.choices]))
    .digest("hex");
  if (!run) return { presets, skills, orderKey };
  if (!run.autopilot?.id || run.status === "running" || run.options.mode !== "workflow")
    throw new Error(t("请重新检查当前项目。"));
  const previous = portable(run.options, plan);
  return { presets, skills, orderKey, recent: choices(plan, previous, skills) };
}

export function editTeam(store: Store, plan: PreparedTeam | undefined, value: unknown) {
  const parsed = changeSchema.safeParse(value);
  if (!parsed.success) throw new Error(t("请核对团队名称、验收习惯和分工，不要填写凭据。"));
  const change = parsed.data;
  if (change.action === "remove") {
    store.writeTeam(undefined, change.ref);
    return;
  }
  if (change.action === "rename") {
    const { name, members, acceptance, madRun, mounts } = requireTeam(store.teams(), change.ref);
    if (name !== change.name)
      store.writeTeam({ name: change.name, members, acceptance, madRun, mounts }, change.ref);
    return;
  }
  if (!plan || plan.preview.token !== change.token) throw new Error(t("请重新检查当前项目。"));
  const selection = applyCruiseChoices(plan, change.assignments);
  if (change.mounts) store.skills.selected(change.mounts);
  const profile = portable(
    { ...selection, mounts: change.mounts, madRun: change.madRun, acceptance: change.acceptance },
    plan,
  );
  const team = store.writeTeam({ ...profile, name: change.name }, change.ref)!;
  return { id: team.id, revision: team.revision };
}
