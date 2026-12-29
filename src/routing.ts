import { quotaSnapshot } from "./agents/quota.js";
import { t } from "./i18n.js";
import { accountQueue, providerOf } from "./accounts.js";
import { labelOf, poolOf, requiresDeclaration, specOf } from "./agents/registry.js";
import {
  AgentFailure,
  agentId,
  isStoppedQuotaFailure,
  type Adapters,
  type AgentId,
  type AgentSpec,
  type Quota,
  type Role,
} from "./adapters/types.js";
import { CONFIG_FILE } from "./brand.js";
import type { AppConfig, RunOptions } from "./config.js";
import type { Run } from "./run.js";

export type TurnHints = Partial<Pick<RunOptions, "taskType" | "difficulty">>;
type Task = Required<TurnHints>;
export interface RoutingDecision extends Task {
  automatic: boolean;
  reason: string;
  previous?: AgentId;
  fallbackFrom?: AgentId;
  readOnly?: boolean;
  /** Dynamic tools are fixed at native thread creation. */
  delegation?: { mode: "background" | "coordinator"; workers: AgentId[] };
  remainingPercent?: number;
  unknownQuota?: boolean;
}

/** What an agent is wanted for. The same ranks assign roles at init. */
export type Duty = "implement" | "coordinate";
export const dutyOf = (role: Role): Duty => (role === "implement" ? "implement" : "coordinate");

/** How well an agent fits a duty, best first. Implementers are workers: they
 * stream and take orders. Coordination wants the delegate-capable main agent. */
function fit(duty: Duty, spec: AgentSpec): number {
  const { delegate, streaming } = spec.capabilities;
  if (duty === "implement") return delegate ? 2 : streaming ? 0 : 1;
  return delegate ? 0 : 1;
}

export function arrangement(roles: Record<Role, AgentId>) {
  return {
    roles,
    coordinator: roles.plan,
    fallback: [...new Set([roles.plan, roles.implement])],
  };
}

/** The same ranking drives init, runtime defaults and missing-role replacements. */
export function roleDefaults(entries: [AgentId, AgentSpec][]) {
  if (!entries.length) return undefined;
  const best = (duty: Duty) =>
    entries.toSorted(([, a], [, b]) => fit(duty, a) - fit(duty, b))[0]![0];
  const plan = best("coordinate");
  const implement = best("implement");
  return {
    ...arrangement({ plan, implement, review: plan }),
    delegates: entries
      .filter(([id, { capabilities }]) => id !== plan && !capabilities.delegate)
      .map(([id]) => id),
  };
}

export interface Replacement {
  /** The duty needs the terminal. */
  shell?: boolean;
  canApprove?: boolean;
  /** Ranked after an equally fitting agent, for an independent review. */
  avoid?: AgentId | undefined;
}

export function supportsShell({ capabilities }: AgentSpec, canApprove = false) {
  const { shell, shellRequiresApproval, commandApproval } = capabilities;
  return shell && (!shellRequiresApproval || (canApprove && !!commandApproval));
}

/** The registered agent that fits a duty best here, or undefined when none may
 * run. A stable sort keeps registration order within one rank. */
export function replacement(
  adapters: Adapters,
  duty: Duty,
  needs: Replacement = {},
): AgentId | undefined {
  const rank = (id: string) => fit(duty, adapters[id]!.spec);
  return Object.keys(adapters)
    .filter((id) => {
      const spec = specOf(adapters, id);
      return (
        !!spec && !spec.settingsFrom && (!needs.shell || supportsShell(spec, needs.canApprove))
      );
    })
    .sort((a, b) => rank(a) - rank(b) || Number(a === needs.avoid) - Number(b === needs.avoid))[0];
}

/** A manual choice must be launchable here; nothing is substituted for it. */
export function requireInstalled(adapters: Adapters, agent: AgentId) {
  if (specOf(adapters, agent)) return;
  throw new AgentFailure(
    "configuration",
    agent +
      (requiresDeclaration(agent)
        ? t(" 按需下载，需先在 ") + CONFIG_FILE + t(" 的 agents 中声明启动命令")
        : t(" 未安装，也未在 ") + CONFIG_FILE + t(" 的 agents 中声明")),
    true,
    true,
  );
}

/** Resolves a one-shot `--reviewer` value. Unlike a configured role, a reviewer
 * named for this run only is a manual choice: it must be launchable here,
 * and workflow never substitutes another agent for it. */
export function reviewerChoice(adapters: Adapters, value: string | undefined): AgentId | undefined {
  if (value === undefined) return undefined;
  const parsed = agentId.safeParse(value);
  if (!parsed.success)
    throw new AgentFailure(
      "configuration",
      t("无效的审查者 ID ") + JSON.stringify(value),
      true,
      true,
    );
  requireInstalled(adapters, parsed.data);
  return parsed.data;
}

const greeting =
  /^(?:(?:你好[呀啊]?|您好|嗨|在吗|谢谢你?|多谢|早上好|晚上好|hi|hello|hey|thanks|thank you)[\s!！,，。.?？~～]*)+$/iu;
// Exclude prohibitions from the local classification only. The actual message
// (including every restriction) is always sent unchanged.
export function requestedActions(text: string) {
  return text.replace(
    /(?:(?:不要|不用|禁止|无需|暂不|别|不必|请勿|不得)\s*(?:运行|执行|跑|启动|重跑|合并|推送|测试|构建|暂存|`?git\b|[\u4e00-\u9fff]{0,6}提交)|\b(?:do not|don't|never|skip|without)\s+(?:run(?:ning)?|rerun(?:ning)?|execut(?:e|ing)|commit(?:ting)?|push(?:ing)?|tests?|`?git|stag(?:e|ing)|(?:make|create) (?:an? )?(?:first|initial) commit)\b)[^，。；,;.\n]{0,64}/gi,
    "",
  );
}
const explicitExecution =
  /(?:运行|执行|跑|启动|重跑).{0,14}(?:测试|命令|脚本|项目|服务|构建|编译)|\b(?:run|execute|rerun)\b.{0,20}\b(?:tests?|build|suite|commands?|server|script)\b|(?:运行|执行|跑|\b(?:run|execute|rerun)\b)\s*(?:`|[\w./-]+\s+-|(?:git|npm|pnpm|yarn|bun|node|ls|pwd)\b)/i;
// A read-only review may mention commands or commits without requesting execution.
const terminalTask =
  /(?:提交|合并|推送|切换|创建).{0,8}(?:分支|改动|代码|提交)|(?:初始|首次|第一次|初次|并|然后|再)提交|\b(?:initial|first) commit\b|^\s*`?git\s+\w|\b(?:git\s+(?:init|add|commit|merge|push|checkout|rebase)|(?:npm|pnpm|yarn|bun) (?:run |check|test|build|install)|node --test|pytest|cargo test|go test)\b/i;
const readOnlyRequest =
  /(?:^|[，。；,;！!]\s*)(?:请|帮我|仅|先|以|用)*只读|只读(?:审查|检查|审阅|分析|查看|排查|地)|(?:不要|禁止|不得|别)(?:修改|改动?|操作|编辑|写入)(?:任何)?(?:文件|代码)|仅(?:做)?(?:审查|规划)|(?:^|[.:,;]\s*)(?:please\s+)?read[- ]only\b|\bread[- ]only (?:review|inspection|analysis)\b|\b(?:do not|don't|never) (?:modify|edit|write|change) (?:any )?(?:files?|code)\b/i;

export function needsShell(text: string, readOnly = false) {
  const actions = requestedActions(text);
  return explicitExecution.test(actions) || (!readOnly && terminalTask.test(actions));
}

function multipleAgents(text: string, adapters: Adapters) {
  if (/(?:委派|分派|多(?:个)?\s*agent|\bdelegate\b)/i.test(text)) return true;
  // Naming two tools in a question or a copy edit doesn't request a handoff.
  if (!/让|再用|负责|一起|协作|分工|\b(?:ask|assign|together|collaborate)\b/i.test(text))
    return false;
  // Match complete ids or labels next to Chinese text. A label and the same
  // agent's id count once. Longest names win when two labels overlap.
  const names = new Map<string, AgentId>();
  for (const [id, { spec }] of Object.entries(adapters)) {
    names.set(spec.label.toLowerCase(), id);
  }
  for (const id of Object.keys(adapters)) names.set(id, id);
  if (names.size < 2) return false;
  const pattern = [...names.keys()]
    .sort((a, b) => b.length - a.length)
    .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|");
  const mentions = new RegExp("(?<![a-z0-9_-])(?:" + pattern + ")(?![a-z0-9_-])", "g");
  let first: AgentId | undefined;
  for (const [name] of text.toLowerCase().matchAll(mentions)) {
    const id = names.get(name);
    if (first && first !== id) return true;
    first = id;
  }
  return false;
}

function taskType(text: string): Task["taskType"] {
  if (/(?:运行|执行|跑|重跑).{0,8}测试|\b(?:run|rerun)\b.{0,12}\btests?\b/i.test(text))
    return "testing";
  // A previous plan or review can be the input to an edit, not another request
  // to plan or review. Keep explicit new planning requests on the planner.
  if (
    /(?:按(?:照)?|根据|依照|照着).{0,15}(?:计划|规划|方案|审查|评审|建议).{0,8}(?:实施|实现|执行|落地|动手|开工|开发|改|做|修复)|\b(?:implement|apply|execute|follow)\s+(?:(?:the|your|that|this|previous|above|review)\s+){0,3}(?:plan|suggestions|feedback|changes)\b/i.test(
      text,
    )
  )
    return "implementation";
  if (/审查|评审|代码走查|审阅|\breview\b/i.test(text)) return "review";
  if (
    /规划|设计方案|实施计划|架构设计|(?:给|制定|拟).{0,6}(?:方案|计划)|\b(?:plan|architect|design a solution)\b/i.test(
      text,
    )
  )
    return "planning";
  if (/排查|修复|报错|故障|调试|崩溃|\b(?:fix|debug|bug|regression|crash)\b/i.test(text))
    return "debugging";
  if (/重构|抽取|迁移|\b(?:refactor|migrate)\b/i.test(text)) return "refactoring";
  if (/测试|用例|\b(?:tests?|specs?|coverage)\b/i.test(text)) return "testing";
  if (/文档|注释|错别字|文案|\b(?:readme|docs?|documentation|typo|comments?)\b|\.md\b/i.test(text))
    return "documentation";
  if (
    /实现|添加|新增|创建|修改|更新|开发|完善|改成|编写|补充|改为|删除|调整|优化|落地|帮我[做写]|[做写](?:个|一)|\b(?:implement|write|add|change|update|edit|remove|build|create)\b/i.test(
      text,
    )
  )
    return "implementation";
  return "general";
}

/** A local decision per message. No model round-trip or inferred token prices. */
export function classify(request: string, hints: TurnHints = {}): Task {
  const text = request.trim();
  const type = hints.taskType ?? taskType(requestedActions(text));
  const simple =
    type === "documentation" ||
    greeting.test(text) ||
    /错别字|拼写|小改动|改个|简单|\b(?:typo|trivial|small)\b/i.test(text);
  const complex =
    /跨模块|跨项目|多文件|并发|竞态|架构|全链路|事务|安全漏洞|重构|数据迁移|根因|\b(?:refactor|architecture|concurrency|race condition|migration|root cause)\b/i.test(
      text,
    ) ||
    (!simple && /权限|鉴权|兼容性|\b(?:security|authentication)\b/i.test(text)) ||
    type === "refactoring" ||
    text.length > 1200;
  return {
    taskType: type,
    difficulty: hints.difficulty ?? (complex ? "complex" : simple ? "simple" : "normal"),
  };
}

/** Resolve a worker's actual account again when its job starts. */
export function workerAccount(
  adapters: Adapters,
  config: AppConfig,
  provider: AgentId,
  unavailable?: (account: AgentId) => boolean,
) {
  return accountQueue(config, provider).find((id) => specOf(adapters, id) && !unavailable?.(id));
}

export function chatRestrictions(run: Run, previous?: Run) {
  const { taskType } = run.options;
  const noDelegation =
    /(?:不要|不用|禁止|无需|别|请勿)\s*(?:委派|分派)|\b(?:do not|don't|never) delegate\b/i.test(
      run.request,
    );
  const quick = taskType === "general" && greeting.test(run.request.trim());
  const readOnly =
    run.options.intent === "discuss" ||
    !!run.options.handoff?.readOnly ||
    readOnlyRequest.test(run.request.trim()) ||
    (!!previous?.routing?.readOnly &&
      taskType === "general" &&
      /^(?:继续|接着|接着说|再看看|然后呢|continue|go on|more)[\s。！!?.？]*$/i.test(
        run.request.trim(),
      ));
  const shell = run.options.intent !== "discuss" && needsShell(run.request, readOnly);
  return { noDelegation, quick, readOnly, shell };
}

export function planRoute(adapters: Adapters, run: Run, previous?: Run, canApprove = false) {
  const { config, agent, difficulty, taskType, collaboration } = run.options;
  // An edited packet authorizes just the selected provider for this turn.
  const solo = collaboration === "solo" || !!run.options.handoff;
  const { noDelegation, quick, readOnly, shell } = chatRestrictions(run, previous);
  const approval = canApprove && !readOnly;
  const role: Role =
    taskType === "review" ? "review" : taskType === "planning" || readOnly ? "plan" : "implement";
  const development = role === "implement" && (taskType !== "general" || shell);
  const multi = multipleAgents(run.request, adapters);
  const staged =
    /(?:规划|计划|拆解).{0,25}(?:再|然后|并|接着|随后)(?:进行)?(?:实施|实现|开发|修改|重构)|\bplan\b.{0,35}\b(?:then|and) (?:implement|build|refactor)\b/i.test(
      run.request,
    );
  const canDelegate = !solo && !readOnly && !quick && !noDelegation;
  const coordinate = canDelegate && (multi || staged || (development && difficulty === "complex"));
  const prior = previous?.activeAgent;
  const native =
    prior &&
    adapters[prior] &&
    (previous.conversation?.id ?? previous.id) === run.conversation?.id &&
    previous.status === "succeeded" &&
    previous.root === run.root &&
    previous.sessions.agent?.[prior]
      ? providerOf(config, prior)
      : undefined;
  const teamRole = coordinate ? "plan" : role;
  const member = run.options.team?.members[teamRole];
  const route = config.routes[taskType];
  const preferred = run.options.team?.members.implement.agent ?? config.roles.implement;
  const members = run.options.team
    ? Object.values(run.options.team.members).map((member) => member.agent)
    : config.delegates;
  const suitable = (id: AgentId) => !shell || supportsShell(adapters[id]!.spec, approval);
  const delegates = canDelegate
    ? [...new Set(members)]
        .filter((id) => specOf(adapters, id))
        .sort(
          (a, b) =>
            Number(suitable(b)) - Number(suitable(a)) ||
            Number(b === preferred) - Number(a === preferred),
        )
    : [];
  // Quota failures between selection and dispatch may remove the only
  // worker capable of executing the command. Reuse this decision at both points.
  function dispatchFor(id: AgentId, unavailable?: (account: AgentId) => boolean) {
    const spec = specOf(adapters, id);
    if (!spec || unavailable?.(id)) return;
    const provider = providerOf(config, id);
    const workers = spec.capabilities.delegate
      ? delegates.filter(
          (worker) => worker !== provider && workerAccount(adapters, config, worker, unavailable),
        )
      : [];
    const coordinating = coordinate && workers.some(suitable);
    if (agent !== id && agent !== provider && !coordinating && !suitable(id)) return;
    return { workers, coordinating };
  }
  const eligible = (id: AgentId) => !!dispatchFor(id);
  const choice = (): [AgentId, string, Duty] => {
    if (agent) return [agent, t("手动指定"), "coordinate"];
    if (member) return [member.agent, t("使用团队分工"), dutyOf(teamRole)];
    if (route && (!shell || eligible(route)))
      return [route, t("项目指定的任务路由"), dutyOf(teamRole)];
    if (coordinate) {
      const lead = [config.coordinator, config.roles.plan, ...config.fallback].find(
        (id) => eligible(id) && specOf(adapters, id)?.capabilities.delegate,
      );
      return [
        lead ?? config.coordinator,
        multi ? t("需要协调其他 Agent") : t("复杂任务优先主 Agent"),
        "coordinate",
      ];
    }
    if (taskType === "review") return [config.roles.review, t("使用项目审查角色"), "coordinate"];
    if (native && taskType === "general" && !shell && (!readOnly || previous?.routing?.readOnly))
      return [native, t("延续当前任务，复用原生会话"), "coordinate"];
    if (taskType === "planning" || readOnly)
      return [config.roles.plan, t("使用项目规划角色"), "coordinate"];
    if (taskType === "general" && !shell)
      return [config.coordinator, quick ? t("直接回复") : t("由主 Agent 直接处理"), "coordinate"];
    return [config.roles.implement, t("常规任务优先项目实施角色"), "implement"];
  };
  const [chosen, because, duty] = choice();
  let first = chosen;
  let reason = because;
  // Only substitute unavailable project preferences, never a manual choice.
  if (!agent && !member && !eligible(first)) {
    const next =
      (shell ? [config.coordinator, ...config.fallback].find(eligible) : undefined) ??
      replacement(adapters, duty, {
        shell,
        canApprove: approval,
        avoid: run.executor && providerOf(config, run.executor),
      });
    if (next) {
      reason = specOf(adapters, first)
        ? t("需要终端执行与验证")
        : first + t(" 未安装，改用 ") + labelOf(adapters, next);
      first = next;
    }
  }
  const candidates = [
    ...new Set([first, ...(solo ? [] : (member?.fallbacks ?? config.fallback))]),
  ].filter(eligible);
  const decision: RoutingDecision = {
    automatic: !agent,
    taskType,
    difficulty,
    reason,
    ...(readOnly && { readOnly: true }),
    ...(prior && { previous: prior }),
  };
  return {
    candidates: [...new Set(candidates.flatMap((id) => accountQueue(config, id)))],
    decision,
    teamRole,
    coordinate,
    dispatchFor,
    shell,
    quick,
    solo,
    readOnly,
  };
}

/** A previously limited pool returned no usable reading. Do not count this as a new quota stop. */
export class QuotaRecoveryPending extends AgentFailure {}

/** Each pool gets one chance per sweep. A later sweep may probe a limited
 * pool, but unknown usage is never evidence that it recovered. */
export function quotaGate(
  adapters: Adapters,
  config: AppConfig,
  round?: Run["autopilot"],
  retryProbe = false,
) {
  const exhausted = new Set(round?.triedPools);
  const limited = new Set(round?.limitedPools);
  const unavailable = (agent: AgentId) => exhausted.has(poolOf(adapters, agent));
  let nextReset = Infinity;
  function block(agent: AgentId) {
    const id = poolOf(adapters, agent);
    exhausted.add(id);
    if (round) {
      limited.add(id);
      round.triedPools = [...exhausted];
      round.limitedPools = [...limited];
    }
  }
  function recordFailure(agent: AgentId, error: unknown) {
    if (!isStoppedQuotaFailure(error)) return;
    block(agent);
    return error;
  }
  function inspect(agent: AgentId, quota: Quota) {
    const sample = quotaSnapshot(quota, Date.now());
    if (unavailable(agent) || sample.exhausted) {
      block(agent);
      // All saturated windows on the same subscription must clear. Across
      // subscriptions, wake as soon as the first pool might be usable.
      const reset = Math.max(
        ...sample.windows
          .filter((w) => w.usedPercent >= 100 && w.resetsAt)
          .map((w) => Date.parse(w.resetsAt!)),
      );
      if (Number.isFinite(reset)) nextReset = Math.min(nextReset, reset);
      throw new AgentFailure("quota", agent + t(" 订阅额度已耗尽"), true, true);
    }
    if (sample.unknown) {
      if (limited.has(poolOf(adapters, agent))) {
        block(agent);
        throw new QuotaRecoveryPending("quota", agent + t(" 的额度恢复尚未确认"), true, true);
      }
      const billing = specOf(adapters, agent)?.billing;
      if (billing?.requiresKnownQuota && !config.allowUnknownQuota)
        throw new AgentFailure(
          retryProbe ? "transport" : "unavailable",
          agent + t(" 额度未知，已按项目设置跳过"),
          true,
          true,
        );
      return undefined;
    }
    if (round && limited.delete(poolOf(adapters, agent))) round.limitedPools = [...limited];
    return sample.remaining;
  }
  return {
    inspect,
    unavailable,
    recordFailure,
    get nextReset() {
      return nextReset;
    },
  };
}
