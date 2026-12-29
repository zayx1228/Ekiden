import { isAbsolute } from "node:path";

import { z } from "zod";

import {
  approvalText,
  commandApprovalSignal,
  type AgentEvent,
  type ConfirmCommand,
  type RunRequest,
} from "./types.js";

const turnSchema = z.object({
  id: z.string().min(1),
  status: z.enum(["inProgress", "completed", "failed", "interrupted"]),
  error: z.unknown().optional(),
});
const turnEvent = z.object({ threadId: z.string(), turn: turnSchema });
const errorNotification = z.object({
  threadId: z.string(),
  turnId: z.string(),
  willRetry: z.literal(false),
  error: z.unknown(),
});
const deltaSchema = z.object({ threadId: z.string(), turnId: z.string(), delta: z.string() });
const toolCall = z.object({
  threadId: z.string(),
  turnId: z.string(),
  callId: z.string(),
  tool: z.string(),
  namespace: z.string().nullish(),
  arguments: z.unknown(),
});
// A single local command only. Never grant a session, network policy, stdin
// injection or an opaque permission profile via this confirmation.
const commandApproval = z.object({
  threadId: z.string(),
  turnId: z.string(),
  itemId: z.string().min(1),
  kind: z.literal("command").optional(),
  environmentId: z.literal("local").nullish(),
  command: approvalText,
  cwd: approvalText.refine(isAbsolute),
  reason: z.string().max(2000).nullish(),
  networkApprovalContext: z.null().optional(),
  additionalPermissions: z.null().optional(),
  availableDecisions: z.array(z.unknown()).nullish(),
});
const resolvedRequest = z.object({
  threadId: z.string(),
  requestId: z.union([z.string(), z.number()]),
});
const tokenSchema = z.object({
  totalTokens: z.number(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  cachedInputTokens: z.number(),
  reasoningOutputTokens: z.number(),
});
const modelRerouted = z.object({
  threadId: z.string(),
  turnId: z.string(),
  toModel: z.string().min(1),
});
const usageNotification = z.object({
  threadId: z.string(),
  turnId: z.string(),
  tokenUsage: z.object({ total: tokenSchema, last: tokenSchema }),
});
const item = z.object({
  threadId: z.string(),
  turnId: z.string(),
  item: z.object({ id: z.string(), type: z.string(), text: z.string().optional() }),
});

const receiptSchema = z.object({ turn: turnSchema });
type Notification = { method?: string | undefined; params?: unknown };

/** Own notifications, tools and command decisions for one turn, including the
 * interval between thread/resume and the turn/start receipt. */
export class CodexTurn {
  private threadId = "";
  id = "";
  confirmed = false;
  private lastError: unknown;
  private closed = false;
  private steering?: AbortController;
  private readonly receipt = Promise.withResolvers<void>();
  private readonly completion = Promise.withResolvers<z.infer<typeof turnSchema>>();
  readonly ended = this.completion.promise;
  private buffered: Notification[] | undefined = [];
  private readonly messages = new Map<string, string>();
  private baseline?: z.infer<typeof tokenSchema>;
  private readonly approvals = new Map<string | number, AbortController>();
  private readonly resolvedRequests = new Set<string | number>();
  private readonly toolResults = new Map<string, Promise<{ text: string; success: boolean }>>();

  constructor(
    private readonly request: RunRequest,
    private readonly emit: (event: AgentEvent) => void,
    private readonly signal: AbortSignal,
  ) {}

  get answer() {
    return Array.from(this.messages.values()).at(-1);
  }

  private get inactive() {
    return this.closed || this.signal.aborted;
  }

  private matches(event: { threadId: string; turnId: string }) {
    return !!this.id && event.threadId === this.threadId && event.turnId === this.id;
  }

  accept(
    threadId: string,
    response: unknown,
    steer: (turnId: string, text: string, signal: AbortSignal) => Promise<void>,
  ) {
    const { turn } = receiptSchema.parse(response);
    this.threadId = threadId;
    this.id = turn.id;
    this.receipt.resolve();
    const buffered = this.buffered ?? [];
    this.buffered = undefined;
    for (const event of buffered) this.receive(event);
    if (turn.status !== "inProgress") this.complete(turn);

    // A completion can arrive in the same batch as the receipt. Never drain a
    // queued message into a finished turn, even on a reused thread.
    if (turn.status !== "inProgress" || this.inactive || !this.request.channel) return;
    this.steering = new AbortController();
    const live = AbortSignal.any([this.signal, this.steering.signal]);
    const disconnect = this.request.channel.connect((text) => steer(turn.id, text, live));
    if (live.aborted) disconnect();
    else live.addEventListener("abort", disconnect, { once: true });
  }

  private complete(turn: z.infer<typeof turnSchema>) {
    this.confirmed = true;
    this.completion.resolve({ ...turn, error: turn.error ?? this.lastError });
    this.close();
  }

  close() {
    this.closed = true;
    this.steering?.abort();
    this.buffered = undefined;
    this.receipt.resolve();
    for (const pending of this.approvals.values()) pending.abort();
  }

  async command(
    params: unknown,
    id: string | number,
    confirm: ConfirmCommand,
  ): Promise<boolean | "decline" | undefined> {
    const ask = commandApproval.safeParse(params).data;
    if (this.inactive) return undefined;
    if (!ask) return false;
    // An approval request can share the read batch with the turn/start
    // receipt. Wait for the receipt so a stale turn cannot be approved.
    if (!this.id) await this.receipt.promise;
    // The request may already have been resolved while it waited, or the
    // turn may have ended. Do not answer either case.
    if (this.resolvedRequests.delete(id) || this.inactive) return undefined;
    if (ask.threadId !== this.threadId) return false;
    // A previous turn on this thread is not this run's decision. Decline
    // the command without reporting the current run as permission-denied.
    if (ask.turnId !== this.id) return "decline";
    if (
      this.approvals.size ||
      (ask.availableDecisions && !ask.availableDecisions.includes("accept"))
    )
      return false;
    const done = new AbortController();
    this.approvals.set(id, done);
    const deadline = commandApprovalSignal(this.signal, done.signal);
    try {
      const accepted = await confirm(
        {
          command: ask.command,
          cwd: ask.cwd,
          ...(ask.reason && { reason: ask.reason }),
        },
        deadline,
      );
      if (done.signal.aborted || this.inactive) return undefined;
      return accepted && !deadline.aborted;
    } finally {
      this.approvals.delete(id);
    }
  }

  async tool(value: unknown, id: string | number) {
    const parsed = toolCall.safeParse(value);
    const call = parsed.data;
    const tool = call && this.request.tools?.find((item) => item.spec.name === call.tool);
    if (!call || !tool || call.namespace || this.inactive) {
      return { text: "This tool call is not available for the active turn.", success: false };
    }
    // Tool requests can share a read batch with the turn/start receipt, before
    // its continuation runs. Wait for the confirmed id, then filter stale calls.
    if (!this.id) await this.receipt.promise;
    if (this.resolvedRequests.delete(id) || this.inactive || !this.matches(call)) {
      return { text: "This tool call is not available for the active turn.", success: false };
    }
    const existing = this.toolResults.get(call.callId);
    if (existing) return existing;
    const result = tool.invoke(call.arguments);
    this.toolResults.set(call.callId, result);
    // The native host can cancel the call while a local read is pending.
    if (
      this.request.readOnlyPlanning &&
      (await result).success &&
      !this.inactive &&
      this.lastError === undefined &&
      !this.resolvedRequests.delete(id)
    )
      this.emit({ type: "progress", text: "Codex tool " + tool.spec.name, inspection: true });
    return result;
  }

  receive(message: Notification) {
    // Keep listening for turn/completed while interrupting an aborted request.
    if (this.closed) return;
    if (this.buffered) {
      this.buffered.push(message);
      return;
    }
    const { method, params } = message;
    if (
      this.signal.aborted &&
      method !== "turn/completed" &&
      method !== "thread/tokenUsage/updated"
    )
      return;
    if (method === "error") {
      const event = errorNotification.safeParse(params).data;
      if (event && this.matches(event)) this.lastError = event.error;
    }
    if (method === "serverRequest/resolved") {
      const resolved = resolvedRequest.safeParse(params).data;
      if (resolved?.threadId === this.threadId) {
        const active = this.approvals.get(resolved.requestId);
        if (active) active.abort();
        else this.resolvedRequests.add(resolved.requestId);
      }
    }
    if (method === "model/rerouted") {
      const event = modelRerouted.safeParse(params);
      if (event.success && this.matches(event.data))
        this.emit({ type: "model", id: event.data.toModel });
    }
    if (method === "turn/completed") {
      const event = turnEvent.safeParse(params).data;
      if (
        event?.threadId === this.threadId &&
        event.turn.id === this.id &&
        event.turn.status !== "inProgress"
      )
        this.complete(event.turn);
    } else if (method === "item/agentMessage/delta") {
      const event = deltaSchema.safeParse(params);
      if (event.success && this.matches(event.data))
        this.emit({ type: "output", text: event.data.delta });
    } else if (method === "item/completed") {
      const event = item.safeParse(params);
      if (event.success && this.matches(event.data) && event.data.item.type === "agentMessage") {
        this.messages.set(event.data.item.id, event.data.item.text ?? "");
      }
    } else if (method === "item/started") {
      const event = item.safeParse(params);
      if (
        event.success &&
        this.matches(event.data) &&
        ["commandExecution", "fileChange", "mcpToolCall"].includes(event.data.item.type)
      ) {
        this.emit({ type: "progress", text: "Codex tool " + event.data.item.type });
      }
    } else if (method === "thread/tokenUsage/updated") {
      const event = usageNotification.safeParse(params);
      if (!event.success || !this.matches(event.data)) return;
      const { total, last } = event.data.tokenUsage;
      const since = (field: keyof typeof total) =>
        Math.max(0, total[field] - (this.baseline?.[field] ?? 0));
      if (!this.baseline && this.request.sessionId) {
        this.baseline = {
          totalTokens: total.totalTokens - last.totalTokens,
          inputTokens: total.inputTokens - last.inputTokens,
          outputTokens: total.outputTokens - last.outputTokens,
          cachedInputTokens: total.cachedInputTokens - last.cachedInputTokens,
          reasoningOutputTokens: total.reasoningOutputTokens - last.reasoningOutputTokens,
        };
      }
      this.emit({
        type: "usage",
        usage: {
          total: since("totalTokens"),
          input: since("inputTokens"),
          output: since("outputTokens"),
          cachedInput: since("cachedInputTokens"),
          reasoning: since("reasoningOutputTokens"),
        },
      });
    }
  }
}
