import { mkdtempSync, mkdirSync, realpathSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { CodexAdapter } from "../src/adapters/codex.js";
import { registered, type Unregistered } from "./helpers/agents.js";
import { DesktopController } from "../src/desktop/controller.js";
import { Store } from "../src/store.js";

// Protocol fixture. No commands are executed by the server.
const server = String.raw`
const lines=require("node:readline").createInterface({input:process.stdin});
const send=x=>console.log(JSON.stringify(x));
const threadId="t";
let mode;
function finish(text) {
 send({method:"item/completed",params:{threadId,turnId:"turn",item:{id:"message",type:"agentMessage",text}}});
 send({method:"turn/completed",params:{threadId,turn:{id:"turn",status:"completed"}}});
}
lines.on("line",line=>{
 const {id,method,params,result}=JSON.parse(line);
 if(!id)return;
 const reply=data=>send({id,result:data});
 if(id==="req") return finish("Received "+result.decision);
 if(method==="initialize") return reply({});
 if(method==="account/read")return reply({account:{type:"chatgpt"}});
 if(method==="model/list")return reply({data:[{model:"mock",isDefault:true}]});
 if(method==="account/rateLimits/read")return reply({rateLimits:{primary:{usedPercent:24}}});
 if(method==="thread/start")return reply({thread:{id:threadId},modelProvider:"openai",model:"mock"});
 if(method==="turn/start"){
   mode=params.input[0].text;
   reply({turn:{id:"turn",status:"inProgress"}});
   send({method:"turn/started",params:{threadId,turn:{id:"turn",status:"inProgress"}}});
   const request={threadId,turnId:"turn",kind:"command",itemId:"item",cwd:process.cwd(),
    command:"node --test badge.test.cjs",reason:"sandbox blocked the test",
    availableDecisions:["accept","acceptForSession","decline","cancel"]};
   if(mode==="mismatch")request.threadId="other";
   if(mode==="network")request.networkApprovalContext={host:"invalid.example"};
   if(mode==="policy")request.availableDecisions=["acceptForSession","decline"];
   if(mode==="elsewhere")request.cwd=require("node:path").dirname(process.cwd());
   if(mode==="foreign")request.environmentId="remote";
   send({id:"req",method:"item/commandExecution/requestApproval",params:request});
   if(mode==="resolved") {
     send({method:"serverRequest/resolved",params:{threadId,requestId:"req"}});
     finish("expired");
   }
   return;
 }
 if(method==="turn/interrupt"){
   reply({});
   return send({method:"turn/completed",params:{threadId,turn:{id:"turn",status:"interrupted"}}});
 }
 reply({});
});
`;

it("binds a one-time decision to the live run, keeps denied replies and never authorizes wider scope", async () => {
  const base = realpathSync(tmpdir());
  const dir = mkdtempSync(join(base, "ekiden-approval-"));
  const cwd = join(dir, "repo");
  mkdirSync(cwd);
  writeFileSync(join(cwd, "app-server"), server);
  const store = new Store(join(dir, "state"));
  const unexpected: Unregistered = {
    probe: async () => {
      throw new Error("unexpected probe");
    },
    run: async () => {
      throw new Error("unexpected fallback");
    },
  };
  const ui = new DesktopController(
    store,
    registered({
      codex: new CodexAdapter(process.execPath),
      opencode: unexpected,
      zcode: unexpected,
    }),
    { cwd, root: cwd },
  );
  const start = (task: string) => ui.start({ task, primary: "auto", collaboration: "solo" });
  const wait = async (id: string, mode: "asking" | "complete") => {
    await vi.waitFor(
      () =>
        expect(
          mode === "asking" ? !!ui.detail(id).approval : ui.detail(id).status !== "running",
        ).toBe(true),
      { timeout: 10000 },
    );
    return ui.detail(id);
  };
  try {
    const id = await start("approve");
    const first = await wait(id, "asking");
    expect(first.approval).toMatchObject({ cwd, command: "node --test badge.test.cjs" });
    expect(ui.view().runs[0]?.awaitingApproval).toBe(true);
    expect(store.logs(id)).not.toContain("badge.test.cjs");
    expect(JSON.stringify(store.get(id))).not.toContain("badge.test.cjs");
    expect(() => ui.decideCommand({ run: id, id, accept: true })).toThrow(/过期/);
    const choice = { run: id, id: first.approval!.id, accept: true };
    ui.decideCommand(choice);
    const accepted = await wait(id, "complete");
    expect(accepted.status).toBe("succeeded");
    expect(accepted.conversation[0]?.answer).toBe("Received accept");
    expect(accepted.conversation[0]?.routing?.remainingPercent).toBe(76);
    expect(accepted.approval).toBeUndefined();
    expect(() => ui.decideCommand(choice)).toThrow(/过期/);
    const second = await start("deny");
    const pending = await wait(second, "asking");
    expect(() => ui.decideCommand({ ...choice, run: second })).toThrow(/过期/);
    ui.decideCommand({ run: second, id: pending.approval!.id, accept: false });
    const denied = await wait(second, "complete");
    expect(denied.status).toBe("failed");
    expect(denied.conversation[0]?.answer).toBe("Received decline");
    expect(denied.attempts).toHaveLength(1);
    for (const task of ["mismatch", "network", "policy", "elsewhere", "foreign", "只读审查"]) {
      const unsupported = await wait(await start(task), "complete");
      expect(unsupported.conversation[0]?.answer).toBe("Received decline");
      expect(unsupported.status).toBe("failed");
    }
    const done = await wait(await start("resolved"), "complete");
    expect(done.approval).toBeUndefined();
    expect(done.conversation[0]?.answer).toBe("expired");
    const last = await start("cancel");
    const abandoned = await wait(last, "asking");
    ui.cancel(last);
    expect(() => ui.decideCommand({ run: last, id: abandoned.approval!.id, accept: true })).toThrow(
      /过期/,
    );
    expect((await wait(last, "complete")).status).toBe("cancelled");
  } finally {
    await ui.close();
    if (dirname(dir) === base && basename(dir).startsWith("ekiden-approval-"))
      rmSync(dir, { recursive: true, force: true });
  }
}, 60000);
