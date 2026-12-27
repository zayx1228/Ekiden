import { stripVTControlCharacters } from "node:util";
import { spawn } from "node-pty";

import type { AgentProbes } from "../adapters/status.js";
import type { AgentAdapter, Adapters } from "../adapters/types.js";
import type { LoginResult } from "./contracts.js";

function needsLogin(probe: NonNullable<AgentProbes[string]>) {
  if ("error" in probe) return probe.kind === "auth";
  if (probe.quota.issue) return probe.quota.issue.login;
  return !probe.authenticated;
}

/** A window can only act on its latest quota reading. */
export class DesktopLogin {
  private readonly offers = new Map<string, AgentAdapter>();
  private active: { agent: string; cancel: AbortController } | undefined;

  constructor(private readonly shutdown: AbortSignal) {}

  offered(id: string) {
    return this.offers.has(id);
  }

  update(adapters: Adapters, probes: AgentProbes) {
    this.offers.clear();
    for (const [id, probe] of Object.entries(probes)) {
      const adapter = adapters[id];
      if (!probe || !adapter?.loginCommand || !needsLogin(probe)) continue;
      probes[id] = { ...probe, canLogin: true };
      this.offers.set(id, adapter);
    }
  }

  async start(
    agent: string,
    adapters: Adapters,
    cwd: string,
    onCode: (code: string) => void,
  ): Promise<LoginResult> {
    if (this.active) return "busy";
    const adapter = this.offers.get(agent);
    // A project declaration can replace an adapter since the last reading.
    if (!adapter || adapters[agent] !== adapter) return "unavailable";
    return this.signIn(agent, adapter, cwd, onCode);
  }

  async signIn(
    agent: string,
    adapter: AgentAdapter,
    cwd: string,
    onCode: (code: string) => void,
    target = agent,
  ): Promise<LoginResult> {
    if (this.active) return "busy";
    const cancel = new AbortController();
    this.active = { agent, cancel };
    const signal = AbortSignal.any([this.shutdown, cancel.signal, AbortSignal.timeout(300_000)]);
    try {
      const result = await runAgentLogin(agent, adapter, cwd, signal, onCode);
      if (result === "completed") this.offers.delete(target);
      return result;
    } finally {
      this.active = undefined;
    }
  }

  cancel(agent?: string) {
    if (!agent || this.active?.agent === agent) this.active?.cancel.abort();
  }

  reset() {
    this.cancel();
    this.offers.clear();
  }
}

// CLI credentials can be shared across project windows.
const signingIn = new Set<string>();

/** Use an isolated TTY so the CLI opens the system browser itself. No shell,
 * renderer-supplied arguments, terminal history or forwarding of raw output. */
export async function runAgentLogin(
  agent: string,
  adapter: AgentAdapter,
  cwd: string,
  signal: AbortSignal,
  onCode: (code: string) => void,
): Promise<LoginResult> {
  if (!adapter.loginCommand) return "unavailable";
  if (signingIn.has(agent)) return "busy";
  signingIn.add(agent);
  try {
    signal.throwIfAborted();
    const { file, args, env, deviceCode } = adapter.loginCommand(cwd);
    const terminal = spawn(file, args, {
      cwd,
      env: env ?? process.env,
      name: "xterm-256color",
      cols: 120,
      rows: 24,
      useConptyDll: process.platform === "win32",
    });
    const done = Promise.withResolvers<LoginResult>();
    let tail = "";
    const data = terminal.onData((chunk) => {
      if (!deviceCode || signal.aborted) return;
      tail = (tail + chunk).slice(-2048);
      const code = deviceCode.exec(stripVTControlCharacters(tail))?.[1];
      if (code && /^[A-Za-z0-9-]{4,16}$/.test(code)) {
        data.dispose();
        tail = "";
        onCode(code);
      }
    });
    const exit = terminal.onExit(({ exitCode, signal: killed }) => {
      if (signal.aborted)
        done.resolve(signal.reason?.name === "TimeoutError" ? "timeout" : "cancelled");
      else done.resolve(exitCode === 0 && !killed ? "completed" : "failed");
    });
    let force: NodeJS.Timeout | undefined;
    let cleanup: NodeJS.Timeout | undefined;
    const abort = () => {
      // Let the CLI cancel its browser flow and close any private server.
      cleanup = setTimeout(() => done.resolve("failed"), 3000);
      const kill = () => {
        try {
          terminal.kill(process.platform === "win32" ? undefined : "SIGKILL");
        } catch {
          // The terminal may already be closing. Wait for its exit event.
        }
      };
      try {
        terminal.write("\x03");
        force = setTimeout(kill, 800);
      } catch {
        kill();
      }
    };
    signal.addEventListener("abort", abort, { once: true });
    try {
      return await done.promise;
    } finally {
      clearTimeout(force);
      clearTimeout(cleanup);
      signal.removeEventListener("abort", abort);
      data.dispose();
      exit.dispose();
    }
  } catch {
    return signal.aborted ? "cancelled" : "unavailable";
  } finally {
    signingIn.delete(agent);
  }
}
