import { pendingReconnect } from "./autopilot-reconnect.js";
import { cliText } from "./cli-language.js";
import { displayWidth } from "./cli-width.js";
import type { CruiseListing, CruiseRoundListing, RunListing } from "./run-history.js";
import { clean } from "./run-logs.js";
import { reportedTokens, type Attempt, type RunView } from "./run.js";
import { setupRetryAt } from "./worktree-setup.js";

function table(header: string[], rows: string[][]) {
  const widths = header.map(displayWidth);
  for (const row of rows)
    row.forEach((value, i) => {
      widths[i] = Math.max(widths[i] ?? 0, displayWidth(value));
    });
  const render = (row: string[]) =>
    row
      .map((cell, index) => cell.padEnd(cell.length + (widths[index] ?? 0) - displayWidth(cell)))
      .join("  ")
      .trimEnd();
  return [
    render(header),
    render(widths.map((width) => "-".repeat(width))),
    ...rows.map(render),
  ].join("\n");
}

export function formatRunList(runs: RunListing[]): string {
  if (runs.length === 0) return cliText("No runs.");
  const header = ["ID", "STATUS", "PHASE", "SUBTASKS", "CWD"];
  const rows = runs.map((run) => [
    run.id,
    cliText(run.status),
    cliText(run.phase),
    run.subtaskTotal ? run.subtaskSucceeded + "/" + run.subtaskTotal : "-",
    run.cwd,
  ]);
  return table(
    header.map((label) => cliText(label)),
    rows,
  );
}

/** Cruises are grouped by id; each row is that cruise's newest round. */
export function formatCruiseList(cruises: CruiseListing[]): string {
  if (cruises.length === 0) return cliText("No cruises.");
  const header = ["CRUISE", "RUN", "ROUND", "COMMITS", "STATUS", "DEADLINE", "CANCEL"];
  const rows = cruises.map((cruise) => [
    cruise.cruiseId,
    cruise.runId,
    cruise.round === undefined
      ? "-"
      : cruise.maxRounds === undefined
        ? String(cruise.round)
        : cruise.round + "/" + cruise.maxRounds,
    String(cruise.commits),
    cliText(cruise.status),
    cruise.deadline ?? "-",
    cruise.cancelRequested ? cliText("requested") : cliText("no"),
  ]);
  return table(
    header.map((label) => cliText(label)),
    rows,
  );
}

/** Every persisted round of one cruise, newest first. */
export function formatCruiseHistory(rounds: CruiseRoundListing[]): string {
  if (rounds.length === 0) return cliText("No cruise history.");
  const header = ["CRUISE", "ROUND", "RUN", "STATUS", "WORKSPACE", "BRANCH", "COMMIT"];
  const rows = rounds.map((round) => [
    round.cruiseId,
    round.round === undefined ? "-" : String(round.round),
    round.runId,
    cliText(round.status),
    round.cwd,
    round.branch === undefined ? "-" : clean(round.branch),
    round.commit === undefined ? "-" : round.commit,
  ]);
  return table(
    header.map((label) => cliText(label)),
    rows,
  );
}

function excerpt(text: string, limit = 200): string {
  const normalized = clean(text).replace(/\s+/g, " ").trim();
  return normalized.length > limit ? normalized.slice(0, limit) + "..." : normalized;
}

function formatReconnect(run: RunView, attempts: readonly Attempt[]): string | undefined {
  const retry = pendingReconnect(run, attempts, Date.now());
  if (!retry) return;
  const { readyAt, retries, message, candidate, reason: kind, sweeps } = retry;
  const detail = typeof message === "string" && message.trim() ? excerpt(message) : undefined;
  const reason = [kind, detail].filter(Boolean).join(": ");
  const parts = [
    cliText("phase ") + cliText(run.phase),
    cliText("candidate ") + (candidate ? excerpt(candidate) : "-"),
    cliText("reason ") + (reason || "-"),
    cliText("retries ") + (retries === undefined ? "-" : String(retries)),
  ];
  if (Number.isSafeInteger(sweeps) && sweeps >= 0) parts.push(cliText("sweeps ") + sweeps);
  parts.push(cliText("next probe ") + new Date(readyAt).toISOString());
  return cliText("Reconnect: ") + parts.join(" · ");
}

function formatSetupRetry(run: RunView, attempts: readonly Attempt[]): string | undefined {
  const retryAt = setupRetryAt(run, attempts, Date.now());
  if (retryAt === undefined) return;
  return (
    cliText("Setup retry: ") +
    cliText("waiting for automatic retry at ") +
    new Date(retryAt).toISOString()
  );
}

export function formatRunDetail(run: RunView, attempts: Attempt[]): string {
  const tokens = reportedTokens(run, attempts);
  const lines = [
    cliText("Run ") + run.id,
    cliText("State: ") +
      cliText(run.status) +
      cliText(" · phase ") +
      cliText(run.phase) +
      " · " +
      (tokens === undefined ? cliText("usage not reported") : tokens + cliText(" tokens")),
    cliText("CWD: ") + run.cwd,
  ];
  if (run.autopilot) {
    const { round, branch, deadline, commit } = run.autopilot;
    lines.push(
      cliText("Autopilot: round ") +
        round +
        " · " +
        clean(branch) +
        cliText(" · until ") +
        new Date(deadline).toISOString(),
    );
    if (commit) lines.push(cliText("Local commit: ") + commit);
  }
  const reconnect = formatReconnect(run, attempts);
  if (reconnect) lines.push(reconnect);
  const setupRetry = formatSetupRetry(run, attempts);
  if (setupRetry) lines.push(setupRetry);
  if (run.cancelRequested) lines.push(cliText("Cancellation: requested"));
  if (run.locked)
    lines.push(
      cliText(
        "Stop unconfirmed: the workspace may still change. Inspect it before resume --acknowledge-unknown.",
      ),
    );
  if (run.message) lines.push(cliText("Message: ") + clean(run.message));
  if (run.options.mode === "agent") {
    if (run.activeAgent) lines.push(cliText("Agent: ") + run.activeAgent);
    const route = run.routing;
    if (route) {
      lines.push(
        cliText("Route: ") +
          [
            route.fallbackFrom
              ? cliText("fallback from ") + route.fallbackFrom
              : route.automatic
                ? cliText("auto")
                : cliText("manual"),
            route.taskType,
            cliText(route.difficulty),
            route.readOnly ? cliText("read-only") : "",
            clean(route.reason),
            route.remainingPercent !== undefined
              ? route.remainingPercent + cliText("% remaining")
              : route.unknownQuota
                ? cliText("quota unknown")
                : "",
          ]
            .filter(Boolean)
            .join(" · "),
      );
    }
    const context = run.transfer;
    if (context)
      lines.push(
        cliText("Context: ") +
          context.mode +
          " · " +
          context.turns +
          cliText(" turns · ") +
          context.bytes +
          cliText(" bytes · ") +
          context.omitted +
          cliText(" omitted") +
          (context.shortened ? cliText(" · shortened") : ""),
      );
    if (run.answer) lines.push("", clean(run.answer));
  } else lines.push(cliText("Verification: ") + cliText(run.verification));
  if (run.executor) lines.push(cliText("Executor: ") + run.executor);
  if (run.activeSubtask) lines.push(cliText("Active subtask: ") + run.activeSubtask);
  if (run.subtasks?.length) {
    lines.push("", cliText("Subtasks:"));
    for (const task of run.subtasks) {
      const verification = task.verification ? " · " + cliText(task.verification) : "";
      lines.push(
        "  - " +
          task.id +
          " [" +
          cliText(task.status) +
          verification +
          "] " +
          clean(task.objective),
      );
    }
  }
  if (attempts.length) {
    lines.push("", cliText("Attempts:"));
    for (const attempt of attempts) {
      const parts = [cliText(attempt.phase), attempt.agent ?? "-", cliText(attempt.state)];
      if (attempt.subtaskId) parts.push(cliText("subtask ") + attempt.subtaskId);
      if (attempt.usage) parts.push(String(attempt.usage.total) + cliText(" tokens"));
      if (attempt.usage?.cachedInput)
        parts.push(attempt.usage.cachedInput + cliText(" cached input"));
      if (attempt.model) parts.push(clean(attempt.model));
      lines.push("  - " + parts.join("  "));
      if (attempt.observation) lines.push("    " + clean(attempt.observation));
    }
  }
  return lines.join("\n");
}
