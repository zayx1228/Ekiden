import { quotaFromWindows } from "../agents/quota.js";
import { t } from "../i18n.js";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { z } from "zod";

import { executable, ProcessStopped, runCommand } from "../process.js";
import { BRAND } from "../brand.js";
import { AGENTS } from "../agents/registry.js";
import { clean } from "../run-logs.js";
import { assertSubmission } from "./submission.js";
import {
  AgentFailure,
  assertPlanningRequest,
  failureKind,
  quotaReadFailed,
  quotaUnavailable,
  type AgentAdapter,
  type AgentEvent,
  type AgentStatus,
  type Quota,
  type RunRequest,
  type Usage,
} from "./types.js";

const providerId = "opencode-go-chat";
const goUsageUrl = "https://opencode.ai/inference/go/v1/usage";
const goWindow = z.object({
  status: z.enum(["ok", "rate-limited"]),
  percent: z.number().min(0).max(100),
  resetsAt: z.iso.datetime({ offset: true }),
});
const goUsageSchema = z.object({
  usage: z.object({
    rolling: goWindow.optional(),
    weekly: goWindow.optional(),
    monthly: goWindow.optional(),
  }),
});

const providerRuleSchema = z.looseObject({
  providerId: z.string(),
  templateId: z.string().optional(),
  config: z
    .looseObject({
      access: z.looseObject({ apiKey: z.string().optional() }).optional(),
      api: z.unknown().optional(),
      modelOrder: z.array(z.string()).optional(),
    })
    .optional(),
});

const modelRules = z.array(z.looseObject({ providerId: z.string() })).default([]);
const modelConfigRulesSchema = z.object({
  providerModelRules: modelRules,
  manualProviderModelRules: modelRules,
});

const personalConfigSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  config: z.object({
    defaultModelSelection: z
      .object({
        providerId: z.string(),
        modelId: z.string(),
        options: z.record(z.string(), z.unknown()).optional(),
      })
      .optional(),
    providerConfigRules: z.object({
      providerRules: z.array(providerRuleSchema).default([]),
    }),
    modelConfigRules: modelConfigRulesSchema.prefault({}),
  }),
});

const resultSchema = z.object({
  sessionId: z.string().min(1),
  response: z.string(),
  usage: z
    .object({
      totalTokens: z.number().nonnegative().optional(),
      inputTokens: z.number().nonnegative().optional(),
      outputTokens: z.number().nonnegative().optional(),
      cacheReadTokens: z.number().nonnegative().optional(),
      reasoningTokens: z.number().nonnegative().optional(),
    })
    .optional(),
});

interface ProviderState {
  schemaVersion: number;
  rule: z.infer<typeof providerRuleSchema>;
  modelRules: z.infer<typeof modelConfigRulesSchema>;
  models: string[];
  apiKey?: string | undefined;
  selection?: z.infer<typeof personalConfigSchema>["config"]["defaultModelSelection"];
}

function defaultModel(provider: ProviderState) {
  const current = provider.selection;
  return current?.providerId === providerId && provider.models.includes(current.modelId)
    ? current.modelId
    : provider.models[0];
}

interface Cli {
  file: string;
  entry?: string;
}

export class ZCodeAdapter implements AgentAdapter {
  readonly inlineQuota = true;
  readonly spec = AGENTS.zcode;
  constructor(private readonly binary = "zcode") {}

  async probe(cwd: string, signal = AbortSignal.timeout(20_000)): Promise<AgentStatus> {
    const cli = resolveZCode(this.binary, cwd);
    const version = await this.version(cli, cwd, signal);
    const provider = readProvider();
    const subscription = provider?.apiKey ? await readGoUsage(provider.apiKey, signal) : undefined;
    return {
      version: "zcode " + version,
      authenticated: subscription?.authenticated ?? false,
      models: provider?.models.map((model) => providerId + "/" + model) ?? [],
      ...(provider && {
        catalog: provider.models.map((name) => ({
          id: providerId + "/" + name,
          name,
          efforts: [],
          isDefault: name === defaultModel(provider),
        })),
      }),
      quota:
        subscription?.quota ?? quotaUnavailable(t("请在 ZCode 中配置官方 Go 服务和 API Key。")),
    };
  }

  async run(
    request: RunRequest,
    emit: (event: AgentEvent) => void,
    signal: AbortSignal,
  ): Promise<string> {
    assertPlanningRequest(request);
    let cli: Cli;
    try {
      cli = resolveZCode(this.binary, request.cwd);
    } catch (error) {
      throw new AgentFailure(
        "unavailable",
        error instanceof Error ? error.message : "ZCode CLI unavailable",
        true,
        true,
      );
    }
    const provider = readProvider();
    if (!provider) {
      throw new AgentFailure(
        "auth",
        "ZCode OpenCode Go provider configuration was not found",
        true,
        true,
      );
    }
    if (!provider.apiKey) {
      throw new AgentFailure("auth", "ZCode OpenCode Go provider is not authenticated", true, true);
    }
    if (request.checkQuota) {
      const status = await readGoUsage(provider.apiKey, signal);
      signal.throwIfAborted();
      if (!status.authenticated)
        throw new AgentFailure("auth", "ZCode OpenCode Go authentication failed", true, true);
      request.checkQuota(status.quota);
    }
    const requested = request.model ?? defaultModel(provider);
    if (!requested)
      throw new AgentFailure("unavailable", "ZCode has no configured Go model", true, true);
    const model = requested.startsWith(providerId + "/")
      ? requested.slice(providerId.length + 1)
      : requested;
    if (!provider.models.includes(model)) {
      throw new AgentFailure(
        "unavailable",
        "ZCode OpenCode Go model is not configured: " + model,
        true,
        true,
      );
    }
    const builtin = builtinPath(cli.entry);
    if (!builtin) {
      throw new AgentFailure(
        "unavailable",
        "ZCode bundled provider configuration was not found",
        true,
        true,
      );
    }
    const prompt = request.instructions
      ? request.instructions + "\n\nUser message:\n" + request.prompt
      : request.prompt;
    // A full project handoff can exceed Windows' command line limit. For Node
    // entrypoints restore the literal argument inside the same child, before
    // ZCode starts. No prompt text goes into the launcher or a temporary file.
    const pipePrompt = cli.entry && Buffer.byteLength(prompt) > 14 * 1024;
    const args = [
      "--prompt",
      pipePrompt ? "" : prompt,
      "--json",
      "--cwd",
      request.cwd,
      "--mode",
      request.role === "implement" ? "edit" : "plan",
      "--no-color",
      ...(request.sessionId ? ["--resume", request.sessionId] : []),
      "--disallowed-tools",
      "Bash,Agent",
    ];
    const command = commandFor(cli, args);
    if (pipePrompt) {
      command.splice(
        1,
        0,
        "-e",
        'process.argv[3] = require("node:fs").readFileSync(0, "utf8"); require("node:module").runMain()',
        "--",
      );
    }
    if (request.beforeSubmit) await assertSubmission(request.beforeSubmit, signal);
    const temporary = writeProviderCopy(provider, model);
    let result: Awaited<ReturnType<typeof runCommand>>;
    try {
      emit({ type: "model", id: providerId + "/" + model });
      emit({ type: "progress", text: "ZCode batch turn started" });
      result = await runCommand(
        command,
        request.cwd,
        signal,
        undefined,
        2 * 1024 * 1024,
        childEnv(builtin, temporary),
        pipePrompt ? prompt : undefined,
      );
    } catch (error) {
      if (error instanceof ProcessStopped) {
        throw new AgentFailure("interrupted", "ZCode: " + error.message, error.stopped);
      }
      throw error;
    } finally {
      try {
        unlinkSync(temporary);
      } catch {
        /* Temporary provider copy is best-effort cleanup. */
      }
    }
    if (result.code !== 0) throw zcodeFailure(result, !!request.sessionId);
    const output = parseResult(result.stdout.toString("utf8"));
    if (request.sessionId && output.sessionId !== request.sessionId) {
      throw new AgentFailure("session", "ZCode session ID changed", false);
    }
    emit({ type: "session", id: output.sessionId });
    if (output.usage) emit({ type: "usage", usage: output.usage });
    if (output.response.trim() === "") {
      const usage = output.usage
        ? " (usage: " +
          String(output.usage.total) +
          " total tokens" +
          (output.usage.input !== undefined ? ", " + String(output.usage.input) + " input" : "") +
          (output.usage.output !== undefined
            ? ", " + String(output.usage.output) + " output"
            : "") +
          ")"
        : "";
      throw new AgentFailure(
        "unavailable",
        "ZCode batch turn produced no final message; " +
          "the turn may have been truncated at a tool call." +
          usage,
        true,
        false,
      );
    }
    emit({ type: "output", text: output.response });
    return output.response;
  }

  private async version(cli: Cli, cwd: string, signal: AbortSignal): Promise<string> {
    const result = await runCommand(
      commandFor(cli, ["--version"]),
      cwd,
      AbortSignal.any([signal, AbortSignal.timeout(12000)]),
      undefined,
      64 * 1024,
    );
    const version = result.stdout.toString("utf8").trim();
    if (result.code !== 0 || !/^\d+\.\d+\.\d+$/.test(version)) {
      throw new AgentFailure("unavailable", "ZCode CLI 0.x is required");
    }
    return version;
  }
}

function commandFor(cli: Cli, args: string[]): string[] {
  return [cli.file, ...(cli.entry ? [cli.entry] : []), ...args];
}

function resolveZCode(binary: string, cwd: string): Cli {
  const script = /\.(cjs|js|mjs)$/i;
  // A pinned JS entry is read by Node and need not itself be executable.
  const found =
    script.test(binary) && isAbsolute(binary) && existsSync(binary)
      ? binary
      : executable(binary, cwd, true);
  if (script.test(found)) {
    // In the desktop main process execPath points at Ekiden, not Node.
    const file = process.versions.electron ? executable("node", cwd) : process.execPath;
    return { file, entry: found };
  }
  if (!/\.(cmd|bat)$/i.test(found)) return { file: found };
  const text = readFileSync(found, "utf8");
  const match = /"([^"]*node\.exe)"\s+"([^"]*zcode\.cjs)"/i.exec(text);
  if (match) {
    const file = expandWrapperPath(match[1] ?? "", dirname(found));
    const entry = expandWrapperPath(match[2] ?? "", dirname(found));
    if (existsSync(file) && existsSync(entry)) return { file, entry };
  }
  const runtime = join(homedir(), ".zcode", "runtime");
  try {
    for (const version of readdirSync(runtime)) {
      const entry = join(runtime, version, "zcode.cjs");
      if (!existsSync(entry)) continue;
      const nodeRoot = join(runtime, "node");
      for (const nodeVersion of readdirSync(nodeRoot)) {
        const file = join(nodeRoot, nodeVersion, "node.exe");
        if (existsSync(file)) return { file, entry };
      }
    }
  } catch {
    /* Fall through to the actionable error. */
  }
  throw new AgentFailure("unavailable", "Could not resolve the ZCode CLI entry (zcode.cjs)");
}

function expandWrapperPath(value: string, base: string): string {
  const expanded = value.replace(/%([^%]+)%/g, (_match, name: string) => process.env[name] ?? "");
  return isAbsolute(expanded) ? expanded : resolve(base, expanded);
}

function providerConfigPath(): string {
  const configured = process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE?.trim();
  if (configured && existsSync(configured)) return configured;
  const v2 = join(homedir(), ".zcode", "v2", "provider_config.json");
  return existsSync(v2) ? v2 : join(homedir(), ".zcode", "cli", "provider_config.json");
}

function readProvider(): ProviderState | undefined {
  const path = providerConfigPath();
  if (!existsSync(path)) return undefined;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
    const parsed = personalConfigSchema.parse(raw);
    const rule = parsed.config.providerConfigRules.providerRules.find(
      (candidate) => candidate.providerId === providerId && candidate.templateId === providerId,
    );
    // A custom endpoint can use a credential that must stay with that endpoint.
    if (!rule || rule.config?.api != null) return undefined;
    return {
      schemaVersion: parsed.schemaVersion,
      rule,
      modelRules: parsed.config.modelConfigRules,
      models: rule.config?.modelOrder ?? [],
      apiKey: rule.config?.access?.apiKey,
      selection: parsed.config.defaultModelSelection,
    };
  } catch {
    return undefined;
  }
}

async function readGoUsage(
  apiKey: string,
  signal: AbortSignal,
): Promise<Pick<AgentStatus, "authenticated" | "quota">> {
  let quota: Quota;
  try {
    const response = await fetch(goUsageUrl, {
      headers: { authorization: "Bearer " + apiKey, "user-agent": BRAND.id + "/0.1" },
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    });
    if (response.ok) {
      const { usage } = goUsageSchema.parse(await response.json());
      const windows = (["rolling", "weekly", "monthly"] as const).flatMap((name) => {
        const window = usage[name];
        if (!window) return [];
        return [
          {
            name,
            usedPercent: window.status === "rate-limited" ? 100 : window.percent,
            resetsAt: window.resetsAt,
          },
        ];
      });
      quota = quotaFromWindows(windows, 3);
    } else {
      await response.body?.cancel();
      if (response.status === 401 || response.status === 403) {
        return {
          authenticated: false,
          quota: quotaUnavailable(t("无法使用当前密钥查询额度，请在 ZCode 中核对密钥和订阅。")),
        };
      }
      quota = quotaUnavailable(
        response.status === 429
          ? t("查询过于频繁，请稍后刷新。")
          : t("额度服务暂不可用，请稍后刷新。"),
      );
    }
  } catch (error) {
    quota = quotaReadFailed(error, signal);
  }
  return { authenticated: true, quota };
}

function builtinPath(entry: string | undefined): string | undefined {
  if (entry) {
    const adjacent = join(dirname(entry), "provider", "zcode-builtin.json");
    if (existsSync(adjacent)) return adjacent;
  }
  const configured = process.env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE?.trim();
  return configured && existsSync(configured) ? configured : undefined;
}

function childEnv(builtin: string, personal: string): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("ZCODE_")) delete env[key];
  }
  env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = builtin;
  env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = personal;
  return env;
}

function writeProviderCopy(provider: ProviderState, model: string): string {
  const selection = provider.selection;
  const options =
    selection?.providerId === providerId && selection.modelId === model
      ? selection.options
      : undefined;
  const copy = {
    schemaVersion: provider.schemaVersion,
    config: {
      providerOrder: [providerId],
      defaultModelSelection: { providerId, modelId: model, options },
      providerConfigRules: { providerRules: [provider.rule] },
      modelConfigRules: {
        providerModelRules: provider.modelRules.providerModelRules.filter(
          (rule) => rule.providerId === providerId,
        ),
        manualProviderModelRules: provider.modelRules.manualProviderModelRules.filter(
          (rule) => rule.providerId === providerId,
        ),
      },
    },
  };
  const path = join(tmpdir(), BRAND.id + "-zcode-" + randomUUID() + ".json");
  writeFileSync(path, JSON.stringify(copy), { mode: 0o600, flag: "wx" });
  return path;
}

function parseResult(text: string): { sessionId: string; response: string; usage?: Usage } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new AgentFailure(
      "unknown",
      "ZCode returned invalid JSON: " + clean(text.slice(-800)),
      true,
    );
  }
  const parsed = resultSchema.safeParse(raw);
  if (!parsed.success) {
    throw new AgentFailure("unknown", "ZCode returned an unexpected result shape", true);
  }
  const usage = parsed.data.usage;
  return {
    sessionId: parsed.data.sessionId,
    response: parsed.data.response,
    ...(usage
      ? {
          usage: {
            total:
              usage.totalTokens ??
              (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0) + (usage.reasoningTokens ?? 0),
            ...(usage.inputTokens !== undefined ? { input: usage.inputTokens } : {}),
            ...(usage.outputTokens !== undefined ? { output: usage.outputTokens } : {}),
            ...(usage.cacheReadTokens !== undefined ? { cachedInput: usage.cacheReadTokens } : {}),
            ...(usage.reasoningTokens !== undefined ? { reasoning: usage.reasoningTokens } : {}),
          },
        }
      : {}),
  };
}

function zcodeFailure(
  result: {
    code: number | null;
    stdout: Buffer;
    stderr: string;
  },
  resuming: boolean,
): AgentFailure {
  const text = clean((result.stderr || result.stdout.toString("utf8")).slice(-2000));
  if (/insufficient balance|余额不足|insufficient.?quota|quota.?exceeded/i.test(text)) {
    return new AgentFailure("quota", "ZCode: " + text, true);
  }
  const kind = failureKind(text);
  if (
    resuming &&
    kind === "unknown" &&
    /\bsession(?: [\w-]+)? (?:is archived|not found|does not exist)\b/i.test(text)
  )
    return new AgentFailure(
      "session_missing",
      "ZCode saved session is missing or archived",
      true,
      true,
    );
  return new AgentFailure(
    kind === "unknown" ? "unavailable" : kind,
    "ZCode exited " + String(result.code) + ": " + text,
    true,
  );
}
