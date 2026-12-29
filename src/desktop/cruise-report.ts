import { reviewedCriteria } from "../cruise-review.js";
import { cruiseEnding, emptyPlanReason } from "../cruise-receipt.js";
import {
  ACCEPTANCE_MAX_LENGTH,
  CRUISE_TASK_MAX_LENGTH,
  DECISION_MAX_LENGTH,
} from "../cruise-task.js";
import { isWorkflowPhase } from "../agents/roles.js";
import { traceCruiseRun } from "../cruise-trace.js";
import { writerMessages } from "../cruise-events.js";
import {
  cruiseResults,
  cruiseStop,
  missingReviewVerdict,
  selectedCruiseTask,
} from "../cruise-results.js";
import { reviewBlockKind } from "../run-status.js";
import { t } from "../i18n.js";
import { cleanExcerpt as clean } from "../run-logs.js";
import type { CruiseRun } from "../run-history.js";
import type { Store } from "../store.js";
import { selectedSuggestion } from "../next-steps.js";
import { agentLabel } from "../agent-identity.js";
import { featureCounts } from "./cruise-detail.js";
import { certified } from "./delivery.js";
import type { CruiseBrief, CruiseEvidence, CruiseMilestone, CruiseResult } from "./contracts.js";

function excerpt(raw: unknown, length: number) {
  if (typeof raw !== "string" || !raw.trim()) return;
  const value = clean(raw).trim();
  if (value.length <= length) return value;
  const chars = Array.from(value);
  return chars.length <= length ? value : chars.slice(0, length).join("") + "…";
}

function timestamp(value?: number) {
  return typeof value === "number" && Number.isFinite(new Date(value).getTime())
    ? value
    : undefined;
}

function label(run: CruiseRun, id?: string) {
  if (!id) return;
  return agentLabel(run, id)?.slice(0, 80);
}

function trace(run: CruiseRun, report: CruiseBrief, waiting: Map<string, Set<string>>) {
  const trail = traceCruiseRun(run, waiting);
  if (trail.partial) report.partial = true;
  report.incidents += trail.incidents;
  report.relays += trail.relays;
  report.recoveries += trail.recoveries;
  report.resumes += trail.resumes;
  return trail.events.map((event): CruiseMilestone => ({
    ...event,
    agent: label(run, event.agent),
    ...((event.kind === "relay" || event.kind === "recovered") && {
      from: label(run, event.from),
    }),
  }));
}

/** The history list is filtered and paged. The receipt always covers the
 * entire cruise. Do not send stored configurations, raw attempts or logs. */
export function cruiseBrief(
  store: Store,
  cruiseId: string,
  root?: string,
): CruiseBrief | undefined {
  const groups = new Map<string, CruiseResult>();
  const waiting = new Map<string, Set<string>>();
  let report: CruiseBrief | undefined;
  let last: CruiseRun | undefined;
  const history = store.cruiseRuns(undefined, undefined, undefined, {
    cruiseId,
    chronological: true,
  });
  const { rounds, commits, readUsage } = cruiseResults(history, root);
  for (const { run, currentProject, item, gap, independent, conflict } of rounds) {
    const previous: CruiseRun | undefined = last;
    last = run;
    const { journey, round, deadline } = run.autopilot;
    if (!report) {
      const task = excerpt(run.options?.cruiseTask, CRUISE_TASK_MAX_LENGTH);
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
    if (gap) report.missingHistory = true;
    if (independent?.length) report.unlinkedAcceptance = "pending";
    else if (conflict) report.unlinkedAcceptance ??= "unknown";
    report.runId = run.id;
    const issue = report.concerns.at(-1);
    if (issue?.isolated && issue.runId === previous?.id) {
      report.events.push({
        kind: "preserved",
        round: previous.autopilot.round,
        objective: issue.objective,
        at: timestamp(journey?.startedAt),
      });
    }
    const events = trace(run, report, waiting);
    report.events.push(...events);
    if (
      currentProject &&
      item.stop?.reason === "review-blocked" &&
      item.verdict === "BLOCK" &&
      reviewBlockKind(run.review) === "missing-verification"
    )
      item.needsVerification = true;
    if (currentProject && journey?.events.length) {
      const relay = participation(run);
      const handoff = events.findLast((event) => event.kind === "relay");
      const correction = run.autopilot.correction;
      if (relay.stages.length)
        item.relay = {
          ...relay,
          ...(handoff && { handoff }),
          ...(correction && { correction: correction.verificationOnly ? "verify" : "edit" }),
        };
    }
    if (item.outcome === "committed") {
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
    } else if (item.outcome !== "no-task" && item.outcome !== "running") {
      report.concerns.push(item);
      // A later empty plan must not erase a recorded stop from the replay.
      if (item.stop)
        report.events.push({
          kind: "concern",
          runId: item.runId,
          round,
          at: timestamp(journey?.stoppedAt),
        });
    }
  }
  if (!report || !last) return;
  if (report.currentProject && (last.initial?.worktree?.project ?? last.root) === root) {
    const features = featureCounts(last);
    if (features) report.features = features;
  }
  report.commits = commits.size;
  report.results = [...groups.values()];
  report.active = last.status === "running" || store.supervisorActive(cruiseId);
  if (!report.active) {
    const { round, journey, decisions } = last.autopilot;
    const sameProject =
      report.currentProject && (last.initial?.worktree?.project ?? last.root) === root;
    const pendingTasks = sameProject && store.pendingTasks(cruiseId);
    if (pendingTasks) report.pendingTasks = pendingTasks;
    const reason = sameProject && emptyPlanReason(last);
    if (reason) report.noTaskReason = reason;
    if (report.currentProject && !last.locked) {
      const { counts } = readUsage(store);
      if (counts) report.usage = counts;
    }
    if (sameProject && decisions?.length) report.decisions = decisions.map((text) => clean(text));
    if (
      sameProject &&
      last.autopilot.needsInput &&
      last.status === "blocked" &&
      !last.locked &&
      !last.cancelRequested
    ) {
      const question = excerpt(last.message, DECISION_MAX_LENGTH);
      if (question) {
        report.needsInput = question;
        if (
          last.phase === "done" &&
          !last.subtasks?.length &&
          last.initial.fingerprint === last.checkpoint.fingerprint
        )
          report.concerns = report.concerns.filter((item) => item.runId !== last?.id);
      }
    }
    const at = timestamp(journey?.stoppedAt);
    if (at !== undefined) report.stoppedAt = at;
    if (!report.startedAt || !at || at < report.startedAt) report.partial = true;
    report.ending = cruiseEnding(last, report.deadline);
    report.events.push({ kind: "stop", round, at });
  }
  return report;
}

// A reply may report a failed check and still be essential to a handoff.
// Count actual replies, never dispatches, probes or unconfirmed recoveries.
function participation(run: CruiseRun, store?: Store) {
  const { journey } = run.autopilot;
  const replies = journey?.events.filter((event) => event.kind === "reply");
  const records = replies?.length
    ? replies
    : (store
        ?.attempts(run.id)
        .filter((attempt) => attempt.state === "succeeded" && !attempt.beforeTurn) ?? []);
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

/** Replace only exact generated stop messages. Free text, questions and
 * reviewer prose stay verbatim. A historical round never points at its own
 * resume command when a newer round already exists. */
function evidenceNote(run: CruiseRun, hasNewer: boolean) {
  const raw = run.message;
  if (typeof raw !== "string" || !raw.trim()) return;
  if (!run.locked && run.failureKind === "timeout" && raw === "Run timed out")
    return t("本轮执行超时。");
  if (missingReviewVerdict(run))
    return hasNewer
      ? t("审查未给出可判定的 PASS 或 BLOCK 结论。此后已有新轮次，请查看最新一轮。")
      : t("审查未给出可判定的 PASS 或 BLOCK 结论。请核对审查记录后再决定是否重试。");
  if (
    raw === "Workflow stop acknowledged. Resume the task to continue." &&
    run.status === "blocked" &&
    !run.locked
  )
    return hasNewer
      ? t("已确认上次执行停止。此后已有新轮次，请查看最新一轮。")
      : t("已确认上次执行停止，任务仍保持暂停。");
  return excerpt(raw, 600);
}

/** Requested explicitly, after the main process has verified project ownership. */
export function cruiseEvidence(store: Store, run: CruiseRun): CruiseEvidence {
  const version = certified(run);
  const objective = excerpt(selectedCruiseTask(run)?.objective, CRUISE_TASK_MAX_LENGTH);
  const messages = writerMessages(run);
  const source = selectedSuggestion(run);
  const summary = excerpt(run.implementation ?? run.subtasks?.[0]?.result, 1600);
  const reviewed = reviewedCriteria(run);
  const review = excerpt(reviewed?.review ?? run.review, 1600);
  const checks = excerpt(run.tests, 1600);
  const stop = cruiseStop(run);
  const newest = store.latestCruiseRun(run.autopilot.id);
  const hasNewer = !!newest && newest.id !== run.id;
  const note = evidenceNote(run, hasNewer);
  // Preserve all conditions admitted by the plan and assignment schemas.
  const criteria = (run.subtasks?.[0]?.acceptanceCriteria ?? [])
    .slice(0, 20)
    .flatMap((item) => excerpt(item, 1000) ?? []);
  const acceptance = excerpt(run.options?.acceptance, ACCEPTANCE_MAX_LENGTH);
  const correction = excerpt(run.autopilot.correction?.feedback, 1600);
  const priorDelivery = run.autopilot.priorDelivery;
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
    ...(objective && { objective }),
    ...(version && { receipt: { checkpoint: version.commit, feedback: store.feedback(run.id) } }),
    ...(run.ruleChecks && { checksByRule: run.ruleChecks }),
    ...(progress?.length && { progress }),
    ...(stop && { stop }),
    criteria,
    ...(acceptance && { acceptance }),
    ...(run.autopilot.decisions?.length && {
      decisions: run.autopilot.decisions.map((value) => clean(value)),
    }),
    ...(correction && { correction }),
    ...(priorDelivery && { priorDelivery }),
    ...participation(run, store),
    ...(messages && { messages }),
    ...(source && {
      observation: { evidence: source.evidence, files: source.files, commit: source.commit },
    }),
    ...(instructions?.length && { instructions }),
    ...(summary && { summary }),
    ...(review && { review }),
    ...(reviewed && { checklist: reviewed.checklist }),
    ...(checks && { checks }),
    ...(note && { note }),
  };
}
