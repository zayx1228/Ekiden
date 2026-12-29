import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { CodexAdapter } from "../src/adapters/codex.js";
import { configSchema } from "../src/config.js";
import { accountHome, restoreAccounts } from "../src/local-accounts.js";
import { createAdapters, withCruiseAccounts } from "../src/runtime.js";
import { Store } from "../src/store.js";
import type { AgentChannel, AgentEvent, ConfirmCommand } from "../src/adapters/types.js";

// Offline protocol fixture. It never executes a command and never calls a model.
// Each mode emits the same shapes the app server uses around turn/start.
const server = String.raw`
const fs = require("node:fs");
const lines = require("node:readline").createInterface({ input: process.stdin });
const send = (value) => console.log(JSON.stringify(value));
// One write keeps the receipt and the notifications that follow it in the same
// read batch, so they reach the client before it can install a new listener.
const batch = (values) =>
  process.stdout.write(values.map((value) => JSON.stringify(value)).join("\n") + "\n");
const tokenUsage = (total, last) => ({
  total: {
    totalTokens: total,
    inputTokens: Math.max(0, total - last),
    outputTokens: last,
    cachedInputTokens: 0,
    reasoningOutputTokens: 0,
  },
  last: { totalTokens: last, inputTokens: 0, outputTokens: last, cachedInputTokens: 0, reasoningOutputTokens: 0 },
});
let thread = "thread";
let mode = "";
const calls = [];
const tools = {};
const usage = (turnId, total, last) =>
  send({ method: "thread/tokenUsage/updated", params: { threadId: thread, turnId, tokenUsage: tokenUsage(total, last) } });
const message = (turnId, text) =>
  send({ method: "item/completed", params: { threadId: thread, turnId, item: { id: "message-" + turnId + "-" + text, type: "agentMessage", text } } });
const delta = (turnId, text) =>
  send({ method: "item/agentMessage/delta", params: { threadId: thread, turnId, delta: text } });
const completed = (turnId, status) =>
  send({ method: "turn/completed", params: { threadId: thread, turn: { id: turnId, status } } });
lines.on("line", (line) => {
  const { id, method, params, result } = JSON.parse(line);
  if (!id) return;
  if (method === undefined && mode === "tools") {
    tools[id] = result.success;
    if (Object.keys(tools).length === 4) {
      fs.writeFileSync("tools.json", JSON.stringify(tools));
      message("new", "delegated");
      completed("new", "completed");
    }
    return;
  }
  if (method === undefined && id === "req") {
    fs.writeFileSync("approval.json", JSON.stringify({ result }));
    if (mode !== "resolved-before-receipt") {
      message("new", "current");
      completed("new", "completed");
    }
    return;
  }
  const reply = (value) => send({ id, result: value });
  if (["initialize","thread/start","thread/resume","turn/start","turn/steer"].includes(method))
    calls.push({method,params});
  if (method === "initialize") return reply({});
  if (method === "account/read") {
    fs.writeFileSync("home.json", JSON.stringify(process.env.CODEX_HOME));
    return reply({ account: { type: "chatgpt" } });
  }
  if (method === "account/rateLimits/read") return reply({ rateLimits: { primary: { usedPercent: mode === "sample-exhausted" ? 100 : 8 } } });
  if (method === "thread/sample") {
    fs.appendFileSync("samples", "1");
    fs.writeFileSync("sample.json", JSON.stringify(params));
    if (mode === "sample-unsupported") return send({ id, error: {code:-32601, message:"method not found"} });
    if (mode === "sample-timeout") return;
    if (mode === "sample-tool") {
      send({ id: "sample-request", method: "item/commandExecution/requestApproval", params: { threadId:thread, turnId:"new", command:"unused" } });
    }
    delta("new", "must not leak");
    usage("new", 4000, 4000);
    message("new", "replacement");
    return reply({sourceTurnId:mode === "sample-stale" ? "old" : "new", text:"Test resume on Windows", inputTokens:102, cachedInputTokens:90,outputTokens:6});
  }
  if (method === "model/list") return reply({ data: [{ model: "mock", isDefault: true }] });
  if (method === "thread/start" || method === "thread/resume") {
    thread = params.threadId || "thread";
    const result = { modelProvider: "openai", model: "mock", thread: { id: thread } };
    if (thread === "early-window") {
      // The receipt, a stale turn and the current turn arrive in one batch. The
      // adapter has no turn id yet, so it must keep them all and replay them in
      // order once turn/start confirms the current turn.
      batch([
        { id, result },
        { method: "thread/tokenUsage/updated", params: { threadId: thread, turnId: "old", tokenUsage: tokenUsage(1200, 1200) } },
        { method: "item/completed", params: { threadId: thread, turnId: "old", item: { id: "message-old-stale", type: "agentMessage", text: "stale" } } },
        { method: "thread/tokenUsage/updated", params: { threadId: thread, turnId: "new", tokenUsage: tokenUsage(1212, 12) } },
        { method: "item/agentMessage/delta", params: { threadId: thread, turnId: "new", delta: "current " } },
      ]);
      return;
    }
    if (thread === "early-window-stale") {
      batch([
        { id, result },
        { method: "thread/tokenUsage/updated", params: { threadId: thread, turnId: "old", tokenUsage: tokenUsage(1200, 1200) } },
        { method: "item/agentMessage/delta", params: { threadId: thread, turnId: "old", delta: "stale " } },
        { method: "turn/completed", params: { threadId: thread, turn: { id: "old", status: "completed" } } },
      ]);
      return;
    }
    return reply(result);
  }
  if (method === "turn/start") {
    mode = params.input[0].text;
    if (mode === "replan" || mode === "no-stop") {
      reply({turn:{id:"new",status:"inProgress"}});
      message("new","Added the parser. Tests still pending.");
      completed("new","inProgress");
      completed("new","unknown");
      return send({method:"item/started",params:{threadId:thread,turnId:"new",item:{id:"in-progress",type:"commandExecution"}}});
    }
    if (mode.startsWith("steer")) {
      completed("old", "completed");
      return reply({ turn: { id: "new", status: "inProgress" } });
    }
    if (mode === "early-window") {
      reply({ turn: { id: "new", status: "inProgress" } });
      usage("old", 1206, 6);
      delta("old", "stale ");
      usage("new", 1218, 6);
      delta("new", "turn ");
      message("new", "current turn");
      completed("new", "completed");
      return;
    }
    if (mode === "early-window-stale") {
      reply({ turn: { id: "new", status: "inProgress" } });
      usage("new", 1212, 12);
      message("new", "current");
      completed("new", "completed");
      return;
    }
    if (mode === "tools") {
      const request = (id, turnId) => ({
        id, method:"item/tool/call",
        params:{ threadId:thread, turnId, callId:"shared", tool:"delegate", arguments:{turnId} },
      });
      batch([request("stale","old"),request("current","new"),request("repeat","new"),
        {...request("cancelled","new"),params:{...request("cancelled","new").params,callId:"dropped"}},
        {method:"serverRequest/resolved",params:{threadId:thread,requestId:"cancelled"}},
        {id, result:{turn:{id:"new", status:"inProgress"}}}]);
      return;
    }
    if (mode === "after-completion") {
      // One read can include the receipt, completion and stale events for that same turn.
      batch([
        {id, result:{turn:{id:"new", status:"inProgress"}}},
        {method:"thread/tokenUsage/updated",params:{threadId:thread, turnId:"new", tokenUsage:tokenUsage(12,12)}},
        {method:"item/completed",params:{threadId:thread, turnId:"new", item:{id:"reply", type:"agentMessage", text:"final"}}},
        {method:"turn/completed",params:{threadId:thread, turn:{id:"new", status:"completed"}}},
        {method:"item/agentMessage/delta",params:{threadId:thread,turnId:"new",delta:"stale"}},
        {method:"thread/tokenUsage/updated",params:{threadId:thread, turnId:"new",tokenUsage:tokenUsage(120,108)}},
        {method:"item/completed",params:{threadId:thread,turnId:"new",item:{id:"stale", type:"agentMessage",text:"stale"}}},
      ]);
      return;
    }
    if (mode === "normal" || mode.startsWith("sample-")) {
      reply({ turn: { id: "new", status: "inProgress" } });
      usage("new", 12, 12);
      message("new", "ok");
      completed("new", "completed");
      return;
    }
    if (mode === "stale-before-receipt") {
      usage("old", 1200, 1200);
      message("old", "stale");
      completed("old", "completed");
      reply({ turn: { id: "new", status: "inProgress" } });
      usage("new", 1212, 12);
      message("new", "current");
      completed("new", "completed");
      return;
    }
    if (mode === "current-before-receipt") {
      usage("new", 1212, 12);
      delta("new", "current ");
      message("new", "current");
      completed("new", "completed");
      reply({ turn: { id: "new", status: "inProgress" } });
      return;
    }
    if (mode === "interleaved") {
      usage("old", 1200, 1200);
      usage("new", 1212, 12);
      message("old", "stale");
      delta("new", "current ");
      completed("old", "completed");
      reply({ turn: { id: "new", status: "inProgress" } });
      usage("old", 1206, 6);
      delta("old", "stale ");
      message("new", "current turn");
      usage("new", 1218, 6);
      completed("new", "completed");
      return;
    }
    if (mode === "stale-terminal") {
      completed("old", "completed");
      reply({ turn: { id: "new", status: "inProgress" } });
      send({ method: "item/started", params: { threadId: thread, turnId: "new", item: { id: "run", type: "commandExecution" } } });
      return;
    }
    if (mode === "stale-approval") {
      send({
        id: "req",
        method: "item/commandExecution/requestApproval",
        params: {
          threadId: thread,
          turnId: "old",
          kind: "command",
          itemId: "item",
          cwd: process.cwd(),
          command: "node --test",
          availableDecisions: ["accept", "decline"],
        },
      });
      return reply({ turn: { id: "new", status: "inProgress" } });
    }
    if (mode === "resolved-before-receipt") {
      send({
        id: "req",
        method: "item/commandExecution/requestApproval",
        params: {
          threadId: thread,
          turnId: "new",
          kind: "command",
          itemId: "item",
          cwd: process.cwd(),
          command: "node --test",
          availableDecisions: ["accept", "decline"],
        },
      });
      send({ method: "serverRequest/resolved", params: { threadId: thread, requestId: "req" } });
      reply({ turn: { id: "new", status: "inProgress" } });
      send({ method: "item/started", params: { threadId: thread, turnId: "new", item: { id: "run", type: "commandExecution" } } });
      const timer = setInterval(() => {
        if (!fs.existsSync("finish")) return;
        clearInterval(timer);
        message("new", "current");
        completed("new", "completed");
      }, 10);
      return;
    }
    if (mode === "start-error") {
      usage("old", 1200, 1200);
      completed("old", "completed");
      return send({ id, error: { message: "turn rejected" } });
    }
    return reply({ turn: { id: "new", status: "inProgress" } });
  }
  if (method === "turn/steer") {
    fs.writeFileSync("calls.json", JSON.stringify(calls));
    if (mode === "steer-wait") return;
    if (mode === "steer-error") send({id, error:{message:"turn rejected"}});
    else reply({ turnId: mode === "steer-wrong" ? "old" : "new" });
    const target = { threadId:thread, turnId:"new" };
    if (mode === "steer-plan") return send({
      id:"req", method:"item/tool/call",
      params:{ ...target, callId:"unique", tool:"note", arguments:{text:"reply"} }
    });
    if (mode === "steer-implement") return send({
      id:"req", method:"item/commandExecution/requestApproval",
      params:{ ...target, itemId:"item", cwd:process.cwd(), command:"node --test" }
    });
    message("new", "original answer");
    return completed("new", "completed");
  }
  if (method === "turn/interrupt") {
    fs.writeFileSync("interrupt.json", JSON.stringify(params));
    if (mode === "no-stop") return send({id,error:{message:"could not confirm interruption"}});
    if (mode === "steer-wait" || mode === "replan") {
      reply({});
      return completed("new", "interrupted");
    }
    if (mode === "stale-terminal") return send({ id, error: { message: "no active turn" } });
    return reply({});
  }
  reply({});
});
`;

interface Fixture {
  dir: string;
  read(name: string): unknown;
  exists(name: string): boolean;
}

function fixture(): Fixture {
  const parent = realpathSync(tmpdir());
  const dir = mkdtempSync(join(parent, "ekiden-codex-turn-"));
  writeFileSync(join(dir, "app-server"), server);
  return {
    dir,
    read: (name) => JSON.parse(readFileSync(join(dir, name), "utf8")) as unknown,
    exists: (name) => existsSync(join(dir, name)),
  };
}

function usages(events: AgentEvent[]): number[] {
  return events.flatMap((event) => (event.type === "usage" ? [event.usage.total] : []));
}

function outputs(events: AgentEvent[]): string[] {
  return events.flatMap((event) => (event.type === "output" ? [event.text] : []));
}

async function withFixture(body: (f: Fixture) => Promise<void>): Promise<void> {
  const f = fixture();
  const previousHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = join(f.dir, "codex-home");
  try {
    await body(f);
  } finally {
    if (previousHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousHome;
    if (
      dirname(f.dir) === realpathSync(tmpdir()) &&
      basename(f.dir).startsWith("ekiden-codex-turn-")
    )
      rmSync(f.dir, { recursive: true, force: true });
  }
}

function harness(f: Fixture, channel?: AgentChannel) {
  const adapter = new CodexAdapter(process.execPath);
  const events: AgentEvent[] = [];
  const run = (
    prompt: string,
    sessionId?: string,
    signal?: AbortSignal,
    confirmCommand?: ConfirmCommand,
  ) =>
    adapter.run(
      {
        cwd: f.dir,
        role: "implement",
        prompt,
        ...(channel && { channel }),
        ...(sessionId ? { sessionId } : {}),
        ...(confirmCommand ? { confirmCommand } : {}),
      },
      (event) => events.push(event),
      signal ?? AbortSignal.timeout(10_000),
    );
  return { events, run };
}

async function steering(f: Fixture, prompt: string, sessionId?: string) {
  const ready = Promise.withResolvers<Parameters<AgentChannel["connect"]>[0]>();
  const disconnect = vi.fn();
  const controller = new AbortController();
  const channel: AgentChannel = {
    connect(send) {
      ready.resolve(send);
      return disconnect;
    },
    post: vi.fn(),
  };
  const confirmCommand = vi.fn(async () => true);
  const invoke = vi.fn(async (_args: unknown) => ({ text: "received", success: true }));
  const answer = new CodexAdapter(process.execPath).run(
    {
      cwd: f.dir,
      role: prompt === "steer-implement" ? "implement" : "plan",
      prompt,
      sessionId,
      confirmCommand,
      channel,
      tools: [
        { spec: { type: "function", name: "note", description: "note", inputSchema: {} }, invoke },
      ],
    },
    () => {},
    AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
  );
  const send = await Promise.race([
    ready.promise,
    answer.then(() => {
      throw new Error("Turn ended before channel registration");
    }),
  ]);
  return { answer, send, disconnect, confirmCommand, invoke, controller };
}

describe("Codex turn isolation", () => {
  it.each(["plan", "implement"] as const)(
    "steers only the live %s turn and keeps its tool policy",
    async (role) => {
      await withFixture(async (f) => {
        const { send, disconnect, answer, invoke, confirmCommand } = await steering(
          f,
          "steer-" + role,
        );
        await send("追加说明");
        expect(await answer).toBe("current");
        const plan = role === "plan";
        expect(f.read("calls.json")).toMatchObject([
          { method: "initialize", params: { capabilities: { experimentalApi: true } } },
          {
            method: "thread/start",
            params: {
              sandbox: plan ? "read-only" : "workspace-write",
              dynamicTools: [{ name: "note" }],
            },
          },
          { method: "turn/start" },
          {
            method: "turn/steer",
            params: {
              threadId: "thread",
              expectedTurnId: "new",
              input: [{ type: "text", text: "追加说明", text_elements: [] }],
            },
          },
        ]);
        if (plan) {
          expect(invoke).toHaveBeenCalledExactlyOnceWith({ text: "reply" });
          expect(confirmCommand).not.toHaveBeenCalled();
        } else {
          expect(confirmCommand).toHaveBeenCalledOnce();
          expect(f.read("approval.json")).toEqual({ result: { decision: "accept" } });
        }
        expect(disconnect).toHaveBeenCalledOnce();
        await expect(send("too late")).rejects.toThrow();
      });
    },
    20_000,
  );

  it.each(["steer-error", "steer-wrong"])(
    "never replays an unconfirmed steer on resume (%s)",
    async (mode) => {
      await withFixture(async (f) => {
        const { send, answer, disconnect } = await steering(f, mode, "existing");
        await expect(send("one message")).rejects.toThrow();
        expect(await answer).toBe("original answer");
        expect(f.read("calls.json")).toMatchObject([
          { method: "initialize" },
          { method: "thread/resume", params: { threadId: "existing", sandbox: "read-only" } },
          {
            method: "turn/start",
            params: { sandboxPolicy: { type: "readOnly", networkAccess: false } },
          },
          { method: "turn/steer", params: { threadId: "existing", expectedTurnId: "new" } },
        ]);
        expect(disconnect).toHaveBeenCalledOnce();
      });
    },
    20_000,
  );

  it("disconnects and rejects an in-flight steer before interrupting the confirmed turn", async () => {
    await withFixture(async (f) => {
      const { send, answer, controller, disconnect } = await steering(f, "steer-wait");
      const pending = send("waiting");
      await vi.waitFor(() => expect(f.exists("calls.json")).toBe(true), { timeout: 3000 });
      controller.abort();
      expect(disconnect).toHaveBeenCalledOnce();
      await expect(pending).rejects.toThrow();
      await expect(answer).rejects.toMatchObject({
        kind: "interrupted",
        stopped: true,
        beforeTurn: false,
      });
      expect(f.read("interrupt.json")).toEqual({ threadId: "thread", turnId: "new" });
      expect(disconnect).toHaveBeenCalledOnce();
    });
  }, 20_000);

  it.each([
    "sample-ok",
    "sample-unsupported",
    "sample-stale",
    "sample-exhausted",
    "sample-timeout",
    "sample-denied",
    "sample-tool",
    "normal",
  ])(
    "isolates optional prediction sampling from the original reply (%s)",
    async (prompt) => {
      await withFixture(async (f) => {
        const receive = vi.fn();
        const confirmCommand = vi.fn(async () => true);
        const events: AgentEvent[] = [];
        const adapter = new CodexAdapter(process.execPath);
        const answer = await adapter.run(
          {
            cwd: f.dir,
            role: "implement",
            prompt,
            sessionId: "parent",
            confirmCommand,
            ...(prompt !== "normal" && {
              sample: { allowed: () => prompt !== "sample-denied", receive },
            }),
          },
          (event) => events.push(event),
          AbortSignal.timeout(12000),
        );
        expect(answer).toBe("ok");
        expect(usages(events)).toEqual([12]);
        expect(outputs(events)).toEqual([]);
        expect(confirmCommand).not.toHaveBeenCalled();
        const requested = !["sample-exhausted", "sample-denied", "normal"].includes(prompt);
        expect(f.exists("sample.json")).toBe(requested);
        if (requested) {
          expect(readFileSync(join(f.dir, "samples"), "utf8")).toBe("1");
          expect(f.read("sample.json")).toMatchObject({
            threadId: "parent",
            expectedTurnId: "new",
            disableMcp: true,
            prompt: expect.stringContaining("Do not use tools"),
          });
        }
        if (prompt === "sample-ok" || prompt === "sample-tool") {
          expect(receive).toHaveBeenCalledExactlyOnceWith(
            prompt === "sample-ok" ? "Test resume on Windows" : null,
            { input: 102, cachedInput: 90, output: 6, total: 108 },
          );
        } else expect(receive).not.toHaveBeenCalled();
      });
    },
    16000,
  );
  it("scopes both the quota probe and the turn to a named Codex home", async () => {
    await withFixture(async (f) => {
      const home = join(f.dir, "second");
      mkdirSync(home);
      // Windows TEMP can use an 8.3 alias. The child must receive the
      // canonical account directory, even when the configured path is short.
      const expectedHome = realpathSync.native(home);
      mkdirSync(process.env.CODEX_HOME!);
      writeFileSync(join(home, "config.toml"), 'model = "second-model"');
      const host = { env: { ...process.env, EKIDEN_CODEX_BIN: process.execPath } };
      const config = configSchema.parse({ accountPools: { codex: [{ id: "work", home }] } });
      expect(createAdapters(config, host)["codex-work"]).toBeUndefined();
      const account = createAdapters(config, { ...host, cruise: true })["codex-work"]!;
      expect(account.spec.billing.pool).toBe("codex-work");
      const probe = await account.probe(f.dir);
      expect(probe.models).toContain("second-model");
      expect(probe.quota.status).toBe("ok");
      expect(f.read("home.json")).toBe(expectedHome);
      rmSync(join(f.dir, "home.json"));
      expect(
        await account.run(
          { cwd: f.dir, role: "review", prompt: "normal", model: "second-model" },
          () => {},
          AbortSignal.timeout(10_000),
        ),
      ).toBe("ok");
      expect(f.read("home.json")).toBe(expectedHome);
      expect(process.env.CODEX_HOME).toBe(join(f.dir, "codex-home"));
    });
  }, 20000);

  it("pins a relative primary home before launching in another working directory", async () => {
    await withFixture(async (f) => {
      const home = join(f.dir, "second");
      mkdirSync(home);
      const env = { ...process.env, CODEX_HOME: ".", EKIDEN_CODEX_BIN: process.execPath };
      const expectedHome = realpathSync.native(".");
      const config = configSchema.parse({ accountPools: { codex: [{ id: "work", home }] } });
      const { codex } = createAdapters(config, { env, cruise: true });
      expect(codex!.spec.billing.pool).toBe("codex");
      await codex!.probe(f.dir);
      expect(f.read("home.json")).toBe(expectedHome);
      await codex!.run(
        { cwd: f.dir, role: "review", prompt: "normal" },
        () => {},
        AbortSignal.timeout(10_000),
      );
      expect(f.read("home.json")).toBe(expectedHome);
    });
  }, 20000);

  it.each(["launch", "recovery"])(
    "rejects a project alias of a local Codex account during cruise %s",
    async (mode) => {
      await withFixture(async (f) => {
        const store = new Store(join(f.dir, "state"));
        try {
          mkdirSync(process.env.CODEX_HOME!);
          const id = "codex-local-0123456789abcdef";
          const home = accountHome(store.directory, id, true);
          store.changeAccount({ provider: "codex", action: "add", label: "Work" }, id);
          const base = { codex: new CodexAdapter("unused") };
          const assemble = (path: string) => {
            const config = configSchema.parse({
              accountPools: { codex: [{ id: "alias", home: path }] },
              localAccounts: store.accounts(),
            });
            return mode === "launch"
              ? withCruiseAccounts(restoreAccounts(store, base, config), config)
              : restoreAccounts(store, withCruiseAccounts(base, config), config);
          };
          expect(() => assemble(home)).toThrow(/重复/);
          const distinct = join(f.dir, "other");
          mkdirSync(distinct);
          expect(Object.keys(assemble(distinct)).sort()).toEqual(["codex", "codex-alias", id]);
        } finally {
          store.close();
        }
      });
    },
  );

  it("rejects duplicated homes, aliases, invalid paths and agent shadowing", async () => {
    await withFixture(async () => {
      const home = process.env.CODEX_HOME!;
      mkdirSync(home);
      const profile = { id: "work", home };
      const accountPools = { codex: [profile] };
      expect(() =>
        createAdapters(configSchema.parse({ accountPools }), {
          cruise: true,
          env: { ...process.env, EKIDEN_CODEX_BIN: process.execPath },
        }),
      ).toThrow(/重复/);
      expect(() => configSchema.parse({ accountPools: { codex: [profile, profile] } })).toThrow();
      expect(() =>
        configSchema.parse({ accountPools: { codex: [{ id: "work", home: "." }] } }),
      ).toThrow();
      expect(() =>
        configSchema.parse({ accountPools, agents: { "codex-work": { command: ["x"] } } }),
      ).toThrow();
      expect(() =>
        configSchema.parse({ accountPools, agents: { codex: { command: ["x"] } } }),
      ).toThrow();
      expect(() =>
        configSchema.parse({ accountPools: { codex: [{ ...profile, token: "x" }] } }),
      ).toThrow();
    });
  });

  it("ignores a resumed thread's previous turn tokens until turn/start confirms the current turn", async () => {
    await withFixture(async (f) => {
      const { events, run } = harness(f);
      const answer = await run("stale-before-receipt", "existing");
      expect(answer).toBe("current");
      expect(usages(events)).toEqual([12]);
      expect(outputs(events)).toEqual([]);
    });
  }, 20000);

  it("keeps the current turn's notifications that arrive before the start receipt", async () => {
    await withFixture(async (f) => {
      const connect = vi.fn();
      const { events, run } = harness(f, { connect, post: vi.fn() });
      const answer = await run("current-before-receipt", "existing");
      expect(connect).not.toHaveBeenCalled();
      expect(answer).toBe("current");
      expect(outputs(events)).toEqual(["current "]);
      expect(usages(events)).toEqual([12]);
    });
  }, 20000);

  it("filters interleaved old and current notifications without losing or duplicating usage", async () => {
    await withFixture(async (f) => {
      const { events, run } = harness(f);
      const answer = await run("interleaved", "existing");
      expect(answer).toBe("current turn");
      expect(outputs(events)).toEqual(["current "]);
      expect(usages(events)).toEqual([12, 18]);
    });
  }, 20000);

  it("keeps current notifications that share the thread/resume receipt batch", async () => {
    await withFixture(async (f) => {
      const { events, run } = harness(f);
      const answer = await run("early-window", "early-window");
      expect(answer).toBe("current turn");
      expect(outputs(events)).toEqual(["current ", "turn "]);
      expect(usages(events)).toEqual([12, 18]);
    });
  }, 20000);

  it("filters a stale turn that shares the thread/resume receipt batch", async () => {
    await withFixture(async (f) => {
      const { events, run } = harness(f);
      const answer = await run("early-window-stale", "early-window-stale");
      expect(answer).toBe("current");
      expect(outputs(events)).toEqual([]);
      expect(usages(events)).toEqual([12]);
    });
  }, 20000);

  it("only delegates once when stale and duplicate calls precede the receipt", async () => {
    await withFixture(async (f) => {
      const invoke = vi.fn(async (_value: unknown) => ({ text: "done", success: true }));
      const adapter = new CodexAdapter(process.execPath);
      const result = await adapter.run(
        {
          cwd: f.dir,
          role: "implement",
          prompt: "tools",
          tools: [
            {
              spec: {
                type: "function",
                name: "delegate",
                description: "delegate",
                inputSchema: {},
              },
              invoke,
            },
          ],
        },
        () => {},
        AbortSignal.timeout(10_000),
      );
      expect(result).toBe("delegated");
      expect(invoke.mock.calls).toEqual([[{ turnId: "new" }]]);
      expect(f.read("tools.json")).toEqual({
        stale: false,
        current: true,
        repeat: true,
        cancelled: false,
      });
    });
  }, 20_000);

  it("freezes the answer and usage at completion even in the same read batch", async () => {
    await withFixture(async (f) => {
      const { events, run } = harness(f);
      expect(await run("after-completion")).toBe("final");
      expect(
        events.filter((event) => event.type === "usage").map((event) => event.usage.total),
      ).toEqual([12]);
      expect(events.filter((event) => event.type === "output")).toEqual([]);
    });
  }, 20_000);

  it("keeps the normal start path and its usage reporting unchanged", async () => {
    await withFixture(async (f) => {
      const { events, run } = harness(f);
      const answer = await run("normal");
      expect(answer).toBe("ok");
      expect(usages(events)).toEqual([12]);
    });
  }, 20000);

  it("does not let a stale terminal turn confirm that the current turn stopped", async () => {
    await withFixture(async (f) => {
      const { events, run } = harness(f);
      const controller = new AbortController();
      const pending = run("stale-terminal", "existing", controller.signal);
      await vi.waitFor(() => expect(events.some((event) => event.type === "progress")).toBe(true), {
        timeout: 5000,
      });
      controller.abort();
      await expect(pending).rejects.toMatchObject({
        kind: "interrupted",
        stopped: false,
        beforeTurn: false,
      });
      expect(f.read("interrupt.json")).toEqual({ threadId: "existing", turnId: "new" });
    });
  }, 20000);

  it.each(["replan", "no-stop"])(
    "waits for a real Codex stop and preserves progress (%s)",
    async (mode) => {
      await withFixture(async (f) => {
        const controller = new AbortController();
        const result = new CodexAdapter(process.execPath).run(
          { cwd: f.dir, role: "implement", prompt: mode },
          (event) => {
            if (event.type === "progress") controller.abort();
          },
          AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
        );
        await expect(result).rejects.toMatchObject({
          kind: "interrupted",
          stopped: mode === "replan",
          beforeTurn: false,
          response: "Added the parser. Tests still pending.",
        });
        expect(f.read("interrupt.json")).toEqual({ threadId: "thread", turnId: "new" });
      });
    },
    15_000,
  );

  it("declines a previous turn's approval request without failing the current turn", async () => {
    await withFixture(async (f) => {
      const { run } = harness(f);
      const asked: string[] = [];
      const answer = await run("stale-approval", "existing", undefined, async (request) => {
        asked.push(request.command);
        return true;
      });
      expect(answer).toBe("current");
      expect(asked).toEqual([]);
      expect(f.read("approval.json")).toEqual({ result: { decision: "decline" } });
    });
  }, 20000);

  it("does not present an approval that was resolved before the start receipt", async () => {
    await withFixture(async (f) => {
      const { events, run } = harness(f);
      const asked: string[] = [];
      const pending = run("resolved-before-receipt", "existing", undefined, async (request) => {
        asked.push(request.command);
        return true;
      });
      await vi.waitFor(() => expect(events.some((event) => event.type === "progress")).toBe(true), {
        timeout: 5000,
      });
      writeFileSync(join(f.dir, "finish"), "1");
      await expect(pending).resolves.toBe("current");
      expect(asked).toEqual([]);
      expect(f.exists("approval.json")).toBe(false);
    });
  }, 20000);

  it("drops buffered stale notifications when the start request fails", async () => {
    await withFixture(async (f) => {
      const { events, run } = harness(f);
      await expect(run("start-error", "existing")).rejects.toMatchObject({
        kind: "unknown",
        stopped: false,
        beforeTurn: false,
      });
      expect(usages(events)).toEqual([]);
      expect(f.exists("interrupt.json")).toBe(false);
    });
  }, 20000);
});
