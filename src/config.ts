import { byRole, workflowRoles } from "./agents/roles.js";
import { t } from "./i18n.js";
import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

import { z } from "zod";
import { lightTask } from "./light-task.js";
import { acceptanceText, teamName, teamProfile, teamRef } from "./teams.js";
import { accountId, accountPreferences } from "./accounts.js";

import { agentId, type Adapters, type AgentId, type AgentSpec } from "./adapters/types.js";
import { AGENTS, knownAgentIds, knownSpec, type DeclaredAgent } from "./agents/registry.js";
import { canSetEffort } from "./agents/models.js";
import { roleDefaults } from "./routing.js";
import { CONFIG_FILE } from "./brand.js";
import { handoffSchema, mountSelection } from "./relay.js";
import { CRUISE_TASK_MAX_LENGTH } from "./cruise-task.js";

const commandSchema = z.array(z.string().min(1)).min(1);
const commands = z.array(commandSchema).optional();

// Independent of agent references. A damaged field can be repaired in isolation on init.
const executionSettings = {
  autopilotFocus: z.string().trim().min(1).max(4000).optional(),
  timeoutSeconds: z.number().int().positive().max(86_400).default(900),
  testCommands: commands,
  autopilotEvidenceCommands: commands,
  autopilotRepairLimit: z.number().int().min(1).max(5).optional(),
  autopilotWorktreeSetup: commands,
};
export const taskTypeSchema = z.enum([
  "general",
  "planning",
  "review",
  "implementation",
  "documentation",
  "testing",
  "debugging",
  "refactoring",
]);
const modelsSchema = z.record(agentId, z.string().trim().min(1).max(200)).prefault({});
const effortsSchema = z.record(agentId, z.string().trim().min(1).max(120)).prefault({});
const defaults = roleDefaults(Object.entries(AGENTS))!;
const roleSettings = z.strictObject(byRole((role) => agentId.default(defaults.roles[role])));
const autopilotFallbacksSchema = z
  .strictObject(byRole(() => z.array(agentId).prefault([])))
  .prefault({});

/** A locally declared ACP agent: any stdio JSON-RPC command works. */
const acpAgentEntry = z.strictObject({
  label: z.string().trim().min(1).max(80).optional(),
  command: commandSchema,
  capabilities: z
    .strictObject({
      shell: z.boolean().optional(),
      shellRequiresApproval: z.boolean().optional(),
      streaming: z.boolean().optional(),
      resumeSameModel: z.boolean().optional(),
    })
    .optional(),
  env: z.record(z.string().min(1), z.string()).optional(),
  /** Auto-answer permission requests; the default keeps every approval. */
  permission: z.enum(["deny", "allow"]).optional(),
});
export const reservedAgentIds = ["auto", "constructor"];
const agentsSchema = z
  .record(
    agentId.refine((id) => !reservedAgentIds.includes(id), {
      error: () => t("Agent ID 与保留名称冲突"),
    }),
    acpAgentEntry,
  )
  .prefault({});

/** The normal Codex home is always first. Extra homes are local directories,
 * never credentials or instructions to log into a different account. */
const accountPools = z.strictObject({
  codex: z.array(
    z.strictObject({
      id: agentId.max(48),
      home: z
        .string()
        .trim()
        .refine(isAbsolute, { error: () => t("CODEX_HOME 必须是绝对路径") }),
    }),
  ),
});

/** Model and effort rules are declared per agent spec, never per name. */
function agentIssues(
  value: {
    models: Record<string, string>;
    efforts: Record<string, string>;
    agents: Record<string, DeclaredAgent>;
  },
  ctx: z.RefinementCtx,
) {
  for (const id of new Set([...Object.keys(value.models), ...Object.keys(value.efforts)])) {
    // An explicit ACP launch command replaces even a native agent of this id.
    if (Object.hasOwn(value.agents, id)) continue;
    const spec = knownSpec(id);
    if (!spec) continue;
    const model = value.models[id];
    if (model !== undefined && spec.modelId && !spec.modelId.safeParse(model).success)
      ctx.addIssue({
        code: "custom",
        path: ["models", id],
        message: spec.label + t(" 不支持该模型 ID"),
      });
    const effort = value.efforts[id];
    if (effort === undefined) continue;
    if (spec.effort && !spec.effort.safeParse(effort).success)
      ctx.addIssue({
        code: "custom",
        path: ["efforts", id],
        message: spec.label + t(" 不支持该推理档位"),
      });
    if (spec.models === "required-catalog" && model === undefined)
      ctx.addIssue({
        code: "custom",
        path: ["efforts", id],
        message: t("先选择 ") + spec.label + t(" 的模型，再选择推理变体"),
      });
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Read old names only when the corresponding current setting is absent.
 * Invalid explicit values must reach the schema without being repaired. */
function normalizeSettings(input: unknown, project: boolean) {
  if (!isRecord(input)) return input;
  const { codexEffort, opencodeVariant, ...current } = input;
  if (project) {
    delete current.goExtraUsageDisabled;
    delete current.allowUnknownGoQuota;
  }
  const { efforts } = current;
  if (
    (codexEffort !== undefined || opencodeVariant !== undefined) &&
    (efforts === undefined || isRecord(efforts))
  ) {
    current.efforts = {
      ...(codexEffort !== undefined && { codex: codexEffort }),
      ...(opencodeVariant !== undefined && { opencode: opencodeVariant }),
      ...efforts,
    };
  }
  return current;
}

export const modelSettingsSchema = z.preprocess(
  (input) => normalizeSettings(input, false),
  z.strictObject({
    models: modelsSchema,
    efforts: effortsSchema,
    roles: roleSettings.optional(),
  }),
);
export type ModelSettings = z.infer<typeof modelSettingsSchema>;
export function modelSettings({ models, efforts, roles }: ModelSettings): ModelSettings {
  return { models, efforts, ...(roles && { roles }) };
}
export function modelEffort(
  agent: AgentId,
  spec: AgentSpec | undefined,
  config: Pick<ModelSettings, "models" | "efforts">,
) {
  return canSetEffort(spec?.models, config.models[agent]) ? config.efforts[agent] : undefined;
}

export const configSchema = z.preprocess(
  (input) => normalizeSettings(input, true),
  z
    .strictObject({
      models: modelsSchema,
      efforts: effortsSchema,
      /** Local ACP declarations; each becomes a registered agent. */
      agents: agentsSchema,
      accountPools: accountPools.optional(),
      /** Host snapshot, for workers and resume only. */
      localAccounts: accountPreferences.optional(),
      coordinator: agentId.default(defaults.coordinator),
      delegates: z.array(agentId).default(defaults.delegates),
      roles: roleSettings.prefault({}),
      fallback: z.array(agentId).default(defaults.fallback),
      routes: z.partialRecord(taskTypeSchema, agentId).default({}),
      allowUnknownQuota: z.boolean().default(false),
      /** One standby reviewer for an autopilot review stopped by quota or rate limiting. */
      standbyReviewer: agentId.optional(),
      /** Ordered candidates per autopilot role, used only by autopilot. */
      autopilotFallbacks: autopilotFallbacksSchema,
      ...executionSettings,
    })
    .superRefine((config, ctx) => {
      const profiles = config.accountPools?.codex;
      if (!profiles?.length) return;
      if (config.agents.codex)
        ctx.addIssue({
          code: "custom",
          path: ["agents", "codex"],
          message: t("账号池需要原生 Codex"),
        });
      const ids = new Set([...knownAgentIds, ...Object.keys(config.agents)]);
      for (const [index, profile] of profiles.entries()) {
        const id = accountId("codex", profile.id);
        if (ids.has(id))
          ctx.addIssue({
            code: "custom",
            path: ["accountPools", "codex", index, "id"],
            message: t("账号 ID 重复或与现有 Agent 冲突: ") + id,
          });
        ids.add(id);
      }
    })
    .superRefine(agentIssues),
);
export type AppConfig = z.infer<typeof configSchema>;

export const modeSchema = z.enum(["agent", "auto", "workflow", "direct"]);
export const difficultySchema = z.enum(["simple", "normal", "complex"]);
export const reviewSchema = z.enum(["auto", "always", "never"]);
/** Only the chosen provider and its account replicas share this role's override.
 * An empty override explicitly requests the provider's defaults. */
export const cruiseModels = z.partialRecord(
  z.enum(workflowRoles),
  z.strictObject({
    model: z.string().trim().min(1).max(200).optional(),
    effort: z.string().trim().min(1).max(120).optional(),
  }),
);

export const cruiseTask = z
  .string()
  .trim()
  .min(1)
  .max(CRUISE_TASK_MAX_LENGTH)
  .refine((text) => !text.includes("\0"));

export const optionsSchema = z.object({
  /** Explicit desktop intent. Older turns and ordinary CLI turns keep their current behavior. */
  intent: z.enum(["discuss", "deliver"]).optional(),
  collaboration: z.enum(["auto", "solo"]).optional(),
  /** A project conversation with an isolated planner and a supervised writer. */
  orchestrate: z.literal(true).optional(),
  mode: modeSchema.default("auto"),
  difficulty: difficultySchema.default("normal"),
  review: reviewSchema.default("auto"),
  taskType: taskTypeSchema.default("implementation"),
  agent: agentId.optional(),
  /** One-shot reviewer for this run. The project's `roles.review` is untouched. */
  reviewer: agentId.optional(),
  /** Autopilot retries the review once on this agent after a quota stop. */
  standbyReviewer: agentId.optional(),
  /** Autopilot re-probes each role from its first candidate at every new stage and round. */
  madRun: z.boolean().optional(),
  /** One cruise's goal survives replanning independently of the project's scope. */
  cruiseTask: cruiseTask.optional(),
  /** The user requires the configured project suite on every round of this cruise. */
  requireChecks: z.literal(true).optional(),
  unattended: z.literal(true).optional(),
  acceptance: acceptanceText.optional(),
  team: teamRef.extend({ name: teamName, members: teamProfile.shape.members }).optional(),
  light: lightTask.optional(),
  cruiseModels: cruiseModels.optional(),
  mounts: mountSelection.optional(),
  handoff: handoffSchema.optional(),
  config: configSchema,
});
export type RunOptions = z.infer<typeof optionsSchema>;

export function preferredExecutor(options: RunOptions): AgentId {
  return (
    options.agent ?? options.config.routes?.[options.taskType] ?? options.config.roles.implement
  );
}

/** Every id a config names must be one this build knows: native, in the ACP
 * catalog, or declared under `agents`. Whether it can launch here is decided at
 * run time against the assembled adapters. */
function validateAgentRefs(config: AppConfig): void {
  const known = new Set<string>([...knownAgentIds, ...Object.keys(config.agents)]);
  const require = (id: string, where: string) => {
    if (!known.has(id))
      throw new Error(t("未知 Agent ") + JSON.stringify(id) + "（" + where + "）");
  };
  require(config.coordinator, "coordinator");
  for (const id of config.delegates) require(id, "delegates");
  for (const id of config.fallback) require(id, "fallback");
  for (const role of workflowRoles) require(config.roles[role], "roles." + role);
  if (config.standbyReviewer !== undefined) require(config.standbyReviewer, "standbyReviewer");
  for (const role of workflowRoles)
    for (const id of config.autopilotFallbacks[role]) require(id, "autopilotFallbacks." + role);
  for (const [type, id] of Object.entries(config.routes)) require(id, "routes." + type);
  for (const id of Object.keys(config.models)) require(id, "models." + id);
  for (const id of Object.keys(config.efforts)) require(id, "efforts." + id);
}

export function parseConfig(value: unknown): AppConfig {
  // A JSON editor can associate a local schema with the project. Ekiden
  // never resolves that URI or forwards it to a worker or resumed run.
  if (isRecord(value) && Object.hasOwn(value, "$schema")) {
    const { $schema, ...input } = value;
    z.string().trim().min(1).parse($schema);
    value = input;
  }
  const config = configSchema.parse(value);
  if (config.localAccounts) throw new Error(t("localAccounts 仅可由本机账号管理器设置。"));
  validateAgentRefs(config);
  return config;
}

export function readConfigFile(path: string): AppConfig {
  return parseConfig(JSON.parse(readFileSync(path, "utf8")));
}

export function projectConfigPath(cwd: string): string {
  return join(cwd, CONFIG_FILE);
}

function projectInput(cwd: string, path?: string): Record<string, unknown> {
  try {
    return JSON.parse(readFileSync(path ?? projectConfigPath(cwd), "utf8"));
  } catch (error) {
    if (!path && (error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}

/** Preserve only explicitly supplied settings. Validate all agent references together
 * before probing any project-provided command. Never persist implicit defaults. */
export function existingConfig(cwd: string) {
  let raw: Record<string, unknown>;
  try {
    const input = normalizeSettings(projectInput(cwd), true);
    raw = isRecord(input) ? input : {};
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    raw = {};
  }
  const settings: Record<string, unknown> = {};
  for (const [key, schema] of Object.entries(executionSettings)) {
    if (!Object.hasOwn(raw, key)) continue;
    const field = schema.safeParse(raw[key]);
    if (field.success) settings[key] = field.data;
    else if (key === "timeoutSeconds") settings[key] = schema.parse(undefined);
    delete raw[key];
  }
  try {
    const { agents } = parseConfig(raw);
    return { agents, settings: { ...raw, ...settings } };
  } catch {
    // Never echo a potentially sensitive declaration in diagnostic output.
    return {
      agents: {},
      settings,
      warning: "Check project agent references with doctor --config-only.",
    };
  }
}

export function readConfig(cwd: string, path?: string): AppConfig {
  return parseConfig(projectInput(cwd, path));
}

/** Resolve missing settings from one snapshot of the project and its launchable
 * agents. Explicit preferences (including empty lists) and saved runs stand. */
export function readProject(cwd: string, assemble: (config: AppConfig) => Adapters, path?: string) {
  const input = projectInput(cwd, path);
  const config = parseConfig(input);
  const adapters = assemble(config);
  const local = roleDefaults(Object.entries(adapters).map(([id, adapter]) => [id, adapter.spec]));
  if (local) {
    for (const role of workflowRoles) {
      if (!Object.hasOwn(input.roles ?? {}, role)) config.roles[role] = local.roles[role];
    }
    if (input.coordinator === undefined) config.coordinator = local.coordinator;
    if (input.fallback === undefined) config.fallback = local.fallback;
    if (input.delegates === undefined)
      config.delegates = local.delegates.filter((id) => id !== config.coordinator);
  }
  return { config, adapters };
}
