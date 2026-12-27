import type { Adapters } from "../adapters/types.js";
import { accountLabel, historyProvider } from "../accounts.js";
import { modelSettings } from "../config.js";
import { reportedTokens, type Run, type RunView, type Attempt } from "../run.js";
import type { Store } from "../store.js";
import { safePrediction } from "../predictions.js";
import type { ConversationPage, RunDetail, RunOutputSnapshot } from "./contracts.js";

function summarize(run: Run, adapters: Adapters) {
  const { id, request, status, phase, conversation, options, activeAgent } = run;
  const actual = activeAgent && historyProvider(options.config, activeAgent);
  const pools = options.config.localAccounts;
  return {
    id,
    request,
    status,
    phase,
    mode: options.mode,
    conversationId: conversation?.id ?? id,
    conversationTitle: conversation?.title ?? request,
    primary: activeAgent ?? options.agent ?? options.config.coordinator,
    // Preferences are not evidence of the agent that actually ran.
    ...(actual && Object.hasOwn(adapters, actual) && { actualPrimary: actual }),
    ...(pools && {
      accountLabels: Object.fromEntries(
        Object.values(pools).flatMap((pool) =>
          pool.order.map((item) => [item.id, accountLabel(options.config, item.id)!]),
        ),
      ),
    }),
  };
}

/** Only display fields cross to the renderer. */
function shown(attempts: Attempt[]) {
  return attempts.map(({ phase, agent, model, state, reason, usage, observation }) => ({
    phase,
    state,
    ...(observation && { observation }),
    ...(usage && { usage }),
    ...(agent && { agent }),
    ...(model && { model }),
    ...(reason && { reason }),
  }));
}

const pageSize = 30;

/** Fetch the log and attempt records for a whole page in two requests, even
 * when its messages come from several ancestors. */
function readPage(
  store: Store,
  project: string,
  chat: string,
  adapters: Adapters,
  cursor: { before: string } | { current: string },
) {
  const recent = store.visibleConversation(
    project,
    chat,
    pageSize + 1,
    "before" in cursor ? cursor.before : undefined,
  );
  const turns = recent.slice(0, pageSize).reverse();
  const ids = turns.map((turn) => turn.id);
  if ("current" in cursor && !ids.includes(cursor.current)) ids.push(cursor.current);
  const records = store.attemptsFor(ids);
  const activities = store.activitiesFor(ids);
  const page: ConversationPage = {
    ...(recent.length > pageSize && { hasEarlier: true }),
    conversation: turns.map((turn) => {
      const seen = turn.options.mode === "agent" ? records.get(turn.id)! : [];
      return {
        ...summarize(turn, adapters),
        ...(turn.ruleChecks && { checksByRule: turn.ruleChecks }),
        ...(turn.options.light?.trial && { sampleOnly: true as const }),
        routing: turn.routing,
        transfer: turn.transfer,
        tokens: reportedTokens(turn, seen),
        cachedInput: seen.reduce((sum, item) => sum + (item.usage?.cachedInput ?? 0), 0),
        model: seen.findLast((item) => item.phase === "agent")?.model,
        workers: shown(seen.filter((item) => item.phase !== "agent")),
        answer: turn.answer,
        implementation: turn.implementation,
        review: turn.review,
        message: turn.message,
        activity: activities.get(turn.id)!,
      };
    }),
  };
  return { page, records, activities };
}

export function earlierTurns(
  store: Store,
  project: string,
  chat: string,
  before: string,
  adapters: Adapters,
): ConversationPage {
  return readPage(store, project, chat, adapters, { before }).page;
}

/** Only project-authorized runs reach here. Batch-read their records and
 * expose display fields only, never native sessions or adapter credentials. */
export function runDetail(
  store: Store,
  run: RunView,
  adapters: Adapters,
  approval: RunDetail["approval"],
  output: RunOutputSnapshot | undefined,
  pending?: { id: string; cwd: string },
): RunDetail {
  const id = pending?.id ?? run.conversation?.id ?? run.id;
  const settings = store.chatSettings(id);
  const project = run.initial.worktree?.project ?? run.root;
  const { page, records, activities } = readPage(store, project, id, adapters, { current: run.id });
  const attempts = records.get(run.id)!;
  const tokens = reportedTokens(run, attempts);
  const prediction =
    !pending &&
    run.status === "succeeded" &&
    !run.locked &&
    !run.cancelRequested &&
    run.options.mode === "agent" &&
    safePrediction(run.prediction);
  return {
    ...(prediction && { prediction }),
    ...summarize(run, adapters),
    // Keep the selected revision, including after a rename or removal. Submitting
    // a stale selection must ask for a new choice, never silently change agents.
    ...(run.options.team && {
      team: {
        id: run.options.team.id,
        revision: run.options.team.revision,
        name: run.options.team.name,
      },
    }),
    ...(run.options.light && {
      light: run.options.light,
      trialReadOnly: !!run.routing?.readOnly || !!run.options.handoff?.readOnly,
    }),
    approval: pending ? undefined : approval,
    ...(settings?.title && { conversationTitle: settings.title }),
    ...(settings?.forkAt &&
      settings.sourceChat && {
        fork: { from: settings.forkAt, source: settings.sourceChat, pending: !!pending },
      }),
    ...(pending && { id, conversationId: id }),
    cwd: pending?.cwd ?? run.cwd,
    selection: run.options.agent ?? "auto",
    collaboration: run.options.collaboration ?? "auto",
    modelSettings: modelSettings(run.options.config),
    verification: run.verification,
    tokenSum: pending ? undefined : tokens,
    message: run.message,
    cancelRequested: run.cancelRequested ?? false,
    locked: run.locked ?? false,
    attempts: pending ? [] : shown(attempts),
    activity: pending ? [] : activities.get(run.id)!,
    ...(run.status === "running" && output && { output: { text: output.text, seq: output.seq } }),
    verificationOutput: run.tests,
    review: run.review,
    ...page,
  };
}
