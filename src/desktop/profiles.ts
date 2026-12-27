import { isServiceFailure } from "../run-status.js";
import { workflowRoles, isWorkflowPhase, type workflowPhases } from "../agents/roles.js";
import { historyProvider } from "../accounts.js";
import { classify } from "../routing.js";
import { reviewVerdict } from "../autopilot-round.js";
import type { RunView, Attempt, Feedback } from "../run.js";
import { previewModel, previewLabel, unsafe } from "./agent-preview.js";

export type { Feedback } from "../run.js";
export type ProfileRole = (typeof workflowPhases)[number] | "agent";
export function subject(request: string) {
  const { taskType, difficulty } = classify(request);
  const field =
    /演示文稿|幻灯片|报表|表格|财务|\b(?:pptx?|slides?|xlsx?|spreadsheet|excel|csv)\b/i.test(
      request,
    )
      ? "office"
      : /前端|排版|界面|交互|样式|侧边栏|\b(?:desktop|UI|UX|CSS|frontend|layout|sidebar|button)\b/i.test(
            request,
          )
        ? "ui"
        : /后端|服务端|数据库|接口|\b(?:server|backend|api|sql|database)\b/i.test(request)
          ? "backend"
          : taskType;
  return { field, difficulty };
}
export type Subject = ReturnType<typeof subject>;
export interface Profile extends Subject {
  role: ProfileRole;
  label: string;
  model?: string;
  index: number;
  samples: number;
  delivered: number;
  reviewed: number;
  passed: number;
  firstPass: number;
  repairs: number;
  firm: number;
  positive: number;
  adopted: number;
  rated: number;
  regressions: number;
  milliseconds: number;
  timed: number;
  tokens: number;
  metered: number;
  recommended?: boolean;
}

export interface Provider {
  id: string;
  label: string;
}
function rowFor(
  provider: string,
  providers: Provider[],
  model: string | undefined,
  role: ProfileRole,
  context: Subject,
): Profile {
  const index = providers.findIndex((item) => item.id === provider);
  const label = previewLabel(providers[index]?.label ?? provider, provider);
  return {
    role,
    index,
    label,
    ...context,
    ...(model && { model }),
    samples: 0,
    delivered: 0,
    reviewed: 0,
    passed: 0,
    firstPass: 0,
    repairs: 0,
    firm: 0,
    positive: 0,
    adopted: 0,
    rated: 0,
    regressions: 0,
    milliseconds: 0,
    timed: 0,
    tokens: 0,
    metered: 0,
  };
}

// Compare like-for-like samples only. Small groups are shrunk toward an even
// prior. Time and token records are not comparable when a provider omits them.
function quality(row: Profile) {
  const steady = (row.positive + 1) / (row.firm + 2);
  const adoption = (row.adopted + 1) / (row.rated + 2);
  const regression = row.regressions / (row.samples + 2);
  const repairCost = row.role === "implement" ? Math.min(row.repairs / row.samples, 2) * 0.06 : 0;
  return 0.8 * steady + 0.2 * adoption - 0.3 * regression - repairCost;
}
/** One observation per role/provider/model in a task, even after reconnects.
 * Native account names, raw prompts and attempts never cross IPC. */
export function buildProfiles(
  runs: RunView[],
  attempts: Map<string, Attempt[]>,
  feedback: Map<string, Feedback>,
  providers: Provider[],
  request: string,
) {
  const context = subject(request);
  const rows = new Map<string, Profile>();
  const regressions = new Set<string>();
  for (const run of runs) {
    for (const rule of run.protections ?? []) {
      if (rule.sample && run.ruleChecks?.some((c) => c.id === rule.id && c.state === "failed"))
        regressions.add(rule.sample);
    }
  }
  for (const run of runs) {
    if (
      run.locked ||
      run.status === "running" ||
      run.status === "cancelled" ||
      run.autopilot?.noWork ||
      !run.options?.config
    )
      continue;
    const actual = subject(run.request);
    const items = (attempts.get(run.id) ?? []).filter(
      (item) =>
        item.agent &&
        !item.beforeTurn &&
        item.state !== "running" &&
        item.state !== "uncertain" &&
        // A delegated worker did not complete the coordinator's whole job.
        (run.options.mode !== "agent" || item.phase === "agent") &&
        (item.state === "succeeded" ||
          (!isServiceFailure(item.failureKind) &&
            item.failureKind !== "session_missing" &&
            item.failureKind !== "interrupted")),
    );
    const repairs = items.filter((a) => a.phase === "repair" && a.state === "succeeded").length;
    const reviewed = reviewVerdict(run.review);
    const count = items.filter((a) => a.phase === "review" && a.state === "succeeded").length;
    const rating = feedback.get(run.id);
    const groups = new Map<Profile, Attempt[]>();
    for (const item of items) {
      if (item.phase !== "agent" && !isWorkflowPhase(item.phase)) continue;
      const provider = historyProvider(run.options.config, item.agent!);
      if (unsafe(provider)) continue;
      const model = item.model && previewModel(item.model) === item.model ? item.model : undefined;
      if (item.model && !model) continue;
      const key = JSON.stringify([provider, model, item.phase, actual]);
      let row = rows.get(key);
      if (!row) {
        row = rowFor(provider, providers, model, item.phase, actual);
        rows.set(key, row);
      }
      const group = groups.get(row) ?? [];
      group.push(item);
      groups.set(row, group);
    }
    const finalEdit = items.findLast(
      (item) => item.phase === "repair" && item.state === "succeeded",
    );
    const lastProvider = finalEdit && historyProvider(run.options.config, finalEdit.agent!);
    for (const [row, group] of groups) {
      // Retain the time and cost of retries with a result, but an interruption
      // alone says nothing about this model's performance.
      if (group.every((item) => item.state === "interrupted")) continue;
      row.samples++;
      const responded = group.some((item) => item.state === "succeeded");
      // A replacement's repair cannot turn the previous executor's
      // abandoned implementation into a successful model recommendation.
      const replaced =
        run.autopilot &&
        finalEdit &&
        (row.role === "implement" || row.role === "repair") &&
        !group.some(
          (item) =>
            item.model === finalEdit.model &&
            historyProvider(run.options.config, item.agent!) === lastProvider,
        );
      const completed = responded && !replaced && run.status === "succeeded";
      const success =
        completed && (!run.autopilot || (!!run.autopilot.commit && reviewed === "PASS"));
      if (success) row.delivered++;
      if (responded && reviewed) {
        row.reviewed++;
        if (reviewed === "PASS" && success) {
          row.passed++;
          if (!repairs && count === 1) row.firstPass++;
        }
      }
      if (responded) {
        row.repairs += repairs;
        if (rating && !replaced) {
          row.rated++;
          if (rating === "accepted") row.adopted++;
        }
        if (rating === "regression" || regressions.has(run.id)) row.regressions++;
      }
      // A valid blocking review is work done. Do not reward a rubber stamp.
      const judge = row.role === "review";
      const known =
        rating ||
        !responded ||
        reviewed ||
        run.verification === "passed" ||
        run.verification === "failed";
      if (known) {
        row.firm++;
        if (
          responded &&
          !replaced &&
          (rating ? rating === "accepted" : judge ? !!reviewed : success) &&
          !regressions.has(run.id)
        )
          row.positive++;
      }
      if (
        group.every(
          (a) =>
            a.startedAt !== undefined && a.finishedAt !== undefined && a.finishedAt >= a.startedAt,
        )
      ) {
        row.timed++;
        row.milliseconds += group.reduce((n, a) => n + a.finishedAt! - a.startedAt!, 0);
      }
      if (group.every((a) => a.usage?.total !== undefined)) {
        row.metered++;
        row.tokens += group.reduce((n, a) => n + a.usage!.total, 0);
      }
    }
  }
  const list = Array.from(rows.values()).filter((row) => row.samples > 0);
  const matching = (row: Profile) =>
    row.field === context.field && row.difficulty === context.difficulty;
  if (request.trim()) {
    for (const role of [...workflowRoles, "agent"]) {
      const candidates = list.filter(
        (row) =>
          row.role === role &&
          row.index >= 0 &&
          matching(row) &&
          row.firm >= 3 &&
          row.positive >= 2 &&
          row.positive / row.firm >= 0.6,
      );
      const sorted = candidates.sort(
        (a, b) =>
          quality(b) - quality(a) ||
          b.firm - a.firm ||
          b.firstPass / Math.max(1, b.reviewed) - a.firstPass / Math.max(1, a.reviewed) ||
          (a.timed === a.samples && b.timed === b.samples
            ? a.milliseconds / a.timed - b.milliseconds / b.timed
            : 0) ||
          (a.metered === a.samples && b.metered === b.samples
            ? a.tokens / a.metered - b.tokens / b.metered
            : 0),
      );
      if (sorted[0]) sorted[0].recommended = true;
    }
  }
  return {
    context,
    profiles: list.sort(
      (a, b) =>
        Number(!!b.recommended) - Number(!!a.recommended) ||
        Number(matching(b)) - Number(matching(a)) ||
        b.samples - a.samples,
    ),
  };
}
