import { agentLabel, statusAgent } from "./agent-identity.js";
import {
  acceptanceLines,
  linkedDelivery,
  readOnlyDelivery,
  reviewedCriteria,
  type ReviewItem,
} from "./cruise-review.js";
import { waitingForRetry } from "./cruise-results.js";
import { pendingDecision } from "./cruise-decision.js";
import { traceCruiseRun } from "./cruise-trace.js";
import { messageSummary, writerMessages } from "./cruise-events.js";
import { cruiseAttemptActive, type LiveLease } from "./cruise-live.js";
import { isEmptyPlan, requiresProjectChecks, type Delivery } from "./cruise-receipt.js";
import { pendingReconnect } from "./autopilot-reconnect.js";
import { activeCliLanguage, cliText } from "./cli-language.js";
import { displayWidth } from "./cli-width.js";
import { cruiseUsageLabels } from "./cruise-usage.js";
import type { CruiseUsage } from "./desktop/contracts.js";
import {
  cruiseListing,
  cruiseRoundListing,
  type CruiseRun,
  type CruiseListing,
  type CruiseRoundListing,
  type RunListing,
} from "./run-history.js";
import { clean, cleanExcerpt } from "./run-logs.js";
import { activeRoundExpiry, reportedTokens, type Attempt, type RunView } from "./run.js";
import {
  cruiseNotice,
  displayedState,
  skippedLabel,
  skippedSummary,
  messageDisplay,
  type CruiseRunContext,
} from "./cli-cruise-ending.js";
import { isWorktreeSetup, setupRetryAt } from "./worktree-setup.js";
import { featureLines } from "./cli-feature-map.js";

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

type StatusRow<T> = T & { stateLabel?: string };

export function formatCruisePage(runs: Iterable<CruiseRun>, history: boolean) {
  if (history)
    return formatCruiseHistory(
      Array.from(runs, (run) => ({ ...cruiseRoundListing(run), stateLabel: displayedState(run) })),
    );
  return formatCruiseList(
    Array.from(runs, (run) => {
      const skipped =
        run.status === "succeeded" && !run.locked && !run.cancelRequested && skippedLabel(run);
      return { ...cruiseListing(run), stateLabel: skipped || displayedState(run) };
    }),
  );
}

/** Cruises are grouped by id; each row is that cruise's newest round. */
export function formatCruiseList(cruises: StatusRow<CruiseListing>[]): string {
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
    cruise.stateLabel ?? cliText(cruise.status),
    cruise.deadline ?? "-",
    cruise.cancelRequested ? cliText("requested") : cliText("no"),
  ]);
  return table(
    header.map((label) => cliText(label)),
    rows,
  );
}

/** Every persisted round of one cruise, newest first. */
export function formatCruiseHistory(rounds: StatusRow<CruiseRoundListing>[]): string {
  if (rounds.length === 0) return cliText("No cruise history.");
  const header = ["CRUISE", "ROUND", "RUN", "STATUS", "WORKSPACE", "BRANCH", "COMMIT"];
  const rows = rounds.map((round) => [
    round.cruiseId,
    round.round === undefined ? "-" : String(round.round),
    round.runId,
    round.stateLabel ?? cliText(round.status),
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

function acceptance(run: RunView, earlier: Iterable<RunView>) {
  const reviewed = run.autopilot ? reviewedCriteria(run) : undefined;
  const storedPrior = run.autopilot ? priorPending(run) : undefined;
  let prior = storedPrior;
  if (
    run.autopilot &&
    !reviewed &&
    (run.autopilot.priorDelivery === undefined || storedPrior?.warning === "notes")
  )
    prior = historyPending(run, earlier) ?? storedPrior;
  const priorOpen = !reviewed && prior && prior.state !== "none" ? prior.state : undefined;
  const currentPending = reviewed?.checklist.some((row) => row.kind !== "observed") ?? false;
  const pendingAcceptance = currentPending ? ("pending" as const) : priorOpen;
  return { reviewed, prior, pendingAcceptance };
}

function decisionNotice(run: RunView, context?: CruiseRunContext) {
  const decision = context?.latest && !context.active && pendingDecision(run);
  if (!decision) return;
  return [
    cliText("Decision {0} needed · {1}", decision.index + 1, decision.question),
    cliText('Continue with resume {0} --answer "{1}=your decision"', run.id, decision.index + 1),
  ].join("\n");
}

/** One usage line shared by the terminal closing summary and human status. */
export function formatCruiseUsageLine(usage: CruiseUsage) {
  const labels = cruiseUsageLabels(usage, activeCliLanguage() ?? "en", String);
  return cliText("Cruise usage: ") + labels.join(" · ");
}

export function formatCruiseClosing(
  run: RunView,
  context: CruiseRunContext,
  attempts: readonly Attempt[] = [],
  earlier: Iterable<RunView> = [],
) {
  if (!run.autopilot || run.status === "running") return;
  if (waitingForRetry(run, attempts)) return;
  return (
    decisionNotice(run, context) ??
    cruiseNotice(
      run,
      context,
      attempts,
      context.receiptNextStep ? undefined : acceptance(run, earlier).pendingAcceptance,
      true,
    )
  );
}

function formatReconnect(run: RunView, attempts: readonly Attempt[]): string | undefined {
  const retry = pendingReconnect(run, attempts, Date.now());
  if (!retry) return;
  const { readyAt, retries, message, candidate, reason: kind, sweeps } = retry;
  const detail = typeof message === "string" && message.trim() ? excerpt(message) : undefined;
  const reason = [kind, detail].filter(Boolean).join(": ");
  const parts = [
    cliText("phase ") + cliText(run.phase),
    cliText("candidate ") + (candidate ? excerpt(statusAgent(run, candidate)) : "-"),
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

/** Confirmed handoffs from the same structured journey judgment as the desktop.
 * Only structured agents, stage and reason; never attempt text or session IDs. */
function formatHandoffs(run: RunView): string[] {
  if (!run.autopilot) return [];
  const { events, partial } = traceCruiseRun(run);
  const lines: string[] = [];
  for (const event of events) {
    if (event.kind !== "relay") continue;
    const from = (event.from && agentLabel(run, event.from)) || cliText("original Agent");
    const to = (event.agent && agentLabel(run, event.agent)) || cliText("Agent");
    const reason = cliText(
      event.reason === "repair"
        ? "replacement replied after failed repairs"
        : "replacement replied after a quota or rate limit",
    );
    const at = event.at !== undefined ? cliText(" · at {0}", new Date(event.at).toISOString()) : "";
    lines.push(
      cliText(
        "Confirmed handoff · {0} · round {1} · {2} → {3}{4}",
        reason,
        event.round,
        from,
        to,
        at,
      ),
    );
  }
  if (partial) lines.push(cliText("Handoff unconfirmed · incomplete history"));
  return lines;
}

function liveInputLabel(member: LiveLease) {
  if (member.inputLimit === "unsupported") return cliText("live input unsupported");
  if (member.inputLimit === "paused") return cliText("input paused");
  if (!member.connected) return cliText("not connected");
  return member.pending
    ? cliText("sending, cannot receive new messages")
    : cliText("can receive messages");
}

function formatLive(run: RunView, members: readonly LiveLease[]): string {
  return (
    cliText("Live team: ") +
    members
      .map((member) => {
        const states = [liveInputLabel(member)];
        if (member.approval) states.push(cliText("waiting for approval"));
        return cliText(
          "{0} ({1}, {2})",
          statusAgent(run, member.agent),
          cliText(member.role === "implement" && run.phase === "repair" ? "repair" : member.role),
          states.join(cliText(", ")),
        );
      })
      .join(" · ")
  );
}

const commitId = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

type PendingKind = "manual" | "missing" | "unknown";
interface PendingRow {
  number: number;
  kind: PendingKind;
  text?: string;
}
interface PriorPending {
  linked: boolean;
  commit?: string;
  state: "none" | "pending" | "unknown";
  rows: PendingRow[];
  warning?: "link" | "invalid" | "notes";
  checks?: "passed" | "agent";
  round?: number;
  fromHistory?: true;
}

function hasPendingReference(value: unknown) {
  return value !== undefined && (!Array.isArray(value) || value.length > 0);
}

/** Resolve only persisted references that match this round and starting commit.
 * Never fall back to planner criteria or print malformed stored fields. */
function priorPending(run: RunView): PriorPending | undefined {
  const round = run.autopilot;
  if (!round) return;
  const criteria = acceptanceLines(run);
  const prior = round.priorDelivery;
  if (prior === undefined) {
    // The count survives a missing receipt, but cannot identify a commit or its open items.
    if ((round.commits ?? 0) > 0 && criteria.length)
      return { linked: false, state: "unknown", rows: [] };
    return;
  }
  if (!prior || typeof prior !== "object" || Array.isArray(prior))
    return { linked: false, state: "unknown", rows: [], warning: "link" };
  const commit =
    typeof prior.commit === "string" && commitId.test(prior.commit) ? prior.commit : undefined;
  const linked =
    commit !== undefined &&
    Number.isSafeInteger(round.round) &&
    Number.isSafeInteger(prior.round) &&
    round.round === prior.round + 1 &&
    run.initial?.head === commit;
  if (!linked) {
    if (
      criteria.length ||
      hasPendingReference(prior.manualChecks) ||
      hasPendingReference(prior.missingEvidence)
    )
      return { linked: false, state: "unknown", rows: [], warning: "link" };
    return { linked: false, state: "none", rows: [] };
  }
  const rows: PendingRow[] = [];
  let invalid = false;
  const collect = (value: unknown, kind: "manual" | "missing") => {
    if (value === undefined) return;
    if (!Array.isArray(value)) {
      invalid = true;
      return;
    }
    for (const item of value) {
      if (typeof item !== "number" || !Number.isSafeInteger(item) || item < 1) {
        invalid = true;
        continue;
      }
      const text = criteria[item - 1];
      rows.push({
        number: item,
        kind,
        ...(text !== undefined && { text: cleanExcerpt(text) }),
      });
    }
  };
  collect(prior.manualChecks, "manual");
  collect(prior.missingEvidence, "missing");
  const merged = new Map<number, PendingRow>();
  for (const row of rows) {
    const existing = merged.get(row.number);
    if (!existing) merged.set(row.number, row);
    else if (existing.kind !== row.kind) existing.kind = "unknown";
  }
  const resolved = [...merged.values()];
  if (invalid)
    return {
      linked: true,
      commit,
      state: "unknown",
      rows: resolved,
      warning: "invalid",
    };
  if (!resolved.length) {
    if (criteria.length)
      return { linked: true, commit, state: "unknown", rows: [], warning: "notes" };
    return { linked: true, commit, state: "none", rows: [] };
  }
  return {
    linked: true,
    commit,
    state: "pending",
    rows: resolved,
  };
}

/** A running step may check only its direct predecessor. An empty plan can
 * also need the chain of read-only reviews leading back to a delivery. */
export function needsCruiseHistory(run: RunView) {
  const target = run.autopilot;
  const goal = run.options?.cruiseTask;
  const acceptance = run.options?.acceptance;
  const prior = target?.priorDelivery;
  if (run.status === "running")
    return !!(
      target?.id &&
      prior &&
      !target.commit &&
      !target.noWork &&
      !run.locked &&
      !run.cancelRequested &&
      !run.review &&
      run.phase !== "done" &&
      priorPending(run)?.warning === "notes"
    );
  // A linked delivery with no open-item lists may have verified empty notes
  // or may have lost them. Only an immediate trusted review can tell which.
  const notesUnrecorded =
    prior === undefined ||
    (typeof prior === "object" &&
      prior !== null &&
      !Array.isArray(prior) &&
      !hasPendingReference(prior.manualChecks) &&
      !hasPendingReference(prior.missingEvidence));
  return (
    !!target?.id &&
    notesUnrecorded &&
    target.noWork === true &&
    (target.commits ?? 0) > 0 &&
    Number.isSafeInteger(target.round) &&
    target.round >= (prior === undefined ? 3 : 2) &&
    typeof target.branch === "string" &&
    !!target.branch.trim() &&
    run.status === "succeeded" &&
    run.phase === "done" &&
    !run.subtasks?.length &&
    !run.review &&
    typeof goal === "string" &&
    !!goal.trim() &&
    typeof acceptance === "string" &&
    !!acceptance.trim() &&
    typeof run.initial?.head === "string" &&
    commitId.test(run.initial.head) &&
    run.checkpoint?.head === run.initial.head &&
    run.checkpoint?.fingerprint === run.initial.fingerprint
  );
}

/** Follow one chronological stream only to the requested round. Never keep
 * earlier configurations or expose a different round's private review notes. */
function historyPending(run: RunView, earlier: Iterable<RunView>): PriorPending | undefined {
  const target = run.autopilot;
  if (!target?.id || !needsCruiseHistory(run)) return;
  let previous: RunView | undefined;
  let latest: ReviewItem[] | undefined;
  let carried: Delivery | undefined;
  for (const item of earlier) {
    if (item.id === run.id) break;
    const round = item.autopilot;
    if (!round || round.id !== target.id || round.round >= target.round) continue;
    if (!Number.isSafeInteger(round.round) || round.round <= (previous?.autopilot?.round ?? 0))
      return;
    if (target.priorDelivery === undefined) {
      latest = round.noWork ? reviewedCriteria(item)?.checklist : undefined;
      carried = latest && previous ? readOnlyDelivery(item, previous, carried) : undefined;
    }
    previous = item;
  }
  if (!previous) return;
  const delivery =
    run.status === "running"
      ? linkedDelivery(run, previous)
      : readOnlyDelivery(run, previous, carried);
  if (!delivery) return;
  if (target.priorDelivery !== undefined) {
    // An omitted list is reliable only if every item in the named review was observed.
    latest = reviewedCriteria(previous)?.checklist;
    if (latest?.some((item) => item.kind !== "observed")) return;
  }
  if (!latest) return;
  const rows: PendingRow[] = [];
  latest.forEach((item, index) => {
    if (item.kind === "observed") return;
    rows.push({ number: index + 1, kind: item.kind, text: cleanExcerpt(item.criterion) });
  });
  return {
    linked: true,
    commit: delivery.commit,
    state: rows.length ? "pending" : "none",
    rows,
    checks: delivery.checks,
    round: delivery.round,
    fromHistory: true,
  };
}

export function formatRunDetail(
  run: RunView,
  attempts: Attempt[],
  earlier: Iterable<RunView> = [],
  approval?: { expiresAt: number },
  context?: CruiseRunContext,
  readUsage?: () => CruiseUsage | undefined,
): string {
  const tokens = reportedTokens(run, attempts);
  const usage =
    tokens === undefined
      ? cliText(run.autopilot ? "this round usage not reported" : "usage not reported")
      : run.autopilot
        ? cliText("this round reported {0} tokens", tokens)
        : tokens + cliText(" tokens");
  const { reviewed, prior, pendingAcceptance } = acceptance(run, earlier);
  const state = displayedState(run, true);
  // During repair the checkpoint still describes the last completed edit.
  // Current participation comes only from the live team above the attempts.
  const repairing = !!run.autopilot && run.phase === "repair" && run.status === "running";
  const lines = [
    cliText("Run ") + run.id,
    cliText("State: ") +
      displayedState(run) +
      cliText(" · phase ") +
      cliText(run.phase) +
      " · " +
      usage,
  ];
  const cruiseUsage = readUsage?.();
  if (run.autopilot && cruiseUsage) lines.push(formatCruiseUsageLine(cruiseUsage));
  if (pendingAcceptance === "pending")
    lines.push(
      cliText("Acceptance: still pending · execution {0} · user acceptance not confirmed", state),
    );
  else if (pendingAcceptance === "unknown")
    lines.push(
      cliText(
        "Acceptance: unknown · execution {0} · previous criteria could not be linked reliably",
        state,
      ),
    );
  else if (!reviewed && prior?.fromHistory && prior.linked && prior.state === "none")
    lines.push(
      run.status === "running"
        ? cliText("Previous review · all criteria had evidence. Current round still in progress.")
        : cliText(
            "Acceptance: no open criteria in the latest linked review · execution {0}",
            state,
          ),
    );
  lines.push(cliText("CWD: ") + run.cwd);
  if (run.autopilot) {
    const { round, branch, deadline, commit } = run.autopilot;
    lines.push(
      cliText("Autopilot: round ") +
        round +
        " · " +
        (typeof branch === "string" && branch.trim() ? clean(branch) : cliText("unknown")) +
        cliText(" · until ") +
        new Date(deadline).toISOString(),
    );
    const skipped = skippedSummary(run);
    lines.push(...featureLines(run, true));
    if (skipped) lines.push(skipped);
    const until = activeRoundExpiry(
      run,
      attempts.findLast((attempt) => attempt.phase !== "agent"),
    );
    if (until !== undefined) {
      const seconds = Math.ceil((until - Date.now()) / 1000);
      lines.push(
        seconds > 0
          ? cliText("Round timer · about {0}s remaining across all stages", seconds)
          : cliText("Round timer elapsed · waiting for an update"),
      );
    }
    const delivery = run.autopilot.priorDelivery;
    if (prior?.linked && prior.commit) {
      const checks = prior.checks ?? delivery?.checks;
      const committedRound = prior.round ?? delivery?.round;
      const label =
        prior.fromHistory &&
        typeof committedRound === "number" &&
        Number.isSafeInteger(committedRound) &&
        committedRound !== run.autopilot.round - 1
          ? cliText("Linked delivery (round {0}): ", committedRound)
          : cliText("Previous delivery: ");
      lines.push(
        label +
          prior.commit +
          " · " +
          (checks === "passed" || checks === "agent" ? cliText(checks) : cliText("unknown")),
      );
    }
    if (requiresProjectChecks(run)) lines.push(cliText("Project checks required after every edit"));
    if (commit) lines.push(cliText("Local commit: ") + commit);
    const messages = writerMessages(run);
    if (messages) lines.push(messageSummary(messages));
    lines.push(...formatHandoffs(run));
    if (!reviewed && prior && prior.state !== "none") {
      const commitLabel = prior.commit ?? cliText("commit unknown");
      if (prior.rows.length)
        lines.push(
          cliText("Previous open criteria (numbers follow nonempty lines of your acceptance):"),
        );
      if (prior.warning === "link")
        lines.push(
          cliText(
            "Previous delivery record does not match this round or starting commit; its open criteria are unknown.",
          ),
        );
      if (prior.warning === "invalid")
        lines.push(cliText("Previous criteria references are invalid; their status is unknown."));
      if (prior.warning === "notes")
        lines.push(
          cliText(
            "Previous delivery did not carry linked acceptance notes; open criteria are unknown.",
          ),
        );
      for (const row of prior.rows) {
        const kind =
          row.kind === "manual"
            ? cliText("manual check")
            : row.kind === "missing"
              ? cliText("missing evidence")
              : cliText("unknown category");
        lines.push(
          cliText(
            "  - [{0}] {1} · commit {2} · {3}",
            row.number,
            kind,
            commitLabel,
            row.text ?? cliText("criterion text unavailable"),
          ),
        );
      }
      if (prior.warning === "invalid")
        lines.push(
          cliText(
            "  - unknown condition reference · commit {0} · {1}",
            commitLabel,
            cliText("criterion text unavailable"),
          ),
        );
    }
    if (reviewed) {
      lines.push(
        run.options.acceptance
          ? cliText("Your criteria · reviewer notes")
          : cliText("Step criteria · reviewer notes"),
      );
      for (const row of reviewed.checklist) {
        const note =
          row.kind === "observed"
            ? row.note
            : row.kind === "manual"
              ? cliText("Manual check · ") + row.note
              : cliText("No itemized evidence");
        lines.push("  - " + row.criterion, "    " + note);
      }
    }
  }
  const reconnect = formatReconnect(run, attempts);
  if (reconnect) lines.push(reconnect);
  const setupRetry = formatSetupRetry(run, attempts);
  if (setupRetry) lines.push(setupRetry);
  if (
    approval &&
    run.status === "running" &&
    !run.cancelRequested &&
    !run.locked &&
    Number.isSafeInteger(approval.expiresAt) &&
    approval.expiresAt > Date.now()
  )
    lines.push(
      cliText(
        "Command approval: waiting for you · expires {0} · Allow or deny in the Ekiden desktop app under Live team",
        new Date(approval.expiresAt).toISOString(),
      ),
    );
  if (run.cancelRequested) lines.push(cliText("Cancellation: requested"));
  if (run.locked && !run.autopilot)
    lines.push(
      cliText(
        "Stop unconfirmed: the workspace may still change. Inspect it before resume --acknowledge-unknown.",
      ),
    );
  const live = context?.live;
  if (live?.length) lines.push(formatLive(run, live));
  const decision = decisionNotice(run, context);
  if (decision) lines.push(decision);
  else {
    const notice =
      !reconnect && !setupRetry && cruiseNotice(run, context, attempts, pendingAcceptance, false);
    if (run.message) {
      const message = messageDisplay(run, run.message, !!notice);
      if (message) lines.push(cliText("Message: ") + message);
    }
    if (notice) lines.push(notice);
  }
  if (run.options.mode === "agent") {
    const chat = run.orchestration;
    if (chat) {
      if (chat.planner)
        lines.push(cliText("Read-only planner · {0}", statusAgent(run, chat.planner)));
      if (chat.plan) {
        lines.push(cliText("Plan · {0}", cleanExcerpt(chat.plan.summary)));
        for (const [index, step] of (chat.plan.steps ?? []).entries())
          lines.push("  " + (index + 1) + ". " + cleanExcerpt(step));
        if (chat.plan.files)
          lines.push(cliText("Files · {0}", chat.plan.files.map(cleanExcerpt).join(", ")));
        for (const check of chat.plan.checks ?? [])
          lines.push(cliText("Planned check · {0}", cleanExcerpt(check)));
        for (const condition of chat.plan.replanIf ?? [])
          lines.push(cliText("Replan if · {0}", cleanExcerpt(condition)));
      }
      for (const handoff of chat.history)
        lines.push(cliText("Progress review · {0}", cleanExcerpt(handoff.progress)));
      if (chat.executor && run.verification !== "pending")
        lines.push(
          cliText("Verification: ") +
            cliText(run.verification === "agent" ? "reported by the executor" : run.verification),
        );
    }
    if (run.activeAgent && !live?.length)
      lines.push(cliText("Agent: ") + statusAgent(run, run.activeAgent));
    const route = run.routing;
    if (route) {
      lines.push(
        cliText("Route: ") +
          [
            route.fallbackFrom
              ? cliText("fallback from ") + statusAgent(run, route.fallbackFrom)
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
  } else if (isEmptyPlan(run))
    lines.push(cliText("Verification: not run · no task was selected in this round"));
  else
    lines.push(
      cliText(
        repairing && run.verification !== "pending" ? "Previous verification: " : "Verification: ",
      ) + cliText(run.verification),
    );
  if (run.executor)
    lines.push(
      cliText(repairing ? "Previous executor: " : "Executor: ") + statusAgent(run, run.executor),
    );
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
      const state =
        run.autopilot &&
        attempt.agent &&
        attempt.state === "running" &&
        !cruiseAttemptActive(run, attempt, live)
          ? "activity unconfirmed"
          : attempt.state;
      const parts = [
        cliText(run.autopilot && isWorktreeSetup(attempt) ? "worktree setup" : attempt.phase),
        attempt.agent ? statusAgent(run, attempt.agent) : "-",
        cliText(state),
      ];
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
