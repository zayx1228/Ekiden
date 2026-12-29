import { attachLive } from "./cruise-live.js";
import { assertSubmission } from "./adapters/submission.js";
import { appendProtections } from "./protections.js";
import { t } from "./i18n.js";
import { providerOf } from "./accounts.js";
import {
  AgentFailure,
  allowsFallback,
  resolveModel,
  type Adapters,
  type AgentEvent,
  type AgentId,
  type RunRequest,
} from "./adapters/types.js";
import { excerpt } from "./context.js";
import { probeCleanupReason, withCommandApprovals, type controlRun } from "./execution.js";
import { visibleOutput } from "./agent-footer.js";
import { inlinePrediction, replyMarker, safePrediction, splitPrediction } from "./predictions.js";
import type { Preferences } from "./preferences.js";
import { ProcessStopped } from "./process.js";
import { clean } from "./run-logs.js";
import type { Attempt, Run } from "./run.js";
import { skillSignature, type SkillRef } from "./skills.js";
import type { Store } from "./store.js";

export interface WorkerSession {
  id: string;
  sessionId?: string;
  progress?: string;
  skills?: SkillRef[];
  connect?: (attemptId: string, request: RunRequest) => () => void;
}

export interface ChatStage {
  /** Written by the adapter event handler, consumed only after a clean return. */
  inspected?: true;
  signal: AbortSignal;
  steer: (text: string) => void;
  check: (signal: AbortSignal, approval: boolean) => Promise<void>;
}

export function chatExecution(
  run: Run,
  store: Store,
  adapters: Adapters,
  control: ReturnType<typeof controlRun>,
  predictionMode?: () => Preferences["predictions"],
  desktopInput = false,
) {
  const { log, beforeStart } = control;
  const active = new Set<Attempt>();
  function mode() {
    try {
      return predictionMode?.() ?? "off";
    } catch {
      // Unavailable preferences cannot authorize a separate model request.
      return "off";
    }
  }
  let unconfirmed: "agent" | "worker" | undefined;

  function block(attempt: Attempt) {
    if ((attempt.phase === "agent" || run.orchestration) && !run.autopilot) unconfirmed ??= "agent";
    else {
      unconfirmed = "worker";
      control.local.abort(new Error("Cannot confirm delegated work stopped"));
    }
  }

  function settle(attempt: Attempt) {
    try {
      control.settleAttempt(attempt);
    } catch (error) {
      block(attempt);
      throw error;
    }
  }

  async function invoke(
    agent: AgentId,
    request: RunRequest,
    phase: Run["phase"],
    reason?: string,
    job?: WorkerSession,
    stage?: ChatStage,
  ) {
    const signal = stage ? AbortSignal.any([control.signal, stage.signal]) : control.signal;
    const adapter = adapters[agent];
    // Routing only offers registered agents. A worker may still name one that
    // was never launchable here.
    if (!adapter) throw new AgentFailure("configuration", agent + t(" 未安装"), true, true);
    beforeStart();
    const { spec } = adapter;
    if (request.readOnlyPlanning && !spec.capabilities.readOnlyPlanning)
      throw new AgentFailure("configuration", "Isolated planning unavailable", true, true);
    if (request.checkQuota && !adapter.inlineQuota) {
      const status = await adapter
        .probe(run.cwd, AbortSignal.any([signal, AbortSignal.timeout(20_000)]), {
          readOnlyPlanning: !!request.readOnlyPlanning,
        })
        .catch((error: unknown) => {
          // A probe can leave a local CLI running even though no model turn
          // started. Persist the hold before cancellation or routing can win.
          if (
            (error instanceof AgentFailure || error instanceof ProcessStopped) &&
            !error.stopped
          ) {
            const attempt = control.beginProbe(agent, phase);
            attempt.state = "uncertain";
            block(attempt);
            settle(attempt);
            throw new AgentFailure("unknown", probeCleanupReason, false, true);
          }
          signal.throwIfAborted();
          if (error instanceof AgentFailure)
            throw new AgentFailure(error.kind, error.message, error.stopped, true);
          throw new AgentFailure("unavailable", agent + t(" 状态检查失败"), true, true);
        });
      beforeStart();
      if (!status.authenticated) throw new AgentFailure("auth", agent + t(" 未登录"), true, true);
      request.checkQuota(status.quota);
      request.model = resolveModel(spec, request.model, status);
    }
    // Input preparation and quota probes yield to the UI. Never dispatch a
    // stale mount or resume a native session after the user changed it.
    const primary = (phase === "agent" || !!stage) && !job;
    const skillOwner = spec.settingsFrom ?? providerOf(run.options.config, agent);
    function checkedSkills(expected?: SkillRef[]) {
      const current = store.skills.forRun(run, skillOwner, expected);
      if (expected && skillSignature(current) !== skillSignature(expected))
        throw new AgentFailure("configuration", t("技能已变化，请重新选择后再发送。"), true, true);
      return current;
    }
    const skills = checkedSkills(primary ? (run.skills ?? []) : job?.skills);
    if (job) job.skills = skills;
    request.prompt = appendProtections(run, request.prompt);
    if (skills.length) request.prompt = store.skills.attach(request.prompt, skills);
    const attempt = store.begin(run, agent, reason, undefined, request.model, phase);
    active.add(attempt);
    // An adapter can keep callbacks after a failed start or session rebuild.
    // Only its own live attempt can publish, ask for approval or start work.
    const live = () => active.has(attempt) && !signal.aborted;
    const { tools, checkQuota } = request;
    if (tools)
      request.tools = tools.map(({ spec, invoke }) => ({
        spec,
        invoke: (args) =>
          live() ? invoke(args) : Promise.resolve({ success: false, text: "This turn has ended." }),
      }));
    if (checkQuota)
      request.checkQuota = (quota) => {
        if (!live()) throw new AgentFailure("interrupted", "This turn has ended.");
        checkQuota(quota);
        if (adapter.inlineQuota) checkedSkills(skills);
      };
    const predictions = primary && !stage && !run.options.light ? mode() : "off";
    const predict = predictions !== "off";
    let sampled: string | undefined;
    if (predict && predictions === "sample" && spec.capabilities.sample) {
      request.sample = {
        allowed: () =>
          live() &&
          !signal.aborted &&
          control.expiresAt() - Date.now() > 5000 &&
          mode() === "sample",
        receive(text, usage) {
          if (!live()) return;
          if (usage) {
            const before = attempt.usage;
            attempt.usage = {
              ...before,
              total: (before?.total ?? 0) + usage.total,
              input: (before?.input ?? 0) + (usage.input ?? 0),
              output: (before?.output ?? 0) + (usage.output ?? 0),
              cachedInput: (before?.cachedInput ?? 0) + (usage.cachedInput ?? 0),
            };
          }
          sampled = safePrediction(text);
        },
      };
    } else if (predict)
      request.instructions = [request.instructions, inlinePrediction].filter(Boolean).join("\n");
    const visible = predict && !request.sample ? visibleOutput(replyMarker) : undefined;
    let output = false;
    const event = (item: AgentEvent) => {
      if (!active.has(attempt) || (signal.aborted && item.type !== "usage")) return;
      if (item.type === "output" || item.type === "progress") {
        // Only a validated decision can produce user-visible chat output.
        if (stage && item.type === "output") return;
        if (stage && request.readOnlyPlanning && item.type === "progress" && item.inspection)
          stage.inspected = true;
        if (item.type === "output") output = true;
        const name = primary ? item.type : "delegate-" + item.type;
        const text = visible && item.type === "output" ? visible.push(item.text) : item.text;
        if (job && item.type === "progress") job.progress = excerpt(text, 250);
        if (text) log(name, job ? agent + " · " + job.id + " · " + text : text);
        return;
      }
      if (item.type === "session") {
        if (request.readOnlyPlanning) return;
        attempt.sessionId = item.id;
        if (job) job.sessionId = item.id;
        if (stage) (run.sessions.implement ??= {})[agent] = item.id;
        else if (primary) (run.sessions.agent ??= {})[agent] = item.id;
      } else if (item.type === "model") attempt.model = item.id;
      else attempt.usage = item.usage;
      store.checkpoint(run, attempt);
    };
    let disconnect: (() => void) | undefined;
    try {
      if (stage) {
        const live = store.openLive(
          run,
          attempt.id,
          agent,
          phase === "implement" ? "implement" : "inspect",
          control.signal,
        );
        disconnect = live.close;
        const current = live.interruptOnInput(stage.steer);
        const stillActive = () => {
          control.poll();
          return !signal.aborted && current();
        };
        request.beforeSubmit = async () => {
          if (stillActive()) {
            await assertSubmission(() => stage.check(signal, false), signal);
            if (stillActive()) return;
          }
          throw new AgentFailure("interrupted", t("已取消"), true, true);
        };
        // A separate quota probe may have yielded the checkout. Inline
        // adapters invoke this same guard after their native handshakes.
        if (!adapter.inlineQuota) await request.beforeSubmit();
        const confirm = request.confirmCommand;
        if (confirm) {
          request.confirmCommand = async (...args) => {
            if (!stillActive()) return false;
            const approved = await confirm(...args).catch(() => false);
            if (!stillActive() || !approved) return false;
            try {
              await assertSubmission(() => stage.check(signal, true), signal);
              return stillActive();
            } catch (error) {
              if (error instanceof AgentFailure && !error.stopped) block(attempt);
              return false;
            }
          };
        }
      } else if (
        desktopInput &&
        spec.capabilities.steer &&
        !run.autopilot &&
        !run.options.light &&
        phase !== "review"
      ) {
        const role = primary ? "lead" : phase === "implement" ? "implement" : "inspect";
        disconnect = attachLive(store.openLive(run, attempt.id, agent, role, signal), request);
      } else disconnect = job?.connect?.(attempt.id, request);
      const raw = await withCommandApprovals(agent, request, signal, () =>
        adapter.run(request, event, signal),
      );
      if (stage) disconnect?.();
      const tail = visible?.finish();
      if (tail) log("output", tail);
      const { answer: result, prediction } = visible
        ? splitPrediction(raw)
        : { answer: raw, prediction: undefined };
      control.poll();
      if (signal.aborted)
        throw new AgentFailure(
          "interrupted",
          String(signal.reason),
          true,
          false,
          stage ? raw : undefined,
        );
      if (job && !result.trim()) throw new AgentFailure("unknown", "Worker returned no report.");
      if (!output && result && primary && !stage) log("output", result);
      if (!primary && result) attempt.observation = excerpt(result, 800);
      const draft = sampled ?? prediction;
      if (predict && draft && draft !== run.request.trim() && mode() === predictions)
        run.prediction = draft;
      attempt.state = "succeeded";
      return result;
    } catch (error) {
      control.poll();
      if (stage) disconnect?.();
      if (
        primary &&
        !stage &&
        error instanceof AgentFailure &&
        error.response &&
        !error.beforeTurn
      ) {
        run.answer = clean(visible ? splitPrediction(error.response).answer : error.response).slice(
          0,
          64_000,
        );
        if (!output) log("output", run.answer);
      }
      if (
        error instanceof AgentFailure &&
        error.stopped &&
        error.beforeTurn &&
        (allowsFallback(error) ||
          error.kind === "configuration" ||
          (stage && error.kind === "permission"))
      )
        attempt.beforeTurn = true;
      attempt.state =
        error instanceof AgentFailure && error.stopped
          ? signal.aborted
            ? "interrupted"
            : "failed"
          : "uncertain";
      attempt.reason = clean(error instanceof Error ? error.message : String(error));
      if (attempt.state === "uncertain") block(attempt);
      throw error;
    } finally {
      active.delete(attempt);
      try {
        disconnect?.();
      } finally {
        settle(attempt);
      }
    }
  }

  return {
    invoke,
    get unconfirmed() {
      return unconfirmed;
    },
  };
}
