import { accountQueue, providerOf } from "./accounts.js";
import { AgentFailure, type Adapters, type AgentId } from "./adapters/types.js";
import { specOf } from "./agents/registry.js";
import { namedCommands } from "./chat-protocol.js";
import { chatMessages } from "./chat-orchestration.js";
import type { AppConfig } from "./config.js";
import { t } from "./i18n.js";
import {
  chatRestrictions,
  classify,
  requestedActions,
  supportsShell,
  type RoutingDecision,
} from "./routing.js";
import type { Run } from "./run.js";

// Only hard vetoes and unambiguous questions are local. Ambiguous requests
// are classified in the same read-only turn that inspects the code.
const prefix =
  /^(?:(?:请你?|帮我|能否|能不能|可以|先|只|简单|详细|麻烦你?|一下|直接|暂时|继续|做一次|我希望你?)\s*|(?:please|can you|could you|just)\s+)*/i;
const stop =
  /^(?:(?:停止|暂停|取消)(?:当前)?(?:执行|操作|工作|任务|修改|改动)?|停一下|停下|等一下|等下|算了|(?:暂不|不要|别|不用)(?:再|做任何)?(?:动手|落地|实施|执行|修改|改动?)(?:了)?|stop(?: (?:now|working|editing))?|pause|cancel|hold on|wait|do not proceed|don't proceed)[\s!！.]*$/i;
// A future action contingent on confirmation is not an instruction to act now.
const waitForUser =
  /(?:等(?:待)?|得到|经|需要)我(?:的|先)?(?:确认|批准|同意|授权|允许)|我(?:确认|批准|同意|授权|允许)(?:之后|后|前)(?:才|再|先|别|不)|\b(?:wait for (?:me|my (?:approval|confirmation|permission))|(?:unless|until|after|once) (?:i (?:approve|confirm|agree)|my (?:approval|confirmation)))\b/i;
const noEdits =
  /(?:不要|不用|不需要|暂不|禁止|别|不得|请勿)(?:再)?(?:动|改动?|修改|编辑|写入?)(?:任何)?(?:文件|代码|内容|东西)|\b(?:(?:do not|don't|never) (?:modify|edit|write|change|touch)|without (?:modifying|editing|writing|changing|touching)) (?:any )?(?:anything|files?|code)\b|\b(?:do not|don't) implement (?:anything|yet)\b/i;
// A plan as the requested answer differs from writing it into a file.
const proposal =
  /^(?:给|写|出|列|制定|拟定|提供).{0,24}(?:计划|方案)[。！!？?]*$|^(?:write|give me|create|draft|make) (?:an? |the )?(?:implementation )?plan(?:$|[.!?]|\s+(?:for|of|on|to (?:fix|add|change|implement|refactor))\b)/i;
const question =
  /^(?:解释|讲解|说明|分析一下|介绍一下|审查|评审|审阅|规划|制定计划|为什么|什么是|怎么看|怎么|如何)|^(?:explain|(?:keep|continue) explaining|describe|review|plan|draft a plan|make a plan|what|how|why|where|walk me through)\b|[?？]$/i;
const edit =
  /^(?:改|修改|修复|实现|添加|新增|创建|更新|编辑|重构|删除|写|迁移|补|优化|调整|替换|完善|移除|给.{1,24}加|[把将].{1,64}(?:改|替换|更新|移除|删除|添加)|按.{0,16}(?:方案|计划|建议)(?:修复|改|实施|实现|落地))|^(?:implement|fix|edit|add|change|update|create|write|apply|refactor|delete|remove|rename|migrate|replace)\b/i;
const action = /^(?:执行|运行|跑|构建|编译|提交)|^(?:run|execute|build|commit)\b/i;
const firstRead =
  /^(?:请你?|帮我)?先只读(?:分析|检查|审查|查看|了解).{0,48}?(?:[，,。；;]\s*)?(?:再|然后|随后|接着)/;

// Topics choose an agent. Only explicit actions can require an edit or a
// command receipt. "Review the patch" and "change the review page" differ.
function intent(text: string) {
  const parts = text
    .split(
      /[，。；,;\n]|\.(?=\s|$)|然后|接着|并且|并(?!发)|随后|顺便|再(?=按|修复|实现|改|执行|运行)|\b(?:then|and|also|but)\b/i,
    )
    .map((part) => part.trim().replace(prefix, ""))
    .filter(Boolean);
  const approval = text.replace(
    /(?:不(?:用|要|必|需要)?|无需|别)等(?:待)?我|\b(?:no need to|do not|don't) wait for /gi,
    "",
  );
  const writing = parts.some((part) => edit.test(part) && !proposal.test(part));
  const acting = writing || parts.some((part) => action.test(part));
  return {
    writing,
    stop: waitForUser.test(approval) || noEdits.test(text) || parts.some((part) => stop.test(part)),
    question:
      !acting &&
      (parts.some((part) => proposal.test(part)) ||
        question.test(parts[0] ?? "") ||
        question.test(text)),
    // A requested read-only first step is already enforced by the host.
    restrictionText: acting ? text.replace(firstRead, "") : text,
  };
}

/** Do not carry old execution requirements across a new request, a fork,
 * a reviewed transfer or a different worktree. */
export function continuingReview(run: Run, previous?: Run) {
  const earlier = previous?.orchestration;
  const pending = earlier?.pending ?? earlier?.deferred?.pending;
  if (
    !previous ||
    !pending ||
    previous.root !== run.root ||
    previous.cwd !== run.cwd ||
    run.conversation?.id !== (previous.conversation?.id ?? previous.id) ||
    run.options.handoff ||
    run.options.intent === "discuss" ||
    previous.options.intent === "discuss"
  )
    return;
  const text = run.request.trim();
  const local = intent(text);
  if (local.stop) return;
  const work = earlier?.deferred ?? {
    pending,
    plan: earlier?.plan,
    failed: previous.verification === "failed",
  };
  if (local.question) return { deferred: work };
  // Bare "continue" after an explanation may mean "keep explaining".
  // Only an explicit reference to the interrupted work can revive it here.
  if (
    /(?:继续|恢复|接着)(?:执行|实施|修改|修复|原任务|之前的任务|上次的任务)|\b(?:continue|resume|proceed with) (?:the )?(?:original task|previous task|implementation|work|fix)\b/i.test(
      text,
    )
  )
    return { resume: work };
  if (earlier?.deferred) {
    if (chatRestrictions(run, previous).readOnly) return { deferred: work };
    return;
  }
  const resume =
    /^(?:好的?[，,\s]*|可以[，,\s]*|请|按(?:原|上次)?(?:计划|方案))*(?:继续|接着|照做|重试)|^(?:yes[, ]+)?(?:continue|resume|proceed|go ahead|retry)\b/i.test(
      text,
    );
  if (
    resume ||
    (pending.awaitingInput &&
      !local.writing &&
      !classify(text).taskType.match(/^(?:implementation|refactoring)$/))
  )
    return { resume: work };
}

export function planningPolicy(run: Run, previous?: Run) {
  const carried = run.orchestration?.pending;
  const onlyProvider = carried?.onlyProvider ?? run.orchestration?.deferred?.pending.onlyProvider;
  let { taskType, difficulty } = run.options;
  let readOnly = false,
    shell = !!carried?.shell,
    writing = !!carried?.writing,
    askOnly = false,
    noDelegation = !!onlyProvider,
    quick = false;
  const messages = chatMessages(run);
  const commands = new Set<string>();
  // A clarification cannot erase an earlier restriction or silently lower
  // the plan requirements. A new turn can start with a different policy.
  for (const [index, request] of messages.entries()) {
    const choice = index ? classify(request) : run.options;
    if (choice.taskType !== "general") taskType = choice.taskType;
    if (choice.difficulty === "complex") difficulty = "complex";
    const local = intent(request.trim());
    const limits = chatRestrictions(
      {
        ...run,
        request: local.restrictionText,
        options: { ...run.options, taskType: choice.taskType },
      },
      carried ? undefined : previous,
    );
    readOnly ||= limits.readOnly || local.stop;
    writing ||= local.writing;
    askOnly = local.question;
    noDelegation ||= limits.noDelegation;
    shell ||= limits.shell;
    if (limits.shell && !readOnly && !askOnly)
      for (const command of namedCommands(requestedActions(request))) commands.add(command);
    quick = limits.quick;
  }
  return {
    taskType,
    difficulty,
    answerOnly: readOnly || quick || askOnly,
    complex:
      !!carried?.complex || difficulty === "complex" || run.orchestration?.plan?.kind === "plan",
    quick,
    writing,
    shell,
    commands: [...commands],
    noDelegation,
    onlyProvider,
  };
}

function canPlan(adapters: Adapters, id: AgentId) {
  return !!specOf(adapters, id)?.capabilities.readOnlyPlanning;
}

/** Used before sending a message. Only explicitly eligible candidates may
 * substitute for a selected agent that cannot isolate its tools. */
export function planningFallback(adapters: Adapters, config: AppConfig) {
  return config.fallback.some((provider) =>
    accountQueue(config, provider).some((id) => canPlan(adapters, id)),
  );
}

export function selectStage(
  adapters: Adapters,
  run: Run,
  policy: ReturnType<typeof planningPolicy>,
  role: "plan" | "implement",
  canApprove: boolean,
) {
  const { config, team, agent, collaboration } = run.options;
  const { taskType, difficulty } = policy;
  const planning = role === "plan";
  const member = team?.members[role];
  const solo = collaboration === "solo" || policy.noDelegation;
  const same = policy.onlyProvider ?? (solo && (agent ?? run.orchestration?.planner));
  if (policy.onlyProvider && agent && providerOf(config, agent) !== policy.onlyProvider)
    throw new AgentFailure(
      "configuration",
      t("上次要求不要委派。请切回原 Agent 后继续，或另开新任务。"),
      true,
      true,
    );
  const route = config.routes[taskType];
  // A role's queue is closed when a team is selected. Primary selection
  // cannot grant planning rights to an adapter that lacks isolation.
  const preferred = agent
    ? [providerOf(config, agent)]
    : member
      ? [member.agent]
      : planning
        ? [policy.answerOnly && route, config.roles.plan, config.coordinator]
        : [route, config.roles.implement];
  const fallback = solo ? [] : (member?.fallbacks ?? config.fallback);
  const providers = same
    ? [providerOf(config, same)]
    : [...new Set([...preferred, ...fallback].filter((id): id is string => !!id))];
  function dispatchFor(id: AgentId, unavailable?: (account: AgentId) => boolean) {
    const spec = specOf(adapters, id);
    if (!spec || unavailable?.(id)) return;
    if (member && ![member.agent, ...member.fallbacks].includes(providerOf(config, id))) return;
    if (
      planning
        ? !canPlan(adapters, id)
        : (policy.shell || !!run.orchestration?.plan?.checks?.length) &&
          !supportsShell(spec, canApprove)
    )
      return;
    return { workers: [], coordinating: false };
  }
  const candidates = [...new Set(providers.flatMap((id) => accountQueue(config, id)))].filter(
    (id) => dispatchFor(id),
  );
  if (!candidates.length)
    throw new AgentFailure(
      "configuration",
      planning
        ? t("找不到支持工具隔离的只读规划者。请检查分工或更新本机 CLI。")
        : t("本轮没有能执行计划的 Agent。请检查角色分工、可用额度和命令审批。"),
      true,
      true,
    );
  const decision: RoutingDecision = {
    taskType,
    difficulty,
    automatic: !agent,
    reason: planning
      ? run.orchestration?.history.length
        ? t("根据当前进度复核方案")
        : t("先只读规划")
      : t("按计划执行并验证"),
    ...(planning && { readOnly: true }),
    ...(run.activeAgent && { previous: run.activeAgent }),
  };
  return { candidates, quick: policy.quick, decision, dispatchFor };
}
