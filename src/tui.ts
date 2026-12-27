import { emitKeypressEvents, type Key } from "node:readline";

import { probeAgents } from "./adapters/status.js";
import type { Adapters } from "./adapters/types.js";
import { readProject } from "./config.js";
import { clean } from "./run-logs.js";
import type { Store } from "./store.js";
import { renderDashboard, type Dashboard } from "./tui-view.js";
import { workspaceKey, workspaceLocation } from "./workspace.js";

export interface DashboardOptions {
  /** Skip all Agent quota probes, refresh timers and manual quota queries. */
  noQuota?: boolean | undefined;
  stdin?: typeof process.stdin | undefined;
  stdout?: typeof process.stdout | undefined;
}

export async function openDashboard(
  cwd: string,
  store: Store,
  adapters: Adapters,
  once: boolean,
  externalSignal: AbortSignal,
  options: DashboardOptions = {},
): Promise<void> {
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const noQuota = options.noQuota === true;
  const interactive = !once && stdin.isTTY && stdout.isTTY && process.env.TERM !== "dumb";
  const controller = new AbortController();
  const signal = AbortSignal.any([externalSignal, controller.signal]);
  const locate = () => workspaceLocation(cwd, AbortSignal.any([signal, AbortSignal.timeout(5000)]));
  const dashboard: Dashboard = {
    workspace: await locate(),
    runs: [],
    probes: {},
    agents: adapters,
    quotaDisabled: noQuota,
  };
  let selectedByUser: string | undefined;
  const readRuns = () => {
    const { root } = dashboard.workspace;
    dashboard.runs = root ? store.recent(workspaceKey(root)) : [];
    const selected =
      dashboard.runs.find((run) => run.id === selectedByUser) ??
      dashboard.runs.find((run) => run.status === "running") ??
      dashboard.runs[0];
    dashboard.selectedId = selected?.id;
    dashboard.attempt = selected
      ? store.attempts(selected.id).findLast((attempt) => attempt.agent !== undefined)
      : undefined;
    dashboard.error = undefined;
    if (!selected) {
      try {
        dashboard.config = readProject(dashboard.workspace.cwd, () => adapters).config;
      } catch (error) {
        dashboard.config = undefined;
        dashboard.error = clean((error as Error).message);
      }
    }
  };

  const size = () => ({
    width: interactive ? Math.max(1, (stdout.columns || 100) - 1) : 112,
    height: interactive ? stdout.rows || 26 : 26,
    color: !!interactive && !Object.hasOwn(process.env, "NO_COLOR"),
    interactive: !!interactive,
  });
  readRuns();
  if (!interactive) {
    if (!noQuota) {
      dashboard.probes = await probeAgents(adapters, cwd, signal);
      signal.throwIfAborted();
      dashboard.checkedAt = Date.now();
    }
    stdout.write(renderDashboard(dashboard, size()).join("\n") + "\n");
    return;
  }

  let previousFrame = "";
  const draw = () => {
    if (signal.aborted) return;
    const frame = renderDashboard(dashboard, size()).join("\r\n");
    if (frame === previousFrame) return;
    previousFrame = frame;
    stdout.write("\x1b[H" + frame + "\x1b[J");
  };
  const refreshRuns = () => {
    try {
      readRuns();
    } catch (error) {
      dashboard.error = clean((error as Error).message);
    }
    draw();
  };
  let paused = false;
  let refreshing: Promise<void> | undefined;
  let pendingManual = false;
  const refreshQuotas = (manual = false) => {
    if (signal.aborted) return;
    if (refreshing) {
      // While paused, the automatic snapshot will be discarded. Coalesce
      // manual requests, then run one fresh probe after the current one.
      if (manual) pendingManual = true;
      return;
    }
    if (!noQuota) {
      dashboard.refreshing = true;
      draw();
    }
    refreshing = (async () => {
      try {
        const [probes, location] = await Promise.all([
          noQuota ? undefined : probeAgents(adapters, cwd, signal),
          locate().catch(() => dashboard.workspace),
        ]);
        if (signal.aborted || (paused && !manual)) return;
        if (probes) {
          dashboard.probes = probes;
          dashboard.checkedAt = Date.now();
        }
        dashboard.workspace = location;
        refreshRuns();
      } finally {
        refreshing = undefined;
        dashboard.refreshing = false;
        if (!signal.aborted && pendingManual) {
          pendingManual = false;
          refreshQuotas(true);
        } else draw();
      }
    })();
  };

  const closed = Promise.withResolvers<void>();
  const exit = () => closed.resolve();
  let runTimer: ReturnType<typeof setInterval> | undefined;
  let quotaTimer: ReturnType<typeof setInterval> | undefined;
  const stopTimers = () => {
    if (runTimer !== undefined) {
      clearInterval(runTimer);
      runTimer = undefined;
    }
    if (quotaTimer !== undefined) {
      clearInterval(quotaTimer);
      quotaTimer = undefined;
    }
  };
  const startTimers = () => {
    stopTimers();
    runTimer = setInterval(refreshRuns, 1000);
    quotaTimer = noQuota ? undefined : setInterval(refreshQuotas, 60_000);
  };
  const togglePause = () => {
    if (signal.aborted) return;
    paused = !paused;
    dashboard.paused = paused;
    if (paused) {
      stopTimers();
      draw();
      return;
    }
    draw();
    startTimers();
    refreshQuotas();
  };
  const keypress = (_input: string, key: Key) => {
    if (key.name === "q" || key.name === "escape" || (key.ctrl && key.name === "c")) exit();
    else if (key.name === "p" || key.name === "P") togglePause();
    else if (key.name === "r" || key.name === "R") refreshQuotas(true);
    else if (key.name === "a") {
      selectedByUser = undefined;
      refreshRuns();
    } else if (key.name === "up" || key.name === "down" || key.name === "k" || key.name === "j") {
      const direction = key.name === "up" || key.name === "k" ? -1 : 1;
      const selected = dashboard.runs.findIndex((run) => run.id === dashboard.selectedId);
      const index = Math.max(0, Math.min(dashboard.runs.length - 1, selected + direction));
      selectedByUser = dashboard.runs[index]?.id;
      refreshRuns();
    }
  };

  signal.throwIfAborted();
  const wasRaw = stdin.isRaw;
  const wasFlowing = stdin.readableFlowing;
  startTimers();
  try {
    signal.addEventListener("abort", exit, { once: true });
    emitKeypressEvents(stdin);
    stdin.setRawMode(true);
    stdin.on("keypress", keypress);
    stdin.on("end", exit);
    stdin.resume();
    stdout.on("resize", draw);
    stdout.write("\x1b[?1049h\x1b[?25l\x1b[2J");
    if (noQuota) draw();
    else refreshQuotas();
    await closed.promise;
  } finally {
    controller.abort();
    stopTimers();
    signal.removeEventListener("abort", exit);
    stdout.off("resize", draw);
    stdin.off("keypress", keypress);
    stdin.off("end", exit);
    stdin.setRawMode(wasRaw);
    if (!wasFlowing) stdin.pause();
    stdout.write("\x1b[?25h\x1b[?1049l");
    await refreshing;
  }
}
