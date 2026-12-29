import {
  isQuotaFailure,
  isServiceFailure,
  type FailureKind,
  type QuotaFailureKind,
} from "../run-status.js";
import type { Role } from "../agents/roles.js";
import { t } from "../i18n.js";
import { z } from "zod";

import { catalogChoice, modelCatalog } from "../agents/models.js";
import { agentIdPattern, type AgentId } from "../agents/registry.js";

/** Structural validity only. Membership in the agent registry is validated
 * where a configuration or user input first names an agent. */
export const agentId = z.string().regex(agentIdPattern);
export type { AgentId };
export const primaryChoice = z.union([agentId, z.literal("auto")]);
export type PrimaryChoice = z.infer<typeof primaryChoice>;
export type { Role };
export interface SelectableModel {
  id: string;
  name: string;
  efforts: string[];
  defaultEffort?: string | undefined;
  isDefault?: boolean | undefined;
}

export interface Quota {
  status: "ok" | "exhausted" | "unknown";
  windows: { name: string; usedPercent: number; resetsAt?: string | undefined }[];
  /** Display-only guidance. Never include CLI output or account details here. */
  issue?: { message: string; login?: true };
}

export interface AgentStatus {
  version: string;
  authenticated: boolean;
  models: string[];
  catalog?: SelectableModel[];
  catalogError?: string;
  quota: Quota;
}

export const unknownQuota: Quota = { status: "unknown", windows: [] };

export function quotaUnavailable(message: string, login = false): Quota {
  return { ...unknownQuota, issue: { message, ...(login && { login: true }) } };
}

export function quotaReadFailed(error: unknown, signal: AbortSignal): Quota {
  signal.throwIfAborted();
  if (
    error instanceof AgentFailure &&
    (isQuotaFailure(error.kind) || error.kind === "auth" || error.kind === "permission")
  )
    throw error;
  if (error instanceof Error && error.name === "TimeoutError")
    return quotaUnavailable(t("查询额度超时，请稍后刷新。"));
  if (transportError(error) || (error instanceof AgentFailure && error.kind === "transport"))
    return quotaUnavailable(t("暂时连不上额度服务，请检查网络后刷新。"));
  if (error instanceof z.ZodError || error instanceof SyntaxError || error instanceof RangeError)
    return quotaUnavailable(t("无法识别返回的额度数据，请检查工具版本。"));
  return quotaUnavailable(t("额度服务没有返回有效读数，请稍后刷新。"));
}
export const usageSchema = z.object({
  total: z.number().nonnegative(),
  input: z.number().nonnegative().optional(),
  output: z.number().nonnegative().optional(),
  cachedInput: z.number().nonnegative().optional(),
  reasoning: z.number().nonnegative().optional(),
  reportedCost: z.number().nonnegative().optional(),
});
export type Usage = z.infer<typeof usageSchema>;

export type AgentEvent =
  | { type: "session"; id: string }
  | { type: "model"; id: string }
  | { type: "output"; text: string }
  | {
      type: "progress";
      text: string;
      /** Only successful isolated project checks carry this flag. */
      inspection?: true;
    }
  | { type: "usage"; usage: Usage };

/** A one-command approval must display the entire command and working directory. */
export const approvalText = z
  .string()
  .min(1)
  .max(8192)
  .regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u);

export interface CommandApproval {
  command: string;
  cwd: string;
  reason?: string;
}

export type ConfirmCommand = (
  request: CommandApproval,
  signal: AbortSignal,
  agent?: AgentId,
) => Promise<boolean>;

export const commandApprovalTimeout = 120_000;

/** A command decision expires with its turn, permission request or two-minute limit. */
export function commandApprovalSignal(...signals: AbortSignal[]) {
  return AbortSignal.any([...signals, AbortSignal.timeout(commandApprovalTimeout)]);
}

export { CHANNEL_MESSAGE_LIMIT as channelMessageLimit } from "../cruise-task.js";

/** One live native turn. Only explicit messages cross this boundary. */
export interface AgentChannel {
  /** Temporarily hold new input without losing outstanding receipts. */
  pause?(): () => void;
  connect(send: (text: string) => Promise<void>): () => void;
  /** Only an assigned worker can report to a coordinator. Desktop input is one-way. */
  post?(text: string): Promise<boolean>;
}

export interface RunRequest {
  cwd: string;
  role: Role;
  prompt: string;
  /** Fresh, tool-restricted plan or review. Never resume a writer, expose a
   * reusable session, take live input, delegate, sample or grant approvals. */
  readOnlyPlanning?: boolean;
  model?: string | undefined;
  effort?: string | undefined;
  sessionId?: string | undefined;
  instructions?: string | undefined;
  /** Optional single, separately metered sample, tied to a completed primary turn. */
  sample?: {
    allowed(): boolean;
    receive(text: string | null, usage?: Usage): void;
  };
  /** Run before creating/resuming a session or submitting any user input. */
  checkQuota?: (quota: Quota) => void;
  /** Host-only, idempotent check immediately before sending user data.
   * Some protocols send instructions and the prompt in separate requests. */
  beforeSubmit?: () => Promise<void>;
  confirmCommand?: ConfirmCommand;
  /** Same object as the approval. A tool success does not establish the process exit code. */
  onCommandSuccess?: (approval: CommandApproval) => void;
  channel?: AgentChannel;
  tools?: {
    spec: DynamicTool;
    invoke: (arguments_: unknown) => Promise<{ text: string; success: boolean }>;
  }[];
}

export interface DynamicTool {
  type: "function";
  name: string;
  description: string;
  inputSchema: object;
}

export type { FailureKind };

export class AgentFailure extends Error {
  constructor(
    readonly kind: FailureKind,
    message: string,
    readonly stopped = true,
    readonly beforeTurn = false,
    readonly response?: string,
  ) {
    super(message);
  }
}

/** Check the adapter implementation and the whole request before starting a
 * process. A plan role by itself is not proof of tool isolation. */
export function assertPlanningRequest(request: RunRequest, supported = false) {
  if (!request.readOnlyPlanning) return;
  if (
    !supported ||
    (request.role !== "plan" && request.role !== "review") ||
    request.sessionId !== undefined ||
    request.tools ||
    request.channel ||
    request.confirmCommand ||
    request.onCommandSuccess ||
    request.sample
  ) {
    throw new AgentFailure(
      "configuration",
      "Read-only planning requires an isolated adapter and a fresh plan or review without additional tools.",
      true,
      true,
    );
  }
}

export function unconfirmedPlanning(label: string) {
  return new AgentFailure(
    "configuration",
    t("{0} 未确认只读隔离。请更新 CLI 或选择支持只读规划的其他代理。", label),
    true,
    true,
  );
}

/** Only confirmed stops can retire a billing pool or authorize a quota relay. */
export function isStoppedQuotaFailure(
  error: unknown,
): error is AgentFailure & { kind: QuotaFailureKind; stopped: true } {
  return error instanceof AgentFailure && error.stopped && isQuotaFailure(error.kind);
}

/** An unavailable catalog still blocks dispatch, even when the subscription
 * lookup returned a usable reading for the dashboard. */
export class CatalogFailure extends AgentFailure {
  constructor(
    kind: FailureKind,
    message: string,
    readonly quota: Quota,
  ) {
    super(kind, message, true, true);
  }
}

/** The agent or its account cannot serve the turn. Chat and workflows hand over
 * to the next configured agent once the stop is confirmed. Permission and
 * configuration failures stay with the user. */
export const allowsFallback = (error: AgentFailure) => isServiceFailure(error.kind);

/** Only positive network evidence can authorize a retry. A missing binary,
 * malformed response or generic "unavailable" must not restart a cruise. */
export function transportError(detail: unknown): boolean {
  if (detail instanceof Error) {
    const cause = detail.cause as { code?: unknown } | undefined;
    return (
      detail.name === "TimeoutError" ||
      transportError([detail.message, (detail as NodeJS.ErrnoException).code, cause?.code])
    );
  }
  const text = typeof detail === "string" ? detail : JSON.stringify(detail ?? "");
  return /provider\.transport|websocket_connection_limit_reached|workspace routing discovery failed|\b(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|EPIPE|UND_ERR_(?:CONNECT_TIMEOUT|SOCKET|HEADERS_TIMEOUT))\b|fetch failed|socket hang up|network error|connection (?:timed out|reset|refused)|stream disconnected|server.?overload|service.?unavailable|gateway timeout|\b50[0234]\b/i.test(
    text,
  );
}

const providerTransport = z.object({
  type: z.literal("provider.transport"),
  message: z.string().optional(),
  response: z.object({ status: z.number().nullish(), statusCode: z.number().nullish() }).nullish(),
});

export function failureKind(detail: unknown): FailureKind {
  // Match structured provider error names and well-known terminal messages.
  // Response headers can contain X-RateLimit even for ordinary network
  // failures. Read only the status and message of a provider transport error.
  const transport = providerTransport.safeParse(detail).data;
  const text = transport
    ? [
        transport.type,
        transport.message,
        transport.response?.status ?? transport.response?.statusCode,
      ].join(" ")
    : typeof detail === "string"
      ? detail
      : JSON.stringify(detail ?? "");
  if (/unauthenticated|authentication.?error|not logged in|\b401\b/i.test(text)) return "auth";
  if (/permission|forbidden|sandbox|\b403\b/i.test(text)) return "permission";
  if (
    !/\b(?:disk|storage|filesystem)[ _-]quota\b/i.test(text) &&
    /usage.?limit|insufficient.?quota|quota.?exceeded|quota(?:[ _-]is)?[ _-]exhausted\b|(?:额度|配额)(?:已|已经)?(?:耗尽|用完)|entitlement|allowance/i.test(
      text,
    )
  )
    return "quota";
  if (/rate.?limit|too many requests|\b429\b/i.test(text)) return "rate_limit";
  if (transportError(text)) return "transport";
  return "unknown";
}

export type AgentKind = "native" | "acp";
export type ModelSource = "catalog" | "required-catalog" | "configured";

export interface AgentCapabilities {
  /** Can enforce readOnlyPlanning at the tool boundary before submitting input. */
  readOnlyPlanning?: boolean;
  /** Can sample the latest turn in isolation without submitting a new message. */
  sample?: boolean;
  /** Can ask the user to approve a single command. */
  commandApproval?: boolean;
  /** Can host the delegate tool. */
  delegate: boolean;
  /** Can receive new input during a live turn without starting a second one. */
  steer?: boolean;
  /** Runs shell commands itself, so terminal tasks may be routed to it. */
  shell: boolean;
  /** Shell is available only in turns with an interactive command approver. */
  shellRequiresApproval?: boolean;
  /** Reports output while the turn runs. */
  streaming: boolean;
  /** Changing the configured model invalidates a saved native session. */
  resumeSameModel?: boolean;
}

export interface AgentBilling {
  /** Agents sharing a pool spend one subscription. */
  pool: string;
  poolLabel?: string;
  checkOnGreeting?: boolean;
  /** A quota that cannot be read is a hard stop for this agent. */
  requiresKnownQuota?: boolean;
}

/** What an adapter serves. Core branches on these fields, never on the id. */
export interface AgentSpec {
  label: string;
  kind: AgentKind;
  capabilities: AgentCapabilities;
  billing: AgentBilling;
  /** Account-specific adapters inherit the parent agent's model and effort. */
  settingsFrom?: AgentId;
  models: ModelSource;
  modelId?: z.ZodType<string>;
  effort?: z.ZodType<string>;
  /** Executable candidates (native CLIs) or the launch command. */
  command?: readonly string[];
  /** Known CLI entry points inside macOS bundles, relative to Applications. */
  macCliPaths?: readonly string[];
  /** Additional per-user CLI locations for Finder launches. */
  macBinDirs?: readonly string[];
}

/** Only agents that require a catalog entry need a local choice. Others
 * receive the configured value or use their own session default. */
export function resolveModel(spec: AgentSpec, configured: string | undefined, status: AgentStatus) {
  if (spec.models !== "required-catalog") return configured;
  const selected = catalogChoice(modelCatalog(status), configured);
  if (!selected)
    throw new AgentFailure(
      "unavailable",
      spec.label + (configured ? t(" 未列出模型 ") + configured : t(" 没有可用模型")),
      true,
      true,
    );
  return selected.id;
}

/** The registered agents: adapters keyed by their id. The key is the identity. */
export type Adapters = Readonly<Record<string, AgentAdapter>>;

/** Trusted adapters launch their own interactive sign-in. Never sent to a renderer. */
export interface AgentLoginCommand {
  file: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  /** Optional capture group for a short, user-facing device code. */
  deviceCode?: RegExp;
}

/** A preflight may start a local server even though it never submits a turn. */
export type ProbeOptions = Pick<RunRequest, "readOnlyPlanning">;

export interface AgentAdapter {
  /** What this adapter serves. */
  readonly spec: AgentSpec;
  /** Reuses the run connection for the quota check instead of a second cold probe. */
  readonly inlineQuota?: true;
  loginCommand?(cwd: string): AgentLoginCommand;
  probe(cwd: string, signal?: AbortSignal, options?: ProbeOptions): Promise<AgentStatus>;
  run(request: RunRequest, emit: (event: AgentEvent) => void, signal: AbortSignal): Promise<string>;
}
