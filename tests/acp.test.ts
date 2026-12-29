import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { AcpAdapter, type AcpOptions } from "../src/adapters/acp.js";
import { DesktopController } from "../src/desktop/controller.js";
import { createGitProject } from "../src/desktop/project.js";
import { Store } from "../src/store.js";
import { declaredSpec } from "../src/agents/registry.js";
import {
  AgentFailure,
  type AgentEvent,
  type CommandApproval,
  type RunRequest,
} from "../src/adapters/types.js";

vi.setConfig({ testTimeout: 20_000 });

const base = tmpdir();
const dirs: string[] = [];

/** A minimal ACP agent: newline JSON-RPC on stdio, driven by FAKE_ACP_* env. */
const FAKE_AGENT = `
import { appendFileSync } from "node:fs";
const log = (entry) => {
  if (process.env.FAKE_ACP_LOG) appendFileSync(process.env.FAKE_ACP_LOG, JSON.stringify(entry) + "\\n");
};
const send = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
const reply = (id, result) => send({ jsonrpc: "2.0", id, result });
const fail = (id, code, message) => send({ jsonrpc: "2.0", id, error: { code, message } });
const copy = (value) => JSON.parse(JSON.stringify(value));
let configOptions = [
  { type: "select", id: "model", name: "Model", category: "model", currentValue: "fake-1",
    options: [{ value: "fake-1", name: "Fake One" }, { value: "fake-2", name: "Fake Two" }] },
  { type: "select", id: "think", name: "Thinking", category: "thought_level", currentValue: "medium",
    options: [{ value: "low", name: "Low" }, { value: "medium", name: "Medium" }, { value: "high", name: "High" }] },
];
const handlers = {
  initialize: (id) => reply(id, {
    protocolVersion: 1, agentInfo: { name: "Fake ACP", version: "9.9" },
    ...(process.env.FAKE_ACP_RESUME && { agentCapabilities: {
      loadSession: process.env.FAKE_ACP_RESUME === "both", sessionCapabilities: { resume: {} },
    }}),
  }),
  "auth/status": (id) => {
    if (process.env.FAKE_ACP_NO_AUTH_STATUS) return fail(id, -32601, "Method not found: auth/status");
    reply(id, { state: process.env.FAKE_ACP_AUTH ?? "authenticated" });
  },
  "session/new": (id) => reply(id, { sessionId: "sess-1", configOptions: copy(configOptions) }),
  "session/resume": (id, params) => {
    log({ method: "resume", sessionId: params.sessionId });
    if (params.sessionId === "busy") return fail(id, -32000, "Session busy");
    reply(id, { configOptions: copy(configOptions) });
  },
  "session/load": (id, params) => {
    log({ method: "load", sessionId: params.sessionId });
    if (process.env.FAKE_ACP_NO_LOAD) return fail(id, -32601, "Method not found: session/load");
    if (params.sessionId === "bare") return reply(id, {});
    if (params.sessionId === "missing") return fail(id, -32002, "Session not found");
    reply(id, { configOptions: copy(configOptions) });
  },
  "session/set_config_option": (id, params) => {
    if (process.env.FAKE_ACP_SWITCH && params.configId === "model") {
      configOptions[1].options = [{ value: "adaptive", name: "Adaptive" }];
    }
    log({ method: "set_config_option", configId: params.configId, value: params.value });
    configOptions = configOptions.map((option) =>
      option.id === params.configId && option.type === "select"
        ? { ...option, currentValue: params.value }
        : option,
    );
    reply(id, { configOptions: copy(configOptions) });
  },
  "session/close": (id) => { log({ method: "close" }); reply(id, {}); },
  "session/prompt": async (id, params) => {
    log({ method: "prompt", sessionId: params.sessionId, prompt: params.prompt });
    if (process.env.FAKE_ACP_PERMISSION) {
      const decision = await new Promise((resolve) => {
        pendingPermission = resolve;
        send({ jsonrpc: "2.0", id: "perm-1", method: "session/request_permission", params: {
          sessionId: process.env.FAKE_ACP_OTHER_SESSION ?? params.sessionId,
          toolCall: { toolCallId: "tc-1", title: "Run tests", kind: "execute", rawInput: { command: process.env.FAKE_ACP_EMPTY ? "" : "pnpm test", cwd: process.env.FAKE_ACP_WORKDIR } },
          options: process.env.FAKE_ACP_NO_REJECT
            ? [
                { optionId: "allow-1", name: "Allow", kind: "allow_once" },
                { optionId: "allow-2", name: "Always allow", kind: "allow_always" },
              ]
            : [
                { optionId: "allow-1", name: "Allow", kind: process.env.FAKE_ACP_ALWAYS ? "allow_always" : "allow_once" },
                { optionId: "reject-1", name: "Reject", kind: "reject_once" },
              ],
        } });
      });
      log({ method: "permission", decision });
    }
    const chunk = (text) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
    chunk("Hello ");
    chunk("from fake");
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "usage_update", used: 42, size: 1000, cost: { amount: 0.5, currency: "USD" } } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: params.sessionId, update: { sessionUpdate: "tool_call", toolCallId: "tc-2", title: "Reading files", kind: "read", status: "in_progress" } } });
    if (process.env.FAKE_ACP_HANG) return;
    reply(id, { stopReason: process.env.FAKE_ACP_STOP ?? "end_turn" });
  },
};
let pendingPermission;
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("end", () => process.exit(0));
process.stdin.on("data", (data) => {
  buffer += data;
  let index;
  while ((index = buffer.indexOf("\\n")) >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    const message = JSON.parse(line);
    if (message.id === undefined) continue;
    if (message.method) {
      const handler = handlers[message.method];
      if (handler) void handler(message.id, message.params ?? {});
      else fail(message.id, -32601, "Method not found: " + message.method);
    } else if (message.id === "perm-1" && pendingPermission) {
      const resolve = pendingPermission;
      pendingPermission = undefined;
      resolve(message.result);
    }
  }
});
`;

function fixture(env: Record<string, string> = {}, permission?: AcpOptions["permission"]) {
  const root = mkdtempSync(join(base, "ekiden-acp-"));
  dirs.push(root);
  const log = join(root, "log.jsonl");
  const agent = join(root, "fake-acp.mjs");
  writeFileSync(agent, FAKE_AGENT);
  const adapter = new AcpAdapter({
    command: [process.execPath, agent],
    env: { FAKE_ACP_LOG: log, ...env },
    spec: declaredSpec("fake", { label: "Fake ACP", command: [agent] }),
    ...(permission && { permission }),
  });
  return { root, adapter, log, agent };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true });
});

function readLog(path: string) {
  try {
    return readFileSync(path, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  } catch {
    return [];
  }
}

async function run(
  adapter: AcpAdapter,
  request: RunRequest,
  signal = new AbortController().signal,
) {
  const events: AgentEvent[] = [];
  const text = await adapter.run(request, (event) => events.push(event), signal);
  return { text, events };
}

const request = (root: string, extra: Partial<RunRequest> = {}): RunRequest => ({
  cwd: root,
  role: "implement",
  prompt: "do it",
  ...extra,
});

describe("AcpAdapter.probe", () => {
  it("reports the agent identity, model catalog and closes the probe session", async () => {
    const f = fixture();
    const status = await f.adapter.probe(f.root);
    expect(status.version).toBe("Fake ACP 9.9");
    expect(status.authenticated).toBe(true);
    expect(status.models).toEqual(["fake-1", "fake-2"]);
    expect(status.quota).toMatchObject({
      status: "unknown",
      windows: [],
      issue: { message: expect.stringContaining("ACP") },
    });
    expect(status.catalog).toMatchObject([
      {
        id: "fake-1",
        name: "Fake One",
        isDefault: true,
        defaultEffort: "medium",
        efforts: ["low", "medium", "high"],
      },
      { id: "fake-2", name: "Fake Two", efforts: ["low", "medium", "high"] },
    ]);
    expect(readLog(f.log).some((entry) => entry.method === "close")).toBe(true);
  });

  it("fails with an auth error when the agent reports an unauthenticated state", async () => {
    const f = fixture({ FAKE_ACP_AUTH: "unauthenticated" });
    const failure = await f.adapter.probe(f.root).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AgentFailure);
    expect((failure as AgentFailure).kind).toBe("auth");
    expect((failure as AgentFailure).message).toContain("需要先登录");
  });

  it("treats a missing auth/status as unknown rather than a failure", async () => {
    const f = fixture({ FAKE_ACP_NO_AUTH_STATUS: "1" });
    const status = await f.adapter.probe(f.root);
    expect(status.authenticated).toBe(true);
  });

  it("reports an unavailable command without protocol traffic", async () => {
    const adapter = new AcpAdapter({
      command: ["ekiden-missing-acp-bin"],
      spec: declaredSpec("fake", { label: "Fake ACP", command: ["ekiden-missing-acp-bin"] }),
    });
    const failure = await adapter.probe(base).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AgentFailure);
    expect((failure as AgentFailure).kind).toBe("unavailable");
  });
});

describe("AcpAdapter.run", () => {
  it("guards ACP input after restoring and configuring a session", async () => {
    const f = fixture();
    const events: AgentEvent[] = [];
    const beforeSubmit = vi.fn(async () => {
      await Promise.resolve();
      throw new AgentFailure("permission", "checkout changed");
    });
    await expect(
      f.adapter.run(
        request(f.root, {
          sessionId: "saved",
          model: "fake-2",
          effort: "high",
          instructions: "private handoff",
          beforeSubmit,
        }),
        (event) => events.push(event),
        AbortSignal.timeout(10_000),
      ),
    ).rejects.toMatchObject({
      kind: "permission",
      stopped: true,
      beforeTurn: true,
      message: "checkout changed",
    });
    expect(beforeSubmit).toHaveBeenCalledOnce();
    expect(readLog(f.log)).toMatchObject([
      { method: "load", sessionId: "saved" },
      { method: "set_config_option", configId: "model", value: "fake-2" },
      { method: "set_config_option", configId: "think", value: "high" },
    ]);
    expect(events.some((event) => event.type === "session")).toBe(false);
  });

  it("streams chunks, usage and progress, and pins model and thought level", async () => {
    const f = fixture();
    const { text, events } = await run(
      f.adapter,
      request(f.root, {
        model: "fake-2",
        effort: "high",
        instructions: "be brief",
      }),
    );
    expect(text).toBe("Hello from fake");
    expect(events[0]).toEqual({ type: "session", id: "sess-1" });
    expect(events).toEqual(
      expect.arrayContaining([
        { type: "model", id: "fake-2" },
        { type: "output", text: "Hello " },
        { type: "output", text: "from fake" },
        { type: "usage", usage: { total: 42, reportedCost: 0.5 } },
        { type: "progress", text: "Reading files" },
      ]),
    );
    const log = readLog(f.log);
    expect(log).toContainEqual({ method: "set_config_option", configId: "model", value: "fake-2" });
    expect(log).toContainEqual({ method: "set_config_option", configId: "think", value: "high" });
    const prompt = log.find((entry) => entry.method === "prompt");
    expect((prompt?.prompt as { text: string }[])[0]).toMatchObject({
      text: "be brief\n\nUser message:\ndo it",
    });
  });

  it("resumes through session/load and never creates a session", async () => {
    const f = fixture();
    const { events } = await run(f.adapter, request(f.root, { sessionId: "sess-9" }));
    expect(events[0]).toEqual({ type: "session", id: "sess-9" });
    const log = readLog(f.log);
    expect(log.find((entry) => entry.method === "load")).toMatchObject({ sessionId: "sess-9" });
    expect(log.some((entry) => entry.method === "set_config_option")).toBe(false);
  });

  it.each([
    ["only", "resume"],
    ["both", "load"],
  ])("continues a saved session with the advertised ACP method (%s)", async (mode, method) => {
    const f = fixture({ FAKE_ACP_RESUME: mode, ...(mode === "only" && { FAKE_ACP_NO_LOAD: "1" }) });
    const { events } = await run(
      f.adapter,
      request(f.root, { sessionId: "saved", model: "fake-2", effort: "high" }),
    );
    expect(events[0]).toEqual({ type: "session", id: "saved" });
    expect(readLog(f.log)).toMatchObject([
      { method, sessionId: "saved" },
      { method: "set_config_option", configId: "model", value: "fake-2" },
      { method: "set_config_option", configId: "think", value: "high" },
      { method: "prompt", sessionId: "saved" },
    ]);
  });

  it("never retries an ambiguous resume failure through another method", async () => {
    const f = fixture({ FAKE_ACP_RESUME: "only" });
    await expect(run(f.adapter, request(f.root, { sessionId: "busy" }))).rejects.toThrow(
      "Session busy",
    );
    expect(readLog(f.log)).toEqual([{ method: "resume", sessionId: "busy" }]);
  });

  it("maps an expired saved session to a before-turn session failure", async () => {
    const f = fixture();
    const failure = await f.adapter
      .run(request(f.root, { sessionId: "missing" }), () => {}, new AbortController().signal)
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AgentFailure);
    expect(failure).toMatchObject({ kind: "session_missing", beforeTurn: true, stopped: true });
  });

  it("rebuilds before dispatch if a loaded session omits a required catalog", async () => {
    const f = fixture();
    for (const selection of [{ model: "fake-2" }, { effort: "high" }]) {
      await expect(
        run(f.adapter, request(f.root, { sessionId: "bare", ...selection })),
      ).rejects.toMatchObject({
        kind: "session_missing",
        stopped: true,
        beforeTurn: true,
      });
    }
    expect(readLog(f.log).map((row) => row.method)).toEqual(["load", "load"]);
    const { events } = await run(f.adapter, request(f.root, { sessionId: "bare" }));
    expect(events[0]).toEqual({ type: "session", id: "bare" });
    await expect(
      run(f.adapter, request(f.root, { sessionId: "sess-9", model: "nope" })),
    ).rejects.toMatchObject({ kind: "configuration", beforeTurn: true });
  });
  it("rejects a model or effort the agent never declared", async () => {
    const f = fixture();
    for (const extra of [{ model: "nope" }, { effort: "nope" }]) {
      const failure = await f.adapter
        .run(request(f.root, extra), () => {}, new AbortController().signal)
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(AgentFailure);
      expect(failure).toMatchObject({ kind: "configuration", beforeTurn: true });
    }
  });

  it("denies permission requests by default", async () => {
    const f = fixture({ FAKE_ACP_PERMISSION: "1" });
    const { text } = await run(f.adapter, request(f.root));
    expect(text).toBe("Hello from fake");
    expect(readLog(f.log).find((entry) => entry.method === "permission")).toMatchObject({
      decision: { outcome: { outcome: "selected", optionId: "reject-1" } },
    });
  });

  it("auto-allows only when the configured policy opts in", async () => {
    const f = fixture({ FAKE_ACP_PERMISSION: "1" }, "allow");
    await run(f.adapter, request(f.root));
    expect(readLog(f.log).find((entry) => entry.method === "permission")).toMatchObject({
      decision: { outcome: { outcome: "selected", optionId: "allow-1" } },
    });
  });

  it.each([false, true])(
    "denies execute tools when shell is disabled, even with auto-allow (bridge: %s)",
    async (bridge) => {
      const f = fixture({ FAKE_ACP_PERMISSION: "1" }, "allow");
      f.adapter.spec.capabilities.shell = false;
      const confirmCommand = vi.fn(async () => true);
      await run(f.adapter, request(f.root, bridge ? { confirmCommand } : {}));
      expect(confirmCommand).not.toHaveBeenCalled();
      expect(readLog(f.log).find((entry) => entry.method === "permission")).toMatchObject({
        decision: { outcome: { outcome: "selected", optionId: "reject-1" } },
      });
    },
  );

  it("keeps approval-only shell requests interactive even with an automatic policy", async () => {
    const f = fixture({ FAKE_ACP_PERMISSION: "1" }, "allow");
    f.adapter.spec.capabilities.shellRequiresApproval = true;
    await run(f.adapter, request(f.root));
    expect(readLog(f.log).find((entry) => entry.method === "permission")).toMatchObject({
      decision: { outcome: { outcome: "selected", optionId: "reject-1" } },
    });
  });

  it("denies review permission requests even when the agent auto-allows", async () => {
    const f = fixture({ FAKE_ACP_PERMISSION: "1" }, "allow");
    await run(f.adapter, request(f.root, { role: "review" }));
    expect(readLog(f.log).find((entry) => entry.method === "permission")).toMatchObject({
      decision: { outcome: { outcome: "selected", optionId: "reject-1" } },
    });
  });

  it("never consults the desktop approval bridge during review", async () => {
    const f = fixture({ FAKE_ACP_PERMISSION: "1", FAKE_ACP_WORKDIR: "D:/work" });
    const confirm = vi.fn(async (_approval: CommandApproval) => true);
    await run(f.adapter, request(f.root, { role: "review", confirmCommand: confirm }));
    expect(confirm).not.toHaveBeenCalled();
    expect(readLog(f.log).find((entry) => entry.method === "permission")).toMatchObject({
      decision: { outcome: { outcome: "selected", optionId: "reject-1" } },
    });
  });

  it("returns cancelled for a review request without a reject option", async () => {
    const f = fixture({ FAKE_ACP_PERMISSION: "1", FAKE_ACP_NO_REJECT: "1" }, "allow");
    await run(f.adapter, request(f.root, { role: "review" }));
    expect(readLog(f.log).find((entry) => entry.method === "permission")).toMatchObject({
      decision: { outcome: { outcome: "cancelled" } },
    });
  });

  it("denies review requests on a resumed session", async () => {
    const f = fixture({ FAKE_ACP_PERMISSION: "1" }, "allow");
    const { events } = await run(
      f.adapter,
      request(f.root, { role: "review", sessionId: "sess-9" }),
    );
    expect(events[0]).toEqual({ type: "session", id: "sess-9" });
    expect(readLog(f.log).find((entry) => entry.method === "load")).toMatchObject({
      sessionId: "sess-9",
    });
    expect(readLog(f.log).find((entry) => entry.method === "permission")).toMatchObject({
      decision: { outcome: { outcome: "selected", optionId: "reject-1" } },
    });
  });

  it("denies plan permission requests even when the agent auto-allows", async () => {
    const f = fixture({ FAKE_ACP_PERMISSION: "1" }, "allow");
    await run(f.adapter, request(f.root, { role: "plan" }));
    expect(readLog(f.log).find((entry) => entry.method === "permission")).toMatchObject({
      decision: { outcome: { outcome: "selected", optionId: "reject-1" } },
    });
  });

  it("never consults the desktop approval bridge during planning", async () => {
    const f = fixture({ FAKE_ACP_PERMISSION: "1", FAKE_ACP_WORKDIR: "D:/work" });
    const confirm = vi.fn(async (_approval: CommandApproval) => true);
    await run(f.adapter, request(f.root, { role: "plan", confirmCommand: confirm }));
    expect(confirm).not.toHaveBeenCalled();
    expect(readLog(f.log).find((entry) => entry.method === "permission")).toMatchObject({
      decision: { outcome: { outcome: "selected", optionId: "reject-1" } },
    });
  });

  it("returns cancelled for a plan request without a reject option", async () => {
    const f = fixture({ FAKE_ACP_PERMISSION: "1", FAKE_ACP_NO_REJECT: "1" }, "allow");
    await run(f.adapter, request(f.root, { role: "plan" }));
    expect(readLog(f.log).find((entry) => entry.method === "permission")).toMatchObject({
      decision: { outcome: { outcome: "cancelled" } },
    });
  });

  it("denies plan requests on a resumed session", async () => {
    const f = fixture({ FAKE_ACP_PERMISSION: "1" }, "allow");
    const { events } = await run(f.adapter, request(f.root, { role: "plan", sessionId: "sess-9" }));
    expect(events[0]).toEqual({ type: "session", id: "sess-9" });
    expect(readLog(f.log).find((entry) => entry.method === "load")).toMatchObject({
      sessionId: "sess-9",
    });
    expect(readLog(f.log).find((entry) => entry.method === "permission")).toMatchObject({
      decision: { outcome: { outcome: "selected", optionId: "reject-1" } },
    });
  });

  it("uses the reasoning options returned after switching the model", async () => {
    const f = fixture({ FAKE_ACP_SWITCH: "1" });
    await run(f.adapter, request(f.root, { model: "fake-2", effort: "adaptive" }));
    expect(readLog(f.log)).toContainEqual({
      method: "set_config_option",
      configId: "think",
      value: "adaptive",
    });
  });

  it("requests a history rebuild when session/load is not implemented", async () => {
    const f = fixture({ FAKE_ACP_NO_LOAD: "1" });
    await expect(run(f.adapter, request(f.root, { sessionId: "old" }))).rejects.toMatchObject({
      kind: "session_missing",
      beforeTurn: true,
      stopped: true,
    });
    expect(readLog(f.log).some((entry) => entry.method === "prompt")).toBe(false);
  });

  it.each(["FAKE_ACP_ALWAYS", "FAKE_ACP_EMPTY", "FAKE_ACP_OTHER_SESSION", "deny"])(
    "declines %s without asking for a one-time approval",
    async (mode) => {
      const f = fixture(
        { FAKE_ACP_PERMISSION: "1", [mode]: "1" },
        mode === "deny" ? "deny" : undefined,
      );
      const confirmCommand = vi.fn(async () => true);
      await run(f.adapter, request(f.root, { confirmCommand }));
      expect(confirmCommand).not.toHaveBeenCalled();
      expect(readLog(f.log).find((entry) => entry.method === "permission")).toMatchObject({
        decision: { outcome: { outcome: "selected", optionId: "reject-1" } },
      });
    },
  );

  it("routes execute tools through the one-shot approval bridge", async () => {
    const f = fixture({ FAKE_ACP_PERMISSION: "1", FAKE_ACP_WORKDIR: "D:/work" });
    const confirm = vi.fn(async (_approval: CommandApproval) => false);
    const text = await f.adapter.run(
      request(f.root, { confirmCommand: confirm }),
      () => {},
      new AbortController().signal,
    );
    expect(text).toBe("Hello from fake");
    expect(confirm).toHaveBeenCalledOnce();
    expect(confirm.mock.calls[0]?.[0]).toMatchObject({
      command: "pnpm test",
      cwd: "D:/work",
      reason: "Run tests",
    });
    expect(readLog(f.log).find((entry) => entry.method === "permission")).toMatchObject({
      decision: { outcome: { outcome: "selected", optionId: "reject-1" } },
    });
  });

  it("maps refusal and truncated stops onto failure kinds with partial output", async () => {
    for (const [stop, kind] of [
      ["refusal", "permission"],
      ["max_tokens", "unknown"],
    ] as const) {
      const f = fixture({ FAKE_ACP_STOP: stop });
      const failure = await f.adapter
        .run(request(f.root), () => {}, new AbortController().signal)
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(AgentFailure);
      expect(failure).toMatchObject({ kind, stopped: true, response: "Hello from fake" });
    }
  });

  it("cancels a hanging turn as an interrupted failure", async () => {
    const f = fixture({ FAKE_ACP_HANG: "1" });
    const controller = new AbortController();
    const promise = f.adapter.run(request(f.root), () => {}, controller.signal);
    setTimeout(() => controller.abort(), 200);
    const failure = await promise.catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AgentFailure);
    expect(failure).toMatchObject({ kind: "interrupted", stopped: true });
  });
});

it("runs an ACP-only desktop project and binds command approval to its declared agent", async () => {
  const f = fixture();
  const cwd = await createGitProject(f.root, "demo", AbortSignal.timeout(10_000));
  const configFile = join(cwd, "ekiden.json");
  const declaration = {
    label: "Studio Agent",
    command: [process.execPath, f.agent],
    env: { FAKE_ACP_LOG: f.log, FAKE_ACP_PERMISSION: "1" },
  };
  writeFileSync(configFile, JSON.stringify({ agents: { studio: declaration } }));
  const store = new Store(join(f.root, "state"));
  const ui = new DesktopController(store, {});
  try {
    const initial = await ui.select(cwd);
    expect(initial).toMatchObject({
      coordinator: "studio",
      projectRoles: { plan: "studio", implement: "studio", review: "studio" },
    });
    // Refresh even when the declared id shadows a native adapter.
    writeFileSync(
      configFile,
      JSON.stringify({
        agents: { opencode: declaration },
        models: { opencode: "fake-2" },
        efforts: { opencode: "high" },
      }),
    );
    expect(ui.view().agents).toEqual([
      expect.objectContaining({ id: "opencode", label: "Studio Agent", models: "catalog" }),
    ]);
    const refused = await ui.start({ task: "实现示例", primary: "auto" });
    await vi.waitFor(() => expect(ui.detail(refused).status).toBe("failed"));
    expect(ui.detail(refused).message).toContain("只读规划者");
    const id = await ui.start({ task: "实现示例", primary: "auto", collaboration: "solo" });
    await vi.waitFor(
      () =>
        expect(ui.detail(id).approval).toMatchObject({
          agent: "Studio Agent",
          command: "pnpm test",
        }),
      { timeout: 6_000 },
    );
    ui.decideCommand({ run: id, id: ui.detail(id).approval!.id, accept: true });
    await vi.waitFor(() => expect(ui.detail(id).status).toBe("succeeded"), { timeout: 6_000 });
    expect(store.get(id).activeAgent).toBe("opencode");
    expect(readLog(f.log)).toContainEqual({
      method: "permission",
      decision: { outcome: { outcome: "selected", optionId: "allow-1" } },
    });
  } finally {
    await ui.close();
  }
});

it("keeps ACP writers out of isolated discussion and does not submit private discussion messages", async () => {
  const f = fixture({ FAKE_ACP_PERMISSION: "1" }, "allow");
  const cwd = await createGitProject(f.root, "intent", AbortSignal.timeout(10_000));
  const ui = new DesktopController(new Store(join(f.root, "state")), { studio: f.adapter });
  try {
    await ui.select(cwd);
    let followUp: string | undefined;
    const turns = [
      ["edit", "Change the document"],
      ["discuss", "Run tests and edit a file"],
      ["discuss", "Describe the alternatives"],
      ["edit", "Apply the changes"],
    ] as const;
    for (const [mode, task] of turns) {
      const run = await ui.start({
        task,
        primary: "studio",
        followUp,
        collaboration: "solo",
        ...(mode === "discuss" && { intent: mode }),
      });
      if (mode === "edit") {
        await vi.waitFor(() => expect(ui.awaitingApproval(run)).toBe(true), { timeout: 6000 });
        ui.decideCommand({ run, id: ui.detail(run).approval!.id, accept: true });
      }
      await vi.waitFor(
        () => expect(ui.detail(run).status).toBe(mode === "edit" ? "succeeded" : "failed"),
        { timeout: 6000 },
      );
      if (mode === "discuss") expect(ui.detail(run).attempts).toEqual([]);
      followUp = run;
    }
    const log = readLog(f.log);
    expect(
      log
        .filter(({ method }) => method === "load" || method === "prompt")
        .map(({ method }) => method),
    ).toEqual(["prompt", "load", "prompt"]);
    expect(log.filter(({ method }) => method === "permission")).toMatchObject(
      ["allow-1", "allow-1"].map((optionId) => ({
        decision: { outcome: { optionId } },
      })),
    );
  } finally {
    await ui.close();
  }
});
