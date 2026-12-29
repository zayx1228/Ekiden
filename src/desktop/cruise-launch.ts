import { pendingDecision, type CruiseAnswer } from "../cruise-decision.js";
import { quotaSnapshot } from "../agents/quota.js";
import { t } from "../i18n.js";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

import { z } from "zod";

import type { Adapters, Role, SelectableModel } from "../adapters/types.js";
import { probeAgents } from "../adapters/status.js";
import { byRole, workflowRoles } from "../agents/roles.js";
import { canSetEffort, modelCatalog } from "../agents/models.js";
import { labelOf, specOf } from "../agents/registry.js";
import { fallbackProviders, autopilotRoles, requireAutopilotRoles } from "../autopilot-round.js";
import { autopilotBranch } from "../workflow-checkout.js";
import { cruiseTask, modelEffort, type AppConfig, type RunOptions } from "../config.js";
import { CRUISE_TASK_MAX_LENGTH } from "../cruise-task.js";
import { parseFeatureMapFile } from "../feature-map-file.js";
import type { DesktopCruiseJob } from "../cruise-supervisor.js";
import { hasPlanAttempt, type RunView } from "../run.js";
import { cleanExcerpt } from "../run-logs.js";
import { checkSuiteApproval, projectSuite } from "../protections.js";
import { acceptanceText } from "../teams.js";
import { mountSelection } from "../relay.js";
import { parseDuration, validDeadline } from "../duration.js";
import { clean, type Store } from "../store.js";
import { withCruiseAccounts } from "../runtime.js";
import { accountLabel, cruiseAccountQueue, providerOf } from "../accounts.js";
import { inspectCheckout, snapshot, workspaceKey } from "../workspace.js";
import { previewLabel, previewEffort, previewModel } from "./agent-preview.js";
import type { CruiseChoices, CruisePreview, CruiseRoleCandidate } from "./contracts.js";

const agentIndex = z.number().int().nonnegative();
const catalogInput = z.strictObject({ token: z.uuid(), agent: agentIndex });
export const assignments = z.partialRecord(
  z.enum(workflowRoles),
  z.strictObject({
    agent: agentIndex,
    fallbacks: z.array(agentIndex).max(32).optional(),
    model: z.string().max(200).optional(),
    effort: z.string().min(1).max(120).optional(),
  }),
);

const cruiseFields = {
  assignments: assignments.optional(),
  token: z.uuid(),
  task: cruiseTask,
  acceptance: acceptanceText.optional(),
  mounts: mountSelection.optional(),
  madRun: z.boolean(),
  collaboration: z.boolean().optional(),
  unattended: z.boolean().optional(),
  requireChecks: z.boolean().optional(),
  featureMapId: z.uuid().optional(),
  worktree: z.boolean().optional(),
  suiteDigest: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  maxRounds: z.number().int().positive().optional(),
};
const submission = z.union([
  z.strictObject({ ...cruiseFields, duration: z.string().max(64) }),
  z.strictObject({ ...cruiseFields, until: z.number().int().positive() }),
]);

function checkIdle(store: Store, root: string) {
  if (store.workspaceBusy(root))
    throw new Error(t("这个工作区还有任务在执行，请等它结束后再启动。"));
}

function cruiseCandidate(adapters: Adapters, config: AppConfig, id: string): CruiseRoleCandidate {
  const spec = specOf(adapters, id);
  const settings = spec?.settingsFrom ?? id;
  // Keep the known provider name visible while sanitizing the full account label.
  const label =
    accountLabel(config, id, (name) => previewLabel(name, "")) ??
    previewLabel(labelOf(adapters, id), id);
  const configured = config.models[settings];
  const model = configured === undefined ? undefined : previewModel(configured);
  const rawEffort = modelEffort(settings, spec, config);
  const effortSchema = spec?.effort;
  const effort =
    rawEffort !== undefined && (!effortSchema || effortSchema.safeParse(rawEffort).success)
      ? previewEffort(rawEffort)
      : undefined;
  const modelDefault: CruiseRoleCandidate["modelDefault"] = model
    ? undefined
    : spec?.models === "required-catalog"
      ? "auto"
      : spec?.models === "configured"
        ? "local"
        : "default";
  const effortDefault: CruiseRoleCandidate["effortDefault"] = effort
    ? undefined
    : spec?.models === "configured"
      ? "local"
      : "default";
  return {
    label,
    ...(model ? { model } : { modelDefault }),
    ...(effort ? { effort } : { effortDefault }),
  };
}

/** Project each configured role queue using the same preflight and model/effort
 * rules as dispatch, without probing or running any agent. */
export function cruiseRoles(
  adapters: Adapters,
  config: AppConfig,
): Record<Role, CruiseRoleCandidate[]> {
  const queues = autopilotRoles({ config });
  return byRole((role) =>
    queues[role].map((id, index) => {
      const candidate = cruiseCandidate(adapters, config, id);
      if (index && (adapters[id]?.spec.settingsFrom ?? id) === config.roles[role])
        candidate.inheritsSelection = true;
      return candidate;
    }),
  );
}

/** Keep the full configuration in the main process. The form can only
 * confirm the inspected checkout, never supply a path, command or adapter. */
function previewCommands(root: string, cwd: string, commands?: string[][]) {
  const suite = projectSuite(root, cwd, commands);
  if (!suite) return;
  // Never ask for consent to an abbreviated, redacted or visually reordered command.
  if (
    suite.commands.includes("[redacted]") ||
    cleanExcerpt(suite.commands) !== suite.commands ||
    /[\p{Cf}\u2028\u2029]/u.test(suite.commands) ||
    commands?.some((command) => command.some((arg) => cleanExcerpt(arg) !== arg))
  ) {
    throw new Error(t("检查命令含敏感内容或不可见字符，请先在项目中清理。"));
  }
  return suite;
}

export async function prepareCruise(
  store: Store,
  cwd: string,
  root: string,
  project: { config: AppConfig; adapters: Adapters },
  signal: AbortSignal,
) {
  const key = workspaceKey(root);
  checkIdle(store, key);
  const branch = await autopilotBranch(cwd, signal).catch(() => {
    throw new Error(t("请先切换到本地分支，并完成进行中的 Git 操作。"));
  });
  const workspace = await inspectCheckout(cwd, signal).catch(() => {
    throw new Error(
      t("无法读取当前提交。新项目可先用对话准备文件，完成 Git 首次提交后再重新检查。"),
    );
  });
  if (workspace.root !== key) throw new Error(t("Git 根目录已变化，请重新打开项目。"));
  const team = prepareTeam(cwd, project, branch);
  if (workspace.dirty) team.preview.dirty = true;
  team.preview.head = workspace.head;
  const { testCommands, autopilotWorktreeSetup, autopilotEvidenceCommands } = project.config;
  const rules = store.protections(key);
  checkSuiteApproval(rules, key, cwd, testCommands);
  const suite = previewCommands(key, cwd, testCommands);
  if (suite)
    team.preview.suite = {
      ...suite,
      required: rules.some((rule) => rule.enabled && rule.kind === "suite"),
    };
  const setup = previewCommands(key, cwd, autopilotWorktreeSetup)?.commands;
  const evidence = previewCommands(key, cwd, autopilotEvidenceCommands)?.commands;
  if (setup || evidence)
    team.preview.recoveryCommands = { ...(setup && { setup }), ...(evidence && { evidence }) };
  return { ...team, expected: { root: key, head: workspace.head, branch } };
}

/** Settings can manage a team without a clean checkout. This plan can list
 * models but cannot be submitted to the cruise supervisor. */
export function prepareTeam(
  cwd: string,
  project: { config: AppConfig; adapters: Adapters },
  branch = "",
) {
  const { config } = project;
  const adapters = withCruiseAccounts(project.adapters, config);
  const providers = Object.keys(adapters).filter(
    (id) => providerOf(config, id) === id && (adapters[id]?.spec.settingsFrom ?? id) === id,
  );
  if (!providers.length) throw new Error(t("没有可用的 Agent，请先安装或配置 Agent。"));
  const choices: CruiseChoices = {
    fallbacks: byRole((role) => fallbackProviders(config, role).map((id) => providers.indexOf(id))),
    primary: byRole((role) => providers.indexOf(config.roles[role])),
    agents: providers.map((id) => {
      const queues = cruiseRoles(adapters, {
        ...config,
        roles: byRole(() => id),
      });
      const label = previewLabel(labelOf(adapters, id), id);
      return { label, source: adapters[id]!.spec.models, queues };
    }),
  };
  const preview: CruisePreview = {
    choices,
    token: randomUUID(),
    cwd,
    branch: branch.replace(/^refs\/heads\//, ""),
    ...(config.autopilotFocus && { scope: clean(config.autopilotFocus) }),
  };
  return {
    preview,
    config,
    adapters,
    providers,
    catalogs: new Map<number, SelectableModel[]>(),
  };
}

export type PreparedTeam = ReturnType<typeof prepareTeam>;
export type PreparedCruise = Awaited<ReturnType<typeof prepareCruise>> & {
  /** null means an import failed. Require explicit removal or replacement. */
  imported?: NonNullable<CruisePreview["featureMap"]> | null;
};

const selection = z.strictObject({ token: z.uuid(), file: z.instanceof(Uint8Array).nullable() });

/** A file can only refine an existing checked project. Keep its validated
 * contents here so launch can refer to the exact snapshot the user reviewed. */
export function previewCruiseFeatures(plan: PreparedCruise, value: unknown): CruisePreview {
  const input = selection.safeParse(value);
  if (!input.success || input.data.token !== plan.preview.token || !plan.preview.suite)
    throw new Error(t("请重新检查当前项目。"));
  if (input.data.file === null) {
    delete plan.imported;
    return plan.preview;
  }
  const items = parseFeatureMapFile(input.data.file);
  plan.imported = items ? { id: randomUUID(), items } : null;
  return { ...plan.preview, featureMap: structuredClone(plan.imported) };
}

const unavailableChoice = "模型选项已变化，请刷新模型后再试。";

/** Probe only selected providers when the user opens the role editor. No
 * inference, command line, raw adapter errors or account paths cross IPC. */
export async function cruiseCatalog(plan: PreparedTeam, value: unknown, signal: AbortSignal) {
  const input = catalogInput.safeParse(value);
  if (!input.success || input.data.token !== plan.preview.token)
    throw new Error(t(unavailableChoice));
  const { agent } = input.data;
  const id = plan.providers[agent];
  if (!id) throw new Error(t(unavailableChoice));
  const { adapters, config } = plan;
  const spec = adapters[id]!.spec;
  const ids = cruiseAccountQueue(config, id);
  const probes = await probeAgents(
    Object.fromEntries(ids.map((key) => [key, adapters[key]!])),
    plan.preview.cwd,
    signal,
  );
  signal.throwIfAborted();
  const entries = new Map<string, SelectableModel>();
  // Preserve account order within each group. If the whole pool is limited,
  // the user can still prepare a team for when its first account recovers.
  const now = Date.now();
  const candidates = ids.flatMap((key) => {
    const status = probes[key];
    if (!status || "error" in status || !status.authenticated) return [];
    return [{ status, limited: quotaSnapshot(status.quota, now).exhausted }];
  });
  for (const { status } of candidates.sort((a, b) => Number(a.limited) - Number(b.limited))) {
    for (const entry of modelCatalog(status)) {
      const model = previewModel(entry.id);
      if (
        !model ||
        model !== entry.id ||
        entries.has(model) ||
        (spec.modelId && !spec.modelId.safeParse(model).success)
      )
        continue;
      const efforts = canSetEffort(spec.models, model)
        ? entry.efforts.filter(
            (level) =>
              previewEffort(level) === level &&
              (!spec.effort || spec.effort.safeParse(level).success),
          )
        : [];
      entries.set(model, {
        id: model,
        name: model,
        efforts,
        ...(entry.isDefault && { isDefault: true }),
        ...(entry.defaultEffort &&
          efforts.includes(entry.defaultEffort) && { defaultEffort: entry.defaultEffort }),
      });
    }
    if (entries.size) break;
  }
  const result = [...entries.values()];
  plan.catalogs.set(agent, result);
  return result;
}

/** Match choices against this one preview. Snapshot overrides by role, so
 * another provider taking the baton keeps its own models and variants. */
export function applyCruiseChoices(
  plan: PreparedTeam,
  choices: z.infer<typeof assignments> | undefined,
) {
  const roles = { ...plan.config.roles };
  const config = {
    ...plan.config,
    roles,
    autopilotFallbacks: { ...plan.config.autopilotFallbacks },
  };
  const cruiseModels: NonNullable<RunOptions["cruiseModels"]> = {};
  for (const role of workflowRoles) {
    const choice = choices?.[role];
    if (!choice) continue;
    const id = plan.providers[choice.agent];
    if (!id) throw new Error(t(unavailableChoice));
    roles[role] = id;
    if (choice.fallbacks) {
      const providers = choice.fallbacks.map((index) => {
        const provider = plan.providers[index];
        if (!provider || provider === id) throw new Error(t(unavailableChoice));
        return provider;
      });
      if (new Set(providers).size !== providers.length) throw new Error(t(unavailableChoice));
      config.autopilotFallbacks[role] = providers;
      if (role === "review") delete config.standbyReviewer;
    }
    const { model, effort } = choice;
    if (model === undefined && !effort) continue;
    const entries = plan.catalogs.get(choice.agent) ?? [];
    const selected = model
      ? entries.find((item) => item.id === model)
      : entries.find((item) => item.isDefault);
    if (
      (model && !selected) ||
      (effort &&
        (!canSetEffort(plan.adapters[id]!.spec.models, model) ||
          !selected?.efforts.includes(effort)))
    )
      throw new Error(t(unavailableChoice));
    cruiseModels[role] = { ...(model && { model }), ...(effort && { effort }) };
  }
  requireAutopilotRoles(plan.adapters, { config });
  return { config, ...(Object.keys(cruiseModels).length && { cruiseModels }) };
}

export function launchCruise(store: Store, plan: PreparedCruise, value: unknown) {
  const input = submission.safeParse(value);
  if (!input.success || input.data.token !== plan.preview.token)
    throw new Error(
      t("请重新检查项目，并填写 1 到 ") + CRUISE_TASK_MAX_LENGTH + t(" 字的巡航任务。"),
    );
  const { task, madRun, requireChecks, suiteDigest, maxRounds, featureMapId } = input.data;
  const { suite } = plan.preview;
  if (
    plan.imported === null ||
    featureMapId !== plan.imported?.id ||
    (plan.imported && !requireChecks)
  )
    throw new Error(t("请重新核对功能清单及项目检查。"));
  if (plan.preview.dirty && !input.data.worktree)
    throw new Error(t("工作区有未提交的改动。请选择独立工作树，或处理改动后重新检查。"));
  if (
    suiteDigest !== suite?.digest ||
    (requireChecks && !suite) ||
    (suite?.required && !requireChecks)
  )
    throw new Error(t("请重新核对本次任务的项目检查命令和运行目录。"));
  const now = Date.now();
  if ("until" in input.data && !validDeadline(input.data.until, now))
    throw new Error(t("请选择至少一分钟以后的截止时间。"));
  const deadline =
    "until" in input.data ? input.data.until : now + parseDuration(input.data.duration, now);
  checkIdle(store, plan.expected.root);
  const id = randomUUID();
  const start = {
    cwd: plan.preview.cwd,
    ...applyCruiseChoices(plan, input.data.assignments),
    ...(input.data.acceptance && { acceptance: input.data.acceptance }),
    ...(requireChecks && { requireChecks }),
    ...(plan.imported && { featureMap: plan.imported.items }),
    ...(input.data.worktree && { worktree: true }),
    ...(maxRounds && { maxRounds }),
    ...(input.data.mounts && { mounts: store.skills.selected(input.data.mounts) }),
    expected: plan.expected,
    task,
    deadline,
    madRun,
    ...(input.data.collaboration && { collaboration: true }),
    ...(input.data.unattended && { unattended: true }),
  };

  return launchSupervisor(store, { directory: store.directory, id, start });
}

/** Only an explicit request may continue a stopped cruise. An active round
 * can finish after the deadline, but a first plan or a new round cannot start. */
export function resumeVersion(store: Store, run: RunView): number | undefined {
  const round = run.autopilot;
  if (
    !round?.id ||
    !round.branch ||
    !Number.isFinite(round.deadline) ||
    !run.cwd ||
    !run.root ||
    !run.initial?.head ||
    !run.checkpoint?.fingerprint ||
    run.locked ||
    run.status === "running" ||
    round.noWork ||
    store.workspaceBusy(run.root)
  )
    return;
  if (round.needsInput) return pendingDecision(run) ? (run.cancelVersion ?? 0) : undefined;
  if (round.commit) {
    if (
      !run.cancelRequested ||
      round.deadline <= Date.now() ||
      (round.maxRounds !== undefined && round.round >= round.maxRounds)
    )
      return;
  } else if (
    run.phase === "done" ||
    !["blocked", "cancelled"].includes(run.status) ||
    (run.phase === "plan" &&
      round.deadline <= Date.now() &&
      !hasPlanAttempt(store.attempts(run.id)))
  )
    return;
  return run.cancelVersion ?? 0;
}

export async function resumeCruise(
  store: Store,
  run: RunView,
  cancelVersion: number,
  signal: AbortSignal,
  stillCurrent: () => boolean,
  answer?: CruiseAnswer,
) {
  const round = run.autopilot;
  if (
    !round?.id ||
    store.latestCruiseRun(round.id)?.id !== run.id ||
    store.supervisorActive(round.id) ||
    pendingDecision(run)?.index !== answer?.index ||
    resumeVersion(store, run) !== cancelVersion
  )
    throw new Error(t("这趟巡航的状态已变化，请刷新后核对。"));
  checkSuiteApproval(
    store.protections(run.initial.worktree?.project ?? run.root),
    run.root,
    run.cwd,
    run.options.config.testCommands,
  );
  const workspace = await snapshot(run.cwd, signal);
  const branch = await autopilotBranch(run.cwd, signal);
  signal.throwIfAborted();
  if (!stillCurrent()) throw new Error(t("项目已切换，请重新检查。"));
  if (
    workspace.root !== run.root ||
    branch !== round.branch ||
    workspace.head !== (round.commit ?? run.initial.head) ||
    (round.commit ? workspace.changes.length : workspace.fingerprint !== run.checkpoint.fingerprint)
  )
    throw new Error(t("分支或文件已变化，请检查工作区。原检查点已保留。"));
  // The worker rechecks the latest round and cancellation version, then
  // validates the checkout again under the regular recovery path.
  return launchSupervisor(store, {
    directory: store.directory,
    id: round.id,
    manual: { runId: run.id, cancelVersion, acknowledge: false, ...(answer && { answer }) },
  });
}

/** Use the bundled CLI even when the user has no global ekiden executable. */
function launchSupervisor(store: Store, job: DesktopCruiseJob) {
  const { id } = job;
  return new Promise<string>((resolve, reject) => {
    const child = fork(join(import.meta.dirname, "..", "cli.js"), ["--cruise-desktop"], {
      detached: true,
      windowsHide: true,
      execArgv: [],
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    });
    let settled = false;
    const timer = setTimeout(
      () => finish(t("未能确认启动状态，请先查看巡航记录，避免重复启动。")),
      45_000,
    );
    const failed = () =>
      finish(
        "manual" in job
          ? t("未能恢复巡航，请核对工作区、运行状态和原截止时间。")
          : t("无法启动巡航，请重新检查分支、工作区和项目配置。"),
      );
    function finish(message: string, confirmed = false) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off("exit", failed);
      child.off("message", started);
      if (child.connected) child.disconnect();
      child.unref();
      try {
        // A previous checkpoint exists even when manual resume fails.
        if ((confirmed || "start" in job) && store.latestCruiseRun(id)) resolve(id);
        else reject(new Error(message));
      } catch (error) {
        reject(error);
      }
    }
    function started(message: unknown) {
      if (message === "started") finish(t("暂时无法读取巡航记录，请刷新后核对。"), true);
    }
    child.once("error", failed);
    child.once("exit", failed);
    child.on("message", started);
    child.send(job, (error) => {
      if (error) failed();
    });
  });
}
