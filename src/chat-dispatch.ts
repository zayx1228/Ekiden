import { poolOf, specOf } from "./agents/registry.js";
import { accountQueue, providerOf } from "./accounts.js";
import {
  AgentFailure,
  allowsFallback,
  type Adapters,
  type AgentId,
  type Quota,
  type Role,
  type RunRequest,
} from "./adapters/types.js";
import { modelEffort } from "./config.js";
import type { controlRun } from "./execution.js";
import { t } from "./i18n.js";
import { quotaGate, type planRoute } from "./routing.js";
import type { Run } from "./run.js";
import { clean } from "./run-logs.js";
import type { Store } from "./store.js";

type Selection = Pick<
  ReturnType<typeof planRoute>,
  "candidates" | "decision" | "quick" | "dispatchFor"
>;
interface Assignment {
  agent: AgentId;
  provider: AgentId;
  workers: AgentId[];
  coordinating: boolean;
  checkQuota: RunRequest["checkQuota"];
  /** Workers may have accepted an order before their coordinator failed. */
  dispatched: boolean;
}

/** One quota ledger per user turn. A role change cannot reset an exhausted
 * pool, widen the set of candidates or retry work that already started. */
export function chatDispatch(
  run: Run,
  store: Store,
  adapters: Adapters,
  control: ReturnType<typeof controlRun>,
  previous?: Run,
) {
  const { signal, log, beforeStart } = control;
  const config = run.options.config;
  const quotas = quotaGate(adapters, config);
  const team = run.options.team?.members;
  function modelFor(id: string, role: Role) {
    const choice = team?.[role];
    if (choice?.agent === id) return { model: choice.model || undefined, effort: choice.effort };
    return { model: config.models[id], effort: modelEffort(id, specOf(adapters, id), config) };
  }

  async function dispatch<T>(
    { candidates, decision, quick, dispatchFor }: Selection,
    call: (assignment: Assignment) => Promise<T>,
  ): Promise<T> {
    const assignmentFor = (id: AgentId) => dispatchFor(id, quotas.unavailable);
    let reserve: { agent: AgentId; left: number } | undefined;
    let fallback: { fallbackFrom: AgentId; reason: string } | undefined;
    while (candidates.length) {
      beforeStart();
      const agent = candidates.shift()!;
      const assignment = assignmentFor(agent);
      if (!assignment) continue;
      const { workers, coordinating } = assignment;
      const provider = providerOf(config, agent);
      const pool = accountQueue(config, provider);
      run.activeAgent = agent;
      const adapter = adapters[agent]!;
      const requested = run.orchestration && run.options.agent;
      const replaced = requested && providerOf(config, requested) !== provider;
      const routing = { ...decision, ...fallback };
      if (replaced) {
        routing.automatic = true;
        routing.fallbackFrom ??= requested;
        if (!fallback) routing.reason = t("指定的 Agent 无法承担此步骤，使用已配置的候补。");
        run.fallbackUsed = true;
      }
      run.routing = routing;
      if (workers.length)
        routing.delegation = { mode: coordinating ? "coordinator" : "background", workers };
      const skills = store.skills.forRun(
        run,
        adapter.spec.settingsFrom ?? provider,
        previous?.skills,
      );
      if (skills.length) run.skills = skills;
      else delete run.skills;
      const checkQuota = (quota: Quota) => {
        beforeStart();
        const left = quotas.inspect(agent, quota);
        if (left === undefined) routing.unknownQuota = true;
        else routing.remainingPercent = left;
        if (
          routing.automatic &&
          pool.length === 1 &&
          left !== undefined &&
          left <= 10 &&
          !reserve &&
          candidates.some(
            (id) => poolOf(adapters, id) !== poolOf(adapters, agent) && assignmentFor(id),
          )
        ) {
          reserve = { agent, left };
          const samePool = candidates.filter(
            (id) => poolOf(adapters, id) === poolOf(adapters, agent),
          );
          const another = candidates.filter(
            (id) => poolOf(adapters, id) !== poolOf(adapters, agent),
          );
          candidates.splice(0, candidates.length, ...another, agent, ...samePool);
          throw new AgentFailure(
            "unavailable",
            agent + t(" 额度仅剩 ") + left + t("%，优先检查其他订阅"),
            true,
            true,
          );
        }
        if (
          reserve &&
          candidates.includes(reserve.agent) &&
          assignmentFor(reserve.agent) &&
          left !== undefined &&
          left < reserve.left
        )
          throw new AgentFailure("unavailable", agent + t(" 的剩余额度更低"), true, true);
      };
      const selected: Assignment = {
        agent,
        provider,
        workers,
        coordinating,
        dispatched: false,
        checkQuota:
          run.orchestration ||
          fallback ||
          pool.length > 1 ||
          (decision.automatic && (!quick || adapter.spec.billing.checkOnGreeting))
            ? checkQuota
            : undefined,
      };
      try {
        log("route", agent + " · " + routing.reason);
        return await call(selected);
      } catch (error) {
        if (error instanceof AgentFailure && error.beforeTurn) delete run.transfer;
        quotas.recordFailure(agent, error);
        // A network/authentication problem is not proof of a spent subscription.
        if (!quotas.unavailable(agent) && pool.length > 1)
          while (candidates.length && pool.includes(candidates[0]!)) candidates.shift();
        if (
          !(error instanceof AgentFailure) ||
          selected.dispatched ||
          signal.aborted ||
          !error.stopped ||
          !error.beforeTurn ||
          !allowsFallback(error) ||
          !candidates.some(assignmentFor)
        )
          throw error;
        fallback = {
          fallbackFrom: agent,
          reason: agent + " · " + clean(error.message).slice(0, 180),
        };
        run.fallbackUsed = true;
        log("fallback", agent + " · " + error.message);
      }
    }
    throw new AgentFailure("unavailable", t("没有可用的 Agent"));
  }
  return { dispatch, quotas, modelFor };
}
export type ChatDispatch = ReturnType<typeof chatDispatch>;
