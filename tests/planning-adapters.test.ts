import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, it, vi } from "vitest";

import { AcpAdapter } from "../src/adapters/acp.js";
import { CodexAdapter } from "../src/adapters/codex.js";
import { CodexTurn } from "../src/adapters/codex-turn.js";
import { OpenCodeAdapter } from "../src/adapters/opencode.js";
import { planningResources, planningTools } from "../src/adapters/planning-files.js";
import { ZCodeAdapter } from "../src/adapters/zcode.js";
import {
  AgentFailure,
  type AgentAdapter,
  type AgentEvent,
  type RunRequest,
} from "../src/adapters/types.js";
import { declaredSpec } from "../src/agents/registry.js";
import * as runner from "../src/process.js";

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function workspace(mode = "ok") {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "ekiden-planning-"));
  roots.push(root);
  const cwd = join(root, "repo");
  vi.stubEnv("CODEX_HOME", join(root, "codex"));
  mkdirSync(join(cwd, "src"), { recursive: true });
  writeFileSync(join(cwd, "mode"), mode);
  writeFileSync(join(cwd, "src/new.ts"), "untracked edit\nexport const value = 7\n");
  writeFileSync(join(cwd, "src/.env.local"), "private value");
  writeFileSync(join(cwd, "src/credentials.json"), "private value");
  writeFileSync(join(cwd, "src/huge"), "x".repeat(256 * 1024 + 1));
  mkdirSync(join(root, "private"));
  writeFileSync(join(root, "private/token"), "private value");
  linkSync(join(root, "private/token"), join(cwd, "hardlink"));
  symlinkSync(join(root, "private"), join(cwd, "external"), "junction");
  if (process.platform !== "win32") {
    symlinkSync(join(root, "private/token"), join(cwd, "link"));
    writeFileSync(join(cwd, "src/*"), "wildcard");
  }
  return cwd;
}

const planning = (cwd: string): RunRequest => ({
  cwd,
  role: "plan",
  prompt: "Explain the source",
  readOnlyPlanning: true,
});
const protocol = (cwd: string, name: string): unknown =>
  JSON.parse(readFileSync(join(cwd, name), "utf8"));
const refused = { kind: "configuration", stopped: true, beforeTurn: true };

it("restricts project inspection to regular files, including untracked edits, with no command interpretation", async () => {
  const cwd = workspace();
  writeFileSync(join(cwd, "src/binary"), Buffer.from([0, 255]));
  writeFileSync(join(cwd, "src/example.ts"), "api_key = hidden-value");
  const controller = new AbortController();
  const tools = planningTools(cwd, controller.signal);
  const invoke = (name: string, args: unknown) =>
    tools.find((tool) => tool.spec.name === name)!.invoke(args);
  const { resources, truncated } = await planningResources(cwd, controller.signal);
  expect(truncated).toBe(false);
  const partial = await planningResources(cwd, controller.signal, 1);
  expect(partial.truncated).toBe(true);
  expect(partial.resources.length).toBeLessThanOrEqual(2);
  expect(partial.resources.every((file) => resources.includes(file))).toBe(true);
  expect(resources).toContain("src/new.ts");
  for (const path of [
    "../private/token",
    "src/.env.local",
    "src/credentials.json",
    "src/huge",
    "hardlink",
    "external/token",
    "link",
    "src/*",
    "C:\\path",
    ".git/config",
    join(cwd, "src/new.ts"),
  ]) {
    expect(resources).not.toContain(path);
    expect(await invoke("read_file", { path })).toMatchObject({ success: false });
  }
  expect(await invoke("read_file", { path: "src/new.ts", command: "unexpected" })).toMatchObject({
    success: false,
  });
  expect(await invoke("read_file", { path: "src/binary" })).toMatchObject({ success: false });
  expect(await invoke("read_file", { path: "src/new.ts", startLine: 2 })).toEqual({
    success: true,
    text: "2: export const value = 7\n3: \n",
  });
  expect((await invoke("list_directory", { directory: "src" })).text).toContain("src/new.ts");
  expect((await invoke("list_directory", { directory: "." })).text).toContain("src/");
  expect(await invoke("search_code", { query: "private value" })).toEqual({
    success: true,
    text: "(empty)",
  });
  expect((await invoke("search_code", { query: "const value" })).text).toContain("src/new.ts:2");
  expect((await invoke("read_file", { path: "src/example.ts" })).text).not.toContain(
    "hidden-value",
  );
  controller.abort();
  expect((await invoke("read_file", { path: "src/new.ts" })).success).toBe(false);
});

it("rejects an unsupported adapter or a mixed writer request before launching anything", async () => {
  const request = planning(workspace());
  const acp = new AcpAdapter({
    command: ["not-an-agent"],
    permission: "allow",
    spec: declaredSpec("codex", { command: ["not-an-agent"] }),
  });
  for (const adapter of [acp, new ZCodeAdapter("not-an-agent")] as AgentAdapter[]) {
    expect(adapter.spec.capabilities.readOnlyPlanning).toBeFalsy();
    await expect(adapter.run(request, vi.fn(), AbortSignal.timeout(1000))).rejects.toMatchObject(
      refused,
    );
  }
  const overrides: Partial<RunRequest>[] = [
    { role: "implement" },
    { sessionId: "writer" },
    { channel: { connect: vi.fn() } },
    { tools: [] },
    { confirmCommand: vi.fn() },
    { onCommandSuccess: vi.fn() },
    { sample: { allowed: vi.fn(), receive: vi.fn() } },
  ];
  for (const adapter of [new CodexAdapter("not-an-agent"), new OpenCodeAdapter("not-an-agent")]) {
    expect(adapter.spec.capabilities.readOnlyPlanning).toBe(true);
    for (const input of overrides) {
      await expect(
        adapter.run({ ...request, ...input }, vi.fn(), AbortSignal.timeout(1000)),
      ).rejects.toMatchObject(refused);
    }
  }
});

const codexServer = String.raw`
const { readFileSync, writeFileSync } = require("node:fs");
const mode = readFileSync("mode","utf8");
const send = (message) => console.log(JSON.stringify(message));
const save = (name, data) => writeFileSync(name, JSON.stringify(data));
save("args", process.argv.slice(2));
const threadId = "plan", turnId = "t";
function use(id, tool, path="src/new.ts") {
  send({ id, method:"item/tool/call", params:{ threadId, turnId, callId:id, tool, arguments:{path} } });
}
function finish() {
  send({ method:"item/completed", params:{threadId,turnId,item:{id:"m",type:"agentMessage",text:"done"}} });
  send({ method:"turn/completed", params:{threadId,turn:{id:turnId,status:"completed"}} });
}
require("node:readline").createInterface({input:process.stdin}).on("line", line=>{
  const {id, method, params, result} = JSON.parse(line);
  if (!id) return;
  const reply = result => send({id,result});
  if (id === "read") { save(id,result); return use("denied","read_file","src/.env.local"); }
  if (id === "denied") { save(id,result); return use("delegate","delegate"); }
  if (id === "delegate") {
    save(id,result);
    if (mode === "approval") return send({id:"grant",method:"item/fileChange/requestApproval",params:{}});
    return finish();
  }
  if (id === "grant") { save(id,result); return finish(); }
  if (method === "account/read") return reply({account:{type:"chatgpt"}});
  if (method === "account/rateLimits/read") return reply({rateLimits:{primary:{usedPercent:10}}});
  if (method === "model/list") return reply({data:[{model:"mock",isDefault:true}]});
  if (method === "thread/start" || method === "thread/resume") {
    save("thread",params);
    return reply({
      modelProvider:"openai", isolatedDynamicTools:mode!=="legacy", approvalPolicy:"never",
      sandbox:{type:"readOnly",networkAccess:mode==="network"},
      thread:{id:threadId,ephemeral:mode!=="persistent",environments:mode==="local"?["local"]:[]}
    });
  }
  if (method === "turn/start") {
    save("turn",params);
    reply({turn:{id:turnId,status:"inProgress"}});
    return use("read","read_file");
  }
  reply({});
});
`;

const isolatedCodex = ["--listen", "stdio://", "--disable", "hooks", "--disable", "plugins"];

it("disables Codex hooks and plugins during planning preflight without opening a thread", async () => {
  const cwd = workspace();
  writeFileSync(join(cwd, "app-server"), codexServer);
  const adapter: AgentAdapter = new CodexAdapter(process.execPath);
  const status = await adapter.probe(cwd, AbortSignal.timeout(10_000), { readOnlyPlanning: true });
  expect(status.authenticated).toBe(true);
  expect(protocol(cwd, "args")).toEqual(isolatedCodex);
  expect(existsSync(join(cwd, "thread"))).toBe(false);
  expect(existsSync(join(cwd, "turn"))).toBe(false);
  await adapter.probe(cwd);
  expect(protocol(cwd, "args")).toEqual(["--listen", "stdio://"]);
});

function checkoutFailure(mode: string) {
  const stopped = mode !== "unconfirmed";
  const kind = !stopped ? "unknown" : mode === "abort" ? "interrupted" : "permission";
  return { kind, stopped, beforeTurn: true };
}

it.each(["start", "resume", "during startup", "no instructions", "abort", "unconfirmed"])(
  "guards Codex instructions and user input after quota and thread setup (%s)",
  async (mode) => {
    const cwd = workspace();
    writeFileSync(join(cwd, "app-server"), codexServer);
    const controller = new AbortController();
    const order: string[] = [];
    const events: AgentEvent[] = [];
    const result = new CodexAdapter(process.execPath).run(
      {
        cwd,
        role: "implement",
        prompt: "private request",
        ...(mode === "resume" && { sessionId: "plan" }),
        ...(mode !== "no instructions" && { instructions: "private handoff" }),
        checkQuota: () => order.push("quota"),
        beforeSubmit: async () => {
          await Promise.resolve();
          const ready = existsSync(join(cwd, "thread"));
          order.push(ready ? "prompt" : "instructions");
          if (!ready && mode === "during startup") return;
          if (mode === "abort") return controller.abort();
          if (mode === "unconfirmed") {
            controller.abort();
            throw new runner.ProcessStopped(false);
          }
          throw new AgentFailure("permission", "checkout changed");
        },
      },
      (event) => events.push(event),
      AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
    );
    await expect(result).rejects.toMatchObject(checkoutFailure(mode));
    const started = mode === "during startup" || mode === "no instructions";
    expect(order).toEqual([
      "quota",
      ...(mode === "no instructions" ? [] : ["instructions"]),
      ...(started ? ["prompt"] : []),
    ]);
    expect(existsSync(join(cwd, "thread"))).toBe(started);
    expect(existsSync(join(cwd, "turn"))).toBe(false);
    expect(events.some((event) => event.type === "session")).toBe(false);
  },
);

it.each(["ok", "approval", "legacy", "network", "persistent", "local"])(
  "requires an isolated Codex host before any user input (%s)",
  async (mode) => {
    const cwd = workspace(mode);
    writeFileSync(join(cwd, "app-server"), codexServer);
    const events: AgentEvent[] = [];
    const result = new CodexAdapter(process.execPath).run(
      { ...planning(cwd), model: "mock" },
      (event) => events.push(event),
      AbortSignal.timeout(10_000),
    );
    if (mode === "ok") await expect(result).resolves.toBe("done");
    else if (mode === "approval") {
      await expect(result).rejects.toMatchObject({ kind: "permission", stopped: true });
      expect(protocol(cwd, "grant")).toEqual({ decision: "decline" });
    } else {
      await expect(result).rejects.toMatchObject(refused);
      expect(existsSync(join(cwd, "turn"))).toBe(false);
      return;
    }
    expect(protocol(cwd, "args")).toEqual(isolatedCodex);
    expect(protocol(cwd, "thread")).toMatchObject({
      sandbox: "read-only",
      approvalPolicy: "never",
      ephemeral: true,
      isolatedDynamicTools: true,
      environments: [],
      baseInstructions: expect.any(String),
      developerInstructions: expect.any(String),
      dynamicTools: [{ name: "list_directory" }, { name: "read_file" }, { name: "search_code" }],
    });
    expect(protocol(cwd, "turn")).toMatchObject({
      sandboxPolicy: { type: "readOnly", networkAccess: false },
    });
    expect(protocol(cwd, "read")).toMatchObject({
      success: true,
      contentItems: [{ text: expect.stringContaining("untracked edit") }],
    });
    expect(protocol(cwd, "denied")).toMatchObject({ success: false });
    expect(protocol(cwd, "delegate")).toMatchObject({ success: false });
    expect(events.filter((event) => event.type === "progress")).toEqual([
      { type: "progress", text: "Codex tool read_file", inspection: true },
    ]);
    expect(events.some((event) => event.type === "session")).toBe(false);
  },
  15_000,
);

it.each(["cancelled", "resolved", "error", "completed"])(
  "discards late Codex inspection results (%s)",
  async (mode) => {
    const cwd = workspace();
    const stop = new AbortController();
    const events: AgentEvent[] = [];
    const read = planningTools(cwd, stop.signal).find((tool) => tool.spec.name === "read_file")!;
    const pending = Promise.withResolvers<{ text: string; success: boolean }>();
    const turn = new CodexTurn(
      { ...planning(cwd), tools: [{ spec: read.spec, invoke: () => pending.promise }] },
      (event) => events.push(event),
      stop.signal,
    );
    const threadId = "thread";
    const turnId = "turn";
    turn.accept(threadId, { turn: { id: turnId, status: "inProgress" } }, vi.fn());
    const call = turn.tool(
      { threadId, turnId, callId: "read", tool: "read_file", arguments: { path: "src/new.ts" } },
      0,
    );
    if (mode === "cancelled") stop.abort();
    if (mode === "resolved")
      turn.receive({ method: "serverRequest/resolved", params: { threadId, requestId: 0 } });
    if (mode === "error")
      turn.receive({ method: "error", params: { threadId, turnId, willRetry: false, error: {} } });
    if (mode === "completed")
      turn.receive({
        method: "turn/completed",
        params: { threadId, turn: { id: turnId, status: "completed" } },
      });
    pending.resolve({ success: true, text: "late read" });
    await call;
    turn.close();
    expect(events).toEqual([]);
  },
);

const openCodeServer = String.raw`
const { existsSync, readFileSync, writeFileSync } = require("node:fs");
const mode = readFileSync("mode", "utf8");
const first = !existsSync("config");
const save = (name, value) => writeFileSync(name, JSON.stringify(value));
const config = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT);
if (process.env.OPENCODE_DISABLE_PROJECT_CONFIG !== "1" ||
    process.env.OPENCODE_CONFIG_PROJECT_DISABLE !== "1" ||
    process.env.OPENCODE_DISABLE_CLAUDE_CODE !== "1" ||
    !["plugin.use","mcp.use","skill.use"].every(action =>
      config.policies.some(rule => rule.action === action && rule.resource === "*" && rule.effect === "deny")))
  save("unsafe",true);
save("config",config);
let events, sessionID, loading = true;
const server = require("node:http").createServer(async(req,res)=>{
  const path = new URL(req.url,"http://localhost").pathname;
  const send = data => res.end(JSON.stringify({data}));
  const emit = (type,data) => events.write("data: "+JSON.stringify({type,data:{sessionID,...data}})+"\n\n");
  if (path === "/api/plugin") {
    if (loading) { loading = false; return send([]); }
    return send([{source:{type:mode==="plugin"?"external":"builtin"}}]);
  }
  if (path === "/api/mcp") return send(mode==="mcp"?[{}]:[]);
  if (path === "/api/experimental/usage/limits") {
    save("quota",true);
    return send(null);
  }
  if (path === "/api/model") {
    save("catalog",true);
    if (mode==="retry" && first) return send([]);
    return send([{providerID:"opencode-go",id:"mock"}]);
  }
  if (path === "/api/event") {
    save("handshake",true);
    events = res;
    res.writeHead(200,{"Content-Type":"text/event-stream"});
    return emit("server.connected");
  }
  if (req.method === "DELETE") {save("deleted",path); return send({});}
  let body = "";
  for await (const part of req) body+=part;
  const input = JSON.parse(body);
  if (path === "/api/session") {
    save("session",input);
    sessionID = mode === "writer" ? "ses_writer" : input.id;
    if (mode === "writable") input.permissions.push({action:"edit",effect:"allow",resource:"*"});
    return send({id:sessionID,permissions:mode==="legacy"?undefined:input.permissions});
  }
  if (path.endsWith("/prompt")) {
    save("prompt",input);
    send({id:input.id});
    emit("session.inbox.delivered",{inboxID:input.id});
    // Native v2 emits input.started and called even for disabled tools.
    for (const [id,name] of [["a","read"],["b","shell"],["c","read"]]) {
      const call={id,assistantMessageID:"msg_1"};
      emit("session.tool.input.started",{...call,name});
      emit("session.tool.called",{...call,executed:false});
      emit("session.tool.success",{...call,assistantMessageID:"foreign"});
      emit("session.tool.success",{...call,sessionID:"foreign"});
      emit(id==="a"?"session.tool.success":"session.tool.failed",call);
      emit("session.tool.success",call); // duplicate or late success
    }
    emit("session.tool.input.started",{assistantMessageID:"msg_1",id:"d",name:"read"});
    emit("session.tool.success",{assistantMessageID:"msg_1",id:"d",error:{type:"denied"}});
    emit("session.text.ended",{text:"done"});
    return emit("session.execution.succeeded");
  }
  send({});
});
server.listen(0,"127.0.0.1",()=>console.log(JSON.stringify({url:"http://127.0.0.1:"+server.address().port})));
`;

function openCode(mode: string) {
  const cwd = workspace(mode);
  writeFileSync(join(cwd, "serve"), openCodeServer);
  const version = vi.spyOn(runner, "runCommand").mockResolvedValue({
    code: 0,
    stderr: "",
    stdout: Buffer.from("opencode v" + (mode === "old-version" ? "2.2.2" : "2.6.4")),
  });
  const existing = { action: "provider.use", resource: "other", effect: "deny" };
  const config = join(cwd, ".config");
  mkdirSync(join(config, "opencode"), { recursive: true });
  if (mode === "global-allow")
    writeFileSync(
      join(config, "opencode", "opencode.jsonc"),
      '{"policies":[{"action":"plugin.use","resource":"*","effect":"allow"},]}',
    );
  const adapter = new OpenCodeAdapter(process.execPath, undefined, {
    ...process.env,
    XDG_CONFIG_HOME: config,
    OPENCODE_CONFIG_CONTENT: JSON.stringify({ policies: [existing] }),
  });
  return { cwd, adapter, version, existing };
}

it.each(["denied", "abort", "unexpected", "unconfirmed"])(
  "guards OpenCode input after inline quota and the session handshake (%s)",
  async (mode) => {
    const { cwd, adapter } = openCode("ok");
    const controller = new AbortController();
    const order: string[] = [];
    const result = adapter.run(
      {
        ...planning(cwd),
        instructions: "private handoff",
        checkQuota: () => order.push("quota"),
        beforeSubmit: async () => {
          await Promise.resolve();
          order.push(existsSync(join(cwd, "handshake")) ? "ready" : "too early");
          if (mode === "abort") return controller.abort();
          if (mode === "unconfirmed") {
            controller.abort();
            throw new runner.ProcessStopped(false);
          }
          if (mode === "unexpected") throw new Error("network error");
          throw new AgentFailure("permission", "checkout changed");
        },
      },
      vi.fn(),
      AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
    );
    await expect(result).rejects.toMatchObject(checkoutFailure(mode));
    expect(order).toEqual(["quota", "ready"]);
    expect(existsSync(join(cwd, "prompt"))).toBe(false);
    expect(existsSync(join(cwd, "deleted"))).toBe(true);
  },
  15_000,
);

it.each(["ok", "plugin", "mcp", "old-version", "global-allow", "retry"])(
  "isolates OpenCode preflight before any account or session work (%s)",
  async (mode) => {
    const { cwd, adapter, version } = openCode(mode);
    const status = adapter.probe(cwd, AbortSignal.timeout(20_000), { readOnlyPlanning: true });
    if (mode === "ok" || mode === "retry") {
      await expect(status).resolves.toMatchObject({
        authenticated: true,
        models: ["opencode-go/mock"],
      });
      expect(version).toHaveBeenCalledTimes(mode === "retry" ? 2 : 1);
      for (const call of version.mock.calls) {
        expect(call[5]?.OPENCODE_DISABLE_PROJECT_CONFIG).toBe("1");
      }
    } else {
      await expect(status).rejects.toMatchObject(refused);
      expect(existsSync(join(cwd, "quota"))).toBe(false);
      expect(existsSync(join(cwd, "catalog"))).toBe(false);
      if (mode === "old-version" || mode === "global-allow")
        expect(existsSync(join(cwd, "config"))).toBe(false);
    }
    expect(existsSync(join(cwd, "unsafe"))).toBe(false);
    expect(existsSync(join(cwd, "session"))).toBe(false);
    expect(existsSync(join(cwd, "prompt"))).toBe(false);
  },
  25_000,
);

it.each(["ok", "plugin", "mcp", "writable", "legacy", "writer", "old-version", "global-allow"])(
  "enforces OpenCode host policy and exact per-session restrictions (%s)",
  async (mode) => {
    const { cwd, adapter, existing } = openCode(mode);
    const events: AgentEvent[] = [];
    const result = adapter.run(
      { ...planning(cwd), role: "review", model: "opencode-go/mock" },
      (event) => events.push(event),
      AbortSignal.timeout(10_000),
    );
    if (mode !== "ok") {
      await expect(result).rejects.toMatchObject(refused);
      expect(existsSync(join(cwd, "prompt"))).toBe(false);
      if (mode === "writer") expect(existsSync(join(cwd, "deleted"))).toBe(false);
      if (mode === "old-version" || mode === "global-allow")
        expect(existsSync(join(cwd, "config"))).toBe(false);
      return;
    }
    await expect(result).resolves.toBe("done");
    expect(protocol(cwd, "config")).toMatchObject({
      policies: [
        existing,
        ...["plugin.use", "mcp.use", "skill.use"].map((action) => ({
          action,
          resource: "*",
          effect: "deny",
        })),
      ],
    });
    const session = protocol(cwd, "session") as {
      id: string;
      permissions: { action: string; effect: string; resource: string }[];
    };
    expect(session.permissions[0]).toEqual({ action: "*", effect: "deny", resource: "*" });
    for (const rule of session.permissions.slice(1)) {
      expect(rule).toMatchObject({ action: "read", effect: "allow" });
      expect(rule.resource).not.toMatch(/\*|[?]|link|external|\.env|credentials|huge/);
    }
    expect(session.permissions.map((rule) => rule.resource)).toContain("src/new.ts");
    expect(events.some((event) => event.type === "session")).toBe(false);
    expect(events.filter((event) => event.type === "progress")).toEqual([
      { type: "progress", text: "OpenCode tool read", inspection: true },
    ]);
    expect(protocol(cwd, "deleted")).toBe("/api/session/" + session.id);
  },
  15_000,
);
