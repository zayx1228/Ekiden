import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AgentFailure } from "../src/adapters/types.js";
import { ZCodeAdapter } from "../src/adapters/zcode.js";
import * as processes from "../src/process.js";

vi.setConfig({ testTimeout: 20_000 });

const base = realpathSync(tmpdir());
const dirs: string[] = [];
const saved = { ...process.env };

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Network is disabled in tests")));
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("FAKE_ZCODE_")) delete process.env[key];
  }
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  process.env = { ...saved };
  for (const path of dirs.splice(0)) {
    if (dirname(path) === base && basename(path).startsWith("ekiden-zcode-")) {
      rmSync(path, { force: true, recursive: true });
    }
  }
});

function fixture(
  goApiOverride?: { baseUrl: string },
  selection = { providerId: "deepseek", modelId: "deepseek-flash" },
) {
  const root = mkdtempSync(join(base, "ekiden-zcode-"));
  dirs.push(root);
  const bin = join(root, "bin");
  const entryDir = join(root, "fake");
  const provider = join(root, "provider.json");
  mkdirSync(bin);
  mkdirSync(join(entryDir, "provider"), { recursive: true });
  const entry = join(entryDir, "zcode.cjs");
  writeFileSync(
    entry,
    [
      "const args = process.argv.slice(2);",
      'if (args.includes("--version")) { process.stdout.write("0.18.3\\n"); process.exit(0); }',
      "if (process.env.FAKE_ZCODE_SLEEP) { setInterval(() => {}, 1000); }",
      'if (process.env.FAKE_ZCODE_ERROR) { process.stderr.write(process.env.FAKE_ZCODE_ERROR + "\\n"); process.exit(1); }',
      "const index = (name) => args.indexOf(name);",
      'const resume = index("--resume") >= 0 ? args[index("--resume") + 1] : "sess_fake";',
      'const prompt = index("--prompt") >= 0 ? args[index("--prompt") + 1] : "";',
      'const response = process.env.FAKE_ZCODE_RESPONSE ?? "echo:" + prompt;',
      "if (process.env.FAKE_ZCODE_CHECK_CONFIG) {",
      '  const config = JSON.parse(require("node:fs").readFileSync(process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE, "utf8")).config;',
      "  const rules = config.providerConfigRules.providerRules;",
      '  if (rules.length !== 1 || rules[0].providerId !== "opencode-go-chat" || rules[0].config.access.type !== "apiKey") process.exit(3);',
      '  if (args[index("--disallowed-tools") + 1] !== "Bash,Agent" || args[index("--mode") + 1] !== "plan") process.exit(4);',
      '  if (config.modelConfigRules.providerModelRules.map(rule => rule.providerId).join() !== "opencode-go-chat" || config.modelConfigRules.manualProviderModelRules.length !== 0) process.exit(5);',
      "}",
      "process.stdout.write(JSON.stringify({ sessionId: resume, response, usage: { totalTokens: 12, inputTokens: 10, outputTokens: 2, cacheReadTokens: 1, reasoningTokens: 0 } }));",
    ].join("\n"),
  );
  writeFileSync(join(entryDir, "provider", "zcode-builtin.json"), "{}");
  const wrapper = join(bin, "zcode.cmd");
  writeFileSync(wrapper, `@echo off\r\n"${process.execPath}" "${entry}" %*\r\n`);
  writeFileSync(
    provider,
    JSON.stringify({
      schemaVersion: 1,
      config: {
        defaultModelSelection: selection,
        providerConfigRules: {
          providerRules: [
            {
              providerId: "opencode-go-chat",
              templateId: "opencode-go-chat",
              config: {
                access: { type: "apiKey", apiKey: "fixture-key" },
                ...(goApiOverride ? { api: goApiOverride } : {}),
                modelOrder: ["deepseek-v4.1-flash", "kimi-k3"],
              },
            },
            { providerId: "other", config: { access: { apiKey: "other-fixture-key" } } },
          ],
        },
        modelConfigRules: {
          providerModelRules: [
            { providerId: "opencode-go-chat", modelId: "deepseek-v4.1-flash", config: {} },
            { providerId: "other", modelId: "other-model", config: {} },
          ],
          manualProviderModelRules: [],
        },
      },
    }),
  );
  process.env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = provider;
  return { root, wrapper: process.platform === "win32" ? wrapper : entry };
}

describe("ZCodeAdapter", () => {
  it("guards ZCode input after inline quota and before launching a batch turn", async () => {
    const f = fixture();
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ usage: {} }));
    const command = vi.spyOn(processes, "runCommand");
    const order: string[] = [];
    await expect(
      new ZCodeAdapter(f.wrapper).run(
        {
          cwd: f.root,
          role: "implement",
          prompt: "private request",
          checkQuota: () => order.push("quota"),
          beforeSubmit: async () => {
            await Promise.resolve();
            order.push("guard");
            throw new AgentFailure("permission", "checkout changed");
          },
        },
        vi.fn(),
        AbortSignal.timeout(10_000),
      ),
    ).rejects.toMatchObject({
      kind: "permission",
      stopped: true,
      beforeTurn: true,
      message: "checkout changed",
    });
    expect(order).toEqual(["quota", "guard"]);
    expect(command).not.toHaveBeenCalled();
  });

  it("uses the configured provider default without a project model", async () => {
    const f = fixture(undefined, { providerId: "opencode-go-chat", modelId: "kimi-k3" });
    const emitted: unknown[] = [];
    const adapter = new ZCodeAdapter(f.wrapper);
    expect((await adapter.probe(f.root)).catalog?.find((model) => model.isDefault)?.id).toBe(
      "opencode-go-chat/kimi-k3",
    );
    await adapter.run(
      { cwd: f.root, role: "review", prompt: "probe" },
      (event) => emitted.push(event),
      AbortSignal.timeout(10_000),
    );
    expect(emitted).toContainEqual({ type: "model", id: "opencode-go-chat/kimi-k3" });
  });

  it("reports the installed CLI and OpenCode Go models without a model call", async () => {
    const f = fixture();
    const status = await new ZCodeAdapter(f.wrapper).probe(f.root);

    expect(status).toMatchObject({
      version: "zcode 0.18.3",
      authenticated: true,
      quota: { status: "unknown" },
    });
    expect(status.models).toEqual([
      "opencode-go-chat/deepseek-v4.1-flash",
      "opencode-go-chat/kimi-k3",
    ]);
  });

  it("reports official Go subscription windows and blocks exhausted windows", async () => {
    const f = fixture();
    const resetsAt = "2026-12-12T00:00:00Z";
    const meters = {
      rolling: { status: "ok", percent: 3, resetsAt },
      weekly: { status: "rate-limited", percent: 99, resetsAt },
      monthly: { status: "ok", percent: 7, resetsAt },
    };
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ usage: meters }));
    const status = await new ZCodeAdapter(f.wrapper).probe(f.root);
    expect(fetch).toHaveBeenCalledWith(
      "https://opencode.ai/inference/go/v1/usage",
      expect.objectContaining({
        redirect: "error",
        headers: expect.objectContaining({ authorization: "Bearer fixture-key" }),
      }),
    );
    expect(status.quota).toEqual({
      status: "exhausted",
      windows: [
        { name: "rolling", usedPercent: 3, resetsAt },
        { name: "weekly", usedPercent: 100, resetsAt },
        { name: "monthly", usedPercent: 7, resetsAt },
      ],
    });
  });

  it.each([401, 403])("marks the Go subscription unavailable on HTTP %s", async (status) => {
    const f = fixture();
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status }));
    await expect(new ZCodeAdapter(f.wrapper).probe(f.root)).resolves.toMatchObject({
      authenticated: false,
      quota: { status: "unknown", windows: [] },
    });
  });

  it("does not send credentials from a custom provider endpoint to the Go quota API", async () => {
    const f = fixture({ baseUrl: "https://custom.example.invalid" });
    await expect(new ZCodeAdapter(f.wrapper).probe(f.root)).resolves.toMatchObject({
      authenticated: false,
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("isolates the Go provider and disables shell and subagents during review", async () => {
    const f = fixture();
    process.env.FAKE_ZCODE_CHECK_CONFIG = "1";
    await expect(
      new ZCodeAdapter(f.wrapper).run(
        { cwd: f.root, role: "review", prompt: "hello" },
        () => {},
        AbortSignal.timeout(10_000),
      ),
    ).resolves.toBe("echo:hello");
  });

  it("runs a batch turn and resumes the reported session", async () => {
    const f = fixture();
    const adapter = new ZCodeAdapter(f.wrapper);
    const events: unknown[] = [];
    const response = await adapter.run(
      {
        cwd: f.root,
        role: "implement",
        prompt: "hello",
        model: "deepseek-v4.1-flash",
        sessionId: "sess_existing",
      },
      (event) => events.push(event),
      AbortSignal.timeout(10_000),
    );

    expect(response).toBe("echo:hello");
    expect(events).toContainEqual({ type: "session", id: "sess_existing" });
    expect(events).toContainEqual({ type: "model", id: "opencode-go-chat/deepseek-v4.1-flash" });
    expect(events).toContainEqual({
      type: "usage",
      usage: { total: 12, input: 10, output: 2, cachedInput: 1, reasoning: 0 },
    });
  });

  it("delivers a full handoff longer than a Windows command line as one literal prompt", async () => {
    const f = fixture();
    const prompt = "评估项目\n" + '中文 "\\docs" 📚\n'.repeat(5000) + "最后一条提交";
    const result = await new ZCodeAdapter(f.wrapper).run(
      { cwd: f.root, role: "plan", prompt },
      () => {},
      AbortSignal.timeout(10_000),
    );
    expect(result).toBe("echo:" + prompt);
  });

  it("fails an empty batch turn as unavailable after emitting session and usage", async () => {
    const f = fixture();
    process.env.FAKE_ZCODE_RESPONSE = "";
    const events: unknown[] = [];
    const run = new ZCodeAdapter(f.wrapper).run(
      {
        cwd: f.root,
        role: "implement",
        prompt: "hello",
        model: "deepseek-v4.1-flash",
      },
      (event) => events.push(event),
      AbortSignal.timeout(10_000),
    );

    await expect(run).rejects.toMatchObject({
      kind: "unavailable",
      stopped: true,
      beforeTurn: false,
    } satisfies Partial<AgentFailure>);
    await expect(run).rejects.toThrow(/12 total tokens/);
    expect(events).toContainEqual({ type: "session", id: "sess_fake" });
    expect(events).toContainEqual({
      type: "usage",
      usage: { total: 12, input: 10, output: 2, cachedInput: 1, reasoning: 0 },
    });
    expect(events).not.toContainEqual({ type: "output", text: "" });
  });

  it("fails a whitespace-only batch turn as unavailable", async () => {
    const f = fixture();
    process.env.FAKE_ZCODE_RESPONSE = "  \n\t  ";
    const run = new ZCodeAdapter(f.wrapper).run(
      {
        cwd: f.root,
        role: "implement",
        prompt: "hello",
        model: "deepseek-v4.1-flash",
      },
      () => {},
      AbortSignal.timeout(10_000),
    );

    await expect(run).rejects.toMatchObject({
      kind: "unavailable",
      stopped: true,
      beforeTurn: false,
    } satisfies Partial<AgentFailure>);
    await expect(run).rejects.toThrow(/12 total tokens/);
  });

  it("maps insufficient provider balance to a quota failure", async () => {
    const f = fixture();
    process.env.FAKE_ZCODE_ERROR = "Insufficient Balance";
    const adapter = new ZCodeAdapter(f.wrapper);

    await expect(
      adapter.run(
        {
          cwd: f.root,
          role: "implement",
          prompt: "hello",
          model: "deepseek-v4.1-flash",
        },
        () => {},
        AbortSignal.timeout(10_000),
      ),
    ).rejects.toMatchObject({ kind: "quota" } satisfies Partial<AgentFailure>);
  });

  it("keeps an unconfirmed process stop uncertain for the orchestrator", async () => {
    const f = fixture();
    vi.spyOn(processes, "runCommand").mockRejectedValueOnce(new processes.ProcessStopped(false));
    await expect(
      new ZCodeAdapter(f.wrapper).run(
        { cwd: f.root, role: "implement", prompt: "hello" },
        () => {},
        AbortSignal.timeout(500),
      ),
    ).rejects.toMatchObject({ kind: "interrupted", stopped: false });
  });

  it("cancels the process and reports an interrupted turn", async () => {
    const f = fixture();
    process.env.FAKE_ZCODE_SLEEP = "1";
    const adapter = new ZCodeAdapter(f.wrapper);

    await expect(
      adapter.run(
        {
          cwd: f.root,
          role: "implement",
          prompt: "hello",
          model: "deepseek-v4.1-flash",
        },
        () => {},
        AbortSignal.timeout(500),
      ),
    ).rejects.toMatchObject({ kind: "interrupted", stopped: true } satisfies Partial<AgentFailure>);
  });

  it("rejects a model that is absent from the OpenCode Go catalog", async () => {
    const f = fixture();
    const adapter = new ZCodeAdapter(f.wrapper);

    await expect(
      adapter.run(
        {
          cwd: f.root,
          role: "implement",
          prompt: "hello",
          model: "missing-model",
        },
        () => {},
        AbortSignal.timeout(10_000),
      ),
    ).rejects.toMatchObject({ kind: "unavailable" } satisfies Partial<AgentFailure>);
  });
});
