import { taskFiles, type ToolBinding } from "../personal-tools.js";
import { t } from "../i18n.js";
import { ClipCache, clipInput, clipRequests } from "./clip-cache.js";
import { randomBytes } from "node:crypto";
import { accountAction, changeAccounts, type AccountPreferences } from "../accounts.js";
import {
  accountAdapter,
  accountProject,
  restoreAccounts,
  supportsAccounts,
} from "../local-accounts.js";
import { realpathSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { z } from "zod";

import { agentTurn, createAgentTurn } from "../agent.js";
import { planningFallback } from "../chat-selection.js";
import { requireAutopilotRoles } from "../autopilot-round.js";
import { labelOf, matchingSpec, quotaTitleOf } from "../agents/registry.js";
import { probeAgents } from "../adapters/status.js";
import { agentId, primaryChoice, type Adapters, type CommandApproval } from "../adapters/types.js";
import { modelSettings, modelSettingsSchema, readProject, configSchema } from "../config.js";
import { requireInstalled, roleDefaults } from "../routing.js";
import { projectChange } from "../preferences.js";
import { declaredAcpAdapters, withCruiseAccounts } from "../runtime.js";
import { clean, isNewChatDraftId, runStatuses, type Run, type Store } from "../store.js";
import { workflow } from "../workflow.js";
import { snapshot, workspaceKey, workspaceLocation, type WorkspaceLocation } from "../workspace.js";
import type {
  CruiseHistoryPage,
  CruisePage,
  DesktopSnapshot,
  LoginResult,
  RunDetail,
  RunEvent,
  RunOutputSnapshot,
} from "./contracts.js";
import { keepTail } from "./chat-stream.js";
import { DesktopLogin } from "./agent-login.js";
import { featureProgress } from "../cruise-feature-map.js";
import { acceptingNotes } from "../cruise-inbox.js";
import { admissibleCommand, approvalPrompt } from "../cruise-live.js";
import type { LightFile, LightTask, LightRequest } from "../light-task.js";
import { teamRef, requireTeam } from "../teams.js";
import { cruiseAnswer, pendingDecision } from "../cruise-decision.js";
import { teamCatalog, teamSummaries, editTeam } from "./team-service.js";
import { handoffSchema } from "../relay.js";
import { prepareRelay } from "./relay-preview.js";
import { desktopCruiseRound, desktopCruises, identity } from "./cruise-detail.js";
import {
  toolSuggestion,
  editPersonalTool,
  toolHistory,
  checkToolFiles,
  bindingForTask,
} from "./tool-service.js";
import { acceptUndo, previewUndo, undoInput, undoChoices, type UndoPlan } from "./undo.js";
import { buildProfiles } from "./profiles.js";
import { prepareProtection, ruleChange, projectSuite, checkSuiteApproval } from "../protections.js";
import { dataStamp, linkedData } from "../data-links.js";
import { dataRequest } from "../data-references.js";
import { certified, deliveryWindow, exportDelivery } from "./delivery.js";
import { cruiseBrief, cruiseEvidence } from "./cruise-report.js";
import { previewFailureReason } from "./document-images.js";
import {
  compareEntries,
  editExplorer,
  explorerComparison,
  explorerDirectory,
  explorerEdit,
  explorerPath,
  explorerTarget,
  type TrashService,
} from "./explorer-files.js";
import {
  cruiseCatalog,
  launchCruise,
  resumeCruise,
  resumeVersion,
  prepareCruise,
  previewCruiseFeatures,
  prepareTeam,
  type PreparedCruise,
  type PreparedTeam,
} from "./cruise-launch.js";
import { earlierTurns, runDetail, taskOutcome } from "./run-detail.js";
import {
  applyIntegration,
  inspectChanges,
  integrationRequest,
  patchRequest,
  readSessionPatch,
  type ReviewPlan,
  type ReviewScope,
} from "./integration.js";
import { committedArtifact } from "./committed-artifact.js";
import { historyFiles, changeBranch, branchAction } from "./git-history.js";
import {
  filePatch,
  commitDraft,
  createChatWorktree,
  createProjectCommit,
  gitCommit,
  gitOverview,
  imagePreviewLimit,
  listProject,
  PreviewReadError,
  previewFile,
  projectFileIndex,
  saveInput,
  saveProjectText,
  setProjectStaged,
  stageInput,
  verifyChatWorktree,
  workingDiff,
} from "./project.js";

/** One look-ahead row determines whether the page has a successor. */
export const CRUISE_PAGE_SIZE = 10;
const paging = {
  page: z
    .number()
    .int()
    .min(0)
    .max(Math.floor(Number.MAX_SAFE_INTEGER / CRUISE_PAGE_SIZE)),
  status: z
    .union([
      z.enum(runStatuses),
      z
        .array(z.enum(runStatuses))
        .min(1)
        .transform((values) => [...new Set(values)]),
    ])
    .optional(),
};
const cruisePage = z.strictObject({
  ...paging,
  cwd: z
    .string()
    .refine(
      (value) => value.trim() !== "" && !value.includes("\0"),
      "Workspace path filter must be a non-blank string without NUL characters",
    )
    .optional(),
});
const cruiseHistoryInput = z.strictObject({
  ...paging,
  cruiseId: z.string().refine((value) => value.trim() !== "", "Cruise ID must not be blank"),
  onlyWithCommit: z.boolean().optional(),
});

const runDraft = z.strictObject({
  intent: z.enum(["discuss", "deliver"]).optional(),
  suiteDigest: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  clips: clipRequests.optional(),
  task: z.string().trim().min(1).max(8000),
  primary: primaryChoice.default("auto"),
  followUp: z.uuid().optional(),
  handoff: handoffSchema.optional(),
  team: teamRef.optional(),
  placement: z.enum(["auto", "worktree", "local"]).default("auto"),
  collaboration: z.enum(["auto", "solo"]).default("auto"),
  modelSettings: modelSettingsSchema.optional(),
  /** The local identity of a new chat's unsent draft. */
  newDraft: z.string().refine(isNewChatDraftId).optional(),
  /** Composer text submitted with this message, used to clear only that draft. */
  draft: z.string().max(8000).optional(),
});
const modelDefaultsInput = z.strictObject({
  root: z.string().min(1),
  settings: modelSettingsSchema,
});
const accountRequest = z.strictObject({
  root: z.string().nullable(),
  payload: z.unknown().optional(),
});
const runId = z.uuid();
const chatId = z.union([runId, z.string().refine(isNewChatDraftId)]);
const chatUpdate = z.strictObject({
  root: z.string().min(1),
  chat: chatId,
  change: z.union([
    z.strictObject({
      title: z
        .string()
        .trim()
        .min(1)
        .max(100)
        .regex(/^[^\r\n\0]+$/),
    }),
    z.strictObject({ pinned: z.boolean() }),
    z.strictObject({ archived: z.boolean() }),
    z.strictObject({
      draft: z.string().max(8000),
      afterSend: z.strictObject({ origin: chatId, expected: z.string().max(8000) }).optional(),
    }),
  ]),
});
export class DesktopController {
  private readonly approvals = new Map<
    string,
    {
      request: NonNullable<RunDetail["approval"]>;
      attempt?: string;
      decide: (accept: boolean) => void;
    }
  >();
  private review: ReviewPlan | undefined;
  private undo: UndoPlan | undefined;
  private undoVersion = 0;
  private reviewGeneration = 0;
  private readonly shutdown = new AbortController();
  private readonly clips = new ClipCache();
  private readonly login = new DesktopLogin(this.shutdown.signal);
  private cruisePlan: PreparedCruise | PreparedTeam | undefined;
  private cruiseGeneration = 0;
  private startingCruise = false;
  private readonly jobs = new Set<Promise<unknown>>();
  // Quota polling has its own lifecycle. A read cannot hold the project open.
  private readonly probes = new Set<Promise<unknown>>();
  private readonly outputs = new Map<string, RunOutputSnapshot>();

  /** The agents the window was opened with, before any project's declarations. */
  private base: Adapters;

  constructor(
    private readonly store: Store,
    adapters: Adapters,
    workspace: WorkspaceLocation | null = null,
    private readonly publish: (event: RunEvent) => void = () => {},
    private readonly otherApproval?: (id: string) => number | undefined,
  ) {
    this.base = adapters;
    this.workspace = workspace;
    this.adapters = adapters;
    if (workspace?.root) {
      store.rememberProject(workspaceKey(workspace.root), workspace.cwd);
    }
  }

  private workspace: WorkspaceLocation | null = null;

  /** The registered agents: what this machine can launch, plus every ACP agent
   * the open project's ekiden.json declares. */
  private adapters: Adapters;

  async select(directory: string): Promise<DesktopSnapshot> {
    this.attach(await workspaceLocation(directory, this.deadline()));
    return this.view();
  }

  attach(location: WorkspaceLocation) {
    if (!location.root) throw new Error(t("请选择一个 Git 工作区目录。"));
    this.login.reset();
    this.undo = undefined;
    this.undoVersion++;
    this.cruiseGeneration++;
    this.cruisePlan = undefined;
    this.store.rememberProject(workspaceKey(location.root), location.cwd);
    this.workspace = location;
    this.adapters = this.base;
  }

  get location(): WorkspaceLocation | null {
    return this.workspace;
  }

  /** Always start from the injected adapters. Edits to project declarations
   * apply to the next run without changing an in-flight run's adapter set. */
  private project(cwd: string) {
    const project = readProject(cwd, ({ agents }) => ({
      ...this.base,
      ...declaredAcpAdapters(agents),
    }));
    this.adapters = project.adapters;
    return project;
  }

  private chatWriter(id: string) {
    const leases = this.store.liveLeases([id]).get(id);
    const writer = leases?.[0];
    return leases?.length === 1 && writer?.role === "implement" && writer.connected
      ? writer
      : undefined;
  }

  private currentApproval(id: string) {
    const approval = this.approvals.get(id);
    if (!approval?.attempt) return approval;
    // New guidance invalidates the old command as soon as SQLite accepts it,
    // even before the executor's cancellation listener has had a chance to run.
    const writer = this.chatWriter(id);
    if (writer?.attemptId === approval.attempt && !writer.pending) return approval;
  }

  awaitingApproval(id: string) {
    return !!this.currentApproval(id);
  }

  approvalDeadline(id: string) {
    return this.currentApproval(id)?.request.expiresAt;
  }

  view(): DesktopSnapshot {
    const workspace = this.workspace;
    const key = workspace?.root && workspaceKey(workspace.root);
    let config;
    let issue: string | undefined;
    if (workspace) {
      try {
        config = this.project(workspace.cwd).config;
      } catch (error) {
        this.adapters = this.base;
        issue = clean((error as Error).message);
      }
    }
    // Every adapter declares what it serves, so the UI never branches on names.
    const agents = Object.entries(this.adapters).map(([id, { spec }]) => ({
      id,
      label: spec.label,
      ...(spec.capabilities.readOnlyPlanning && { readOnlyPlanning: true as const }),
      ...(matchingSpec(id, spec) && { mark: id }),
      quotaTitle: quotaTitleOf(this.adapters, id),
      models: spec.models,
    }));
    const projects = this.store.projects().map((project) => ({
      ...project,
      current: project.root === key,
      runs: project.runs.map((head) => {
        if (head.status !== "running" || head.cruising) return head;
        const expiresAt = this.approvalDeadline(head.id) ?? this.otherApproval?.(head.id);
        return expiresAt ? { ...head, awaitingApproval: true, approvalExpiresAt: expiresAt } : head;
      }),
    }));
    const runs = projects.find((project) => project.current)?.runs ?? [];
    const archivedProjects = this.store.savedProjects(true);
    const cruiseApproval = runs.find((head) => head.cruising && head.awaitingApproval)?.cruiseId;
    if (!config)
      return {
        workspace,
        agents,
        projects,
        archivedProjects,
        runs,
        coordinator: null,
        ...(cruiseApproval && { cruiseApproval }),
        ...(issue && { issue }),
      };
    return {
      workspace,
      agents,
      runs,
      projects,
      archivedProjects,
      coordinator: config.coordinator,
      ...(planningFallback(this.adapters, config) && { planningFallback: true }),
      ...(cruiseApproval && { cruiseApproval }),
      projectRoles: config.roles,
      modelSettings: (key && this.store.modelDefaults(key)) || modelSettings(config),
    };
  }

  /** Opening accounts from Welcome must never load a project from the launch
   * directory. Only the local adapter registry and saved accounts apply. */
  private currentProject() {
    if (this.workspace) return this.project(this.workspace.cwd);
    return {
      adapters: this.base,
      config: configSchema.parse(
        roleDefaults(Object.entries(this.base).map(([id, adapter]) => [id, adapter.spec])) ?? {},
      ),
    };
  }

  /** A request sent by Welcome can arrive after attach() but before the
   * renderer sees the project. Never probe project commands in that gap. */
  withAccountScope<T>(input: unknown, invoke: (payload: unknown) => T): T {
    const { root, payload } = accountRequest.parse(input);
    if (root !== (this.workspace?.root ?? null)) throw new Error(t("当前项目已切换。"));
    return invoke(payload);
  }

  async quotas() {
    const workspace = this.workspace;
    const cwd = workspace?.cwd ?? this.store.directory;
    const { adapters, config } = accountProject(this.store, this.currentProject(), true);
    const probes = await this.track(probeAgents(adapters, cwd, this.shutdown.signal), this.probes);
    if (this.workspace === workspace) this.login.update(adapters, probes);
    return {
      checkedAt: Date.now(),
      probes,
      ...(config.localAccounts && { accounts: config.localAccounts }),
    };
  }

  changeAccount(value: unknown, onCode: (agent: string, code: string) => void) {
    return this.track(this.editAccount(value, onCode));
  }

  private async editAccount(
    value: unknown,
    onCode: (agent: string, code: string) => void,
  ): Promise<LoginResult | AccountPreferences> {
    const change = accountAction.parse(value);
    const { provider } = change;
    const workspace = this.workspace;
    const { config, adapters } = this.currentProject();
    if (!supportsAccounts(provider, adapters, config)) return "unavailable";
    const prefs = this.store.accounts();
    const id =
      change.action === "add" ? provider + "-local-" + randomBytes(8).toString("hex") : undefined;
    // Validate before opening a browser. Revalidate in the write transaction
    // because another window may have changed the order during authorization.
    const next = changeAccounts(prefs, change, id);
    if (change.action === "add" || change.action === "login") {
      const target = change.action === "login" ? change.id : id!;
      if (change.action === "login" && !this.login.offered(target)) return "unavailable";
      const row = next[provider]!.order.find((item) => item.id === target)!;
      const adapter = accountAdapter(
        this.store.directory,
        adapters,
        config,
        provider,
        target,
        row.label,
        !!id,
      );
      const result = await this.login.signIn(
        provider,
        adapter,
        this.store.directory,
        (code) => onCode(provider, code),
        target,
      );
      if (result !== "completed" || change.action === "login") return result;
      if (this.shutdown.signal.aborted || this.workspace !== workspace) return "cancelled";
    }
    const updated = this.store.changeAccount(change, id);
    this.cruisePlan = undefined;
    this.cruiseGeneration++;
    return id ? "completed" : { [provider]: updated };
  }

  async loginAgent(
    value: unknown,
    onCode: (agent: string, code: string) => void,
  ): Promise<LoginResult> {
    const agent = agentId.parse(value);
    const cwd = this.workspace?.cwd ?? this.store.directory;
    return this.track(
      this.login.start(agent, this.currentProject().adapters, cwd, (code) => onCode(agent, code)),
    );
  }

  cancelAgentLogin(agent?: string) {
    this.login.cancel(agent);
  }

  async prepareCruise(selection?: unknown) {
    if (this.startingCruise) throw new Error(t("正在启动巡航，请稍候。"));
    if (selection !== undefined) {
      const plan = this.cruisePlan;
      if (!plan || !("expected" in plan)) throw new Error(t("请重新检查当前项目。"));
      return previewCruiseFeatures(plan, selection);
    }
    const generation = ++this.cruiseGeneration;
    this.cruisePlan = undefined;
    const cwd = this.directory();
    const project = this.project(cwd);
    const defaults = this.store.modelDefaults(workspaceKey(this.root()));
    if (defaults)
      project.config = configSchema.parse({ ...project.config, ...modelSettings(defaults) });
    const plan = await this.track(
      prepareCruise(
        this.store,
        cwd,
        this.root(),
        accountProject(this.store, project),
        this.deadline(),
      ),
    );
    this.shutdown.signal.throwIfAborted();
    if (generation !== this.cruiseGeneration) throw new Error(t("项目已切换，请重新检查。"));
    this.cruisePlan = plan;
    return plan.preview;
  }

  prepareTeam() {
    this.cruiseGeneration++;
    this.cruisePlan = undefined;
    const project = this.currentProject();
    if (this.workspace?.root) {
      const defaults = this.store.modelDefaults(workspaceKey(this.workspace.root));
      if (defaults)
        project.config = configSchema.parse({ ...project.config, ...modelSettings(defaults) });
    }
    this.cruisePlan = prepareTeam(
      this.workspace?.cwd ?? this.store.directory,
      accountProject(this.store, project),
    );
    return this.cruisePlan.preview;
  }

  listTeams() {
    return teamSummaries(this.store, this.adapters);
  }
  editTeam(value: unknown) {
    return editTeam(this.store, this.cruisePlan, value);
  }
  teamCatalog(value: unknown) {
    const { token, from } = z
      .strictObject({ token: z.uuid(), from: z.uuid().optional() })
      .parse(value);
    const plan = this.cruisePlan;
    if (!plan || plan.preview.token !== token) throw new Error(t("请重新检查当前项目。"));
    return teamCatalog(this.store, plan, from ? this.chatTurn(from).run : undefined);
  }

  async cruiseCatalog(input: unknown) {
    const plan = this.cruisePlan;
    if (!plan) throw new Error(t("请重新检查当前项目。"));
    const entries = await this.track(cruiseCatalog(plan, input, this.shutdown.signal));
    if (this.cruisePlan !== plan) throw new Error(t("项目已切换，请重新检查。"));
    return entries;
  }

  async startCruise(value: unknown) {
    this.shutdown.signal.throwIfAborted();
    const plan = this.cruisePlan;
    if (
      !plan ||
      !("expected" in plan) ||
      plan.preview.cwd !== this.directory() ||
      plan.expected.root !== workspaceKey(this.root())
    )
      throw new Error(t("请先检查当前项目，再启动巡航。"));
    const fresh = this.project(plan.preview.cwd).config;
    const rules = this.store.protections(plan.expected.root);
    checkSuiteApproval(rules, plan.expected.root, plan.preview.cwd, fresh.testCommands);
    const commands = (config: typeof fresh) => [
      config.testCommands,
      config.autopilotWorktreeSetup,
      config.autopilotEvidenceCommands,
    ];
    if (
      JSON.stringify(commands(fresh)) !== JSON.stringify(commands(plan.config)) ||
      rules.some((rule) => rule.enabled && rule.kind === "suite") !== !!plan.preview.suite?.required
    )
      throw new Error(t("检查命令或运行目录已变化，请重新确认。"));
    return this.startSupervisor(() => launchCruise(this.store, plan, value));
  }

  async resumeCruise(value: unknown) {
    const parsed = z
      .strictObject({
        runId,
        answer: cruiseAnswer.optional(),
        cancelVersion: z.number().int().nonnegative(),
      })
      .safeParse(value);
    if (!parsed.success) throw new Error(t("请核对问题编号，用一行文字答复，不要包含敏感信息。"));
    const { runId: id, cancelVersion, answer } = parsed.data;
    const run = this.task(id);
    const selected = this.workspace;
    return this.startSupervisor(() =>
      resumeCruise(
        this.store,
        run,
        cancelVersion,
        this.deadline(),
        () => this.workspace === selected,
        answer,
      ),
    );
  }

  private async startSupervisor(start: () => Promise<string>) {
    this.shutdown.signal.throwIfAborted();
    if (this.startingCruise) throw new Error(t("正在启动巡航，请稍候。"));
    this.cruiseGeneration++;
    this.cruisePlan = undefined;
    this.startingCruise = true;
    try {
      return await this.track(start());
    } finally {
      this.startingCruise = false;
    }
  }

  cruises(value: unknown): CruisePage {
    const { page, status, cwd } = cruisePage.parse(value);
    const rows = [
      ...this.store.cruiseRuns(CRUISE_PAGE_SIZE + 1, page * CRUISE_PAGE_SIZE, status, { cwd }),
    ];
    return {
      page,
      size: CRUISE_PAGE_SIZE,
      cruises: desktopCruises(this.store, rows.slice(0, CRUISE_PAGE_SIZE)),
      hasNext: rows.length > CRUISE_PAGE_SIZE,
    };
  }

  relayPreview(value: unknown) {
    const { from, recipient } = z
      .strictObject({ from: runId, recipient: z.string().min(1).max(256).optional() })
      .parse(value);
    const { run: previous, fork } = this.chatTurn(from);
    if (previous.locked || previous.status === "running")
      throw new Error(t("请等待当前回合结束，然后从会话的最新回合继续。"));
    const agents = this.project(this.directory()).adapters;
    if (recipient) requireInstalled(agents, recipient);
    return prepareRelay(this.store, previous, agents, recipient, fork);
  }

  cruiseBrief(value: unknown) {
    const id = cruiseHistoryInput.shape.cruiseId.parse(value);
    return cruiseBrief(this.store, id, this.workspace?.root && workspaceKey(this.workspace.root));
  }

  toolSuggestion(input: unknown) {
    return this.track(toolSuggestion(this.store, this.task(input), this.deadline()));
  }
  personalTools(input: unknown) {
    return toolHistory(this.store, input);
  }
  editPersonalTool(input: unknown) {
    return this.track(editPersonalTool(this.store, input, (id) => this.task(id), this.deadline()));
  }
  toolLocation(value: unknown) {
    const saved = this.store.requireTool(teamRef.parse(value));
    const run = this.store.describe(saved.source);
    return {
      root: run.initial.worktree?.project ?? run.root,
      chat: run.conversation?.id ?? run.id,
    };
  }

  agentProfiles(input: unknown) {
    const { task, token } = z
      .strictObject({ task: z.string().max(120000), token: z.uuid().optional() })
      .parse(input);
    const plan = token ? this.cruisePlan : undefined;
    if (token && plan?.preview.token !== token) throw new Error(t("请重新检查当前项目。"));
    const providers = plan
      ? plan.providers.map((id, i) => ({ id, label: plan.preview.choices.agents[i]!.label }))
      : Object.keys(this.adapters).map((id) => ({ id, label: labelOf(this.adapters, id) }));
    const { runs, attempts, feedback } = this.store.profileHistory(workspaceKey(this.root()));
    return buildProfiles(runs, attempts, feedback, providers, task);
  }

  resultFeedback(input: unknown) {
    const { id, vote, checkpoint } = z
      .strictObject({
        id: runId,
        vote: z.enum(["accepted", "declined", "regression"]).nullable().optional(),
        checkpoint: z
          .string()
          .regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/)
          .optional(),
      })
      .parse(input);
    const run = this.task(id);
    const receipt = taskOutcome(run)?.receipt;
    if ((run.status !== "succeeded" && !receipt) || run.locked)
      throw new Error(t("这个版本没有完整的验收记录。"));
    // Cruise feedback refers to a specific committed version. A one-off
    // workflow can still be changed on disk, so compare it under the lease.
    if (checkpoint && checkpoint !== (receipt?.checkpoint ?? certified(run)?.commit))
      throw new Error(t("这个版本没有完整的验收记录。"));
    if (vote === "accepted" && receipt) {
      return this.edit(run.initial.worktree?.root ?? this.root(), async (root) => {
        const current = await snapshot(root, this.deadline());
        if (
          current.root !== run.root ||
          current.fingerprint !== receipt.checkpoint ||
          taskOutcome(this.task(id))?.receipt?.checkpoint !== receipt.checkpoint
        )
          throw new Error(t("工作区已变化，请重新核对改动。未记录本次验收。"));
        return this.store.feedback(id, vote);
      });
    }
    return this.store.feedback(id, vote);
  }

  undoChoices(value: unknown) {
    return undoChoices(this.store, this.task(value));
  }

  previewUndo(value: unknown) {
    const input = undoInput.parse(value);
    const root = this.root();
    const run = this.task(input.ids[0]);
    const cwd = this.directory();
    const ticket = ++this.undoVersion;
    this.undo = undefined;
    return this.track(
      this.store.editWorkspace(workspaceKey(root), async () => {
        const plan = await previewUndo(
          this.store,
          root,
          run,
          input,
          cwd,
          AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(120_000)]),
        );
        if (this.undoVersion !== ticket || root !== this.root())
          throw new Error(t("当前项目已切换。"));
        if (plan.view.token) this.undo = plan;
        return plan.view;
      }),
    );
  }

  acceptUndo(value: unknown) {
    const token = z.uuid().parse(value);
    const plan = this.undo;
    if (!plan || plan.view.token !== token || plan.root !== this.root())
      throw new Error(t("预览已失效。请重新检查分支、文件和验收条件。"));
    this.undo = undefined;
    return this.track(
      this.store.editWorkspace(workspaceKey(plan.root), async () => {
        const commit = await acceptUndo(
          this.store,
          plan,
          AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(120_000)]),
        );
        if (this.root() === plan.root) this.review = undefined;
        return commit;
      }),
    );
  }

  protectionSettings(followUp?: unknown) {
    const root = workspaceKey(this.root());
    const cwd = this.directory();
    const { run, fork } = followUp === undefined ? {} : this.chatTurn(followUp);
    // A continued worktree keeps its own directory, even after the main
    // checkout was reopened elsewhere. Forks start in the current directory.
    const target = !fork && run?.initial.worktree ? run : undefined;
    const suite = projectSuite(
      target?.root ?? root,
      target?.cwd ?? cwd,
      this.project(cwd).config.testCommands,
    );
    return { root, rules: this.store.protections(root), ...(suite && { suite }) };
  }

  async updateProtection(value: unknown) {
    const { root, change, digest } = z
      .strictObject({ root: z.string(), change: ruleChange, digest: z.string().optional() })
      .parse(value);
    if (root !== workspaceKey(this.root())) throw new Error(t("当前项目已切换。"));
    if (change.action === "approve" && this.protectionSettings().suite?.digest !== change.digest)
      throw new Error(t("规则已变化，请重新打开。"));
    if (change.action !== "add") return this.store.changeProtection(root, change);
    const { rule } = change;
    const sample = rule.sample ? this.task(rule.sample) : undefined;
    if (sample && (sample.status !== "succeeded" || sample.locked))
      throw new Error(t("这个版本没有完整的验收记录。"));
    const cwd = this.directory();
    const suite = this.project(cwd).config.testCommands;
    if (rule.kind === "suite" && (!digest || projectSuite(root, cwd, suite)?.digest !== digest))
      throw new Error(t("规则已变化，请重新打开。"));
    const ready = await this.track(
      prepareProtection(root, rule, sample?.autopilot?.commit, suite, this.deadline(), cwd),
    );
    if (root !== workspaceKey(this.root())) throw new Error(t("当前项目已切换。"));
    return this.store.changeProtection(root, ready);
  }

  deliveryWindow(value: unknown) {
    const id = cruiseHistoryInput.shape.cruiseId.parse(value);
    return deliveryWindow(this.store, this.root(), id);
  }

  exportDelivery(value: unknown, destination: string) {
    const item = certified(this.task(value));
    if (!item) throw new Error(t("这个版本没有完整的验收记录。"));
    return this.track(
      exportDelivery(
        this.root(),
        destination,
        item.commit,
        AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(300_000)]),
      ),
    );
  }

  dataStamp(value: unknown) {
    return this.track(dataStamp(this.store, this.toolRoot(value)));
  }

  linkedData(input: unknown) {
    const request = dataRequest.parse(input);
    const signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(60_000)]);
    const root = this.toolRoot(request.root);
    const act = () => linkedData(this.store, request, signal);
    if (["update", "remove", "link"].includes(request.action)) return this.edit(root, act);
    return this.track(act());
  }

  cruiseArtifact(value: unknown) {
    const { id, path } = z
      .strictObject({
        id: z.uuid(),
        path: z
          .string()
          .min(1)
          .max(4096)
          .refine((p) => !p.includes("\0")),
      })
      .parse(value);
    const run = this.task(id);
    if (!run.autopilot?.id || !run.autopilot.commit) throw new Error(t("任务不在当前工作区。"));
    return this.track(committedArtifact(this.root(), run.autopilot.commit, path, this.deadline()));
  }

  cruiseEvidence(value: unknown) {
    const run = this.task(value);
    if (!run.autopilot?.id) throw new Error(t("任务不在当前工作区。"));
    return cruiseEvidence(this.store, {
      ...run,
      autopilot: { ...run.autopilot, id: run.autopilot.id },
    });
  }

  steerTask(value: unknown) {
    this.store.steerTask(workspaceKey(this.root()), value);
  }

  interveneCruise(value: unknown) {
    this.store.interveneCruise(workspaceKey(this.root()), value);
  }

  changeCruiseNote(value: unknown) {
    return this.store.changeCruiseNote(workspaceKey(this.root()), value);
  }

  cruiseHistory(value: unknown): CruiseHistoryPage {
    const { cruiseId, page, status, onlyWithCommit } = cruiseHistoryInput.parse(value);
    const rows = [
      ...this.store.cruiseRuns(CRUISE_PAGE_SIZE + 1, page * CRUISE_PAGE_SIZE, status, {
        cruiseId,
        onlyWithCommit,
      }),
    ];
    // Filters and pagination affect the timeline only. Action targets always
    // refer to the latest round, never the first matching historical row.
    // Drain the iterator to release SQLite's snapshot before polling again.
    const first = !page && !status && !onlyWithCommit;
    const latest = first
      ? rows[0]
      : this.workspace?.root
        ? [...this.store.cruiseRuns(1, 0, undefined, { cruiseId })][0]
        : undefined;
    const current = latest ? desktopCruises(this.store, [latest])[0] : undefined;
    if (
      current &&
      latest &&
      this.workspace?.root &&
      (latest.initial?.worktree?.project ?? latest.root) === workspaceKey(this.workspace.root)
    ) {
      const features = featureProgress(latest);
      if (features) current.features = features;
      if (current.status === "running") {
        current.canCancel = true;
        const live = this.store.cruiseLive(latest, (agent) => identity(latest, agent));
        if (live) current.live = live;
      } else if (!latest.locked && this.store.supervisorActive(cruiseId)) {
        current.canCancel = true;
      } else {
        const version = resumeVersion(this.store, latest);
        if (version !== undefined) {
          current.resumeVersion = version;
          const decision = pendingDecision(latest);
          if (decision) current.decision = decision;
        }
      }
      if (latest.locked) current.locked = true;
      const inbox = this.store.inbox(cruiseId);
      const accepting = acceptingNotes(latest);
      if (accepting || inbox.items.length || inbox.suggestions?.length)
        current.inbox = { ...inbox, accepting };
    }
    return {
      cruiseId,
      page,
      size: CRUISE_PAGE_SIZE,
      rounds: rows.slice(0, CRUISE_PAGE_SIZE).map(desktopCruiseRound),
      ...(current && { current }),
      hasNext: rows.length > CRUISE_PAGE_SIZE,
    };
  }

  saveModelDefaults(value: unknown) {
    const { root, settings } = modelDefaultsInput.parse(value);
    if (workspaceKey(this.root()) !== workspaceKey(root)) throw new Error(t("当前项目已切换。"));
    configSchema.parse({ ...this.project(this.directory()).config, ...settings });
    this.store.saveModelDefaults(workspaceKey(root), settings);
    return this.view();
  }

  changeProject(value: unknown) {
    const change = projectChange.parse(value);
    const current = this.workspace?.root && workspaceKey(this.workspace.root) === change.root;
    if (current && (this.startingCruise || this.jobs.size)) {
      throw new Error(t("请等当前项目的操作完成后再试。"));
    }
    this.store.changeProject(change);
    if (current && change.action !== "restore") {
      this.login.reset();
      this.undo = undefined;
      this.undoVersion++;
      this.cruiseGeneration++;
      this.cruisePlan = undefined;
      this.reviewGeneration++;
      this.review = undefined;
      this.workspace = null;
      this.adapters = this.base;
      this.outputs.clear();
    }
    return this.view();
  }

  findMessages(value: unknown) {
    const { root, query } = z
      .strictObject({
        root: z.string().min(1),
        query: z.string().trim().min(1).max(128),
      })
      .parse(value);
    if (workspaceKey(this.root()) !== root) throw new Error(t("当前工作区已切换。"));
    return this.store.findMessages(root, query);
  }

  earlierTurns(value: unknown) {
    const { root, chat, before } = z
      .strictObject({
        root: z.string().min(1),
        chat: runId,
        before: runId,
      })
      .parse(value);
    if (workspaceKey(this.root()) !== root) throw new Error(t("当前工作区已切换。"));
    return earlierTurns(this.store, root, chat, before, this.adapters);
  }

  forkChat(value: unknown) {
    const { root, chat, from } = z
      .strictObject({
        root: z.string().min(1),
        chat: runId,
        from: runId,
      })
      .parse(value);
    if (workspaceKey(this.root()) !== root) throw new Error(t("当前工作区已切换。"));
    const id = this.store.forkChat(root, chat, from);
    return { id, snapshot: this.view() };
  }

  changeChat(value: unknown) {
    const { root, chat, change } = chatUpdate.parse(value);
    this.store.changeChat(root, chat, change);
    return this.view();
  }

  private reviewScope(value: unknown): ReviewScope {
    const { run, fork } = this.chatTurn(value);
    const project = this.root();
    if (fork) return { id: fork, project, cwd: this.directory() };
    const chat = run.conversation?.id ?? run.id;
    if (this.store.conversation(workspaceKey(project), chat, 1)[0]?.id !== run.id)
      throw new Error(t("会话已更新，请重新打开改动。"));
    const worktree = run.initial.worktree;
    const record = worktree && this.store.integration(run.root);
    if (
      worktree &&
      (workspaceKey(worktree.root) !== run.root ||
        workspaceKey(dirname(worktree.root)) !==
          workspaceKey(join(realpathSync.native(this.store.directory), "worktrees")))
    )
      throw new Error(t("工作树位置不属于当前会话。"));
    return {
      id: run.id,
      project,
      cwd: run.cwd,
      ...(worktree && { worktree }),
      ...(record && { record }),
    };
  }

  reviewChanges(value: unknown) {
    return this.track(this.readChanges(this.reviewScope(value)));
  }

  private async readChanges(scope: ReviewScope) {
    const generation = ++this.reviewGeneration;
    const plan = await inspectChanges(
      scope,
      AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(60000)]),
    );
    if (generation === this.reviewGeneration) this.review = plan;
    return plan.view;
  }

  sessionPatch(value: unknown) {
    const input = patchRequest.parse(value);
    const plan = this.review;
    if (
      !plan ||
      plan.scope.project !== this.root() ||
      plan.scope.id !== input.id ||
      plan.view.revision !== input.revision
    )
      throw new Error(t("会话已变化，请刷新改动。"));
    return this.track(readSessionPatch(plan, input.path, this.deadline()));
  }

  integrate(value: unknown, inUse: (root: string) => boolean = () => false) {
    const input = integrationRequest.parse(value);
    const { worktree, project } = this.reviewScope(input.id);
    if (!worktree) throw new Error(t("请选择独立工作树中的会话。"));
    const key = workspaceKey(worktree.root);
    const apply = async () => {
      const scope = this.reviewScope(input.id);
      if (scope.record?.removed) throw new Error(t("工作树已清理。"));
      if (input.action === "cleanup" && inUse(worktree.root))
        throw new Error(t("请先关闭使用此工作树的终端或独立窗口。"));
      const signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(120000)]);
      const plan = await inspectChanges(scope, signal);
      const result = await applyIntegration(plan, input, signal, inUse);
      if (result) this.store.saveIntegration(key, result);
      return this.readChanges(this.reviewScope(input.id));
    };
    const editSource = () => this.store.editWorkspace(key, apply);
    return this.track(
      input.action === "commit"
        ? editSource()
        : this.store.editWorkspace(workspaceKey(project), editSource),
    );
  }

  resultFiles(root: unknown) {
    return this.track(taskFiles(this.toolRoot(root), "Results", this.deadline()));
  }

  files(path: unknown, root?: unknown) {
    return listProject(this.toolRoot(root), path);
  }

  captureClip(input: unknown, read: Parameters<ClipCache["capture"]>[1]) {
    const clip = clipInput.parse(input);
    this.toolRoot(clip.root);
    return this.track(this.clips.capture(clip, read));
  }

  preview(path: unknown, root?: unknown, maxBytes?: unknown) {
    const limit =
      maxBytes === undefined
        ? undefined
        : z.number().int().min(0).max(imagePreviewLimit).parse(maxBytes);
    return previewFile(this.toolRoot(root), path, limit).catch((error: unknown) => {
      if (limit !== undefined && error instanceof PreviewReadError)
        return {
          kind: "unavailable" as const,
          reason: previewFailureReason(error),
          bytesRead: error.bytesRead,
        };
      throw error;
    });
  }

  explorerLocation(value: unknown, directory = false) {
    const input = explorerTarget.parse(value);
    const root = this.toolRoot(input.root);
    return this.track(
      directory ? explorerDirectory(root, input.path) : explorerPath(root, input.path),
    );
  }

  compareExplorer(value: unknown) {
    const input = explorerComparison.parse(value);
    return this.track(compareEntries(this.toolRoot(input.root), input, this.deadline()));
  }

  editExplorer(value: unknown, trash: TrashService) {
    const parsed = explorerEdit.safeParse(value);
    if (!parsed.success)
      throw new Error(t("无效的文件操作或名称，请检查路径、保留名称和特殊字符。"));
    const input = parsed.data;
    const signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(120_000)]);
    return this.edit(input.root, (root) => editExplorer(root, input, trash, signal));
  }

  saveFile(value: unknown) {
    const input = saveInput.parse(value);
    return this.edit(input.root, (root) => saveProjectText(root, input));
  }

  setStaged(value: unknown) {
    const input = stageInput.parse(value);
    return this.edit(input.root, (root) => setProjectStaged(root, input, this.deadline()));
  }

  createCommit(value: unknown) {
    const input = commitDraft.parse(value);
    const signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(60_000)]);
    return this.edit(input.root, (root) => createProjectCommit(root, input, signal));
  }

  fileIndex(root?: unknown) {
    return projectFileIndex(this.toolRoot(root), this.deadline());
  }

  git(root?: unknown, options?: unknown) {
    const target = this.toolRoot(root);
    const canSwitch = target === this.root() && this.directory() === target;
    return this.track(
      gitOverview(target, this.deadline(), options).then((view) => ({ ...view, canSwitch })),
    );
  }

  gitFiles(root: unknown, range: unknown) {
    return this.track(historyFiles(this.toolRoot(root), range, this.deadline()));
  }

  gitPatch(root: unknown, query: unknown) {
    return this.track(filePatch(this.toolRoot(root), query, this.deadline()));
  }

  switchBranch(value: unknown) {
    const action = branchAction.parse(value);
    if (action.root !== this.root() || this.directory() !== action.root)
      throw new Error(t("独立会话工作树不能在这里切换分支。"));
    return this.edit(action.root, async (root) => {
      await changeBranch(root, action, this.deadline());
      const location = await workspaceLocation(root, this.deadline());
      if (this.workspace?.cwd === root) this.attach(location);
    });
  }

  commit(id: unknown, root?: unknown) {
    return gitCommit(this.toolRoot(root), id, this.deadline());
  }

  diff(path: unknown, root?: unknown) {
    return workingDiff(this.toolRoot(root), path, this.deadline());
  }

  detail(value: unknown): RunDetail {
    const { run, fork } = this.chatTurn(value);
    return runDetail(
      this.store,
      run,
      this.adapters,
      this.currentApproval(run.id)?.request,
      this.outputs.get(run.id),
      fork ? { id: fork, cwd: this.directory() } : undefined,
    );
  }

  start(value: unknown) {
    return this.track(this.startChat(value));
  }

  lightAgents() {
    return Object.entries(this.base).map(([id, adapter]) => ({ id, label: adapter.spec.label }));
  }
  /** Re-detect missing tools on request. Do not replace live adapters, invalidate
   * login offers or alter an active run when a new CLI appears on PATH. */
  discoverLocalAgents(discover: () => Adapters) {
    const next = discover();
    if (!Object.keys(next).some((id) => !this.base[id])) return;
    this.base = { ...next, ...this.base };
    if (!this.workspace) this.adapters = this.base;
  }
  checkLight(primary: string, team?: LightRequest["team"]) {
    if (!Object.keys(this.base).length)
      throw new Error(t("未检测到可用 Agent，请先安装或在项目中声明。"));
    if (primary !== "auto") requireInstalled(this.base, primary);
    if (team) {
      const selected = requireTeam(this.store.teams(), team);
      if (primary !== "auto") throw new Error(t("请先切回自动分工，再使用团队。"));
      for (const member of Object.values(selected.members)) {
        requireInstalled(this.base, member.agent);
        for (const id of member.fallbacks) requireInstalled(this.base, id);
      }
      if (selected.mounts) this.store.skills.selected(selected.mounts);
    }
  }

  checkToolFiles(input: LightRequest, files: LightFile[]) {
    checkToolFiles(this.store, input, files);
    bindingForTask(this.store, input);
  }

  startLight(input: LightRequest) {
    const { primary, task, team, kind, trial, files } = input;
    this.checkLight(primary, team);
    const tool = bindingForTask(this.store, input);
    return this.track(
      this.startChat(
        { primary, task, team, placement: "local" },
        {
          kind,
          trial,
          count: files.length,
          ...(tool && {
            tool: { id: tool.id, revision: tool.revision, name: tool.name, outputs: tool.outputs },
          }),
        },
        input.reuse ? tool?.binding : undefined,
      ),
    );
  }

  approveTrial(value: unknown) {
    const { id, ...route } = z
      .strictObject({
        id: runId,
        ...runDraft.pick({ primary: true, team: true, modelSettings: true, collaboration: true })
          .shape,
      })
      .parse(value);
    const previous = this.task(id);
    const light = previous.options.light;
    if (!light?.trial || previous.status !== "succeeded" || previous.locked)
      throw new Error(t("请在试稿完成后再确认。"));
    if (previous.routing?.readOnly || !!previous.options.handoff?.readOnly)
      throw new Error(t("上次交接请求只读。请先让 Agent 根据意见调整试稿。"));
    const task = t("试稿已确认，请按之前的要求完成全部内容，保留试稿和输入资料。");
    return this.track(
      this.startChat(
        { ...route, task, draft: "", placement: "local", followUp: previous.id },
        { ...light, trial: false },
      ),
    );
  }

  private async startChat(
    value: unknown,
    initial?: LightTask,
    binding?: ToolBinding,
  ): Promise<string> {
    const input = runDraft.parse(value);
    const cwd = this.directory();
    const root = this.root();
    const { config, adapters } = accountProject(this.store, this.project(cwd));
    const { run: previous, fork } = input.followUp ? this.chatTurn(input.followUp) : {};
    const project = workspaceKey(root);
    const chat = fork ?? previous?.conversation?.id ?? previous?.id;
    // Keep what this submission sent before any async worktree step can yield
    // to another window editing the same draft in SQLite.
    const submitted = {
      chat: input.draft ?? (chat ? (this.store.chatSettings(chat)?.draft ?? undefined) : undefined),
      newDraft:
        input.draft ??
        (input.newDraft ? this.store.newChatDraft(project, input.newDraft) : undefined),
    };
    const settings =
      input.modelSettings ??
      (previous
        ? modelSettings(previous.options.config)
        : this.store.modelDefaults(workspaceKey(root)));
    if (settings) Object.assign(config, modelSettings(settings));
    if (binding?.primary && binding.model) {
      const spec = adapters[binding.primary]?.spec;
      if (!spec || (spec.modelId && !spec.modelId.safeParse(binding.model).success))
        throw new Error(t("模型选项已变化，请刷新模型后再试。"));
      config.models = { ...config.models, [binding.primary]: binding.model };
      delete config.efforts[binding.primary];
    }
    if (input.primary !== "auto") requireInstalled(adapters, input.primary);
    this.shutdown.signal.throwIfAborted();
    const worktree = fork ? undefined : previous?.initial.worktree;
    if (previous && chat && input.followUp) {
      this.store.requireContinuation(project, chat, input.followUp, previous.id);
      if (!fork && !worktree && workspaceKey(previous.cwd) !== workspaceKey(cwd))
        throw new Error(t("请切回会话的工作目录。"));
    }
    const light = initial ?? previous?.options.light;
    if (input.intent === "deliver") {
      if (input.clips) throw new Error(t("圈改仅限当前对话。请先移除选区再启动单项任务。"));
      if (input.collaboration === "solo")
        throw new Error(t("单项任务需要独立审查，请先确认分工。"));
    }
    if (light && previous && (input.placement === "worktree" || this.store.workspaceBusy(project)))
      throw new Error(t("请在轻任务的原工作副本空闲后再继续。"));
    const signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(120_000)]);
    const startIn = async (
      location: Parameters<typeof createAgentTurn>[2],
      cleanup?: () => Promise<void>,
    ) => {
      let prepared: Awaited<ReturnType<ClipCache["prepare"]>> | undefined;
      let run: Run;
      try {
        if (
          input.intent === "deliver" &&
          projectSuite(location.root ?? root, location.cwd, config.testCommands)?.digest !==
            input.suiteDigest
        )
          throw new Error(t("请重新核对本次任务的项目检查命令和运行目录。"));
        if (input.clips)
          prepared = await this.clips.prepare(
            location.root ?? root,
            this.store.directory,
            input.clips,
          );
        const delivery =
          input.intent === "deliver"
            ? await snapshot(location.cwd, signal).catch(() => {
                signal.throwIfAborted();
                throw new Error(t("无法检查工作区，请确认项目已有 Git 提交并重试。"));
              })
            : undefined;
        signal.throwIfAborted();
        if (this.directory() !== cwd) throw new Error(t("当前工作区已切换。"));
        run = createAgentTurn(
          adapters,
          this.store,
          location,
          input.task,
          config,
          input.primary,
          input.followUp,
          input.collaboration,
          {},
          input.newDraft,
          {
            delivery,
            discuss: input.intent === "discuss",
            handoff: input.handoff,
            team: input.team,
            light,
            toolMounts:
              binding?.mounts ??
              (!fork && previous?.options.light?.tool && !input.team && !input.handoff
                ? previous.options.mounts
                : undefined),
          },
        );
      } catch (error) {
        void prepared?.release();
        await cleanup?.().catch(() => {});
        throw error;
      }
      prepared?.consume();
      this.clearDraft(project, input.newDraft, run, submitted);
      return this.execute(run, adapters, prepared);
    };
    if (previous && worktree) {
      if (this.store.integration(previous.root)?.removed)
        throw new Error(t("该会话工作树已清理，请新建会话。"));
      await verifyChatWorktree(root, worktree, previous.cwd, signal);
      return startIn({ root: worktree.root, cwd: previous.cwd, worktree });
    }
    const isolate =
      input.placement === "worktree" ||
      (input.placement === "auto" && this.store.workspaceBusy(workspaceKey(root)));
    if (!isolate) return startIn({ cwd, root });
    if (input.clips) throw new Error(t("圈改需要在原文件所在的工作区发送。请在空闲后选择本机。"));
    const created = await createChatWorktree(root, cwd, this.store.directory, signal);
    return startIn(created.workspace, created.cleanup);
  }

  /** The message that became a turn no longer needs its composer draft. Only
   * the text submitted from this window is cleared; a newer draft saved while
   * the turn was being prepared stays intact and moves to the real chat after
   * a first send. */
  private clearDraft(
    project: string,
    newDraft: string | undefined,
    run: Run,
    submitted: { chat: string | undefined; newDraft: string | undefined },
  ) {
    try {
      if (newDraft)
        this.store.settleNewChatDraft(
          project,
          newDraft,
          run.conversation?.id ?? run.id,
          submitted.newDraft,
        );
      if (run.conversation && submitted.chat !== undefined)
        this.store.clearChatDraft(project, run.conversation.id, submitted.chat);
    } catch (error) {
      console.error(clean((error as Error).message));
    }
  }

  cancel(value: unknown): void {
    this.store.requestCancel(this.task(value).id);
  }

  private async confirmCommand(
    run: Run,
    adapters: Adapters,
    input: CommandApproval,
    signal: AbortSignal,
    executor = run.activeAgent,
  ) {
    if (
      signal.aborted ||
      this.approvals.has(run.id) ||
      this.store.cancelRequested(run.id) ||
      !admissibleCommand(run.root, input)
    )
      return false;
    if (!executor || !adapters[executor]?.spec.capabilities.commandApproval) return false;
    const attempt = run.orchestration && this.chatWriter(run.id)?.attemptId;
    if (run.orchestration && !attempt) return false;
    const request = { ...approvalPrompt(input), agent: labelOf(adapters, executor) };
    const choice = Promise.withResolvers<boolean>();
    const decline = () => choice.resolve(false);
    this.approvals.set(run.id, { request, decide: choice.resolve, ...(attempt && { attempt }) });
    signal.addEventListener("abort", decline, { once: true });
    try {
      this.publish({ runId: run.id, event: "approval", message: t("等待确认命令") });
      const accepted = await choice.promise;
      return (
        accepted &&
        !signal.aborted &&
        !this.store.cancelRequested(run.id) &&
        admissibleCommand(run.root, input, request)
      );
    } finally {
      this.approvals.delete(run.id);
      signal.removeEventListener("abort", decline);
    }
  }

  decideCommand(value: unknown) {
    const { run, id, accept } = z
      .strictObject({ run: runId, id: runId, accept: z.boolean() })
      .parse(value);
    const current = this.task(run);
    const pending = this.currentApproval(run);
    if (
      !pending ||
      pending.request.id !== id ||
      current.status !== "running" ||
      current.cancelRequested
    )
      throw new Error(t("这条命令已结束或审批已过期。"));
    pending.decide(accept);
  }

  async acknowledge(value: unknown) {
    const run = this.task(value);
    if (run.options.mode === "agent") {
      this.store.acknowledgeAgentStop(run.id);
      return;
    }
    const workspace = await snapshot(run.cwd, this.deadline());
    this.shutdown.signal.throwIfAborted();
    this.store.acknowledgeWorkflowStop(run.id, workspace);
  }

  resume(value: unknown) {
    return this.track(this.resumeCurrent(value));
  }

  private async resumeCurrent(value: unknown): Promise<string> {
    const previous = this.task(value);
    if (previous.autopilot?.id) throw new Error(t("请在巡航历程中从最近的检查点继续。"));
    if (previous.options.mode === "agent") throw new Error(t("请在会话中发送新消息以继续。"));
    const registered = restoreAccounts(
      this.store,
      { ...this.base, ...declaredAcpAdapters(previous.options.config.agents) },
      previous.options.config,
    );
    const adapters = previous.autopilot
      ? withCruiseAccounts(registered, previous.options.config)
      : registered;
    if (previous.autopilot) requireAutopilotRoles(adapters, previous.options);
    const signal = this.deadline();
    if (previous.initial.worktree)
      await verifyChatWorktree(this.root(), previous.initial.worktree, previous.cwd, signal);
    const workspace = await snapshot(previous.cwd, signal);
    this.shutdown.signal.throwIfAborted();
    this.checkProject(previous);
    return this.execute(
      this.store.resume(previous.id, workspace, false, previous.cancelVersion),
      adapters,
    );
  }

  async close(): Promise<void> {
    this.shutdown.abort(new Error("Desktop window closed"));
    await Promise.allSettled([...this.jobs, ...this.probes]);
    this.store.close();
  }

  private chatTurn(value: unknown) {
    const target = this.store.chatTurn(runId.parse(value));
    this.checkProject(target.run);
    return target;
  }

  private task(value: unknown) {
    return this.checkProject(this.store.describe(runId.parse(value)));
  }

  private checkProject<T extends Run>(run: T) {
    const root = this.workspace?.root;
    if (!root || (run.initial.worktree?.project ?? run.root) !== workspaceKey(root))
      throw new Error(t("任务不在当前工作区。"));
    return run;
  }

  private root(): string {
    if (!this.workspace?.root) throw new Error(t("请先打开 Git 工作区。"));
    return this.workspace.root;
  }

  directory(): string {
    if (!this.workspace) throw new Error(t("请先打开 Git 工作区。"));
    return this.workspace.cwd;
  }

  private toolRoot(value: unknown) {
    const project = this.root();
    if (value === undefined || value === project) return project;
    const root = z.string().min(1).max(4096).parse(value);
    if (
      !this.store.ownsWorktree(workspaceKey(project), workspaceKey(root)) ||
      workspaceKey(realpathSync.native(root)) !== workspaceKey(root)
    )
      throw new Error(t("当前工作区已切换。"));
    return root;
  }

  terminalDirectory(value: unknown) {
    const root = this.toolRoot(value);
    return join(root, relative(this.root(), this.directory()));
  }

  private edit<T>(expectedRoot: string, action: (root: string) => Promise<T>) {
    const root = this.toolRoot(expectedRoot);
    this.shutdown.signal.throwIfAborted();
    return this.track(this.store.editWorkspace(workspaceKey(root), () => action(root)));
  }

  private deadline() {
    return AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(15_000)]);
  }

  private execute(
    run: Run,
    adapters: Adapters,
    attachment?: Pick<Awaited<ReturnType<ClipCache["prepare"]>>, "release" | "text">,
  ): string {
    const execute = run.options.mode === "agent" ? agentTurn : workflow;
    const output: RunOutputSnapshot = { text: "", seq: 0 };
    this.outputs.set(run.id, output);
    const clearOutput = () => {
      if (this.outputs.get(run.id) === output) this.outputs.delete(run.id);
    };
    const publish = (event: { event: string; message: string }) => {
      if (event.event === "output") {
        const message = clean(event.message);
        output.seq += 1;
        output.text = keepTail(output.text + message);
        this.publish({ runId: run.id, event: "output", message, seq: output.seq });
        return;
      }
      if (event.event === "result") clearOutput();
      this.publish({ runId: run.id, ...event });
    };
    void this.track(
      execute(
        run,
        this.store,
        adapters,
        publish,
        this.shutdown.signal,
        (input, signal, executor) => this.confirmCommand(run, adapters, input, signal, executor),
        attachment?.text,
        () => this.store.preferences().predictions,
        true,
      )
        .catch((error: Error) => console.error(clean(error.message)))
        .finally(clearOutput)
        .finally(attachment?.release),
    );
    return run.id;
  }

  private track<T>(promise: Promise<T>, group = this.jobs): Promise<T> {
    const job = promise.finally(() => group.delete(job));
    group.add(job);
    return job;
  }
}
