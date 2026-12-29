import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import {
  AgentFailure,
  unknownQuota,
  type AgentAdapter,
  type RunRequest,
} from "../src/adapters/types.js";
import { agentTurn } from "../src/agent.js";
import { createNativeTurn } from "./helpers/native-turn.js";
import { declaredSpec } from "../src/agents/registry.js";
import { configSchema } from "../src/config.js";
import { readSkill } from "../src/skill-files.js";
import { Store } from "../src/store.js";
import { workspaceKey } from "../src/workspace.js";

const cleanup: Array<() => void> = [];
afterEach(() => {
  while (cleanup.length) cleanup.pop()!();
});

function setup() {
  const cwd = mkdtempSync(join(realpathSync.native(tmpdir()), "ekiden-duplex-test-"));
  const store = new Store(join(cwd, "state"));
  cleanup.push(() => {
    store.close();
    rmSync(cwd, { recursive: true, force: true });
  });
  const adapter = (id: string, delegate = false, steer = true): AgentAdapter => {
    const spec = declaredSpec(id, { command: [] });
    Object.assign(spec.capabilities, { delegate, steer });
    return {
      spec,
      probe: async () => ({
        authenticated: true,
        version: "fixture",
        quota: unknownQuota,
        models: [],
      }),
      run: async () => {
        throw new Error("Unexpected dispatch " + id);
      },
    };
  };
  const lead = adapter("lead", true);
  const dev = adapter("dev");
  const reader = adapter("reader", false, false);
  reader.spec.capabilities.shell = false;
  const adapters = { lead, dev, reader };
  const config = configSchema.parse({
    coordinator: "lead",
    roles: { plan: "lead", implement: "dev", review: "lead" },
    delegates: ["reader", "dev"],
    fallback: ["dev"],
  });
  const start = (task = "重构跨模块缓存。保留现有 API。主会话备注 violet。") => {
    const run = createNativeTurn(adapters, store, { cwd, root: cwd }, task, config);
    return agentTurn(
      run,
      store,
      adapters,
      () => {},
      AbortSignal.timeout(5000),
      async () => true,
      "private attachment",
    );
  };
  return { lead, dev, reader, start, store, cwd, config, adapters, adapter };
}
const call = (req: RunRequest, name: string, input: unknown) =>
  req.tools!.find((t) => t.spec.name === name)!.invoke(input);
const assign = (req: RunRequest, task = "实现缓存") =>
  call(req, "delegate_agent", { agent: "dev", role: "implement", task });
const warnings = (store: Store) =>
  store.logs(store.recent()[0]!.id, undefined, undefined, undefined, ["warning"]);
const status = async (req: RunRequest, id = "job-1") =>
  JSON.parse((await call(req, "get_agent_status", { id })).text) as unknown;

it("runs a writer and a reader while the coordinator works and steers both ways without a wake", async () => {
  const f = setup();
  const question = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<string>();
  const inspect = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  const reports: string[] = [];
  let turns = 0;
  let stale: RunRequest | undefined;
  f.lead.run = async (req) => {
    turns++;
    expect(req.role).toBe("plan");
    expect(req.confirmCommand).toBeUndefined();
    expect(req.instructions).toContain("one of dev, reader");
    req.channel!.connect(async (text) => {
      reports.push(text);
      if (text.includes("which key")) question.resolve();
      if (reports.filter((v) => v.includes('"state":"succeeded"')).length === 2) finish.resolve();
    });
    const first = await assign(req);
    expect(first.success).toBe(true);
    expect(JSON.parse(first.text)).toMatchObject({ id: "job-1", state: "running" });
    expect((await assign(req)).success).toBe(false);
    expect(
      (
        await call(req, "delegate_agent", {
          agent: "reader",
          role: "inspect",
          task: "check old format",
        })
      ).success,
    ).toBe(true);
    await Promise.all([question.promise, inspect.promise]);
    expect(await status(req)).toMatchObject({
      state: "running",
      progress: "reading index",
      canSteer: true,
    });
    expect((await call(req, "send_input", { id: "job-2", message: "new input" })).success).toBe(
      false,
    );
    expect((await call(req, "send_input", { id: "job-1", message: "use key B" })).success).toBe(
      true,
    );
    await finish.promise;
    expect(await status(req)).toMatchObject({ state: "succeeded", result: "changed key B" });
    return "reviewed both";
  };
  f.dev.run = async (req, emit) => {
    stale = req;
    expect(req.prompt).toContain("保留现有 API");
    expect(req.prompt).not.toMatch(/violet|private attachment|old format/);
    expect(req.sessionId).toBeUndefined();
    req.channel!.connect(async (text) => reply.resolve(text));
    emit({ type: "progress", text: "reading index" });
    await req.channel!.post!("which key? password=secret");
    const answer = await reply.promise;
    expect(answer).toContain("use key B");
    return "changed key B";
  };
  f.reader.run = async (req) => {
    expect(req.role).toEqual("plan");
    expect(req.prompt).not.toMatch(/which key|violet|private attachment|实现缓存/);
    expect(req.channel).toBeUndefined();
    expect(req.confirmCommand).toBeUndefined();
    inspect.resolve();
    await reply.promise;
    return "checked";
  };
  const result = await f.start();
  expect(result).toMatchObject({
    status: "succeeded",
    answer: "reviewed both",
    activeAgent: "lead",
  });
  expect(turns).toBe(1);
  expect(reports).toHaveLength(3);
  expect(reports.join(" ")).not.toContain("secret");
  expect(await stale!.channel!.post!("late report")).toBe(false);
  expect(f.store.logEventSummary(result.id)).toContainEqual(["delegate-message", 2]);
});

it.each(["disconnect", "turn end"])(
  "unblocks a missing lead receipt on %s without replaying it",
  async (end) => {
    const f = setup();
    const first = Promise.withResolvers<void>();
    const receipt = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    const reports: string[] = [];
    let turns = 0;
    let disconnect: () => void;
    const send = (text: string) => {
      reports.push(text);
      if (reports.length === 1) {
        first.resolve();
        return receipt.promise;
      }
      second.resolve();
      return Promise.resolve();
    };
    const reconnect = async (req: RunRequest) => {
      req.channel!.connect(send);
      disconnect(); // A stale callback must not detach the reused sender.
      await assign(req, "follow-up");
      await second.promise;
      receipt.reject(new Error("late reply"));
    };
    f.dev.run = async (req) => (req.prompt.includes("follow-up") ? "fresh result" : "first result");
    f.lead.run = async (req) => {
      if (++turns === 1) {
        disconnect = req.channel!.connect(send);
        await assign(req);
        await first.promise;
        if (end === "disconnect") {
          disconnect();
          await reconnect(req);
        }
        return "waiting";
      }
      expect(req.prompt).toContain("get_agent_status");
      expect(req.prompt).not.toContain("first result");
      expect(await status(req)).toMatchObject({ result: "first result" });
      if (end === "turn end") await reconnect(req);
      return "reviewed";
    };
    expect(await f.start()).toMatchObject({ status: "succeeded", answer: "reviewed" });
    expect(turns).toBe(2);
    const record = warnings(f.store);
    expect(record.match(/job-1 · Delivery to coordinator unconfirmed/g)).toHaveLength(1);
    expect(record).not.toContain("first result");
    expect(reports).toEqual([
      expect.stringContaining("first result"),
      expect.stringContaining("fresh result"),
    ]);
  },
);

it.each(["disconnect", "rejection"])(
  "delivers new guidance after %s without replaying unacknowledged input",
  async (loss) => {
    const f = setup();
    const online = Promise.withResolvers<NonNullable<RunRequest["channel"]>>();
    const receipt = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const delivered: string[] = [];
    f.dev.run = async (req) => {
      online.resolve(req.channel!);
      await finish.promise;
      return "done";
    };
    let turns = 0;
    f.lead.run = async (req) => {
      if (++turns > 1) return "reviewed";
      await assign(req);
      const channel = await online.promise;
      const disconnect = channel.connect(() => {
        if (loss === "rejection") throw new Error("obsolete error detail");
        return receipt.promise;
      });
      const guide = (message: string) => call(req, "send_input", { id: "job-1", message });
      await guide("obsolete");
      disconnect();
      channel.connect(async (text) => {
        delivered.push(text);
      });
      await guide("new decision");
      receipt.resolve();
      finish.resolve();
      return "assigned";
    };
    expect((await f.start()).status).toBe("succeeded");
    expect(delivered).toEqual([expect.stringContaining("new decision")]);
    const record = warnings(f.store);
    expect(record.match(/job-1 · Delivery to worker unconfirmed/g)).toHaveLength(1);
    expect(record).not.toContain("obsolete");
  },
);

it("wakes an idle coordinator for a decision, then for review, and resumes only an explicitly named worker", async () => {
  const f = setup();
  const reply = Promise.withResolvers<string>();
  const leads: RunRequest[] = [];
  const workers: RunRequest[] = [];
  f.lead.run = async (req, emit) => {
    leads.push(req);
    emit({ type: "session", id: "primary" });
    if (leads.length === 1) {
      expect((await assign(req)).success).toBe(true);
      return "planning done";
    }
    expect(req.role).toBe("plan");
    expect(req.sessionId).toBe("primary");
    expect(req.confirmCommand).toBeUndefined();
    expect(req.prompt).not.toMatch(/private attachment|violet/);
    if (leads.length === 2) {
      expect(req.prompt).toContain("pick an option");
      await call(req, "send_input", { id: "job-1", message: "take A" });
      return "decision made";
    }
    if (leads.length === 3) {
      expect(await status(req)).toMatchObject({ canResume: true, result: "implemented A" });
      expect(
        (await call(req, "send_input", { id: "job-1", message: "verify A", resume: true })).success,
      ).toBe(true);
      return "verify";
    }
    expect(req.prompt).toContain("verified A");
    return "review complete";
  };
  f.dev.run = async (req, emit) => {
    workers.push(req);
    emit({ type: "session", id: "implementation" });
    if (req.sessionId) {
      expect(req.sessionId).toBe("implementation");
      expect(req.prompt).toContain("verify A");
      expect(req.prompt).not.toMatch(/violet|private attachment|pick an option/);
      return "verified A";
    }
    req.channel!.connect(async (text) => reply.resolve(text));
    await req.channel!.post!("pick an option");
    expect(await reply.promise).toContain("take A");
    return "implemented A";
  };
  const result = await f.start();
  expect(result).toMatchObject({ status: "succeeded", answer: "review complete" });
  expect(leads).toHaveLength(4);
  expect(workers).toHaveLength(2);
  expect(result.sessions.agent).toEqual({ lead: "primary" });
  expect(f.store.attempts(result.id)).toHaveLength(6);
});

it.each([true, false])(
  "never releases a queued writer after a failed writable primary (stopped=%s)",
  async (stopped) => {
    const f = setup();
    let launches = 0;
    f.dev.probe = async () => {
      launches++;
      throw new Error("must not probe");
    };
    f.lead.run = async (req) => {
      expect(req.role).toBe("implement");
      const queued = await assign(req);
      expect(JSON.parse(queued.text)).toMatchObject({ state: "queued" });
      throw new AgentFailure("transport", "primary failed", stopped, true);
    };
    const run = await f.start("请帮忙看看");
    expect(run.status).toBe(stopped ? "failed" : "blocked");
    expect(launches).toBe(0);
    expect(f.store.attempts(run.id)).toHaveLength(1);
  },
);

it("never transfers undelivered steering to an account picked after a stopped quota probe", async () => {
  const f = setup();
  const first = "codex-local-0123456789abcdef";
  const ready = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();
  const connected = Promise.withResolvers<void>();
  const fresh = Promise.withResolvers<void>();
  const received: string[] = [];
  const reports: string[] = [];
  let writes = 0;
  f.config.delegates = ["codex"];
  f.config.localAccounts = {
    codex: {
      automatic: true,
      order: [
        { id: first, label: "First" },
        { id: "codex", label: "Fallback" },
      ],
    },
  };
  const initial = f.adapter(first);
  const replacement = f.adapter("codex");
  Object.assign(f.adapters, { [first]: initial, codex: replacement });
  initial.probe = async () => {
    await ready.promise;
    return {
      authenticated: true,
      version: "fake",
      models: [],
      quota: { status: "exhausted", windows: [] },
    };
  };
  f.lead.run = async (req) => {
    req.channel!.connect(async (text) => {
      reports.push(text);
      if (text.includes('"state":"succeeded"')) finished.resolve();
    });
    const assigned = await call(req, "delegate_agent", {
      agent: "codex",
      role: "implement",
      task: "Implement caching",
    });
    expect(assigned.success).toBe(true);
    expect(
      (await call(req, "send_input", { id: "job-1", message: "First account only." })).success,
    ).toBe(true);
    ready.resolve();
    await connected.promise;
    expect(
      (await call(req, "send_input", { id: "job-1", message: "Current account." })).success,
    ).toBe(true);
    await finished.promise;
    return "Verified";
  };
  replacement.run = async (req) => {
    writes++;
    expect(req.prompt).toContain("Implement caching");
    expect(req.prompt).not.toContain("First account only.");
    req.channel!.connect(async (message) => {
      received.push(message);
      if (message.includes("Current account.")) fresh.resolve();
    });
    connected.resolve();
    await fresh.promise;
    return "done";
  };
  const run = await f.start();
  expect(run.status).toBe("succeeded");
  expect(writes).toBe(1);
  expect(received).toEqual([expect.stringContaining("Current account.")]);
  expect(reports).toHaveLength(1);
  expect(reports.join(" ")).toMatch(/not delivered|unconfirmed/i);
  expect(reports.join(" ")).not.toContain("First account only.");
});

it("drops undelivered guidance on resume, refuses unsupported commands and keeps failed wakeups from replaying work", async () => {
  const f = setup();
  let count = 0;
  const messages: string[] = [];
  f.lead.run = async (req, emit) => {
    emit({ type: "session", id: "primary" });
    if (!req.sessionId) {
      expect(
        (
          await call(req, "delegate_agent", {
            agent: "reader",
            role: "implement",
            task: "运行测试",
          })
        ).success,
      ).toBe(false);
      await assign(req);
      await call(req, "send_input", { id: "job-1", message: "obsolete" });
      return "assigned";
    }
    if (count === 1) {
      expect(req.prompt).toContain("not delivered");
      await call(req, "send_input", { id: "job-1", message: "new task", resume: true });
      return "follow-up";
    }
    throw new AgentFailure("session_missing", "lost coordinator", true, true);
  };
  f.dev.run = async (req, emit) => {
    count++;
    emit({ type: "session", id: "writer" });
    if (req.sessionId)
      req.channel!.connect(async (text) => {
        messages.push(text);
      });
    return "done";
  };
  const run = await f.start();
  expect(run.status).toBe("failed");
  expect(count).toBe(2);
  expect(messages).toEqual([]);
  expect(run.fallbackUsed).toBeFalsy();
});

it.each([true, false])(
  "rechecks terminal workers after quota exhaustion (backup=%s)",
  async (backup) => {
    const f = setup();
    f.lead.spec.capabilities.shell = false;
    f.reader.spec.capabilities.shell = true;
    f.config.delegates = ["dev"];
    f.config.routes.testing = "dev";
    f.config.fallback = backup ? ["lead", "reader"] : ["lead"];
    f.dev.probe = async () => ({
      authenticated: true,
      version: "fixture",
      models: [],
      quota: { status: "exhausted", windows: [] },
    });
    const launched: string[] = [];
    f.lead.run = async () => {
      launched.push("lead");
      return "I cannot run tests";
    };
    f.reader.run = async () => {
      launched.push("reader");
      return "tests passed";
    };
    const run = await f.start("跨模块重构并运行测试");
    if (!backup) {
      expect(launched).toEqual([]);
      expect(run.status).toBe("failed");
      expect(run.fallbackUsed).toBeFalsy();
      expect(run.message).toContain("dev 订阅额度已耗尽");
      return;
    }
    expect(launched).toEqual(["reader"]);
    expect(run).toMatchObject({ status: "succeeded", activeAgent: "reader" });
  },
);

it.each([true, false])(
  "refuses a worker resume if its skill is revoked during preflight (inline=%s)",
  async (inline) => {
    const f = setup();
    const file = join(f.cwd, "SKILL.md");
    writeFileSync(
      file,
      "---\nname: implementation\ndescription: local fixture\n---\nworker-only instructions",
    );
    const doc = await readSkill(file, f.cwd, [], AbortSignal.timeout(2000));
    const { id, version } = doc.info;
    const target = { project: workspaceKey(f.cwd), chat: "" };
    f.store.skills.change(
      target,
      { id, version, action: "bind", scope: "project", agent: "dev", enabled: true },
      doc,
    );
    let probes = 0;
    const preflight = () => {
      if (++probes === 2) f.store.skills.change(target, { id, version, action: "archive" });
    };
    if (inline) Object.assign(f.dev, { inlineQuota: true });
    else {
      const probe = f.dev.probe;
      f.dev.probe = async (cwd, signal) => {
        preflight();
        return probe(cwd, signal);
      };
    }
    const workers: RunRequest[] = [];
    f.dev.run = async (req, emit) => {
      if (inline) {
        preflight();
        req.checkQuota!(unknownQuota);
      }
      workers.push(req);
      emit({ type: "session", id: "worker" });
      return "done";
    };
    let turns = 0;
    f.lead.run = async (req, emit) => {
      emit({ type: "session", id: "primary" });
      if (++turns === 1) await assign(req);
      else if (turns === 2)
        await call(req, "send_input", { id: "job-1", message: "follow up", resume: true });
      return "reviewed";
    };
    const result = await f.start();
    expect(workers[0]?.prompt).toContain("worker-only instructions");
    expect(probes).toBe(2);
    expect(workers).toHaveLength(1);
    expect(f.store.logs(result.id)).toContain("技能已变化");
  },
);
