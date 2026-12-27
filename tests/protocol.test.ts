import { expect, it } from "vitest";

import {
  codexCatalogPage,
  codexConfiguredCatalog,
  codexFailure,
  parseCodexConfig,
  readRpcLine,
  resolveModel,
} from "../src/adapters/codex.js";
import { goCatalog, openCodeFailure, readEvents } from "../src/adapters/opencode.js";
import { failureKind } from "../src/adapters/types.js";
import { configSchema } from "../src/config.js";

it("uses model-specific Codex efforts and filters the OpenCode catalog to enabled Go models", () => {
  expect(
    codexCatalogPage({
      data: [
        {
          model: "sol",
          displayName: "Sol",
          isDefault: true,
          defaultReasoningEffort: "low",
          supportedReasoningEfforts: [
            { reasoningEffort: "low" },
            { reasoningEffort: "max" },
            { reasoningEffort: "ultra" },
          ],
        },
        {
          model: "luna",
          displayName: "Luna",
          supportedReasoningEfforts: [{ reasoningEffort: "medium" }, { reasoningEffort: "max" }],
        },
        { model: "internal", hidden: true },
      ],
    }).models,
  ).toEqual([
    {
      id: "sol",
      name: "Sol",
      efforts: ["low", "max", "ultra"],
      defaultEffort: "low",
      isDefault: true,
    },
    {
      id: "luna",
      name: "Luna",
      efforts: ["medium", "max"],
      defaultEffort: undefined,
      isDefault: undefined,
    },
  ]);
  expect(
    goCatalog({
      data: [
        {
          providerID: "opencode-go",
          id: "glm",
          name: "GLM",
          variants: [{ id: "high", settings: {} }, { id: "low" }],
        },
        { providerID: "opencode-go", id: "deepseek", enabled: true },
        { providerID: "opencode-go", id: "disabled", enabled: false },
        { providerID: "opencode", id: "outside-plan" },
      ],
    }),
  ).toEqual([
    { id: "opencode-go/glm", name: "GLM", efforts: ["high", "low"] },
    { id: "opencode-go/deepseek", name: "deepseek", efforts: [] },
  ]);
  // The legacy field names fold into the agent-keyed efforts record.
  expect(configSchema.parse({ codexEffort: "ultra" }).efforts.codex).toBe("ultra");
  expect(configSchema.safeParse({ opencodeVariant: "high" }).success).toBe(false);
  expect(
    configSchema.safeParse({ models: { opencode: "opencode/glm" }, opencodeVariant: "high" })
      .success,
  ).toBe(false);
});

it("classifies missing saved sessions only during native lookup", () => {
  const archived = { message: "session 01a27999-8efc is archived. Run codex unarchive" };
  expect(codexFailure("thread/resume", archived)).toMatchObject({
    kind: "session_missing",
    stopped: true,
    beforeTurn: true,
  });
  expect(codexFailure("turn/completed", archived).kind).toBe("unknown");
  expect(openCodeFailure("GET", "/api/session/ses_old", 410, null).kind).toBe("session_missing");
  const missingThread = { code: -32600, message: "no rollout found for thread id thread1" };
  expect(codexFailure("thread/resume", missingThread)).toMatchObject({
    kind: "session_missing",
    stopped: true,
  });
  expect(codexFailure("turn/start", missingThread).kind).toBe("unknown");
  expect(codexFailure("thread/resume", { message: "permission denied" }).kind).toBe("permission");
  expect(openCodeFailure("GET", "/api/session/ses_old", 404, null)).toMatchObject({
    kind: "session_missing",
    stopped: true,
  });
  expect(openCodeFailure("POST", "/api/session/ses_old/prompt", 404, null).kind).toBe("unknown");
  expect(openCodeFailure("GET", "/api/session/ses_old/inbox", 404, null).kind).toBe("unknown");
  expect(openCodeFailure("GET", "/api/session/ses_old", 429, null).kind).toBe("rate_limit");
});

it("distinguishes transient provider faults from permission, quota and unknown failures", () => {
  expect(
    failureKind({
      type: "provider.transport",
      message: "websocket_connection_limit_reached: No response.create frame arrived in time.",
    }),
  ).toBe("transport");
  expect(codexFailure("account/read", { message: "workspace routing discovery failed" }).kind).toBe(
    "transport",
  );
  expect(openCodeFailure("GET", "/api/session/ses_old", 503, null).kind).toBe("transport");
  expect(failureKind("OpenCode session.execution.failed")).toBe("unknown");
  expect(failureKind("provider.transport: forbidden")).toBe("permission");
  expect(failureKind("provider.transport: quota exceeded")).toBe("quota");
  for (const reason of [
    "quota exhausted",
    "OpenCode Go quota is exhausted",
    "quota_exhausted",
    "该账号额度已耗尽",
    "配额已经用完",
  ]) {
    expect(failureKind(reason)).toBe("quota");
  }
  expect(failureKind("Disk quota exceeded")).not.toBe("quota");
  expect(failureKind("quota is not exhausted")).not.toBe("quota");
  expect(failureKind("403 forbidden: quota exhausted")).toBe("permission");
  expect(
    failureKind({
      type: "provider.transport",
      response: { status: 503, headers: { "X-RateLimit-Remaining": "10" } },
    }),
  ).toBe("transport");
  expect(failureKind({ type: "provider.transport", response: { status: 429 } })).toBe("rate_limit");
  expect(openCodeFailure("GET", "/api/session/ses_old", 403, "ECONNRESET").kind).toBe("permission");
});

it("merges the configured Codex model when model/list omits it", () => {
  const config = parseCodexConfig('model = "gpt-6.3-astra"\nmodel_reasoning_effort = "ultra"\n');
  expect(config).toEqual({ model: "gpt-6.3-astra", effort: "ultra" });
  const { models: catalog, nextCursor } = codexCatalogPage({
    nextCursor: "another-page",
    data: [
      {
        model: "gpt-6.2-sol",
        displayName: "GPT-6.2-Sol",
        isDefault: true,
        defaultReasoningEffort: "low",
        supportedReasoningEfforts: [{ reasoningEffort: "low" }, { reasoningEffort: "ultra" }],
      },
    ],
  });
  expect(nextCursor).toBe("another-page");
  expect(() => codexCatalogPage({ data: [{ displayName: "Missing model" }] })).toThrow();
  const merged = codexConfiguredCatalog(catalog, config);

  expect(merged).toEqual([
    {
      id: "gpt-6.2-sol",
      name: "GPT-6.2-Sol",
      efforts: ["low", "ultra"],
      defaultEffort: "low",
      isDefault: false,
    },
    {
      id: "gpt-6.3-astra",
      name: "gpt-6.3-astra",
      efforts: ["ultra"],
      defaultEffort: "ultra",
      isDefault: true,
    },
  ]);
  expect(
    resolveModel(merged, { cwd: "", role: "implement", prompt: "", model: "gpt-6.3-astra" }),
  ).toEqual({ model: "gpt-6.3-astra", effort: "ultra" });
  expect(
    resolveModel(merged, { cwd: "", role: "implement", prompt: "", model: "unlisted-model" }),
  ).toEqual({ model: "unlisted-model", effort: undefined });
});

it("preserves the native Codex model error when a configured model is rejected", () => {
  const failure = codexFailure(
    "thread/start",
    {
      codexErrorInfo: "modelNotFound",
      message: "model gpt-6.3-astra is not supported when using Codex",
    },
    "gpt-6.3-astra",
  );
  expect(failure.kind).toBe("configuration");
  expect(failure.message).toContain("gpt-6.3-astra");
  expect(failure.message).toContain("is not supported when using Codex");
});

it("preserves public Codex error messages but not credentials or internal details", () => {
  const failure = codexFailure("turn/completed", {
    codexErrorInfo: "usageLimitExceeded",
    message: "Usage limit reached. Bearer sensitive-token",
    additionalDetails: "internal detail",
  });
  expect(failure.kind).toBe("quota");
  expect(failure.message).toContain("Usage limit reached");
  expect(failure.message).not.toMatch(/sensitive-token|internal detail/);
});

it("accepts sparse Codex reply and notification envelopes", () => {
  expect(readRpcLine('{"id":1,"result":{"platformOs":"windows"}}')).toMatchObject({ id: 1 });
  expect(readRpcLine('{"method":"turn/started","params":{"turn":{"id":"turn1"}}}')).toMatchObject({
    method: "turn/started",
  });
  expect(readRpcLine("log line")).toBeUndefined();
});

it("decodes OpenCode SSE across CRLF, frame and UTF-8 boundaries", async () => {
  const data = Buffer.from(
    ': ping\r\n\r\ndata: {"type":"session.text.delta",\r\ndata: "data":{"delta":"汉字"}}\r\n\r\ndata: {"type":"server.connected"}\n\n',
  );
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const byte of data) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    },
  });
  const result = [];
  for await (const event of readEvents(stream)) result.push(event);
  expect(result).toEqual([
    { type: "session.text.delta", data: { delta: "汉字" } },
    { type: "server.connected", data: {} },
  ]);
});
