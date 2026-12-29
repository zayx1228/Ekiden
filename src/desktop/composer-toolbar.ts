import { t } from "../i18n.js";
/** Pure presentation and draft state for the composer's sending toolbar.
 * Keeping the selection and model summary decisions here
 * lets the renderer stay a thin DOM binding and lets tests cover the exact
 * parameters a send will carry without opening an Electron window. */

import type { AgentId, PrimaryChoice } from "../adapters/types.js";
import { canSetEffort, effortLabel } from "../agents/models.js";
import type { Role } from "../agents/roles.js";
import type { Handoff } from "../relay.js";
import type { ModelSettings } from "../config.js";
import type { DesktopAgent, DraftClip, TeamSelection } from "./contracts.js";

export interface ComposerDraft {
  /** A temporary chat override for an unsent project goal. */
  useChat?: true;
  intent?: "discuss" | "deliver";
  /** Renderer-only split. The saved and submitted draft remains ordinary editable text. */
  reference?: { kind: "plan" | "revision"; body: string };
  clips?: DraftClip[];
  handoff?: Handoff;
  team?: TeamSelection;
  text: string;
  isolated: boolean;
  primary: PrimaryChoice;
  /** A manual choice in One task applies only to this delivery. */
  implementer?: PrimaryChoice;
  solo: boolean;
  modelSettings?: ModelSettings;
}

export function draftAgent(draft: ComposerDraft) {
  return draft.intent === "deliver" ? (draft.implementer ?? "auto") : draft.primary;
}

export function withDraftAgent(draft: ComposerDraft, choice: PrimaryChoice): ComposerDraft {
  return draft.intent === "deliver"
    ? { ...draft, implementer: choice }
    : { ...draft, primary: choice };
}

export function taskText(draft: ComposerDraft | undefined, note: string) {
  const body = draft?.intent === "deliver" && draft.reference?.body;
  return body && note ? body + "\n\n" + note : body || note;
}

/** An edited reference can also return as plain text after reopening the app. */
export function taskNote(text: string, body?: string) {
  if (!body) return text;
  if (text === body) return "";
  return text.startsWith(body + "\n\n") ? text.slice(body.length + 2) : text;
}

export function blankDraft(text = ""): ComposerDraft {
  return {
    text,
    isolated: false,
    primary: "auto",
    solo: false,
  };
}

export function cloneModelSettings(settings: ModelSettings): ModelSettings {
  return {
    models: { ...settings.models },
    efforts: { ...settings.efforts },
    ...(settings.roles && { roles: { ...settings.roles } }),
  };
}

/** A draft preference is only valid while that agent is registered here. */
export function normalizePrimary(
  primary: PrimaryChoice | string | undefined,
  agents: readonly Pick<DesktopAgent, "id">[],
): PrimaryChoice {
  return primary && primary !== "auto" && agents.some((agent) => agent.id === primary)
    ? (primary as PrimaryChoice)
    : "auto";
}

/** The exact routing parameters a send will submit for this draft. */
export function composerSelection(
  draft: Pick<ComposerDraft, "primary" | "solo">,
  agents: readonly Pick<DesktopAgent, "id">[],
): {
  primary: PrimaryChoice;
  collaboration: "auto" | "solo";
} {
  const primary = normalizePrimary(draft.primary, agents);
  return {
    primary,
    collaboration: draft.solo ? "solo" : "auto",
  };
}

export function currentModels(
  draft: Pick<ComposerDraft, "modelSettings"> | undefined,
  detail: { modelSettings: ModelSettings } | undefined,
  project: ModelSettings | undefined,
): ModelSettings {
  return draft?.modelSettings ?? detail?.modelSettings ?? project ?? { models: {}, efforts: {} };
}

export function effectiveRoles(
  settings: ModelSettings,
  fallback: ModelSettings["roles"],
): ModelSettings["roles"] {
  return settings.roles ?? fallback;
}

/** Start with the same complete set of roles used for dispatch. Without a
 * project or saved selection there are no defaults for the other two roles. */
export function withRoleChoice(
  settings: ModelSettings,
  fallback: ModelSettings["roles"],
  role: Role,
  agent: string,
): ModelSettings {
  const next = cloneModelSettings(settings);
  const roles = effectiveRoles(settings, fallback);
  if (roles) next.roles = { ...roles, [role]: agent };
  return next;
}

/** Keep each project's drafts separate while allowing a switch back to restore
 * the preferences that belonged to that project. */
export function switchProjectDrafts(
  projects: Map<string, Map<string, ComposerDraft>>,
  previousRoot: string | undefined,
  nextRoot: string | undefined,
  current: Map<string, ComposerDraft>,
): Map<string, ComposerDraft> {
  if (previousRoot) projects.set(previousRoot, current);
  if (!nextRoot) return new Map();
  const existing = projects.get(nextRoot);
  if (existing) return existing;
  const next = new Map<string, ComposerDraft>();
  projects.set(nextRoot, next);
  return next;
}

/** Apply a recommendation to this draft only. Reasoning levels belong
 * to the model they came from and must not travel to a different one. */
export function applyRecommendation(
  draft: ComposerDraft,
  settings: ModelSettings,
  id: AgentId,
  model?: string,
): ComposerDraft {
  if (draft.team || draft.handoff) return draft;
  const next = withDraftAgent(draft, id);
  if (!model || model === settings.models[id]) return next;
  const updated = cloneModelSettings(settings);
  updated.models[id] = model;
  delete updated.efforts[id];
  return applyModelSettingsToDraft(next, updated);
}

export function applyModelSettingsToDraft(
  draft: ComposerDraft,
  settings: ModelSettings,
): ComposerDraft {
  return { ...draft, modelSettings: cloneModelSettings(settings) };
}

function thinkingFor(
  agent: DesktopAgent | undefined,
  settings: ModelSettings,
  id: AgentId,
): string | undefined {
  return canSetEffort(agent?.models, settings.models[id]) ? settings.efforts[id] : undefined;
}

export function modelSummary(
  settings: ModelSettings,
  primary: PrimaryChoice,
  agents: readonly DesktopAgent[],
): { label: string; title: string } {
  if (primary === "auto") {
    const configured =
      Object.keys(settings.models).length > 0 || Object.keys(settings.efforts).length > 0;
    return {
      label: configured ? t("按 Agent 配置") : t("模型设置"),
      title: t("模型、推理与自动分工 · 自动路由在发送时确定模型"),
    };
  }
  const agent = agents.find((item) => item.id === primary);
  const configured = settings.models[primary];
  const thinking = thinkingFor(agent, settings, primary);
  const label = [
    configured ? configured.split("/").at(-1)! : t("默认模型"),
    thinking && effortLabel(thinking),
  ]
    .filter(Boolean)
    .join(" · ");
  return {
    label,
    title:
      t("模型与推理 · ") +
      (agent?.label ?? primary) +
      " · " +
      (configured ?? t("默认模型")) +
      (thinking ? " · " + effortLabel(thinking) : ""),
  };
}

export interface ComposerToolbarInput {
  agents: readonly DesktopAgent[];
  coordinator: string | null;
  /** The observable executor this run actually routed to, only while registered. */
  actualPrimary?: AgentId | undefined;
  roles?: ModelSettings["roles"];
  modelSettings: ModelSettings;
  draft: Pick<ComposerDraft, "text" | "primary" | "solo">;
  workspace: boolean;
  pending: boolean;
  loading: boolean;
  wrongFolder: boolean;
  locked: boolean;
  readOnly: boolean;
  starting: boolean;
  headRunning: boolean;
  running: boolean;
  cancelRequested: boolean;
}

export interface ComposerToolbarView {
  primary: PrimaryChoice;
  primaryLabel: string;
  collaboration: "auto" | "solo";
  collaborationLabel: string;
  executor: {
    determined: boolean;
    source: "preference" | "actual" | "pending";
    label: string;
  };
  summary: string;
  routingInfo: string;
  routingNote: string;
  routingButtonText: string;
  modelSummary: string;
  modelTitle: string;
  noAgents: boolean;
  hint: string;
  sendDisabled: boolean;
  sendTitle: string;
  stopDisabled: boolean;
  primaryDisabled: boolean;
  modelDisabled: boolean;
  routingDisabled: boolean;
}

export function composerToolbarView(input: ComposerToolbarInput): ComposerToolbarView {
  const agents = input.agents;
  const primary = normalizePrimary(input.draft.primary, agents);
  const manualAgent = primary !== "auto" ? agents.find((agent) => agent.id === primary) : undefined;
  const primaryLabel = primary === "auto" ? t("自动路由") : (manualAgent?.label ?? primary);
  const collaboration = input.draft.solo ? "solo" : "auto";
  const collaborationLabel = input.draft.solo ? t("仅主 Agent") : t("按需协作");
  const actualLabel = input.actualPrimary
    ? agents.find((agent) => agent.id === input.actualPrimary)?.label
    : undefined;
  const executor = manualAgent
    ? { determined: true, source: "preference" as const, label: manualAgent.label }
    : actualLabel
      ? { determined: true, source: "actual" as const, label: actualLabel }
      : { determined: false, source: "pending" as const, label: t("发送时确定") };
  const noAgents = agents.length === 0;
  const roles = effectiveRoles(input.modelSettings, input.roles);
  const rolePreference =
    roles && !noAgents
      ? (
          [
            [t("规划"), roles.plan],
            [t("实施"), roles.implement],
            [t("审查"), roles.review],
          ] as const
        )
          .flatMap(([name, id]) =>
            id
              ? [
                  name +
                    " " +
                    (agents.find((agent) => agent.id === id)?.label ?? id + t(" · 未安装")),
                ]
              : [],
          )
          .join(t("、"))
      : "";

  const info: string[] = [];
  const soloHint = input.draft.solo ? t("，不委派，也不切换到其他 Agent。") : undefined;
  const actualPrefix = input.running ? t("本轮实际执行者：") : t("上轮实际执行者：");
  if (primary === "auto") {
    if (rolePreference) info.push(t("配置偏好：") + rolePreference + t("。"));
    info.push(
      t("发送时按任务类型、难度和额度确定主 Agent") +
        (soloHint ?? t("，需要时委派给可用 Worker，提交前失败时按项目配置切换。")),
    );
  } else {
    info.push(
      primaryLabel +
        t(" 固定为主 Agent（手动指定优先于配置偏好）") +
        (soloHint ?? t("，可按需委派给可用 Worker，提交前失败时按项目配置切换。")),
    );
  }
  if (actualLabel) info.push(actualPrefix + actualLabel + t("。"));
  const agentHint = noAgents ? t("未检测到可用 Agent，请先安装或在项目中声明。") : "";
  if (agentHint) info.push(agentHint);
  const routingNote = manualAgent
    ? input.draft.solo
      ? t("由 {0} 独立执行，不委派、不换人。", primaryLabel)
      : t("已指定 {0}，可按需委派。", primaryLabel)
    : input.draft.solo
      ? t("每轮只选一位 Agent，不委派、不换人。")
      : t("此会话按任务选择主 Agent，可按需委派。");

  const model = modelSummary(input.modelSettings, primary, agents);
  const availabilityPrefix = noAgents ? t("无可用 Agent · ") : "";
  const executorPart =
    executor.source === "actual" ? actualPrefix + executor.label : t("执行者：") + executor.label;
  const summary =
    availabilityPrefix +
    (primary === "auto"
      ? t("路由偏好：自动路由 · ") + executorPart
      : t("路由偏好：手动指定主 Agent · ") + executorPart) +
    " · " +
    collaborationLabel;

  const primaryDisabled = input.pending || input.starting || input.loading || !input.workspace;
  // Disabled controls cannot receive keyboard focus. Explain actionable
  // blockers in the composer's status region as well as in the send tooltip.
  let blocker: string | undefined;
  if (input.wrongFolder) blocker = t("请切回会话的工作目录");
  else if (input.locked) blocker = t("先确认上次执行已经停止，避免重复派发。");
  else if (!input.workspace) blocker = t("请先选择项目");
  else if (noAgents) blocker = t("未检测到可用 Agent");
  else if (!input.coordinator) blocker = t("项目配置不可用，请检查配置");
  const sendDisabled =
    primaryDisabled ||
    blocker !== undefined ||
    input.readOnly ||
    input.headRunning ||
    input.running ||
    !input.draft.text.trim();
  const hideHint = primaryDisabled || input.readOnly || input.running || input.headRunning;
  const hint = noAgents && !input.wrongFolder && !input.locked ? agentHint : blocker;

  return {
    primary,
    primaryLabel,
    collaboration,
    collaborationLabel,
    executor,
    summary,
    routingInfo: info.join(""),
    routingNote: agentHint || routingNote,
    routingButtonText: collaborationLabel,
    modelSummary: model.label,
    modelTitle: model.title,
    noAgents,
    hint: hideHint ? "" : (hint ?? ""),
    sendDisabled,
    sendTitle: blocker ?? t("发送 · Enter"),
    stopDisabled: input.pending || input.cancelRequested,
    primaryDisabled,
    modelDisabled:
      primaryDisabled || input.running || input.readOnly || !input.coordinator || noAgents,
    routingDisabled: primaryDisabled || !input.coordinator,
  };
}
