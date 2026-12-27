import { workflowRoles } from "./agents/roles.js";
import { cliText } from "./cli-language.js";
import { fit } from "./cli-width.js";

import { labelOf, quotaTitleOf } from "./agents/registry.js";
import type { AgentProbes } from "./adapters/status.js";
import type { Adapters, AgentId, Quota } from "./adapters/types.js";
import { BRAND } from "./brand.js";
import type { AppConfig } from "./config.js";
import type { Attempt, Run } from "./run.js";
import type { WorkspaceLocation } from "./workspace.js";

export interface Dashboard {
  workspace: WorkspaceLocation;
  runs: Run[];
  selectedId?: string | undefined;
  attempt?: Attempt | undefined;
  config?: AppConfig | undefined;
  /** The registered agents; panels follow them once their probes report. */
  agents: Adapters;
  probes: AgentProbes;
  /** Quota probing is turned off; the dashboard must not imply a probe result. */
  quotaDisabled?: boolean | undefined;
  checkedAt?: number | undefined;
  refreshing?: boolean;
  /** Automatic task and quota refreshes are paused by the user. */
  paused?: boolean | undefined;
  error?: string | undefined;
}

export interface Viewport {
  width: number;
  height: number;
  color: boolean;
  interactive: boolean;
}

const colors = { accent: 81, border: 242, dim: 247, good: 114, warn: 221, bad: 210 };
type Tone = keyof typeof colors;
type Line = [text: string, tone?: Tone | undefined];
const windowNames: Record<string, string> = {
  get primary() {
    return cliText("Primary");
  },
  get secondary() {
    return cliText("Secondary");
  },
  rolling: "5h",
  get weekly() {
    return cliText("Week");
  },
  get monthly() {
    return cliText("Month");
  },
};
const stateTone: Record<Run["status"], Tone> = {
  running: "accent",
  succeeded: "good",
  blocked: "warn",
  failed: "bad",
  unverified: "warn",
  cancelled: "dim",
};
function paint(text: string, tone: Tone | undefined, color: boolean): string {
  return color && tone ? `\x1b[38;5;${colors[tone]}m${text}\x1b[0m` : text;
}

function panel(
  title: string,
  lines: Line[],
  width: number,
  height: number,
  color: boolean,
): string[] {
  const edge = (text: string) => paint(text, "border", color);
  const header = fit(" " + title + " ", width - 3);
  const border = edge("│");
  return [
    edge("┌─") + paint(header, "accent", color) + edge("─".repeat(width - 3 - header.length) + "┐"),
    ...Array.from({ length: height - 2 }, (_, i) => {
      const [text, tone] = lines[i] ?? [""];
      return border + " " + paint(fit(text, width - 4, true), tone, color) + " " + border;
    }),
    edge("└" + "─".repeat(width - 2) + "┘"),
  ];
}

function beside(panels: string[][]): string[] {
  return panels[0]?.map((_, i) => panels.map((box) => box[i]).join("  ")) ?? [];
}

function quotaPercent(window: Quota["windows"][number], now: number): number | undefined {
  const reset = window.resetsAt ? Date.parse(window.resetsAt) : NaN;
  if (reset <= now || !Number.isFinite(window.usedPercent)) return undefined;
  return Math.min(100, Math.max(0, 100 - window.usedPercent));
}

function percentLabel(percent: number | undefined): string {
  if (percent === undefined) return "—";
  if (percent > 0 && percent < 0.1) return "<0.1%";
  return Number(percent.toFixed(1)) + "%";
}

function resetLabel(time: string | undefined, now: number): string {
  const minutes = time ? Math.ceil((Date.parse(time) - now) / 60_000) : NaN;
  if (!Number.isFinite(minutes)) return "";
  if (minutes <= 0) return cliText("reset due");
  if (minutes < 60) return cliText("{0}m", minutes);
  const hours = Math.floor(minutes / 60);
  return hours < 24
    ? cliText("{0}h {1}m", hours, minutes % 60)
    : cliText("{0}d {1}h", Math.floor(hours / 24), hours % 24);
}

function quotaLines(
  id: AgentId,
  dashboard: Dashboard,
  now: number,
  compact: boolean,
  width: number,
): Line[] {
  const name = quotaTitleOf(dashboard.agents, id);
  const probe = dashboard.probes[id];
  const lead = compact ? name.padEnd(14) : "";
  if (!probe)
    return [
      [
        lead + (dashboard.refreshing ? cliText("Checking…") : cliText("Waiting for refresh")),
        "dim",
      ],
    ];
  if ("error" in probe) return [[lead + cliText("Unavailable · ") + probe.error, "warn"]];
  if (!probe.authenticated) return [[lead + cliText("Account unavailable"), "warn"]];
  const { quota } = probe;
  if (!quota.windows.length) return [[lead + cliText("Quota unknown"), "warn"]];
  if (compact) {
    const meters = quota.windows.map((window) => {
      const label = windowNames[window.name] ?? window.name;
      return label + " " + percentLabel(quotaPercent(window, now));
    });
    return [[lead + meters.join("  ·  "), quota.status === "exhausted" ? "bad" : undefined]];
  }
  const resets = quota.windows.map((window) => resetLabel(window.resetsAt, now));
  const resetWidth = Math.max(0, ...resets.map((reset) => reset.length));
  const length = Math.min(13, Math.max(0, width - 18 - (resetWidth ? 2 + resetWidth : 0)));
  return quota.windows.map((window, i) => {
    const percent = quotaPercent(window, now);
    const label = windowNames[window.name] ?? window.name;
    const reset = resets[i] ?? "";
    const filled = Math.round(((percent ?? 0) * length) / 100);
    const bar = length ? "  " + "━".repeat(filled) + "─".repeat(length - filled) : "";
    const tone =
      percent === undefined ? "dim" : percent === 0 ? "bad" : percent < 25 ? "warn" : "good";
    return [
      label.padEnd(10) +
        percentLabel(percent).padStart(6) +
        bar +
        (reset ? "  " + reset.padStart(resetWidth) : ""),
      tone,
    ];
  });
}

function details(dashboard: Dashboard, selected: Run | undefined): Line[] {
  if (!selected) {
    if (dashboard.error) return [[dashboard.error, "warn"]];
    const lines: Line[] = [[cliText("No runs in this workspace"), "dim"]];
    const config = dashboard.config;
    if (!Object.keys(dashboard.agents).length) lines.push([cliText("No registered agents"), "dim"]);
    else if (config) {
      lines.push([cliText("Configured roles"), "dim"]);
      for (const role of workflowRoles) {
        const agent = config.roles[role];
        lines.push([
          role.padEnd(10) +
            labelOf(dashboard.agents, agent) +
            " · " +
            (config.models[agent] ?? cliText("Auto")),
        ]);
      }
    }
    return lines;
  }
  const { attempt } = dashboard;
  const active =
    selected.status === "running" &&
    attempt?.phase === selected.phase &&
    attempt.state === "running";
  const agent = attempt?.agent;
  const lines: Line[] = [
    [
      cliText(selected.status).toUpperCase() + "  /  " + cliText(selected.phase),
      stateTone[selected.status],
    ],
    [(active ? cliText("Model      ") : cliText("Last model ")) + (attempt?.model ?? "—")],
    [
      (active ? cliText("Agent      ") : cliText("Last agent ")) +
        (agent ? labelOf(dashboard.agents, agent) : "—"),
    ],
    [selected.request],
    [cliText("ID         ") + selected.id, "dim"],
    [cliText("CWD        ") + selected.cwd, "dim"],
    [
      cliText("Tokens     ") +
        selected.tokenSum.toLocaleString() +
        (selected.options.mode === "agent"
          ? ""
          : cliText("   Verification  ") + cliText(selected.verification)),
    ],
  ];
  const subtask = selected.subtasks?.find((task) => task.id === selected.activeSubtask);
  if (subtask) lines.push([cliText("Subtask    ") + subtask.objective]);
  if (selected.message) lines.splice(4, 0, [selected.message, "warn"]);
  if (dashboard.error) lines.splice(4, 0, [dashboard.error, "warn"]);
  return lines;
}

export function renderDashboard(dashboard: Dashboard, view: Viewport, now = Date.now()): string[] {
  const { width, height, color, interactive } = view;
  const wide = width >= 100;
  const quotaDisabled = dashboard.quotaDisabled === true;
  // Panels follow the adapters actually probed; the registered agents stand in
  // until the first refresh reports.
  const quotaIds = quotaDisabled ? [] : Object.keys(dashboard.probes);
  const ids = quotaDisabled ? [] : quotaIds.length ? quotaIds : Object.keys(dashboard.agents);
  // Every agent past the third takes one more column or row, so the frame
  // needs that much more room to stay intact.
  const extra = Math.max(0, ids.length - 3);
  if (width < 48 || height < (wide ? 17 : 20) + extra)
    return [fit(cliText("Resize terminal · Q quit"), width)];
  const selected = dashboard.runs.find((run) => run.id === dashboard.selectedId);
  const activeCount = dashboard.runs.filter((run) => run.status === "running").length;
  const { cwd, root, branch } = dashboard.workspace;
  const header: Line[] = [
    [" " + BRAND.label.toUpperCase() + cliText("  /  WORKSPACE"), "accent"],
    [" " + (branch ? branch + "  ·  " : "") + (root ?? cwd)],
    [
      " " + activeCount + cliText(" active  ·  ") + dashboard.runs.length + cliText(" recent"),
      "dim",
    ],
  ];
  const checked =
    dashboard.checkedAt === undefined ? "" : new Date(dashboard.checkedAt).toLocaleTimeString();
  const quotaHeading: Line = quotaDisabled
    ? [cliText(" QUOTA CHECKS DISABLED  ·  --no-quota"), "accent"]
    : [
        cliText(" REMAINING QUOTA") +
          (dashboard.refreshing
            ? cliText("  ·  refreshing…")
            : checked
              ? cliText("  ·  checked ") + checked
              : ""),
        "accent",
      ];
  let quotas: string[];
  if (quotaDisabled) {
    quotas = panel(
      cliText("Quota"),
      [[cliText("Quota checks disabled (--no-quota)"), "dim"]],
      width,
      5,
      color,
    );
  } else {
    const count = Math.max(1, ids.length);
    // Columns share the width that is left once the gaps between them are paid.
    const gaps = 2 * (count - 1);
    const quotaWidth = Math.floor((width - gaps) / count);
    quotas = wide
      ? beside(
          ids.map((id, i) => {
            const w = i === ids.length - 1 ? width - gaps - (count - 1) * quotaWidth : quotaWidth;
            return panel(
              quotaTitleOf(dashboard.agents, id),
              quotaLines(id, dashboard, now, false, w - 4),
              w,
              5,
              color,
            );
          }),
        )
      : panel(
          cliText("By Agent"),
          ids.flatMap((id) => quotaLines(id, dashboard, now, true, width - 4)),
          width,
          Math.max(5, ids.length + 2),
          color,
        );
  }
  const detail = details(dashboard, selected);
  const bodyLimit = height - header.length - quotas.length - 3;
  const bodyHeight = interactive
    ? bodyLimit
    : Math.min(bodyLimit, Math.max(detail.length, Math.min(6, dashboard.runs.length)) + 2);
  const detailHeight = wide ? bodyHeight : Math.min(detail.length + 2, bodyHeight - 3);
  const listHeight = wide ? bodyHeight : bodyHeight - detailHeight;
  const selectedIndex = dashboard.runs.findIndex((run) => run.id === dashboard.selectedId);
  const maxRuns = listHeight - 2;
  const offset = Math.max(
    0,
    Math.min(selectedIndex - Math.floor(maxRuns / 2), dashboard.runs.length - maxRuns),
  );
  const recent: Line[] = dashboard.runs
    .slice(offset, offset + maxRuns)
    .map((run) => [
      (run.id === dashboard.selectedId ? "› " : "  ") +
        fit(cliText(run.status), 11, true) +
        run.request,
      stateTone[run.status],
    ]);
  if (!recent.length) recent.push([cliText("No recent runs"), "dim"]);
  const listWidth = wide ? Math.floor(width * 0.35) : width;
  const list = panel(cliText("Runs"), recent, listWidth, listHeight, color);
  const inspector = panel(
    selected ? cliText("Selected run") : cliText("Workspace defaults"),
    detail,
    wide ? width - listWidth - 2 : width,
    detailHeight,
    color,
  );
  const body = wide ? beside([list, inspector]) : [...inspector, ...list];
  const paused = dashboard.paused === true;
  const footer: Line = [
    interactive
      ? paused
        ? cliText(" PAUSED · P Resume  R Refresh  Q Quit")
        : width >= 49
          ? cliText(" ↑/↓ Select  A Active  R Refresh  P Pause  Q Quit")
          : cliText(" ↑/↓ Select A Active R Refresh P Pause Q Quit")
      : cliText(" Run in a terminal for live updates"),
    paused ? "warn" : "dim",
  ];
  const row = ([text, tone]: Line) => paint(fit(text, width), tone, color);
  return [...header.map(row), ...body, row(quotaHeading), ...quotas, row(footer)];
}
