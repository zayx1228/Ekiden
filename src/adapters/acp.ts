import { isQuotaFailure } from "../run-status.js";
import { t } from "../i18n.js";
import { readFileSync } from "node:fs";
import { Readable, Writable } from "node:stream";
import { join } from "node:path";

import {
  PROTOCOL_VERSION,
  RequestError,
  client,
  ndJsonStream,
  type ClientContext,
  type InitializeRequest,
  type PermissionOption,
  type PromptResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type SessionUpdate,
} from "@agentclientprotocol/sdk";

import { Child, executable } from "../process.js";
import { BRAND } from "../brand.js";
import { clean } from "../run-logs.js";
import { assertSubmission } from "./submission.js";
import {
  AgentFailure,
  assertPlanningRequest,
  approvalText,
  commandApprovalSignal,
  failureKind,
  quotaUnavailable,
  type AgentAdapter,
  type AgentEvent,
  type AgentStatus,
  type RunRequest,
  type SelectableModel,
  type AgentSpec,
} from "./types.js";

const windows = process.platform === "win32";

function packageVersion(): string {
  try {
    const manifest = JSON.parse(
      readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
    ) as { version?: string };
    return manifest.version ?? "unknown";
  } catch {
    return "unknown";
  }
}

export type AcpPermission = "deny" | "allow";

export interface AcpOptions {
  /** Launch command; [0] resolves through PATH like any CLI in this project. */
  command: readonly string[];
  env?: Record<string, string> | undefined;
  /** Auto-answering permission requests is opt-in. */
  permission?: AcpPermission | undefined;
  /** What the agent serves, its display name included. */
  spec: AgentSpec;
}

/** No fs/terminal/elicitation capability is advertised: the agent runs its own
 * tools against the real workspace, exactly like the native adapters. */
const initParams: InitializeRequest = {
  protocolVersion: PROTOCOL_VERSION,
  clientCapabilities: {},
  clientInfo: { name: BRAND.id, title: BRAND.label, version: packageVersion() },
};
const sendOptions = (signal: AbortSignal) => ({
  cancellationSignal: signal,
  stopWaitingOnCancel: true,
});

/** Maps an agent-side failure onto the orchestrator's failure taxonomy. */
function acpFailure(error: unknown, label: string): AgentFailure {
  if (error instanceof AgentFailure) return error;
  const message =
    error instanceof RequestError
      ? error.message
      : error instanceof Error
        ? clean(error.message)
        : String(error);
  const kind = failureKind(message);
  return new AgentFailure(kind === "unknown" ? "unavailable" : kind, label + ": " + message, true);
}

type SelectOption = { value: string; name: string };

function selectValues(option: Extract<SessionConfigOption, { type: "select" }>): SelectOption[] {
  return option.options.flatMap((entry) => ("options" in entry ? entry.options : [entry]));
}

function findSelect(
  options: SessionConfigOption[],
  category: string,
): Extract<SessionConfigOption, { type: "select" }> | undefined {
  const found = options.find((option) => option.category === category && option.type === "select");
  return found && found.type === "select" ? found : undefined;
}

/** The model catalog comes from the agent's own declared session options; a
 * thought-level option applies session-wide, so every model carries it. */
function catalogFrom(options: SessionConfigOption[]): SelectableModel[] | undefined {
  const model = findSelect(options, "model");
  if (!model) return undefined;
  const thought = findSelect(options, "thought_level");
  const efforts = thought ? selectValues(thought).map(({ value }) => value) : [];
  return selectValues(model).map(({ value, name }) => ({
    id: value,
    name,
    efforts,
    ...(model.currentValue === value && {
      isDefault: true,
      ...(thought && { defaultEffort: thought.currentValue }),
    }),
  }));
}

/** Queues session updates in arrival order and wakes the prompt loop. */
class SessionUpdates {
  private items: SessionUpdate[] = [];
  private bound: string | undefined;
  private notify: (() => void) | undefined;

  push(sessionId: string, update: SessionUpdate): void {
    if (this.bound === undefined || sessionId !== this.bound) return;
    this.items.push(update);
    this.notify?.();
  }

  isActive(sessionId: string) {
    return this.bound === sessionId;
  }

  bind(sessionId: string): void {
    this.bound = sessionId;
  }

  drain(apply: (update: SessionUpdate) => void): void {
    for (let update = this.items.shift(); update; update = this.items.shift()) apply(update);
  }

  wait(): Promise<void> {
    return new Promise((resolve) => {
      this.notify = resolve;
    });
  }
}

/** Default deny keeps every approval with the user unless a policy opted in.
 * The desktop's one-shot approval bridge still decides for execute tools.
 * Planning and review turns are read-only: they never auto-allow or consult
 * the bridge, because the agent's own tools act on the real workspace. */
function answerPermission(
  options: AcpOptions,
  request: RunRequest | undefined,
  params: RequestPermissionRequest,
  signal: AbortSignal,
): Promise<RequestPermissionResponse> {
  const pick = (kind: PermissionOption["kind"]) =>
    params.options.find((option) => option.kind === kind);
  const decide = (accept: boolean): RequestPermissionResponse => {
    const chosen = accept
      ? (pick("allow_once") ?? pick("allow_always"))
      : (pick("reject_once") ?? pick("reject_always"));
    return chosen
      ? { outcome: { outcome: "selected", optionId: chosen.optionId } }
      : { outcome: { outcome: "cancelled" } };
  };
  if (!request || signal.aborted || options.permission === "deny" || request.role !== "implement")
    return Promise.resolve(decide(false));
  if (params.toolCall?.kind === "execute" && options.spec.capabilities.shell === false)
    return Promise.resolve(decide(false));
  const raw = params.toolCall?.rawInput;
  const input = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  if (
    params.toolCall?.kind === "execute" &&
    (request.confirmCommand || options.spec.capabilities.shellRequiresApproval)
  ) {
    const command = approvalText.safeParse(input.command).data;
    const cwd = approvalText.safeParse(input.cwd ?? request.cwd).data;
    if (!request.confirmCommand || !pick("allow_once") || !command?.trim() || !cwd)
      return Promise.resolve(decide(false));
    const approval = {
      command,
      cwd,
      ...(params.toolCall.title && { reason: params.toolCall.title }),
    };
    return request
      .confirmCommand(approval, signal)
      .then((accepted) => decide(accepted && !signal.aborted));
  }
  if (options.permission === "allow") {
    return Promise.resolve(decide(true));
  }
  return Promise.resolve(decide(false));
}

export class AcpAdapter implements AgentAdapter {
  readonly spec: AgentSpec;
  constructor(
    private readonly options: AcpOptions,
    private readonly environment?: NodeJS.ProcessEnv,
  ) {
    this.spec = options.spec;
  }

  async probe(cwd: string, signal = AbortSignal.timeout(20_000)): Promise<AgentStatus> {
    return this.withAgent(cwd, undefined, signal, async (ctx) => {
      const init = await ctx.request("initialize", initParams, sendOptions(signal));
      const info = init.agentInfo;
      const name = info?.title ?? info?.name ?? this.spec.label;
      let authenticated = true;
      try {
        const status = await ctx.request("auth/status", {}, sendOptions(signal));
        authenticated = status.state === "authenticated" || status.state === "not_required";
      } catch (error) {
        // Agents without auth/status let the turn surface sign-in problems.
        if (!(error instanceof RequestError && error.code === -32601)) throw error;
      }
      if (!authenticated) throw new AgentFailure("auth", name + t(" 需要先登录"), true, true);
      // A fresh session holds no model state, so reading the catalog costs no
      // inference. Unauthenticated agents fail here with an auth error.
      const session = await ctx.request(
        "session/new",
        { cwd, mcpServers: [] },
        sendOptions(signal),
      );
      const catalog = catalogFrom(session.configOptions ?? []);
      await ctx
        .request("session/close", { sessionId: session.sessionId }, { cancellationSignal: signal })
        .catch(() => {
          /* Closing a probe session is best-effort. */
        });
      return {
        version: name + " " + (info?.version ?? "ACP"),
        authenticated,
        models: catalog?.map(({ id }) => id) ?? [],
        ...(catalog && { catalog }),
        quota: quotaUnavailable(t("此 ACP 接入方式不提供额度，请在原工具中查看。")),
      };
    });
  }

  async run(
    request: RunRequest,
    emit: (event: AgentEvent) => void,
    signal: AbortSignal,
  ): Promise<string> {
    // ACP servers own their tools and need not ask us before using them.
    assertPlanningRequest(request);
    const label = this.spec.label;
    return this.withAgent(request.cwd, request, signal, async (ctx, updates) => {
      let sessionId: string | undefined;
      let submitted = false;
      try {
        const init = await ctx.request("initialize", initParams, sendOptions(signal));
        const name = init.agentInfo?.title ?? init.agentInfo?.name ?? label;
        let configOptions: SessionConfigOption[];
        if (request.sessionId) {
          try {
            // Keep session/load for existing agents, including older ones that
            // omit capabilities. Some agents restore state without replaying history.
            const caps = init.agentCapabilities;
            const loaded = await ctx.request(
              !caps?.loadSession && caps?.sessionCapabilities?.resume
                ? "session/resume"
                : "session/load",
              { sessionId: request.sessionId, cwd: request.cwd, mcpServers: [] },
              sendOptions(signal),
            );
            sessionId = request.sessionId;
            configOptions = loaded.configOptions ?? [];
            // Some servers resume the transcript but omit the option catalog
            // they advertise on session/new. Rebuild through the regular
            // before-turn path so the selected model is verified, never dropped.
            if (
              (request.model && !findSelect(configOptions, "model")) ||
              (!request.model && request.effort && !findSelect(configOptions, "thought_level"))
            )
              throw new AgentFailure(
                "session_missing",
                name + t(" 恢复会话后未提供所需的模型选项"),
                true,
                true,
              );
          } catch (error) {
            if (
              error instanceof RequestError &&
              (error.code === -32601 ||
                (failureKind(error.message) === "unknown" &&
                  /\bsession\b.*\b(?:not found|archived|expired|does not exist)\b/i.test(
                    error.message,
                  )))
            )
              throw new AgentFailure("session_missing", name + t(" 会话已失效"), true, true);
            throw error;
          }
        } else {
          const created = await ctx.request(
            "session/new",
            { cwd: request.cwd, mcpServers: [] },
            sendOptions(signal),
          );
          sessionId = created.sessionId;
          configOptions = created.configOptions ?? [];
        }
        if (request.model) {
          const model = findSelect(configOptions, "model");
          if (!model || !selectValues(model).some(({ value }) => value === request.model))
            throw new AgentFailure(
              "configuration",
              name + t(" 未提供模型选项 ") + request.model,
              true,
              true,
            );
          const changed = await ctx.request(
            "session/set_config_option",
            { sessionId, configId: model.id, value: request.model },
            sendOptions(signal),
          );
          configOptions = changed.configOptions;
        }
        if (request.effort) {
          const thought = findSelect(configOptions, "thought_level");
          if (!thought || !selectValues(thought).some(({ value }) => value === request.effort))
            throw new AgentFailure(
              "configuration",
              name + t(" 不支持推理档位 ") + request.effort,
              true,
              true,
            );
          await ctx.request(
            "session/set_config_option",
            { sessionId, configId: thought.id, value: request.effort },
            sendOptions(signal),
          );
        }
        if (request.beforeSubmit) await assertSubmission(request.beforeSubmit, signal);
        emit({ type: "session", id: sessionId });
        if (request.model) emit({ type: "model", id: request.model });
        const message = request.instructions
          ? request.instructions + "\n\nUser message:\n" + request.prompt
          : request.prompt;
        submitted = true;
        const turn = await this.promptTurn(ctx, updates, sessionId, message, emit, signal);
        if (turn.response.stopReason === "refusal")
          throw new AgentFailure("permission", name + t(" 拒绝了该请求"), true, false, turn.text);
        if (turn.response.stopReason === "cancelled")
          throw new AgentFailure("interrupted", name + t(" 会话被取消"), true);
        if (turn.response.stopReason !== "end_turn")
          throw new AgentFailure(
            "unknown",
            name + t(" 提前停止：") + turn.response.stopReason,
            true,
            false,
            turn.text,
          );
        return turn.text;
      } catch (error) {
        if (!submitted && error instanceof AgentFailure && error.beforeTurn) throw error;
        if (signal.aborted) {
          if (submitted && sessionId) {
            try {
              await ctx.notify("session/cancel", { sessionId });
            } catch {
              /* The process tree is torn down next regardless. */
            }
          }
          throw new AgentFailure("interrupted", label + t(" 会话已取消"), true, !submitted);
        }
        const failure = acpFailure(error, label);
        if (!submitted && isQuotaFailure(failure.kind))
          throw new AgentFailure(failure.kind, failure.message, failure.stopped, true);
        throw failure;
      }
    });
  }

  /** Streams one prompt turn: updates arrive as notifications, the response on
   * the request. The wake is armed before each drain so no update is missed. */
  private async promptTurn(
    ctx: ClientContext,
    updates: SessionUpdates,
    sessionId: string,
    message: string,
    emit: (event: AgentEvent) => void,
    signal: AbortSignal,
  ): Promise<{ response: PromptResponse; text: string }> {
    updates.bind(sessionId);
    let text = "";
    const apply = (update: SessionUpdate) => {
      if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
        text += update.content.text;
        emit({ type: "output", text: update.content.text });
      } else if (update.sessionUpdate === "usage_update") {
        emit({
          type: "usage",
          usage: { total: update.used, ...(update.cost && { reportedCost: update.cost.amount }) },
        });
      } else if (
        (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") &&
        update.title
      ) {
        emit({ type: "progress", text: update.title });
      }
    };
    const prompt = ctx.request(
      "session/prompt",
      { sessionId, prompt: [{ type: "text", text: message }] },
      sendOptions(signal),
    );
    for (;;) {
      const woken = updates.wait();
      updates.drain(apply);
      const reason = await Promise.race([
        prompt.then((response) => ({ stop: true as const, response })),
        woken.then(() => ({ stop: false as const })),
      ]);
      if (reason.stop) {
        updates.drain(apply);
        return { response: reason.response, text };
      }
    }
  }

  /** One agent process per operation; the process tree is always torn down. */
  private async withAgent<T>(
    cwd: string,
    request: RunRequest | undefined,
    signal: AbortSignal,
    operation: (ctx: ClientContext, updates: SessionUpdates) => Promise<T>,
  ): Promise<T> {
    const options = this.options;
    const label = this.spec.label;
    const [name, ...args] = options.command;
    if (!name) throw new AgentFailure("configuration", label + t(" 启动命令为空"), true, true);
    let file: string;
    try {
      file = executable(name, cwd, true);
    } catch {
      throw new AgentFailure("unavailable", label + t(" 命令不可用：") + name, true, true);
    }
    const batch = windows && /\.(cmd|bat)$/i.test(file);
    // cmd expands shell metacharacters even when invoked indirectly. Batch
    // shims are supported only with ordinary package-manager arguments.
    if (batch && !args.every((argument) => /^[a-z\d_./:@=+-]+$/i.test(argument)))
      throw new AgentFailure(
        "configuration",
        label + t(" 的启动参数不适合 Windows 批处理"),
        true,
        true,
      );
    const env = this.environment ?? { ...process.env, ...options.env };
    const child = batch
      ? new Child(
          join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe"),
          ["/d", "/c", "call", file, ...args],
          cwd,
          env,
        )
      : new Child(file, args, cwd, env);
    const app = client({ name: BRAND.id });
    const updates = new SessionUpdates();
    const done = new AbortController();
    // Registered before the connection sees any traffic.
    app.onNotification("session/update", (context) =>
      updates.push(context.params.sessionId, context.params.update),
    );
    app.onRequest("session/request_permission", (context) =>
      answerPermission(
        options,
        updates.isActive(context.params.sessionId) ? request : undefined,
        context.params,
        commandApprovalSignal(signal, context.signal, done.signal),
      ),
    );
    const stream = ndJsonStream(
      Writable.toWeb(child.process.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(child.process.stdout) as ReadableStream<Uint8Array>,
    );
    try {
      return await app.connectWith(stream, (ctx) => operation(ctx, updates));
    } finally {
      done.abort();
      // Await the teardown so no agent process outlives the operation.
      if (!(await child.stop())) {
        // eslint-disable-next-line no-unsafe-finally
        throw new AgentFailure("unknown", label + " process stop unconfirmed", false);
      }
    }
  }
}
