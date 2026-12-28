import { isQuotaFailure, isReconnectFailure } from "../run-status.js";
import { isWorkflowPhase } from "../agents/roles.js";
import { reviewVerdict } from "../autopilot-round.js";
import { clean } from "../run-logs.js";
import type { CruiseRun } from "../run-history.js";
import type { CruiseJourney, Run } from "../run.js";
import type { Store } from "../store.js";
import { selectedSuggestion } from "../next-steps.js";
import { agentLabel, desktopCruiseRound } from "./cruise-detail.js";
import { certified } from "./delivery.js";
import type { CruiseBrief, CruiseEvidence, CruiseMilestone, CruiseResult } from "./contracts.js";

function excerpt(raw: unknown, length: number) {
  if (typeof raw !== "string" || !raw.trim()) return;
  const value = clean(raw).trim();
  return value.length <= length ? value : value.slice(0, length) + "…";
}

function timestamp(value?: number) {
  return typeof value === "number" && Number.isFinite(new Date(value).getTime())
    ? value
    : undefined;
}

type Entry = CruiseJourney["events"][number];
function label(run: CruiseRun, id?: string) {
  if (!id) return;
  return agentLabel(run, id)?.slice(0, 80);
}

/** One failure can lead to many probes, or none. Credit a completed handoff only
 * once a reply was received in that very stage. A new stage is not recovery. */
function trace(run: CruiseRun, report: CruiseBrief, waiting: Map<string, Set<string>>) {
  const { journey, round } = run.autopilot;
  const events: CruiseMilestone[] = [];
  const pending = new Map<Run["phase"], Entry[]>();
  if (!journey || journey.truncated) report.partial = true;
  for (const event of journey?.events ?? []) {
    const { phase, kind, at, agent } = event;
    const mark = { phase, round, at: timestamp(at), agent: label(run, agent) };
    if (kind === "reply") {
      const failures = pending.get(phase) ?? [];
      const limited = failures.findLast((item) => isQuotaFailure(item.kind));
      const lost = failures.findLast((item) => isReconnectFailure(item.kind));
      const role = phase === "repair" ? "implement" : phase;
      const earlier = waiting.get(role) ?? new Set<string>();
      if (agent && earlier.delete(agent)) events.push({ ...mark, kind: "return" });
      if (limited && agent && limited.agent !== agent) {
        report.relays++;
        events.push({ ...mark, kind: "relay", from: label(run, limited.agent) });
        for (const failed of failures)
          if (failed.agent && failed.agent !== agent && isQuotaFailure(failed.kind))
            earlier.add(failed.agent);
        waiting.set(role, earlier);
      }
      if (lost || (limited && limited.agent === agent)) {
        report.recoveries++;
        events.push({
          ...mark,
          kind: "recovered",
          from: label(run, lost?.agent ?? limited?.agent),
        });
      }
      pending.delete(phase);
      continue;
    }
    if (kind === "resume" || kind === "escalate" || kind === "quota_pending") {
      if (kind === "resume") report.resumes++;
      events.push({ ...mark, kind });
      continue;
    }
    report.incidents++;
    const failures = pending.get(phase) ?? [];
    failures.push(event);
    pending.set(phase, failures);
    events.push({ ...mark, kind });
  }
  return events;
}

/** The history list is filtered and paged. The receipt always covers the
 * entire cruise. Do not send stored configurations, raw attempts or logs. */
export function cruiseBrief(
  store: Store,
  cruiseId: string,
  root?: string,
): CruiseBrief | undefined {
  const preserved = new Set<string>();
  const commits = new Set<string>();
  const groups = new Map<string, CruiseResult>();
  const waiting = new Map<string, Set<string>>();
  let report: CruiseBrief | undefined;
  let last: CruiseRun | undefined;
  for (const run of store.cruiseRuns(undefined, undefined, undefined, {
    cruiseId,
    chronological: true,
  })) {
    last = run;
    const { journey, round, deadline, skipped } = run.autopilot;
    const currentProject = (run.initial?.worktree?.project ?? run.root) === root;
    if (!report) {
      const task = excerpt(run.options?.cruiseTask, 4000);
      const startedAt = timestamp(journey?.startedAt);
      const until = timestamp(deadline);
      report = {
        cruiseId,
        runId: run.id,
        rounds: 0,
        commits: 0,
        incidents: 0,
        relays: 0,
        recoveries: 0,
        resumes: 0,
        ending: "active",
        events: [{ kind: "start", round, at: startedAt }],
        results: [],
        concerns: [],
        partial: false,
        currentProject,
        active: false,
        ...(task && currentProject && { task }),
        ...(until !== undefined && { deadline: until }),
        ...(startedAt !== undefined && { startedAt }),
      };
    }
    report.rounds++;
    report.runId = run.id;
    const verdict = typeof run.review === "string" && reviewVerdict(run.review);
    const item: CruiseResult = {
      ...desktopCruiseRound(run),
      verification: run.verification,
      editable: currentProject && !run.locked && run.status !== "running",
      ...(verdict && { verdict }),
      ...(run.autopilot.repairs?.history?.some((entry) => entry.issue) && { stalled: true }),
    };
    for (const { runId } of skipped ?? []) {
      if (preserved.has(runId)) continue;
      preserved.add(runId);
      const issue = report.concerns.find((r) => r.runId === runId);
      if (issue) {
        issue.isolated = true;
        report.events.push({
          kind: "preserved",
          round: issue.round ?? round,
          objective: issue.objective,
          at: timestamp(journey?.startedAt),
        });
      }
    }
    report.events.push(...trace(run, report, waiting));
    if (item.commit) {
      commits.add(item.commit);
      report.events.push({
        kind: "commit",
        round,
        objective: item.objective,
        at: timestamp(journey?.stoppedAt),
      });
    }
    if (item.outcome === "committed" || item.outcome === "no-change") {
      const task = run.subtasks?.[0];
      const key = task?.objective
        ? JSON.stringify([task.objective.trim(), task.acceptanceCriteria, run.root, item.outcome])
        : run.id;
      const group = groups.get(key);
      if (group) {
        const earlier = group.earlier ?? [];
        delete group.earlier;
        delete group.repeats;
        earlier.push(group);
        item.earlier = earlier;
        item.repeats = earlier.length + 1;
      }
      groups.set(key, item);
    } else if (item.outcome !== "no-task" && item.outcome !== "running") report.concerns.push(item);
  }
  if (!report || !last) return;
  report.commits = commits.size;
  report.results = [...groups.values()];
  report.active = last.status === "running" || store.supervisorActive(cruiseId);
  if (!report.active) {
    const { round, maxRounds, journey, noWork } = last.autopilot;
    const at = timestamp(journey?.stoppedAt);
    if (at !== undefined) report.stoppedAt = at;
    if (!report.startedAt || !at || at < report.startedAt) report.partial = true;
    // Only describe a boundary when the checkpoint actually supports it.
    report.ending = last.locked
      ? "unfinished"
      : last.status === "cancelled" || last.cancelRequested
        ? "cancelled"
        : last.status !== "succeeded"
          ? "unfinished"
          : noWork
            ? "no-work"
            : maxRounds && round >= maxRounds
              ? "max-rounds"
              : at && report.deadline && at >= report.deadline
                ? "deadline"
                : "ended";
    report.events.push({ kind: "stop", round, at });
  }
  return report;
}

// A reply may report a failed check and still be essential to a handoff.
// Count actual replies, never dispatches, probes or unconfirmed recoveries.
function participation(store: Store, run: CruiseRun) {
  const { journey } = run.autopilot;
  const replies = journey?.events.filter((event) => event.kind === "reply");
  const records = replies?.length
    ? replies
    : store
        .attempts(run.id)
        .filter((attempt) => attempt.state === "succeeded" && !attempt.beforeTurn);
  const stages: CruiseEvidence["stages"] = [];
  let previous: string | undefined;
  for (const { phase, agent } of records) {
    if (!isWorkflowPhase(phase)) continue;
    const name = label(run, agent);
    const last = stages.at(-1);
    if (name) {
      if (last?.phase === phase && previous === agent) last.replies++;
      else stages.push({ phase, agent: name, replies: 1 });
    }
    previous = name ? agent : undefined;
  }
  return {
    stages: stages.slice(-20),
    ...((stages.length > 20 || journey?.truncated) && {
      earlierStages: true as const,
    }),
  };
}

/** Requested explicitly, after the main process has verified project ownership. */
export function cruiseEvidence(store: Store, run: CruiseRun): CruiseEvidence {
  const version = certified(run);
  const source = selectedSuggestion(run);
  const summary = excerpt(run.implementation ?? run.subtasks?.[0]?.result, 1600);
  const review = excerpt(run.review, 1600);
  const checks = excerpt(run.tests, 1600);
  const note = excerpt(run.message, 600);
  const criteria = (run.subtasks?.[0]?.acceptanceCriteria ?? [])
    .slice(0, 10)
    .flatMap((item) => excerpt(item, 300) ?? []);
  const instructions = run.autopilot.instructions?.map(({ kind, text }) => ({
    kind,
    text: clean(text),
  }));
  const progress = run.autopilot.repairs?.history?.flatMap(({ executor, issue, method }) =>
    issue
      ? [
          {
            agent: label(run, executor) ?? "Agent",
            issue,
            ...(method && { method: clean(method) }),
          },
        ]
      : [],
  );
  return {
    ...(version && { receipt: { checkpoint: version.commit, feedback: store.feedback(run.id) } }),
    ...(run.ruleChecks && { checksByRule: run.ruleChecks }),
    ...(progress?.length && { progress }),
    criteria,
    ...participation(store, run),
    ...(source && {
      observation: { evidence: source.evidence, files: source.files, commit: source.commit },
    }),
    ...(instructions?.length && { instructions }),
    ...(summary && { summary }),
    ...(review && { review }),
    ...(checks && { checks }),
    ...(note && { note }),
  };
}
