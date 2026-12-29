import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it, vi } from "vitest";

import { OpenCodeAdapter } from "../src/adapters/opencode.js";
import type { AgentChannel, AgentEvent, CommandApproval } from "../src/adapters/types.js";
import { DesktopController } from "../src/desktop/controller.js";
import { Store } from "../src/store.js";

// A real loopback stream can close after a permission reply or a partial usage
// report. A subsequent GET must only complete the input that we submitted.
const server = String.raw`
const http = require("node:http");
const { appendFileSync } = require("node:fs");
const tokens = { input: 3, output: 4, reasoning: 2, cache: { read: 1, write: 1 } };
const message = (id, text) => ({id, type: "assistant", tokens, content: [{type:"text", text}]});
let events, id, mode, steer, reads = 0;
const serve = http.createServer(async (req, res) => {
  const path = new URL(req.url, "http://localhost").pathname;
  const send = data => res.end(JSON.stringify({data}));
  const emit = (type, data) => events.write("data: " + JSON.stringify({type, data:{sessionID:"s", ...data}}) + "\n\n");
  if (path === "/api/model") return send([{providerID:"opencode-go",id:"glm"}]);
  if (path === "/api/experimental/usage/limits") {
    const w = {percent:12};
    return send({go:{rolling:w,weekly:w,monthly:w}});
  }
  if (path === "/api/session/s/inbox") return send(mode === "cancel-queued" ? [{id:"pending"}] : []);
  if (path === "/api/session/s/interrupt" && mode?.startsWith("cancel-")) {
    const resume = new URL(req.url,"http://localhost").searchParams.get("resume");
    appendFileSync("actions","interrupt:"+resume+"\n");
    if (mode==="cancel-unconfirmed") res.statusCode=503;
    return send({interrupted:true});
  }
  if (path === "/api/session/s/inbox/"+id && mode === "cancel-withdraw" && req.method==="DELETE") {
    appendFileSync("actions","withdraw\n");
    res.statusCode=503;
    return send({});
  }
  if (path === "/api/session/s/inbox/"+steer && req.method==="DELETE") {
    appendFileSync("actions","withdraw\n");
    if (mode === "steer-uncertain") res.statusCode = 503;
    return send({});
  }
  if (path === "/api/event") {
    events = res;
    res.writeHead(200, {"Content-Type":"text/event-stream"});
    emit("server.connected");
    if (id) {
      if (mode === "channel-gap") emit("session.tool.input.started", {name:"read"});
      emit("session.execution.succeeded");
      res.end();
    }
    return;
  }
  if (path === "/api/session/s/message" && ["reconnect","channel-gap"].includes(mode) && !reads++) return send([]);
  if (path === "/api/session/s/message") return send([
    message("newer", "unrelated reply"),
    {id:"idle", type:"idle", outcome:mode === "interrupted" ? "interrupted" : "succeeded"},
    message("second", "finished"),
    ...(mode === "steer-recover" ? [{id:steer,type:"user"}] : []),
    message("first", "partial"),
    ...(mode === "gap" ? [{id:"later", type:"user"}] : []),
    {id:mode === "other" ? "other" : id, type:"user"},
    message("older", "old reply"),
  ]);
  if (path === "/api/session/active") return send({});
  let raw = "";
  for await (const part of req) raw += part;
  const input = raw ? JSON.parse(raw) : {};
  if (path === "/api/session" || path === "/api/session/s") {
    if (input.permissions) appendFileSync("shell",input.permissions.find(p=>p.action==="shell").effect+"\n");
    return send({id:"s"});
  }
  if (path === "/api/session/s/prompt") {
    if (id && (mode.startsWith("steer-") || mode === "git add guidance")) {
      steer = input.id;
      appendFileSync("actions",JSON.stringify({ ...input, id:!!steer && steer!==id })+"\n");
      send({id:steer});
      emit("session.inbox.delivered",{sessionID:"foreign",inboxID:steer});
      if (mode==="steer-recover") return events.end();
      if (mode==="steer-interrupt" || mode==="steer-uncertain") return emit("session.execution.interrupted");
      emit("session.inbox.delivered",{inboxID:mode==="steer-other"?"unrelated":steer});
      emit("session.text.ended",{assistantMessageID:"second",ordinal:0,text:"finished"});
      return emit("session.execution.succeeded");
    }
    id = input.id;
    appendFileSync("instructions",input.text.split("\n\nUser message:\n")[0]);
    mode = input.text.split("\n\nUser message:\n").at(-1);
    appendFileSync("actions","prompt\n");
    if (mode === "wrong-id") return send({id:"wrong"});
    send({id});
    if (mode === "cancel-withdraw") return;
    emit("session.step.ended", {assistantMessageID:"old", tokens});
    if (mode.startsWith("steer-"))
      emit("session.text.ended",{assistantMessageID:"old",ordinal:0,text:"[[ekiden: earlier]]"});
    if (["other","reconnect","gap"].includes(mode)) return events.end();
    emit("session.inbox.delivered", {inboxID:id});
    if (mode.startsWith("cancel-")) {
      emit("session.text.ended",{text:"Parser written. Tests pending."});
      if (!mode.includes("git add")) return emit("session.tool.input.started",{name:"read"});
    }
    if (mode === "channel-gap") return events.end();
    emit("session.step.ended", {sessionID:"foreign", assistantMessageID:"foreign", tokens});
    emit("session.step.ended", {assistantMessageID:"first", tokens});
    if (mode.startsWith("steer-")) {
      const message = {assistantMessageID:"first",ordinal:0,text:
        "Private details\n~~~\n[[ekiden: example]]\n~~~\n[[ekiden: "+"x".repeat(1501)+"]]\n[[ekiden: need advice]]"};
      emit("session.text.delta",{delta:"[[ekiden: not complete]]"});
      emit("session.text.ended",{...message,sessionID:"foreign"});
      emit("session.text.ended",message);
      return emit("session.text.ended",message);
    }
    if (mode === "permission") return emit("permission.asked",{id:"request"});
    if (mode.includes("git add")) {
      const command = "git add README.md && git commit -m 'first'";
      const call = {assistantMessageID:"first",id:"tool",executed:false,
        input:{command,description:"Initial commit",workdir:mode.includes("outside")?"..":"."}};
      if (mode.includes("hidden")) call.input.command+="\u202e";
      emit("session.tool.input.started",{id:"tool",name:"shell"});
      emit("session.tool.called",call);
      const source = {type:"tool",messageID:mode.includes("stale")?"old":"first",id:"tool"};
      const ask = {id:"request",action:mode.includes("other-tool")?"edit":"shell",
        resources:["git add README.md","git commit"],source};
      emit("permission.asked",{...ask,sessionID:"foreign"});
      return emit("permission.asked",ask);
    }
    return events.end();
  }
  if (path === "/api/session/s/permission/request/reply") {
    appendFileSync("actions",input.decision+"\n");
    if (mode.startsWith("git add receipt ")) {
      const outcome = mode.slice("git add receipt ".length);
      const result = {id:"tool",assistantMessageID:"first",output:"private tool output"};
      emit("session.tool.success",{...result,sessionID:"foreign"});
      emit("session.tool.success",{...result,id:"other"});
      emit("session.tool.success",{...result,assistantMessageID:"old"});
      if (outcome === "failed") emit("session.tool.failed",result);
      if (outcome === "replaced") emit("session.tool.called",{id:"tool",tool:"read"});
      if (outcome === "no-message") delete result.assistantMessageID;
      if (outcome !== "unrelated") {
        emit("session.tool.success",result);
        emit("session.tool.success",result);
      }
    }
    if (mode !== "git add guidance") events.end();
  }
  send({});
});
serve.listen(0, "127.0.0.1", () => console.log(JSON.stringify({url:"http://127.0.0.1:"+serve.address().port})));
`;

it.each(["writer", "queued", "unconfirmed", "withdraw", "git add"])(
  "interrupts the OpenCode writer once and checks for queued work before replanning (%s)",
  async (mode) => {
    const cwd = mkdtempSync(join(realpathSync(tmpdir()), "ekiden-opencode-stop-"));
    try {
      writeFileSync(join(cwd, "serve"), server);
      const controller = new AbortController();
      const approval = Promise.withResolvers<boolean>();
      const confirmCommand = vi.fn(() => {
        controller.abort();
        return approval.promise;
      });
      const result = new OpenCodeAdapter(process.execPath).run(
        {
          cwd,
          role: "implement",
          prompt: "cancel-" + mode,
          model: "opencode-go/glm",
          confirmCommand,
        },
        (event) => {
          if (event.type === "progress" && mode !== "git add") controller.abort();
        },
        AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]),
      );
      if (mode === "withdraw") {
        await vi.waitFor(
          () => expect(readFileSync(join(cwd, "actions"), "utf8")).toContain("prompt"),
          { timeout: 5000 },
        );
        controller.abort();
      }
      await expect(result).rejects.toMatchObject({
        kind: "interrupted",
        beforeTurn: false,
        stopped: mode === "writer" || mode === "git add",
        ...(mode !== "withdraw" && { response: "Parser written. Tests pending." }),
      });
      expect(confirmCommand).toHaveBeenCalledTimes(mode === "git add" ? 1 : 0);
      approval.resolve(true);
      const actions = readFileSync(join(cwd, "actions"), "utf8").trim().split("\n").sort();
      expect(actions).toEqual([
        "interrupt:false",
        "prompt",
        ...(mode === "withdraw" ? ["withdraw"] : []),
      ]);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  },
  15_000,
);

it.each([
  ["recover", undefined, true],
  ["reconnect", undefined, true],
  ["permission", "permission", true],
  ["interrupted", "interrupted", true],
  ["other", "unknown", true],
  ["gap", "unknown", true],
  ["wrong-id", "unknown", false],
] as const)(
  "handles a lost OpenCode stream (%s) without replay",
  async (prompt, kind, stopped) => {
    const cwd = mkdtempSync(join(realpathSync(tmpdir()), "ekiden-opencode-"));
    try {
      writeFileSync(join(cwd, "serve"), server);
      const events: AgentEvent[] = [];
      const result = new OpenCodeAdapter(process.execPath).run(
        { cwd, role: "implement", prompt, model: "opencode-go/glm" },
        (event) => events.push(event),
        AbortSignal.timeout(10_000),
      );
      if (!kind) await expect(result).resolves.toBe("finished");
      else
        await expect(result).rejects.toMatchObject({
          kind,
          beforeTurn: false,
          stopped,
        });
      expect(readFileSync(join(cwd, "actions"), "utf8")).toBe(
        prompt === "permission" ? "prompt\nreject\n" : "prompt\n",
      );
      const totals = events
        .filter((event) => event.type === "usage")
        .map((event) => event.usage.total);
      expect(totals).toEqual(kind === "unknown" ? [] : [11, 22]);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  },
  20_000,
);

it("asks the desktop about the complete OpenCode command once and honors denial and cancellation", async () => {
  // Match the native path used by workspace discovery and the shell approval check.
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()), "ekiden-opencode-"));
  const cwd = join(dir, "repo");
  mkdirSync(cwd);
  writeFileSync(join(cwd, "serve"), server);
  const store = new Store(join(dir, "state"));
  const ui = new DesktopController(
    store,
    { opencode: new OpenCodeAdapter(process.execPath) },
    { cwd, root: cwd },
  );
  const start = () =>
    ui.start({
      collaboration: "solo",
      task: "创建 README.md 并执行 git add 和初始提交",
      primary: "auto",
    });
  const wait = async (id: string, asking = false) => {
    await vi.waitFor(
      () => {
        const detail = ui.detail(id);
        if (asking) expect(detail.approval, detail.status + " " + detail.message).toBeDefined();
        else expect(detail.status).not.toBe("running");
      },
      { timeout: 10000 },
    );
    return ui.detail(id);
  };
  try {
    for (const choice of ["allow", "deny", "cancel"]) {
      const run = await start();
      const { approval } = await wait(run, true);
      expect(approval).toMatchObject({
        agent: "OpenCode",
        cwd,
        command: "git add README.md && git commit -m 'first'",
        reason: "Initial commit",
      });
      expect(readFileSync(join(cwd, "actions"), "utf8").trim().split("\n").at(-1)).toBe("prompt");
      if (choice === "cancel") ui.cancel(run);
      else ui.decideCommand({ run, id: approval!.id, accept: choice === "allow" });
      const done = await wait(run);
      expect(done.status).toBe(
        choice === "allow" ? "succeeded" : choice === "deny" ? "failed" : "cancelled",
      );
      if (choice === "deny") expect(done.message).toBe("OpenCode 操作未获授权，已停止自动切换。");
      expect(done.approval).toBeUndefined();
      expect(done.attempts).toHaveLength(1);
      expect(store.logs(run)).toContain("OpenCode tool shell");
      expect(store.logs(run)).not.toContain("git commit -m");
    }
    const outside = await ui.start({
      collaboration: "solo",
      task: "git add outside",
      primary: "opencode",
    });
    expect((await wait(outside)).status).toBe("failed");
    expect(readFileSync(join(cwd, "shell"), "utf8")).toBe("ask\n".repeat(4));
    expect(readFileSync(join(cwd, "actions"), "utf8")).toBe(
      "prompt\nonce\nprompt\nreject\nprompt\nprompt\nreject\n",
    );
  } finally {
    await ui.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 45_000);

it.each(["success", "no-message", "failed", "denied", "unrelated", "replaced"])(
  "reports only a matching approved shell success once (%s)",
  async (mode) => {
    const cwd = mkdtempSync(join(realpathSync(tmpdir()), "ekiden-opencode-"));
    try {
      writeFileSync(join(cwd, "serve"), server);
      const events: AgentEvent[] = [];
      const confirmCommand = vi.fn(async (_approval: CommandApproval) => mode !== "denied");
      const onCommandSuccess = vi.fn<(approval: CommandApproval) => void>();
      const result = new OpenCodeAdapter(process.execPath).run(
        {
          cwd,
          role: "implement",
          prompt: "git add receipt " + mode,
          model: "opencode-go/glm",
          confirmCommand,
          onCommandSuccess,
        },
        (event) => events.push(event),
        AbortSignal.timeout(10_000),
      );
      if (mode === "denied") await expect(result).rejects.toMatchObject({ kind: "permission" });
      else await expect(result).resolves.toBe("finished");
      expect(confirmCommand).toHaveBeenCalledOnce();
      if (mode === "success" || mode === "no-message") {
        expect(onCommandSuccess).toHaveBeenCalledOnce();
        expect(onCommandSuccess.mock.calls[0]![0]).toBe(confirmCommand.mock.calls[0]![0]);
      } else expect(onCommandSuccess).not.toHaveBeenCalled();
      expect(JSON.stringify(events)).not.toMatch(/private tool output|git commit -m/);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  },
  20_000,
);

it("reapplies OpenCode permissions on resume and refuses unrelated or undisplayable requests", async () => {
  const cwd = mkdtempSync(join(realpathSync(tmpdir()), "ekiden-opencode-"));
  try {
    writeFileSync(join(cwd, "serve"), server);
    const confirmCommand = vi.fn(async () => true);
    const adapter = new OpenCodeAdapter(process.execPath);
    const cases = ["no-ui", "read-only", "hidden", "stale", "other-tool"];
    for (const mode of cases) {
      const result = adapter.run(
        {
          cwd,
          role: mode === "read-only" ? "plan" : "implement",
          sessionId: "s",
          prompt: "git add " + mode,
          model: "opencode-go/glm",
          ...(mode !== "no-ui" && { confirmCommand }),
        },
        () => {},
        AbortSignal.timeout(10000),
      );
      await expect(result).rejects.toMatchObject({ kind: "permission", stopped: true });
    }
    expect(confirmCommand).not.toHaveBeenCalled();
    expect(readFileSync(join(cwd, "shell"), "utf8")).toBe("deny\ndeny\nask\nask\nask\n");
    expect(readFileSync(join(cwd, "actions"), "utf8")).toBe(
      "prompt\nreject\n".repeat(cases.length),
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 25_000);

it.each(["live", "recover", "interrupt", "other", "uncertain"])(
  "confirms only this turn's OpenCode guidance (%s) and never starts another prompt",
  async (mode) => {
    const cwd = mkdtempSync(join(realpathSync(tmpdir()), "ekiden-opencode-"));
    try {
      writeFileSync(join(cwd, "serve"), server);
      let send!: Parameters<AgentChannel["connect"]>[0];
      let receipt: Promise<boolean> | undefined;
      const disconnect = vi.fn();
      const channel: AgentChannel = {
        connect(callback) {
          send = callback;
          return disconnect;
        },
        post: vi.fn(async () => {
          receipt = send("Use the existing tests").then(
            () => true,
            () => false,
          );
          return true;
        }),
      };
      const result = new OpenCodeAdapter(process.execPath).run(
        { cwd, role: "review", prompt: "steer-" + mode, model: "opencode-go/glm", channel },
        () => {},
        AbortSignal.timeout(10_000),
      );
      const delivered = mode === "live" || mode === "recover";
      if (delivered) await expect(result).resolves.toBe("finished");
      else
        await expect(result).rejects.toMatchObject({
          kind: mode === "interrupt" ? "interrupted" : "unknown",
          beforeTurn: false,
          stopped: mode !== "uncertain",
        });
      expect(readFileSync(join(cwd, "instructions"), "utf8")).toContain("[[ekiden:");
      expect(channel.post).toHaveBeenCalledExactlyOnceWith("need advice");
      expect(await receipt).toBe(delivered);
      expect(disconnect).toHaveBeenCalledOnce();
      await expect(send("late")).rejects.toThrow();
      expect(readFileSync(join(cwd, "shell"), "utf8")).toBe("deny\n");
      const [initial, steer, ...cleanup] = readFileSync(join(cwd, "actions"), "utf8")
        .trim()
        .split("\n");
      expect(initial).toBe("prompt");
      expect(JSON.parse(steer!)).toEqual({
        id: true,
        delivery: "steer",
        resume: false,
        text: "Use the existing tests",
      });
      expect(cleanup).toEqual(delivered ? [] : ["withdraw"]);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  },
  20_000,
);

it("disconnects while awaiting approval and accepts only fresh guidance after allowing once", async () => {
  const cwd = mkdtempSync(join(realpathSync(tmpdir()), "ekiden-opencode-"));
  const stop = new AbortController();
  try {
    writeFileSync(join(cwd, "serve"), server);
    const senders: Parameters<AgentChannel["connect"]>[0][] = [];
    const events: string[] = [];
    const turn = new OpenCodeAdapter(process.execPath).run(
      {
        cwd,
        role: "implement",
        prompt: "git add guidance",
        model: "opencode-go/glm",
        channel: {
          connect(send) {
            senders.push(send);
            events.push("connect");
            return () => events.push("disconnect");
          },
        },
        confirmCommand: async () => {
          events.push("approve");
          return true;
        },
      },
      () => {},
      AbortSignal.any([stop.signal, AbortSignal.timeout(10_000)]),
    );
    try {
      await vi.waitUntil(() => events.includes("approve") && events.at(-1) === "connect", {
        timeout: 5000,
      });
      const instructions = readFileSync(join(cwd, "instructions"), "utf8");
      expect(instructions).not.toContain("[[ekiden:");
      expect(instructions).toContain("shell tool");
      expect(events).toEqual(["connect", "disconnect", "approve", "connect"]);
      await expect(senders[0]!("stale")).rejects.toThrow();
      await senders[1]!("fresh");
      await expect(turn).resolves.toBe("finished");
      expect(events.at(-1)).toBe("disconnect");
      const actions = readFileSync(join(cwd, "actions"), "utf8").trim().split("\n");
      expect(actions.slice(0, 2)).toEqual(["prompt", "once"]);
      expect(actions).toHaveLength(3);
      expect(JSON.parse(actions[2]!)).toMatchObject({ text: "fresh", resume: false });
    } finally {
      stop.abort();
      await turn.catch(() => {});
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 20_000);

it("withdraws the live sender before recovering a disconnected event stream", async () => {
  const cwd = mkdtempSync(join(realpathSync(tmpdir()), "ekiden-opencode-"));
  try {
    writeFileSync(join(cwd, "serve"), server);
    const events: string[] = [];
    await new OpenCodeAdapter(process.execPath).run(
      {
        cwd,
        role: "implement",
        prompt: "channel-gap",
        model: "opencode-go/glm",
        channel: {
          connect() {
            events.push("connect");
            return () => events.push("disconnect");
          },
          post: async () => false,
        },
      },
      (event) => {
        if (event.type === "progress") events.push(event.text);
      },
      AbortSignal.timeout(10_000),
    );
    expect(events).toEqual(["connect", "disconnect", "OpenCode tool read"]);
    expect(readFileSync(join(cwd, "actions"), "utf8")).toBe("prompt\n");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 20_000);

it("never treats guidance as command approval", async () => {
  const cwd = mkdtempSync(join(realpathSync(tmpdir()), "ekiden-opencode-"));
  try {
    writeFileSync(join(cwd, "serve"), server);
    let send!: Parameters<AgentChannel["connect"]>[0];
    const channel: AgentChannel = {
      connect(callback) {
        send = callback;
        return () => {};
      },
      post: vi.fn(),
    };
    const denied = vi.fn();
    const result = new OpenCodeAdapter(process.execPath).run(
      {
        cwd,
        role: "implement",
        prompt: "git add",
        model: "opencode-go/glm",
        channel,
        confirmCommand: async () => {
          await send("Yes").catch(denied);
          return false;
        },
      },
      () => {},
      AbortSignal.timeout(10_000),
    );
    await expect(result).rejects.toMatchObject({ kind: "permission", stopped: true });
    expect(denied).toHaveBeenCalledOnce();
    expect(channel.post).not.toHaveBeenCalled();
    expect(readFileSync(join(cwd, "actions"), "utf8")).toBe("prompt\nreject\n");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 20_000);
