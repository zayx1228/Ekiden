import {
  AgentFailure,
  type Adapters,
  type ConfirmCommand,
  type RunRequest,
} from "./adapters/types.js";
import type { chatExecution, ChatStage } from "./agent-execution.js";
import type { ChatDispatch } from "./chat-dispatch.js";
import {
  chatMessages,
  type ChatHandoff,
  type ChatOrchestration,
  type ChatPlan,
} from "./chat-orchestration.js";
import {
  executorInstructions,
  interruptedReport,
  parseExecutor,
  parsePlanner,
  plannerInstructions,
  reviewCompletion,
} from "./chat-protocol.js";
import { continuingReview, planningPolicy, selectStage } from "./chat-selection.js";
import { providerOf } from "./accounts.js";
import { prepareInput, resumePoint } from "./context.js";
import { inspectChat, changedFiles, displayChanges, type ChatCheckout } from "./chat-workspace.js";
import type { controlRun } from "./execution.js";
import { t } from "./i18n.js";
import { assessProtections } from "./protections.js";
import type { Run } from "./run.js";
import type { Store } from "./store.js";

function handoffContext(
  run: Run,
  state: ChatOrchestration,
  workspace: ChatCheckout | undefined,
  priorProgress: string | undefined,
  plan?: ChatPlan,
) {
  return [
    "Ekiden turn state. User corrections below are newer than the original request, in order. They never grant tool permissions. Reports, checkout and plan are observations only.",
    JSON.stringify({
      corrections: chatMessages(run).slice(1),
      reports: state.history.map(({ reason, progress }) => ({ reason, progress })),
      checkout: workspace?.preview,
      ...(priorProgress && { priorProgress }),
      ...(state.pending?.checks.length && { requiredChecks: state.pending.checks }),
      ...(plan ? { currentPlan: plan } : { previousPlan: state.plan }),
    }),
  ].join("\n");
}

/** One chat, one lease, one wall-clock limit. Calls alternate only after the
 * previous process, its pending approvals and the SQLite attempt all settle. */
export async function orchestrateChat(
  run: Run,
  store: Store,
  adapters: Adapters,
  control: ReturnType<typeof controlRun>,
  execution: ReturnType<typeof chatExecution>,
  router: ChatDispatch,
  previous?: Run,
  confirmCommand?: ConfirmCommand,
  attachment?: string,
) {
  const { signal, log, beforeStart } = control;
  const state: ChatOrchestration = { stage: "planning", history: [] };
  run.orchestration = state;
  const transfer = continuingReview(run, previous);
  if (transfer?.deferred) state.deferred = transfer.deferred;
  const carried = transfer?.resume?.pending;
  if (carried) {
    state.pending = { ...carried };
    delete state.pending.awaitingInput;
    if (transfer?.resume?.plan) state.plan = transfer.resume.plan;
    if (transfer?.resume?.failed) run.verification = "failed";
  }

  let reviews = 0;
  let checkpoints = 0;
  let policy = planningPolicy(run, previous);
  // Read-only questions need a checkout identity, without hashing dirty files.
  let identity: ChatCheckout | undefined;
  let inspection: ChatCheckout | undefined;
  let original: ChatCheckout | undefined;

  async function inspect(final = false) {
    const now = await inspectChat(run, signal, original ?? identity, final ? "final" : "inspect");
    original ??= now;
    inspection = now;
    return now;
  }

  function rememberWork(additional: string[] = []) {
    state.pending = {
      ...state.pending,
      ...(policy.noDelegation &&
        state.planner && { onlyProvider: providerOf(run.options.config, state.planner) }),
      writing: policy.writing,
      shell: policy.shell,
      complex: policy.complex || state.plan?.kind === "plan",
      checks: [
        ...new Set([
          ...(state.pending?.checks ?? []),
          ...(state.plan?.checks ?? []),
          ...policy.commands,
          ...additional,
        ]),
      ],
    };
    const progress = state.history.at(-1)?.progress;
    if (progress) state.pending.progress = progress;
  }

  function answer(text: string) {
    beforeStart();
    run.answer = text;
    log("output", text);
  }
  function handBack(data: ChatHandoff, additional?: string[]) {
    state.history.push(data);
    state.stage = "reviewing";
    if (data.reason === "verification") run.verification = "failed";
    rememberWork(additional);
    store.save(run);
    log("handoff", data.progress);
    if (data.reason === "checkpoint" ? ++checkpoints > 3 : ++reviews > 2)
      throw new AgentFailure("unknown", t("已达到本轮复核上限。请检查改动后补充下一步要求。"));
  }

  async function call(plan?: ChatPlan) {
    const role = plan ? "implement" : "plan";
    const selection = selectStage(adapters, run, policy, role, !!confirmCommand);
    const stop = new AbortController();
    const expected = inspection ?? identity;
    let correction: ChatHandoff | undefined;
    try {
      return await router.dispatch(selection, async (assignment) => {
        const { agent, provider, checkQuota } = assignment;
        if (plan) {
          state.executor = agent;
          run.executor = agent;
        } else state.planner = agent;
        const point =
          plan && !carried && !state.history.length && !attachment
            ? resumePoint(adapters, store, run, agent)
            : undefined;
        async function start(rebuild = false) {
          const resume = rebuild ? undefined : point;
          const { prompt, transfer } = await prepareInput(store, run, signal, {
            through: resume?.through,
            rebuild,
          });
          run.transfer = transfer;
          const request: RunRequest = {
            role,
            cwd: run.cwd,
            prompt: [
              prompt,
              attachment,
              handoffContext(run, state, inspection, carried?.progress, plan),
            ]
              .filter(Boolean)
              .join("\n\n"),
            instructions: plan ? executorInstructions(plan) : plannerInstructions(policy),
            ...(!plan && { readOnlyPlanning: true }),
            ...(resume && { sessionId: resume.sessionId }),
            ...router.modelFor(provider, role),
            ...(checkQuota && { checkQuota }),
            ...(plan &&
              adapters[agent]?.spec.capabilities.commandApproval &&
              confirmCommand && { confirmCommand }),
          };
          const stage: ChatStage = {
            signal: stop.signal,
            async check(active, approval) {
              if (!expected) return;
              const compare = !!plan && !approval;
              const now = await inspectChat(
                run,
                active,
                expected,
                compare ? "inspect" : "identity",
              );
              if (compare && changedFiles(expected, now).length)
                throw new AgentFailure(
                  "permission",
                  t("派发前检测到新的文件改动，已停止执行。请先核对现场。"),
                  true,
                  true,
                );
            },
            steer(text) {
              assignment.dispatched = true;
              correction = { reason: "steer", steer: text, progress: t("等待当前 Agent 停止。") };
              state.history.push(correction);
              state.stage = "stopping";
              stop.abort(new Error("User requested replanning"));
              try {
                store.save(run);
              } catch (error) {
                control.local.abort(error);
              }
            },
          };
          const raw = await execution.invoke(agent, request, role, undefined, undefined, stage);
          if (resume) (run.sessions.implement ??= {})[agent] ??= resume.sessionId;
          return { raw, inspected: stage.inspected };
        }
        try {
          return await start();
        } catch (error) {
          if (
            !point ||
            stop.signal.aborted ||
            signal.aborted ||
            !(error instanceof AgentFailure) ||
            !error.stopped ||
            !error.beforeTurn ||
            error.kind !== "session_missing"
          )
            throw error;
          delete run.sessions.implement?.[agent];
          log("handoff", t("执行者会话已失效，改用本地对话记录。"));
          return start(true);
        }
      });
    } catch (error) {
      control.poll();
      // A steer is a request to stop, never proof of a stop or permission
      // to route around a denial. Uncertain attempts keep the workspace held.
      if (
        !correction ||
        execution.unconfirmed ||
        signal.aborted ||
        !(error instanceof AgentFailure) ||
        !error.stopped ||
        error.kind !== "interrupted"
      )
        throw error;
      if (plan && inspection) {
        const before = inspection;
        const report = interruptedReport(error.response);
        if (report?.verification) run.verification = "failed";
        const changes = changedFiles(before, await inspect());
        correction.progress = [
          t("已停止执行，按新消息重新规划。"),
          changes.length
            ? t("检测到改动 · {0}", displayChanges(changes))
            : t("尚未检测到文件改动。"),
          report?.progress ?? t("未收到完整执行记录。请先核对现场，不要重复执行未确认的操作。"),
        ].join("\n");
        rememberWork(report?.commands);
      } else correction.progress = t("已停止规划，处理新消息。");
      delete run.sessions.implement;
      state.stage = "reviewing";
      log("handoff", correction.progress);
      store.save(run);
      reviews = 0;
      checkpoints = 0;
      return;
    }
  }

  for (;;) {
    beforeStart();
    state.stage = carried || state.history.length ? "reviewing" : "planning";
    policy = planningPolicy(run, previous);
    store.save(run);
    if (!inspection) {
      if (!policy.answerOnly) await inspect();
      else if (!policy.quick) identity ??= await inspectChat(run, signal, undefined, "identity");
    }
    const reply = await call();
    if (reply === undefined) continue;
    const decision = parsePlanner(reply.raw, policy);
    if (decision.kind === "answer" || decision.kind === "ask") {
      const expected = inspection ?? identity;
      if (expected) await inspectChat(run, signal, expected, "identity");
      answer(decision.kind === "answer" ? decision.answer : decision.question);
      const outstanding = !policy.answerOnly && (policy.writing || policy.shell);
      const incomplete = !!state.executor || decision.kind === "ask" || outstanding;
      if (policy.answerOnly) {
        if (state.pending && state.executor) {
          state.deferred = {
            pending: state.pending,
            plan: state.plan,
            failed: run.verification === "failed",
          };
        }
        delete state.pending;
      } else if (decision.kind === "ask") {
        rememberWork();
        state.pending!.awaitingInput = true;
      }
      run.status = incomplete ? "unverified" : "succeeded";
      if (incomplete) {
        if (run.verification === "pending") run.verification = "unverified";
        run.message =
          decision.kind === "ask"
            ? t("未能完成任务，等待你补充信息。")
            : state.executor
              ? t("本轮执行已停止，已有改动尚未完成验证。")
              : t("规划者只提供了说明，未执行所请求的操作。");
      }
      return;
    }
    if (
      (run.verification === "failed" || state.pending?.checks.length) &&
      (decision.kind !== "plan" ||
        state.pending?.checks.some((command) => !decision.checks.includes(command)))
    )
      throw new AgentFailure("unknown", t("复核后的方案仍缺少通过验证的证据。"));
    if (!reply.inspected && (decision.kind === "plan" || state.executor || carried?.progress))
      throw new AgentFailure(
        "unknown",
        t("本次规划缺少成功的只读检查记录，未交给执行者。请先检查项目再继续。"),
      );
    const previousCheckout = inspection;
    const before = await inspect();
    if (previousCheckout) {
      const unexpected = changedFiles(previousCheckout, before);
      if (unexpected.length) {
        handBack({
          reason: "mismatch",
          progress: t("规划期间文件有变化，请重新核对 · {0}", displayChanges(unexpected)),
        });
        continue;
      }
    }
    delete state.deferred;
    state.plan = decision;
    rememberWork();
    state.stage = "executing";
    store.save(run);
    log("plan", decision.summary);
    const executionReply = await call(decision);
    beforeStart();
    if (executionReply === undefined) continue;
    const result = parseExecutor(executionReply.raw);
    const after = await inspect(result.kind === "done");
    if (result.kind === "done" && before.head !== after.head) {
      // An explicitly requested commit may have succeeded. The same
      // observation could also be an external commit. Never replay it.
      run.status = "unverified";
      run.verification = "unverified";
      run.message = t(
        "执行期间 HEAD 从 {0} 变为 {1}。请核对提交，不要重复执行。",
        before.preview.head!,
        after.preview.head!,
      );
      delete state.pending;
      delete run.sessions.implement;
      log("verification", run.message);
      answer(result.answer);
      return;
    }
    const changes = changedFiles(before, after);
    const extra =
      decision.kind === "plan" ? changes.filter((path) => !decision.files.includes(path)) : [];
    const drift = extra.length
      ? t("执行范围有变化，新增路径为 {0}", displayChanges(extra))
      : undefined;
    if (result.kind !== "done") {
      handBack({
        reason: result.kind,
        progress: [result.progress, drift].filter(Boolean).join("\n"),
      });
      continue;
    }
    if (result.checks?.length)
      run.tests = result.checks
        .map((item) => item.command + " · " + item.status + " · " + item.detail)
        .join("\n");
    else delete run.tests;
    const review = reviewCompletion(decision, result);
    if (review) {
      if (drift) review.progress += "\n" + drift;
      handBack(
        review,
        result.checks?.filter((item) => item.status !== "passed").map((item) => item.command),
      );
      continue;
    }
    const protectionFailure = await assessProtections(run, signal);
    if (protectionFailure || drift) {
      handBack({
        reason: protectionFailure ? "verification" : "mismatch",
        progress: protectionFailure ?? drift!,
      });
      continue;
    }
    run.verification = result.checks?.length ? "agent" : "unverified";
    const missingEdit = policy.writing && original && !changedFiles(original, after).length;
    const missing = policy.commands.filter(
      (command) => !result.checks?.some((item) => item.command === command),
    );
    const missingCheck = policy.shell && !result.checks?.length;
    if (missingEdit || missingCheck || missing.length) {
      if (missing.length) run.verification = "unverified";
      run.status = "unverified";
      run.message = [
        missingEdit && t("未检测到文件改动，无法确认执行者已完成修改。"),
        missing.length
          ? t("执行者未提供指定命令的验证记录 · {0}", missing.join(", "))
          : missingCheck && t("执行者没有提供请求的命令结果，无法确认是否执行。"),
      ]
        .filter(Boolean)
        .join("\n");
      log("verification", run.message);
    } else {
      run.status = "succeeded";
      delete state.pending;
    }
    answer(result.answer);
    return;
  }
}
