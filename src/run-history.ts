import { chatRequest } from "./chat-orchestration.js";
import type { DatabaseSync } from "node:sqlite";

import type { AgentId } from "./adapters/types.js";
import { forkTitle, visibleTurns } from "./chat-branches.js";
import { reviewVerdict, runStatuses, type Status } from "./run-status.js";
import type { AutopilotRunSeed, ChatWorktree, Phase, Run, RunView } from "./run.js";

// Read on the caller's connection so a lease check observes its own transaction.
export interface RunListing {
  id: string;
  phase: Phase;
  status: Status;
  cwd: string;
  subtaskTotal: number;
  subtaskSucceeded: number;
}

/** One cruise, summarised from its newest persisted round. Optional round
 * fields are omitted rather than failing the read for older records. */
export interface CruiseListing {
  cruiseId: string;
  runId: string;
  status: Status;
  round?: number;
  maxRounds?: number;
  completedRounds?: number;
  commits: number;
  /** Absolute deadline as an ISO timestamp, when the record has one. */
  deadline?: string;
  /** Persisted working directory of the newest round, when requested and valid. */
  cwd?: string;
  cancelRequested: boolean;
}

/** One persisted round of a cruise, with optional legacy fields omitted. */
export interface CruiseRoundListing {
  cruiseId: string;
  runId: string;
  status: Status;
  round?: number;
  cwd: string;
  branch?: string;
  commit?: string;
}

export interface ChatHead {
  awaitingAcceptance?: true;
  /** A reviewed delivery behind one or more later messages in this chat. */
  pendingTask?: string;
  awaitingApproval?: boolean;
  approvalExpiresAt?: number;
  /** No local run has been submitted yet. */
  pendingFork?: boolean;
  cruising?: boolean;
  cruiseId?: string;
  cruiseOutcome?: "delivery" | "no-task" | "no-change";
  id: string;
  conversationId: string;
  conversationTitle: string;
  status: Status;
  /** An operation never confirmed that it stopped, so the workspace may still
   * receive side effects. The chat stays reserved until the user acknowledges it. */
  locked: boolean;
  order: number;
  pinned: boolean;
  archived: boolean;
  /** Unsent composer text, so a reopened window can restore it. */
  draft?: string;
  worktree?: ChatWorktree;
  removed?: boolean;
}

export type CruiseRun = RunView & { autopilot: AutopilotRunSeed & { id: string } };

interface StateRow {
  owner: number | null;
  status: string;
  unsettled: number;
}

interface RunRow extends StateRow {
  data: string;
  cancel_requested?: number;
  cancel_version?: number;
}

interface HeadRow extends StateRow {
  pendingTask: string | null;
  pendingReview: string | null;
  pending: number | null;
  forkLabel: string | null;
  cruising: string | null;
  cruiseOutcome: ChatHead["cruiseOutcome"] | null;
  project: string;
  id: string;
  seq: number;
  thread: string;
  title: string;
  pinned: number;
  archived: number;
  draft: string | null;
  worktree: string | null;
  removed: number | null;
}

/** What a chat head currently is. A live owner is running. Otherwise an unsettled
 * attempt keeps the head blocked until its stop is confirmed; a blocked run with
 * every attempt settled has simply finished and needs no confirmation. */
function headState(row: StateRow) {
  const running = typeof row.owner === "number" && alive(row.owner);
  return {
    status: (running ? row.status : row.status === "running" ? "blocked" : row.status) as Status,
    locked: !running && row.unsettled === 1,
  };
}

/** Validate a cruise status filter and collapse repeats. */
function cruiseStatusSet(status: Status | readonly Status[]): Set<Status> {
  const requested: readonly unknown[] = Array.isArray(status) ? status : [status];
  const statuses = new Set<Status>();
  for (const value of requested) {
    if (typeof value !== "string" || !(runStatuses as readonly string[]).includes(value))
      throw new Error("Cruise status must be one of " + runStatuses.join(", "));
    statuses.add(value as Status);
  }
  return statuses;
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** One statement for any set of runs. `unsettled` marks an attempt that never
 * confirmed it stopped. */
export function readRuns(
  db: DatabaseSync,
  hasAttempts: boolean,
  where: string,
  ...params: (string | number)[]
): RunView[] {
  // Read-only callers can see databases predating attempts or cancellation columns.
  const unsettled = hasAttempts
    ? "EXISTS (SELECT 1 FROM attempts a WHERE a.run_id = runs.id AND a.state IN ('running', 'uncertain'))"
    : "0";
  const rows = db
    .prepare(
      `
      SELECT runs.*, json_extract(data, '$.status') AS status, ${unsettled} AS unsettled
      FROM runs ${where}
    `,
    )
    .all(...params) as unknown as RunRow[];
  return rows.map(view);
}

/** Older checkpoints cached a package script as if the project had opted in.
 * Never expose that inferred command to a worker or replay it after an upgrade. */
export function readStoredRun(data: string): Run {
  const run = JSON.parse(data) as Run;
  if (run.options && "defaultTestScript" in run.options) {
    delete run.options.config.testCommands;
    delete run.options.defaultTestScript;
  }
  return run;
}

function view(row: RunRow): RunView {
  const run: RunView = readStoredRun(row.data);
  // Older chat acknowledgements persisted a view. These flags come only
  // from the current lease, attempts and cancellation columns.
  delete run.locked;
  delete run.cancelRequested;
  delete run.cancelVersion;
  const { status, locked } = headState(row);
  const cancelled = (row.cancel_requested ?? 0) > 0;
  const version = row.cancel_version ?? (cancelled ? 1 : 0);
  return {
    ...run,
    status,
    ...(status !== run.status && {
      message:
        "The previous orchestrator process exited. Inspect its last attempt before resuming.",
    }),
    ...(cancelled &&
      (run.status === "running" || !!run.autopilot?.id) && { cancelRequested: true }),
    ...(run.autopilot?.id && version > 0 && { cancelVersion: version }),
    ...(locked && { locked: true }),
  };
}

export interface NewChatDraft {
  id: string;
  draft: string;
}

export function draftsFor(db: DatabaseSync, roots: string[]) {
  const drafts = new Map(roots.map((root) => [root, [] as NewChatDraft[]]));
  const rows = db
    .prepare(
      "SELECT root, id, draft FROM desktop_drafts WHERE root IN (SELECT value FROM json_each(?)) ORDER BY rowid",
    )
    .all(JSON.stringify(roots));
  for (const row of rows)
    drafts.get(String(row.root))!.push({ id: String(row.id), draft: String(row.draft) });
  return drafts;
}

/** Propagate a reference, never a verdict. Backfill older chats on the first
 * continuation, not on every sidebar refresh. A newer workflow always wins. */
export function latestDelivery(db: DatabaseSync, previous: RunView) {
  if (previous.options.mode === "workflow") return previous.id;
  const chat = previous.conversation;
  if (!chat) return null;
  if (chat.deliveryId !== undefined) return chat.deliveryId;
  if (chat.historyAfter) return null;
  const row = db
    .prepare(
      `
    SELECT id FROM runs WHERE COALESCE(project_root, root) = ?
      AND COALESCE(json_extract(data, '$.conversation.id'), id) = ?
      AND json_extract(data, '$.options.mode') = 'workflow'
    ORDER BY rowid DESC LIMIT 1`,
    )
    .get(previous.initial.worktree?.project ?? previous.root, chat.id);
  return typeof row?.id === "string" ? row.id : null;
}

/** Group by the owning project, including chats running in a separate worktree. */
export function headsFor(db: DatabaseSync, roots: string[]) {
  const heads = new Map(roots.map((root) => [root, [] as ChatHead[]]));
  const rows = db
    .prepare(
      `
      WITH heads AS (
        SELECT MAX(rowid) AS seq, COALESCE(project_root, root) AS project,
          COALESCE(json_extract(data, '$.conversation.id'), id) AS thread
        FROM runs WHERE COALESCE(project_root, root) IN (SELECT value FROM json_each(?))
        GROUP BY project, thread
      ), entries AS (
        SELECT seq, project, thread, seq AS position, NULL AS pending FROM heads
        UNION ALL
        SELECT r.rowid, COALESCE(r.project_root, r.root), c.id, c.fork_order, c.rowid
          FROM desktop_chats c JOIN runs r ON r.id = c.fork_at
         WHERE COALESCE(r.project_root, r.root) IN (SELECT value FROM json_each(?))
           AND NOT EXISTS (SELECT 1 FROM heads WHERE thread = c.id)
      )
      SELECT h.project, r.id, h.position AS seq, h.thread, h.pending, r.owner, json_extract(r.data, '$.status') AS status,
        json_extract(r.data, '$.autopilot.id') AS cruising,
        d.id AS pendingTask,
        CASE WHEN json_extract(d.data, '$.options.mode') = 'workflow'
              AND json_extract(d.data, '$.autopilot') IS NULL
              AND json_extract(d.data, '$.phase') = 'done'
              AND json_extract(d.data, '$.status') IN ('succeeded', 'unverified')
              AND NOT EXISTS (SELECT 1 FROM result_feedback f WHERE f.run_id = d.id)
              AND NOT EXISTS (SELECT 1 FROM attempts a WHERE a.run_id = d.id AND a.state IN ('running', 'uncertain'))
             THEN json_extract(d.data, '$.review') END AS pendingReview,
        CASE WHEN json_extract(r.data, '$.autopilot.id') IS NOT NULL THEN
          CASE
            WHEN json_extract(r.data, '$.autopilot.commit') <> '' OR
              json_extract(r.data, '$.autopilot.commits') > 0 THEN 'delivery'
            WHEN json_extract(r.data, '$.autopilot.noWork') = 1 THEN
              CASE WHEN json_array_length(r.data, '$.subtasks') > 0 THEN 'no-change' ELSE 'no-task' END
          END
        END AS cruiseOutcome,
        EXISTS (SELECT 1 FROM attempts a WHERE a.run_id = r.id AND a.state IN ('running', 'uncertain')) AS unsettled,
        c.pinned, c.archived, c.draft, json_extract(r.data, '$.initial.worktree') AS worktree,
        json_extract(i.data, '$.removed') AS removed,
        substr(json_extract(origin.data, '$.request'),1,200) AS forkLabel,
        substr(COALESCE(c.title, json_extract(r.data, '$.conversation.title'), json_extract(r.data, '$.request')), 1, 200) AS title
      FROM entries h JOIN runs r ON r.rowid = h.seq LEFT JOIN desktop_chats c ON c.id = h.thread
      LEFT JOIN runs d ON d.id = CASE WHEN json_extract(r.data, '$.options.mode') = 'workflow'
        THEN r.id ELSE json_extract(r.data, '$.conversation.deliveryId') END
        AND d.root = r.root AND COALESCE(d.project_root, d.root) = h.project
        AND COALESCE(json_extract(d.data, '$.conversation.id'), d.id) = h.thread
      LEFT JOIN runs origin ON origin.id = c.fork_at AND c.title IS NULL
      LEFT JOIN desktop_integrations i ON i.root = r.root
      ORDER BY COALESCE(c.pinned, 0) DESC, h.position DESC, h.pending DESC
    `,
    )
    .all(JSON.stringify(roots), JSON.stringify(roots)) as unknown as HeadRow[];
  for (const row of rows) {
    const { status, locked } = headState(row);
    heads.get(row.project)!.push({
      id: String(row.pending ? row.thread : row.id),
      ...(!row.pending &&
        !locked &&
        row.removed !== 1 &&
        status !== "running" &&
        row.pendingTask &&
        typeof row.pendingReview === "string" &&
        reviewVerdict(row.pendingReview) === "PASS" && {
          awaitingAcceptance: true as const,
          ...(row.pendingTask !== row.id && { pendingTask: row.pendingTask }),
        }),
      ...(row.pending && { pendingFork: true }),
      conversationId: String(row.thread),
      conversationTitle: row.forkLabel !== null ? forkTitle(row.forkLabel) : String(row.title),
      ...(typeof row.cruising === "string" &&
        row.cruising && {
          cruiseId: row.cruising,
          ...(status === "running" && { cruising: true }),
          ...(status === "succeeded" &&
            !locked &&
            row.cruiseOutcome && { cruiseOutcome: row.cruiseOutcome }),
        }),
      pinned: row.pinned === 1,
      archived: row.archived === 1,
      ...(row.draft ? { draft: String(row.draft) } : {}),
      ...(!row.pending && row.removed === 1 && { removed: true }),
      ...(!row.pending &&
        typeof row.worktree === "string" && {
          worktree: JSON.parse(row.worktree) as ChatWorktree,
        }),
      status,
      locked,
      order: Number(row.seq),
    });
  }
  return heads;
}

/** The last primary attempt is a barrier. Never resume a failed or cancelled session,
 * or mistake a worker's session for the user's native thread. */
export function lastPrimary(db: DatabaseSync, run: Run, agent: AgentId): Run | undefined {
  if (!run.conversation) return;
  const row = db
    .prepare(
      `
      SELECT r.data FROM runs r
      WHERE COALESCE(r.project_root, r.root) = ?
        AND COALESCE(json_extract(r.data, '$.conversation.id'), r.id) = ?
        AND r.id <> ? AND (? IS NULL OR r.rowid > (SELECT rowid FROM runs WHERE id = ?)) AND EXISTS (
          SELECT 1 FROM attempts a WHERE a.run_id = r.id
          AND json_extract(a.data, '$.phase') = ? AND json_extract(a.data, '$.agent') = ?
          AND (json_extract(r.data,'$.orchestration') IS NOT NULL) = ?
          AND json_extract(a.data, '$.beforeTurn') IS NOT 1
        )
      ORDER BY r.rowid DESC LIMIT 1
    `,
    )
    .get(
      run.initial.worktree?.project ?? run.root,
      run.conversation.id,
      run.id,
      run.conversation.historyAfter ?? null,
      run.conversation.historyAfter ?? null,
      run.orchestration ? "implement" : "agent",
      agent,
      run.orchestration ? 1 : 0,
    );
  return row ? readStoredRun(String(row.data)) : undefined;
}

/** Only visible history from this chat. Bound the read even for very long chats. */
export function transferHistory(db: DatabaseSync, run: Run, after?: string) {
  if (!run.conversation) return [];
  const rows = db
    .prepare(
      `
      ${visibleTurns}, history AS (
        SELECT seq, COUNT(*) OVER () AS total, ROW_NUMBER() OVER (ORDER BY seq) AS ordinal
        FROM visible
        WHERE seq > COALESCE((SELECT rowid FROM runs WHERE id = ?), 0)
          AND (? IS NULL OR seq > (SELECT rowid FROM runs WHERE id = ?))
          AND seq < (SELECT rowid FROM runs WHERE id = ?)
      )
      SELECT total, ordinal, data,
        (SELECT group_concat(json_extract(a.data, '$.agent') || ' ' || json_extract(a.data, '$.phase')
                  || ': ' || json_extract(a.data, '$.observation'), char(10) ORDER BY a.rowid)
         FROM attempts a WHERE a.run_id = runs.id AND a.state = 'succeeded') AS workers
      FROM history JOIN runs ON runs.rowid = seq
      WHERE ordinal = 1 OR ordinal > total - 64 OR runs.id IN (SELECT value FROM json_each(?))
      ORDER BY ordinal
    `,
    )
    .all(
      run.initial.worktree?.project ?? run.root,
      run.conversation.id,
      after ?? null,
      run.conversation.historyAfter ?? null,
      run.conversation.historyAfter ?? null,
      run.id,
      JSON.stringify(run.conversation.constraintTurns ?? []),
    );
  return rows.map(({ data, total, ordinal, workers }) => {
    const item = readStoredRun(String(data));
    return {
      total: Number(total),
      ordinal: Number(ordinal),
      agent: item.activeAgent,
      request: item.options?.handoff?.body
        ? item.options.handoff.body + "\n" + item.request
        : chatRequest(item),
      status: item.status,
      result:
        item.options.intent === "deliver"
          ? [item.implementation, item.review && "Independent review: " + item.review, item.message]
              .filter(Boolean)
              .join("\n")
          : (item.answer ?? item.implementation ?? item.review ?? item.message),
      workers: typeof workers === "string" ? workers : undefined,
      failure: item.answer && item.status !== "succeeded" ? item.message : undefined,
      verification: item.verification,
      tests: item.tests,
    };
  });
}

/** Both views page in newest-first order. Select the latest row per cruise
 * BEFORE applying workspace/status filters. Live status depends on the owner PID,
 * so filtered pages stream only until full. Unfiltered pages use SQL offsets. */
export function* cruisePage(
  db: DatabaseSync,
  limit: number | undefined,
  offset: number | undefined,
  status: Status | readonly Status[] | undefined,
  filter: {
    cruiseId?: string;
    onlyWithCommit?: boolean | undefined;
    cwd?: string | undefined;
    chronological?: boolean;
  },
  hasAttempts = true,
): Generator<CruiseRun> {
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1))
    throw new Error("Cruise limit must be a positive safe integer");
  if (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0))
    throw new Error("Cruise offset must be a non-negative safe integer");
  if (offset !== undefined && limit === undefined)
    throw new Error("Cruise offset requires a limit");
  const statuses = status === undefined ? undefined : cruiseStatusSet(status);
  const { cruiseId, onlyWithCommit, cwd } = filter;
  const filtered = statuses !== undefined || onlyWithCommit || cwd !== undefined;
  const params: (string | number)[] = [];
  const id = "json_extract(data, '$.autopilot.id')";
  const valid = "json_type(data, '$.autopilot.id') = 'text'";
  const where =
    cruiseId === undefined
      ? `rowid IN (SELECT MAX(rowid) FROM runs WHERE ${valid} AND ${id} <> '' GROUP BY ${id})`
      : `${valid} AND ${id} = ?`;
  if (cruiseId !== undefined) params.push(cruiseId);
  // Older databases can lack cancellation columns and even the attempts table.
  // Listing them is a read, never a reason to migrate them.
  const unsettled = hasAttempts
    ? "EXISTS (SELECT 1 FROM attempts a WHERE a.run_id = runs.id AND a.state IN ('running', 'uncertain'))"
    : "0";
  let sql = `SELECT runs.*, ${unsettled} AS unsettled FROM runs WHERE ${where} ORDER BY rowid ${filter.chronological ? "ASC" : "DESC"}`;
  if (!filtered && limit !== undefined) {
    sql += " LIMIT ? OFFSET ?";
    params.push(limit, offset ?? 0);
  }
  let skip = filtered ? (offset ?? 0) : 0;
  let count = 0;
  for (const row of db.prepare(sql).iterate(...params)) {
    const run = JSON.parse(String(row.data)) as CruiseRun;
    if (cwd !== undefined && run.cwd !== cwd) continue;
    if (
      onlyWithCommit &&
      (typeof run.autopilot?.commit !== "string" || !run.autopilot.commit.trim())
    )
      continue;
    const state = headState({
      owner: typeof row.owner === "number" ? row.owner : null,
      status: run.status,
      unsettled: Number(row.unsettled ?? 0),
    });
    run.status = state.status;
    if (state.locked) run.locked = true;
    else delete run.locked;
    if (statuses && !statuses.has(run.status)) continue;
    if (skip > 0) {
      skip--;
      continue;
    }
    run.cancelRequested = Boolean(row.cancel_requested);
    run.cancelVersion = Number(row.cancel_version ?? 0);
    yield run;
    if (++count === limit) break;
  }
}

/** The latest round already carries the cumulative skipped list. Count that
 * saved fact without summing older rounds or inferring isolation. */
export function skippedTasks(run: RunView): number | undefined {
  const skipped = run.autopilot?.skipped;
  const count = Array.isArray(skipped) ? skipped.length : 0;
  return count > 0 ? count : undefined;
}

export function cruiseCommits(cruise: AutopilotRunSeed) {
  const previous = typeof cruise.commits === "number" ? cruise.commits : 0;
  return previous + (cruise.commit ? 1 : 0);
}

export function cruiseListing(run: CruiseRun, includeWorkspace = false): CruiseListing {
  const cruise = run.autopilot;
  const deadline =
    typeof cruise.deadline === "number" && Number.isFinite(new Date(cruise.deadline).getTime())
      ? new Date(cruise.deadline).toISOString()
      : undefined;
  const cwd =
    typeof run.cwd === "string" && run.cwd.trim() !== "" && !run.cwd.includes("\0")
      ? run.cwd
      : undefined;
  return {
    cruiseId: cruise.id,
    runId: run.id,
    status: run.status,
    ...(typeof cruise.round === "number" && { round: cruise.round }),
    ...(typeof cruise.maxRounds === "number" && { maxRounds: cruise.maxRounds }),
    ...(typeof cruise.completedRounds === "number" && {
      completedRounds: cruise.completedRounds,
    }),
    commits: cruiseCommits(cruise),
    ...(deadline !== undefined && { deadline }),
    ...(includeWorkspace && cwd !== undefined && { cwd }),
    cancelRequested: Boolean(run.cancelRequested),
  };
}

export function cruiseRoundListing(run: CruiseRun): CruiseRoundListing {
  const cruise = run.autopilot;
  const branch =
    typeof cruise.branch === "string" && cruise.branch.trim() !== "" ? cruise.branch : undefined;
  const commit =
    typeof cruise.commit === "string" && cruise.commit.trim() !== "" ? cruise.commit : undefined;
  return {
    cruiseId: cruise.id,
    runId: run.id,
    status: run.status,
    ...(typeof cruise.round === "number" && { round: cruise.round }),
    cwd: run.cwd,
    ...(branch !== undefined && { branch }),
    ...(commit !== undefined && { commit }),
  };
}
