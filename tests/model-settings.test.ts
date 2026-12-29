import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { TimerOptions } from "node:timers";
import type * as TimerPromises from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";

import { CodexAdapter } from "../src/adapters/codex.js";
import { OpenCodeAdapter } from "../src/adapters/opencode.js";
import type { RunRequest } from "../src/adapters/types.js";
import { ACP_CATALOG } from "../src/agents/acp-catalog.js";
import { declaredAcpAdapters } from "../src/runtime.js";
import { registered, type Unregistered } from "./helpers/agents.js";
import { DesktopController } from "../src/desktop/controller.js";
import { createGitProject } from "../src/desktop/project.js";
import { Store } from "../src/store.js";
import * as commands from "../src/process.js";

// Keep HTTP, process lifetimes and cleanup deadlines real. Advance only the
// plugin polling clock while this test is exercising empty model catalogs.
vi.mock("node:timers/promises", async (importOriginal) => {
  const timers = await importOriginal<typeof TimerPromises>();
  return {
    ...timers,
    async setTimeout<T>(ms: number, value: T, options?: TimerOptions) {
      if (!vi.isFakeTimers() || options?.ref === false)
        return timers.setTimeout(ms, value, options);
      options?.signal?.throwIfAborted();
      vi.advanceTimersByTime(ms);
      return value;
    },
  };
});

function fixture() {
  const parent = realpathSync(tmpdir());
  const dir = mkdtempSync(join(parent, "orch-model-settings-"));
  const put = (path: string, text: string) => writeFileSync(join(dir, path), text, "utf8");
  const read = (path: string): unknown => JSON.parse(readFileSync(join(dir, path), "utf8"));
  const remove = () => {
    if (dirname(dir) === parent && basename(dir).startsWith("orch-model-settings-"))
      rmSync(dir, { recursive: true, force: true });
  };
  return { dir, put, read, remove };
}

describe("model settings", () => {
  it("only gives registered tools their own bundled marks, even when names overlap", async () => {
    const f = fixture();
    const catalog = ACP_CATALOG.find((entry) => entry.id === "claude")!;
    const controller = new DesktopController(new Store(f.dir), {
      codex: new CodexAdapter(),
      ...declaredAcpAdapters({
        [catalog.id]: { command: catalog.command, label: "项目助手" },
        opencode: { command: ["opencode"], label: "OpenCode" },
        cursor: { command: ["other", "acp"], label: "Cursor" },
        local: { command: ["local"], label: "Codex" },
      }),
    });
    try {
      const { agents } = controller.view();
      expect(Object.fromEntries(agents.map(({ id, mark }) => [id, mark]))).toStrictEqual({
        codex: "codex",
        claude: "claude",
        opencode: undefined,
        cursor: undefined,
        local: undefined,
      });
      const sprite = readFileSync(new URL("../desktop/agent-marks.svg", import.meta.url), "utf8");
      for (const { mark } of agents) if (mark) expect(sprite).toContain(`id="${mark}"`);
    } finally {
      await controller.close();
      f.remove();
    }
  });

  it("rechecks a stalled Go plugin, preserves explicit denial and never treats a healthy quota as a missing account", async () => {
    const f = fixture();
    vi.useFakeTimers({ toFake: ["Date"] });
    const version = vi.spyOn(commands, "runCommand").mockResolvedValue({
      code: 0,
      stdout: Buffer.from("opencode v2.4.1\n"),
      stderr: "",
    });
    try {
      f.put(
        "serve",
        String.raw`
const http=require("node:http");
const fs=require("node:fs");
const counter=fs.existsSync("starts")?Number(fs.readFileSync("starts","utf8"))+1:1;
fs.writeFileSync("starts",String(counter));
const supplied=fs.existsSync("limits.json");
const server=http.createServer((req,res)=>{
 const path=new URL(req.url,"http://localhost").pathname;
 const send=value=>{res.setHeader("Content-Type","application/json");res.end(JSON.stringify({data:value}));};
 if(path==="/api/experimental/usage/limits"){
   if(counter===3){res.statusCode=401;return send(null);}
   if(supplied)return send(JSON.parse(fs.readFileSync("limits.json","utf8")));
   const win={percent:10};
   return send(counter===1?null:{go:{rolling:win,weekly:win,monthly:win}});
 }
 if(path==="/api/model")return send(counter===2||supplied?[{providerID:"opencode-go",id:"glm"}]:[]);
 fs.writeFileSync("unexpected",path);
 res.statusCode=404;send(null);
});
process.stdin.on("end",()=>{server.close();server.closeAllConnections()}).resume();
server.listen(0,"127.0.0.1",()=>console.log(JSON.stringify({url:"http://127.0.0.1:"+server.address().port})));
`,
      );
      const adapter = new OpenCodeAdapter(process.execPath);
      await expect(adapter.probe(f.dir)).resolves.toMatchObject({
        authenticated: true,
        models: ["opencode-go/glm"],
      });
      expect(f.read("starts")).toBe(2);
      const beforeDenial = Date.now();
      await expect(adapter.probe(f.dir)).rejects.toMatchObject({ kind: "auth" });
      expect(f.read("starts")).toBe(3);
      expect(Date.now()).toBe(beforeDenial);
      await expect(adapter.probe(f.dir)).rejects.toMatchObject({
        kind: "transport",
        quota: { status: "ok" },
        beforeTurn: true,
        stopped: true,
      });
      expect(f.read("starts")).toBe(4);
      expect(Date.now()).toBeGreaterThan(beforeDenial);
      f.put("limits.json", "null");
      const missing = await adapter.probe(f.dir);
      expect(missing).toMatchObject({
        authenticated: true,
        quota: { status: "unknown", issue: { login: true } },
      });
      f.put("limits.json", JSON.stringify({ workspace: { id: "test" } }));
      const unsubscribed = await adapter.probe(f.dir);
      expect(unsubscribed.quota.issue?.message).toContain("订阅");
      expect(unsubscribed.quota.issue?.login).toBeUndefined();
      f.put("limits.json", JSON.stringify({ go: { monthly: { percent: "bad" } } }));
      const invalid = await adapter.probe(f.dir);
      expect(invalid.quota.issue?.message).toContain("无法识别");
      expect(invalid.quota.issue?.login).toBeUndefined();
      expect(existsSync(join(f.dir, "unexpected"))).toBe(false);
    } finally {
      vi.useRealTimers();
      version.mockRestore();
      f.remove();
    }
  }, 65000);
  it("keeps chosen models for coordinator, worker and follow-up and persists project defaults", async () => {
    const f = fixture();
    const dir = await createGitProject(f.dir, "project", AbortSignal.timeout(20000));
    const state = join(f.dir, "state");
    const codexRuns: RunRequest[] = [];
    const goRuns: RunRequest[] = [];
    const codex: Unregistered = {
      probe: async () => ({
        version: "fixture",
        authenticated: true,
        models: ["sol", "luna"],
        quota: { status: "ok", windows: [] },
      }),
      run: async (request, emit) => {
        codexRuns.push(request);
        emit({ type: "session", id: "codex-session" });
        expect(request.sessionId).toBeUndefined();
        expect(request.readOnlyPlanning).toBe(true);
        return JSON.stringify({ kind: "quick", summary: "Update README" });
      },
    };
    const opencode: Unregistered = {
      probe: async () => ({
        version: "2",
        authenticated: true,
        models: ["opencode-go/glm"],
        quota: { status: "ok", windows: [] },
      }),
      run: async (request, emit) => {
        goRuns.push(request);
        emit({ type: "session", id: "worker-session" });
        return JSON.stringify({ kind: "done", answer: "Worker done" });
      },
    };
    const make = () =>
      new DesktopController(new Store(state), registered({ codex, opencode, zcode: opencode }));
    let controller = make();
    const settings = {
      models: { codex: "sol", opencode: "opencode-go/glm" },
      efforts: { codex: "ultra", opencode: "high" },
    };
    try {
      await controller.select(dir);
      expect(() => controller.saveModelDefaults({ root: f.dir, settings })).toThrow(/切换/);
      expect(controller.saveModelDefaults({ root: dir, settings }).modelSettings).toEqual(settings);
      const first = await controller.start({ task: "First", primary: "auto" });
      await vi.waitFor(() => expect(controller.detail(first).status).toBe("succeeded"), {
        timeout: 5000,
      });
      expect(codexRuns[0]).toMatchObject({ model: "sol", effort: "ultra" });
      expect(goRuns[0]).toMatchObject({ model: "opencode-go/glm", effort: "high" });
      const next = await controller.start({
        task: "Switch model",
        primary: "auto",
        followUp: first,
        modelSettings: {
          ...settings,
          models: { ...settings.models, codex: "luna" },
          efforts: { ...settings.efforts, codex: "max" },
        },
      });
      await vi.waitFor(() => expect(controller.detail(next).status).toBe("succeeded"), {
        timeout: 5000,
      });
      expect(codexRuns[1]).toMatchObject({ role: "plan", model: "luna", effort: "max" });
      expect(codexRuns[1]?.sessionId).toBeUndefined();
      expect(goRuns[1]).toMatchObject({
        role: "implement",
        sessionId: "worker-session",
        model: "opencode-go/glm",
        effort: "high",
      });
      expect(controller.detail(next).modelSettings).toMatchObject({
        models: { codex: "luna" },
        efforts: { codex: "max" },
      });
      await controller.close();
      controller = make();
      await controller.select(dir);
      expect(controller.view().modelSettings).toEqual(settings);
      expect(controller.detail(next).modelSettings.models.codex).toBe("luna");
    } finally {
      await controller.close();
      f.remove();
    }
  }, 30000);

  it("overrides stale CLI defaults on both new and resumed turns and rejects invalid pins before submission", async () => {
    const f = fixture();
    const previousHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = join(f.dir, "empty-codex-home");
    try {
      f.put(
        "app-server",
        String.raw`
const {writeFileSync}=require("node:fs");
const rl=require("node:readline").createInterface({input:process.stdin});
function send(x){console.log(JSON.stringify(x));}
rl.on("line",line=>{
 const {id,method,params}=JSON.parse(line);if(!id)return;
 const respond=(result)=>send({id,result});
 if(method==="initialize") return respond({});
 if(method==="account/read") return respond({account:{type:"chatgpt"}});
 if(method==="model/list") return respond(params.cursor==="next"
   ? {data:[{model:"gpt-6.2-sol",isDefault:true,defaultReasoningEffort:"low",supportedReasoningEfforts:[{reasoningEffort:"low"}]}]}
   : {data:[{model:"gpt-6-luna",supportedReasoningEfforts:[{reasoningEffort:"max"}]},{model:"gpt-6.3-astra",hidden:true}],nextCursor:"next"});
 if(method==="thread/resume"||method==="thread/start") {
   writeFileSync("thread.json",JSON.stringify(params));
   return respond({modelProvider:"openai",model:params.model||"gpt-6.3-astra",thread:{id:params.threadId||"new"}});
 }
 if(method==="turn/start") {
   writeFileSync("turn.json",JSON.stringify(params));
   const text=params.input[0].text;
   const error={codexErrorInfo:"modelNotFound",message:"The model is not supported when using Codex with a ChatGPT account.",additionalDetails:"private"};
   if(text==="immediate") return respond({turn:{id:"turn",status:"failed",error}});
   respond({turn:{id:"turn",status:"inProgress"}});
   if(text==="rejected"||text==="notification"){
     if(text==="notification"){
       for(const [threadId,turnId,willRetry] of [[params.threadId,"turn",false],["other","turn",false],[params.threadId,"turn",true]]) {
         send({method:"error",params:{threadId,turnId,willRetry,error:threadId===params.threadId&&!willRetry?error:{message:"unrelated"}}});
       }
     }
     send({method:"turn/completed",params:{threadId:params.threadId,turn:{id:"turn",status:"failed",error:text==="rejected"?error:null}}});
     return;
   }
   send({method:"item/completed",params:{threadId:params.threadId,turnId:"turn",item:{id:"message",type:"agentMessage",text:"ok"}}});
   send({method:"turn/completed",params:{threadId:params.threadId,turn:{id:"turn",status:"completed"}}});
   return;
 }
 respond({});
});
`,
      );
      const adapter = new CodexAdapter(process.execPath);
      const run = (options: Partial<RunRequest>) =>
        adapter.run(
          { cwd: f.dir, role: "implement", prompt: "你好", ...options },
          () => {},
          AbortSignal.timeout(10000),
        );
      await expect(run({ model: "gpt-6-luna", effort: "ultra" })).rejects.toMatchObject({
        kind: "configuration",
        beforeTurn: true,
        message: expect.stringContaining("ultra"),
      });
      expect(existsSync(join(f.dir, "thread.json"))).toBe(false);
      expect(existsSync(join(f.dir, "turn.json"))).toBe(false);
      await expect(run({ model: "gpt-6.3-astra" })).resolves.toBe("ok");
      expect(f.read("thread.json")).toMatchObject({ model: "gpt-6.3-astra" });
      expect(f.read("turn.json")).toMatchObject({ model: "gpt-6.3-astra" });
      for (const options of [{}, { sessionId: "existing" }]) {
        await expect(run(options)).resolves.toBe("ok");
        expect(f.read("thread.json")).toMatchObject({ model: "gpt-6.2-sol" });
        expect(f.read("turn.json")).toMatchObject({ model: "gpt-6.2-sol", effort: "low" });
      }
      await expect(
        run({ model: "gpt-6-luna", effort: "max", sessionId: "existing" }),
      ).resolves.toBe("ok");
      expect(f.read("thread.json")).toMatchObject({ model: "gpt-6-luna", threadId: "existing" });
      expect(f.read("turn.json")).toMatchObject({
        model: "gpt-6-luna",
        effort: "max",
        threadId: "existing",
      });
      for (const prompt of ["rejected", "notification", "immediate"]) {
        await expect(run({ prompt })).rejects.toMatchObject({
          kind: "configuration",
          beforeTurn: false,
          stopped: true,
          message: expect.stringMatching(/gpt-6\.2-sol.*模型设置/),
        });
      }
    } finally {
      if (previousHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousHome;
      f.remove();
    }
  }, 20000);

  it("sends the model variant when OpenCode starts or resumes and rejects unavailable variants before prompting", async () => {
    const f = fixture();
    try {
      f.put(
        "serve",
        String.raw`
const http=require("node:http");
const {writeFileSync}=require("node:fs");
let events, lastId;
const server=http.createServer(async (req,res)=>{
 const path=new URL(req.url,"http://localhost").pathname;
 const send=value=>{res.setHeader("Content-Type","application/json");res.end(JSON.stringify({data:value}));};
 if(path==="/api/model")return send([{providerID:"opencode-go",id:"glm",variants:[{id:"high"}]}]);
 if(path==="/api/session/active")return send({});
 if(path==="/api/session/session/message")return send([
   {id:"idle",type:"idle",outcome:"failed",error:{type:"provider.transport",message:"websocket_connection_limit_reached"}},
   {id:lastId,type:"user"},
 ]);
 if(path==="/api/session/session/inbox")return send([]);
 if(path==="/api/event") {
   events=res;res.writeHead(200,{"Content-Type":"text/event-stream"});
   return res.write('data: {"type":"server.connected"}\n\n');
 }
 let raw="";for await (const part of req)raw+=part;
 const input=raw?JSON.parse(raw):{};
 if(path==="/api/session" && req.method==="POST")writeFileSync("create.json",JSON.stringify(input));
 if(path==="/api/session/session/model")writeFileSync("switch.json",JSON.stringify(input));
 if(path==="/api/session/session/prompt"){
   const emit=(type,data)=>events.write("data: "+JSON.stringify({type,data:{sessionID:"session",...data}})+"\n\n");
   send({id:input.id});
   lastId = input.id;
   emit("session.inbox.delivered",{inboxID:input.id});
   if(require("node:fs").existsSync("transport"))return emit("session.execution.failed",{});
   emit("session.execution.succeeded",{});
   return;
 }
 send({id:"session"});
});
process.stdin.on("end",()=>{server.close();server.closeAllConnections()}).resume();
server.listen(0,"127.0.0.1",()=>console.log(JSON.stringify({url:"http://127.0.0.1:"+server.address().port})));
`,
      );
      const adapter = new OpenCodeAdapter(process.execPath);
      const request = {
        cwd: f.dir,
        role: "implement" as const,
        prompt: "Work",
        model: "opencode-go/glm",
      };
      const run = (effort: string, sessionId?: string) =>
        adapter.run({ ...request, effort, sessionId }, () => {}, AbortSignal.timeout(12000));
      await expect(run("ultra")).rejects.toMatchObject({ kind: "permission", beforeTurn: true });
      expect(() => f.read("create.json")).toThrow();
      await run("high");
      await run("high", "session");
      const model = { id: "glm", providerID: "opencode-go", variant: "high" };
      expect(f.read("create.json")).toMatchObject({ model });
      expect(f.read("switch.json")).toEqual({ model });
      f.put("transport", "failed");
      await expect(run("high", "session")).rejects.toMatchObject({
        kind: "transport",
        stopped: true,
        beforeTurn: false,
      });
    } finally {
      f.remove();
    }
  }, 45000);
});
