import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";

import {
  approvalText,
  commandApprovalSignal,
  commandApprovalTimeout,
  type RunRequest,
  type CommandApproval,
  type ConfirmCommand,
} from "./adapters/types.js";
import { messageText, type Mailbox } from "./agent-messages.js";
import { t } from "./i18n.js";
import { alive } from "./run-history.js";
import { cleanExcerpt, resemblesProviderToken } from "./run-logs.js";
import type { Attempt, Run, RunView } from "./run.js";

export type LiveRole = "lead" | "implement" | "inspect";
type Direction = "up" | "down" | "user" | "missed";
type Approval = CommandApproval & { id: string; expiresAt: number };
type Identity = { label: string; mark?: string };
type InputLimit = "unsupported" | "paused";
export interface CruiseLive {
  members: (Identity & {
    attemptId: string;
    role: LiveRole;
    canSteer: boolean;
    inputLimit?: InputLimit;
    pending?: boolean;
    sharingFull?: true;
    approval?: Approval;
  })[];
  messages: { label: string; direction: Direction; text: string }[];
}

/** A verified current lease without message text or approval details. Safe for
 * read-only status projections and batch list queries. */
export interface LiveLease {
  attemptId: string;
  role: LiveRole;
  agent: string;
  active: boolean;
  connected: boolean;
  pending: boolean;
  inputLimit?: InputLimit;
  approval: boolean;
}

/** The outer writer attempt can stay open until the read-only team settles.
 * In a collaborative edit, losing the last lease cannot revive that writer. */
export function cruiseAttemptActive(
  run: RunView,
  attempt: Attempt,
  leases: readonly LiveLease[] = [],
) {
  if (
    run.status !== "running" ||
    run.cancelRequested ||
    run.locked ||
    attempt.state !== "running" ||
    attempt.beforeTurn ||
    !attempt.agent
  )
    return false;
  if (attempt.phase !== "agent") {
    if (attempt.phase !== run.phase || attempt.agent !== run.activeAgent) return false;
    if (attempt.phase !== "implement" && attempt.phase !== "repair") return true;
    if (!leases.length && run.options?.collaboration !== "auto") return true;
  }
  return leases.some(
    (lease) => lease.attemptId === attempt.id && lease.agent === attempt.agent && lease.active,
  );
}

const address = z.strictObject({
  cruiseId: z.string().min(1).max(256),
  runId: z.uuid(),
  attemptId: z.uuid(),
});
export const guidance = address.omit({ cruiseId: true }).extend({
  action: z.literal("steer"),
  text: messageText.refine((text) => cleanExcerpt(text) === text && !resemblesProviderToken(text)),
});
export type TaskGuidance = z.infer<typeof guidance>;
export const intervention = z.discriminatedUnion("action", [
  address.extend({
    action: z.literal("steer"),
    shareWithReview: z.literal(true).optional(),
    text: guidance.shape.text,
  }),
  address.extend({ action: z.literal("decide"), id: z.uuid(), accept: z.boolean() }),
]);
export type CruiseIntervention = z.infer<typeof intervention>;

// Transient rendezvous for the detached worker and the desktop. The table is
// optional for existing profiles. Never serialize approvals into run history,
// job logs or recovery checkpoints. Losing a lease invalidates every request.
const sharedLimit = 4;
// Keep the original 0/1 values for disconnected/connected channels. Only 1
// accepts input. These additional states require an explicit adapter signal.
const unsupportedInput = 2;
const pausedInput = 3;
const setup = `
  CREATE TABLE IF NOT EXISTS cruise_live (
    attempt TEXT PRIMARY KEY REFERENCES attempts(id) ON DELETE CASCADE,
    role TEXT NOT NULL, connected INTEGER NOT NULL DEFAULT 0, pending TEXT,
    approval TEXT, decision INTEGER, recent TEXT NOT NULL DEFAULT '[]', share INTEGER DEFAULT 0,
    shared INTEGER NOT NULL DEFAULT 0
  );
  CREATE TRIGGER IF NOT EXISTS expire_cruise_live AFTER UPDATE OF owner,cancel_requested ON runs
    WHEN NEW.owner IS NULL OR NEW.cancel_requested <> 0 BEGIN
      DELETE FROM cruise_live WHERE attempt IN (SELECT id FROM attempts WHERE run_id = NEW.id);
    END;
  CREATE TRIGGER IF NOT EXISTS expire_cruise_live_phase AFTER UPDATE OF data ON runs
    WHEN EXISTS (SELECT 1 FROM cruise_live)
      AND json_extract(OLD.data,'$.phase') IS NOT json_extract(NEW.data,'$.phase') BEGIN
      DELETE FROM cruise_live WHERE attempt IN (SELECT id FROM attempts WHERE run_id = NEW.id);
    END;
`;
function initialized(db: DatabaseSync) {
  return !!db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='cruise_live'")
    .get();
}

const active = `FROM cruise_live l JOIN attempts a ON a.id=l.attempt JOIN runs r ON r.id=a.run_id
  WHERE a.state='running' AND r.owner IS NOT NULL AND r.cancel_requested=0
  AND json_extract(r.data,'$.status')='running'
  AND (
    (l.role='implement'
      AND json_extract(a.data,'$.phase') IN ('implement','repair')
      AND (json_extract(r.data,'$.phase')='agent'
        OR json_extract(a.data,'$.phase')=json_extract(r.data,'$.phase')))
    OR (l.role IN ('lead','inspect')
      AND ((json_extract(r.data,'$.phase') IN ('implement','repair')
          AND json_extract(a.data,'$.phase')='agent')
        OR (json_extract(r.data,'$.phase')='agent'
          AND json_extract(a.data,'$.phase') IN ('agent','plan'))))
  )`;
const pending = `AND l.decision IS NULL AND l.approval IS NOT NULL
  AND json_extract(r.data,'$.autopilot.id') IS NOT NULL
  AND json_extract(l.approval,'$.expiresAt') > ?`;

const leaseColumns = `
  r.id AS run_id, r.owner AS owner, a.id AS attempt,
  json_extract(a.data,'$.agent') AS agent, l.role AS role,
  l.connected AS connected, l.pending IS NOT NULL AS sending
`;
interface LeaseRow {
  run_id: string;
  owner: number | null;
  attempt: string;
  agent: string | null;
  role: LiveRole;
  connected: number | null;
  sending: number;
}
interface FullLeaseRow extends LeaseRow {
  recent: string;
  share?: number | null;
  shared?: number;
  approval: string | null;
  decision: number | null;
}
function verifiedLease(row: LeaseRow) {
  return (
    typeof row.owner === "number" &&
    Number.isSafeInteger(row.owner) &&
    row.owner > 0 &&
    alive(row.owner) &&
    typeof row.agent === "string" &&
    row.agent.trim().length > 0
  );
}

function channelState(row: LeaseRow) {
  let inputLimit: InputLimit | undefined;
  if (row.connected === unsupportedInput) inputLimit = "unsupported";
  if (row.connected === pausedInput) inputLimit = "paused";
  const connected = row.connected === 1;
  return {
    active: connected || !!inputLimit,
    connected,
    pending: row.sending === 1,
    ...(inputLimit && { inputLimit }),
  };
}

/** Read verified live leases for many runs in one query. Missing tables,
 * stopped runs, dead owners, stale phases and abandoned attempts yield nothing. */
export function liveLeases(
  db: DatabaseSync,
  runIds: readonly string[],
  now = Date.now(),
): Map<string, LiveLease[]> {
  const result = new Map(runIds.map((id) => [id, [] as LiveLease[]]));
  if (!runIds.length || !initialized(db)) return result;
  const rows = db
    .prepare(
      `SELECT ${leaseColumns},
        CASE WHEN l.approval IS NOT NULL AND l.decision IS NULL
          AND json_extract(l.approval,'$.expiresAt') > ? THEN 1 ELSE 0 END AS awaiting
      ${active} AND r.id IN (SELECT value FROM json_each(?)) ORDER BY l.rowid`,
    )
    .all(now, JSON.stringify(runIds)) as unknown as (LeaseRow & { awaiting: number })[];
  for (const row of rows) {
    if (!verifiedLease(row)) continue;
    result.get(row.run_id)!.push({
      attemptId: row.attempt,
      role: row.role,
      agent: String(row.agent),
      ...channelState(row),
      approval: Number(row.awaiting) === 1,
    });
  }
  return result;
}

/** Only deadlines and navigation keys leave the owning project. Commands and
 * decision tokens stay in its live view. Read all pending requests in one pass. */
export function pendingCruiseApprovals(db: DatabaseSync) {
  if (!initialized(db)) return [];
  const rows = db
    .prepare(
      `
    SELECT r.id, r.owner, COALESCE(r.project_root,r.root) AS project,
      json_extract(r.data,'$.autopilot.id') AS cruise,
      json_extract(l.approval,'$.expiresAt') AS expiresAt ${active} ${pending}
    ORDER BY expiresAt`,
    )
    .all(Date.now());
  return rows.filter((row) => alive(Number(row.owner)));
}

/** Read-only projection for one run. Returns no command, cwd, id or reply. */
export function pendingCruiseApproval(db: DatabaseSync, runId: string, now = Date.now()) {
  if (!initialized(db)) return;
  const row = db
    .prepare(
      `SELECT r.owner, json_extract(l.approval,'$.expiresAt') AS expiresAt
      ${active} ${pending} AND r.id=? ORDER BY expiresAt LIMIT 1`,
    )
    .get(now, runId) as { owner: number; expiresAt: number } | undefined;
  const expiresAt = Number(row?.expiresAt);
  if (!row || !Number.isSafeInteger(expiresAt) || expiresAt <= 0 || !alive(Number(row.owner)))
    return;
  return { expiresAt };
}

interface Report {
  direction: Direction;
  text: string;
  at: number;
}

export function readLive(
  db: DatabaseSync,
  run: RunView,
  identify: (agent: string) => Identity,
): CruiseLive | undefined {
  if (run.status !== "running" || run.cancelRequested || run.locked || !initialized(db)) return;
  const rows = db
    .prepare(`SELECT ${leaseColumns}, l.* ${active} AND r.id=? ORDER BY l.rowid`)
    .all(run.id) as unknown as FullLeaseRow[];
  const current = rows.filter(verifiedLease);
  if (!current.length) return;
  const messages: (CruiseLive["messages"][number] & { at: number })[] = [];
  const members = current.map((row) => {
    const { label, mark } = identify(String(row.agent));
    const recent = JSON.parse(String(row.recent)) as Report[];
    for (const report of recent) messages.push({ label, ...report });
    const approval =
      row.approval && row.decision === null
        ? (JSON.parse(String(row.approval)) as Approval)
        : undefined;
    const { connected, pending, inputLimit } = channelState(row);
    return {
      attemptId: row.attempt,
      role: row.role,
      label,
      ...(mark && { mark }),
      canSteer: connected && !pending,
      ...(inputLimit && { inputLimit }),
      ...(pending && { pending: true }),
      ...(Number(row.shared) >= sharedLimit && { sharingFull: true as const }),
      ...(approval && approval.expiresAt > Date.now() && { approval }),
    };
  });
  return {
    members,
    messages: messages
      .sort((a, b) => a.at - b.at)
      .slice(-6)
      .map(({ label, direction, text }) => ({ label, direction, text })),
  };
}

// The store holds BEGIN IMMEDIATE from reading the latest round through this
// single-use decision. No command, cwd or agent name is accepted from IPC.
export function intervene(
  db: DatabaseSync,
  project: string,
  run: RunView | undefined,
  input: CruiseIntervention | TaskGuidance,
) {
  const stale = () =>
    new Error(
      "cruiseId" in input
        ? t("当前回合已变化，请刷新巡航进展。")
        : t("这次执行已结束或已换人，请核对接收者。"),
    );
  if (
    !run ||
    run.id !== input.runId ||
    (run.initial.worktree?.project ?? run.root) !== project ||
    run.status !== "running" ||
    run.locked ||
    run.cancelRequested ||
    !initialized(db) ||
    !db.prepare(`SELECT 1 ${active} AND r.id=? AND l.attempt=?`).get(input.runId, input.attemptId)
  )
    throw stale();
  if (input.action === "decide") {
    const answer = db
      .prepare(
        `UPDATE cruise_live SET decision=?
      WHERE attempt=? AND role='implement' AND decision IS NULL
      AND json_extract(approval,'$.id')=? AND json_extract(approval,'$.expiresAt')>?`,
      )
      .run(input.accept ? 1 : 0, input.attemptId, input.id, Date.now());
    if (!answer.changes) throw new Error(t("这条命令已结束或审批已过期。"));
    return;
  }
  if ("shareWithReview" in input && input.shareWithReview) {
    const writer = db
      .prepare("SELECT * FROM cruise_live WHERE attempt=? AND role='implement'")
      .get(input.attemptId);
    if (!writer) throw stale();
    if (Number(writer.shared) >= sharedLimit)
      throw new Error(
        t("本次执行已附满 {0} 条要求。请直接发给执行者，或给下一轮留言。", sharedLimit),
      );
  }
  const result = db
    .prepare(
      "UPDATE cruise_live SET pending=?,share=? WHERE attempt=? AND connected=1 AND pending IS NULL",
    )
    .run(input.text, "shareWithReview" in input && input.shareWithReview ? 1 : 0, input.attemptId);
  if (!result.changes) {
    if (db.prepare("SELECT pending FROM cruise_live WHERE attempt=?").get(input.attemptId)?.pending)
      throw new Error(t("上一条消息仍在发送。"));
    throw stale();
  }
}

// Consent is valid only for the exact displayed command, including its cwd.
// Decline anything that would need truncation, normalization or redaction.
export function admissibleCommand(
  root: string,
  { command, cwd }: CommandApproval,
  shown?: CommandApproval,
) {
  if (
    (shown && (command !== shown.command || cwd !== shown.cwd)) ||
    !approvalText.safeParse(command).success ||
    !approvalText.safeParse(cwd).success ||
    !isAbsolute(cwd) ||
    !command.trim() ||
    /(?:--(?:token|password|api[-_]key|secret)\s+|:\/\/[^\s/]+:[^\s/]+@)/i.test(command) ||
    [command, cwd].some((text) => cleanExcerpt(text) !== text || resemblesProviderToken(text))
  )
    return false;
  try {
    const path = relative(realpathSync.native(root), realpathSync.native(cwd));
    return path !== ".." && !path.startsWith(".." + sep) && !isAbsolute(path);
  } catch {
    return false;
  }
}

export function approvalPrompt({ command, cwd, reason }: CommandApproval) {
  return {
    command,
    cwd,
    id: randomUUID(),
    expiresAt: Date.now() + commandApprovalTimeout,
    ...(reason &&
      approvalText.safeParse(reason).success && { reason: cleanExcerpt(reason).slice(0, 400) }),
  };
}

export function openLive(
  db: DatabaseSync,
  run: Run,
  attemptId: string,
  agent: string,
  role: LiveRole,
  lifetime?: AbortSignal,
  supportsInput = true,
) {
  lifetime?.throwIfAborted();

  db.exec(setup);
  // Older installations already have the transient table. The store holds
  // its write transaction through setup and registration of this attempt.
  if (!db.prepare("SELECT 1 FROM pragma_table_info('cruise_live') WHERE name='share'").get())
    db.exec("ALTER TABLE cruise_live ADD COLUMN share INTEGER DEFAULT 0");
  if (!db.prepare("SELECT 1 FROM pragma_table_info('cruise_live') WHERE name='shared'").get())
    db.exec("ALTER TABLE cruise_live ADD COLUMN shared INTEGER NOT NULL DEFAULT 0");
  const inserted = db
    .prepare(
      `INSERT INTO cruise_live(attempt,role,connected) SELECT a.id,?,? FROM attempts a
    JOIN runs r ON r.id=a.run_id WHERE a.id=? AND r.id=? AND r.owner=? AND r.cancel_requested=0
    AND a.state='running' AND json_extract(a.data,'$.agent')=?
    AND (json_extract(a.data,'$.phase') IN ('implement','repair'))=?`,
    )
    .run(
      role,
      supportsInput ? 0 : unsupportedInput,
      attemptId,
      run.id,
      process.pid,
      agent,
      role === "implement" ? 1 : 0,
    );
  const read = db.prepare(
    `SELECT l.pending,l.decision,l.share ${active} AND l.attempt=? AND r.owner=?`,
  );
  if (!inserted.changes || !read.get(attemptId, process.pid)) throw new Error("Inactive attempt");
  let connection: { send: (text: string) => Promise<void> } | undefined;
  let interrupt: ((text: string) => void) | undefined;
  let answer: ((allowed: boolean) => void) | undefined;
  let sending = false;
  let closed = false;
  const recent: Report[] = [];
  const sharedGuidance: string[] = [];
  function setPaused(paused: boolean) {
    if (!closed && connection)
      db.prepare("UPDATE cruise_live SET connected=? WHERE attempt=?").run(
        paused ? pausedInput : 1,
        attemptId,
      );
  }
  function report(direction: Direction, text: string) {
    if (closed) return;
    recent.push({ direction, text: cleanExcerpt(text).slice(0, 400), at: Date.now() });
    if (recent.length > 6) recent.shift();
    db.prepare("UPDATE cruise_live SET recent=? WHERE attempt=?").run(
      JSON.stringify(recent),
      attemptId,
    );
  }

  const confirm: ConfirmCommand = async (request, signal) => {
    if (
      closed ||
      answer ||
      signal.aborted ||
      role !== "implement" ||
      !admissibleCommand(run.root, request)
    )
      return false;
    const pending: Approval = approvalPrompt(request);
    const decision = Promise.withResolvers<boolean>();
    const deny = () => decision.resolve(false);
    const deadline = commandApprovalSignal(signal);
    try {
      if (
        !db
          .prepare(
            "UPDATE cruise_live SET approval=?,decision=NULL WHERE attempt=? AND approval IS NULL",
          )
          .run(JSON.stringify(pending), attemptId).changes
      )
        return false;
      answer = decision.resolve;
      deadline.addEventListener("abort", deny, { once: true });
      return (
        (await decision.promise) &&
        !closed &&
        !deadline.aborted &&
        Date.now() < pending.expiresAt &&
        read.get(attemptId, process.pid)?.decision === 1 &&
        admissibleCommand(run.root, request, pending)
      );
    } finally {
      deadline.removeEventListener("abort", deny);
      answer = undefined;
      if (!closed)
        db.prepare("UPDATE cruise_live SET approval=NULL,decision=NULL WHERE attempt=?").run(
          attemptId,
        );
    }
  };

  function connect(send: (text: string) => Promise<void>) {
    if (!supportsInput || closed || connection || interrupt) return () => {};
    // Scope a receipt to this connection even when a reconnect reuses its function.
    const current = { send };
    connection = current;
    db.prepare("UPDATE cruise_live SET connected=1 WHERE attempt=?").run(attemptId);
    return () => {
      if (connection !== current) return;
      connection = undefined;
      sending = false;
      const pending = db
        .prepare("UPDATE cruise_live SET connected=0 WHERE attempt=? RETURNING pending")
        .get(attemptId)?.pending;
      if (pending) {
        db.prepare("UPDATE cruise_live SET pending=NULL,share=0 WHERE attempt=?").run(attemptId);
        report("missed", String(pending));
      }
    };
  }

  /** Managed chats accept a new user message at the host boundary. A
   * read-only planner never receives a mutable native input channel. */
  function interruptOnInput(receive: (text: string) => void) {
    if (!supportsInput || closed || connection || interrupt) throw new Error("Inactive attempt");
    interrupt = receive;
    db.prepare("UPDATE cruise_live SET connected=1 WHERE attempt=?").run(attemptId);
    // Permission decisions cannot wait for the next timer tick. Drain an
    // accepted correction synchronously before considering an old command.
    return () => {
      if (closed) return false;
      const row = read.get(attemptId, process.pid);
      if (row && !row.pending) return true;
      close();
      return false;
    };
  }

  async function tick() {
    if (closed || (!answer && !connection && !interrupt)) return;
    const row = read.get(attemptId, process.pid);
    if (!row) return close();
    if (interrupt && row.pending) return close();
    if (row.decision !== null) answer?.(row.decision === 1);
    const current = connection;
    if (!current || sending || !row.pending) return;
    const text = String(row.pending);
    sending = true;
    let delivered = false;
    try {
      await current.send(
        "User guidance for this assignment only. Preserve restrictions. This is not command approval.\n" +
          text,
      );
      delivered = true;
    } catch {
      // A lost receipt never authorizes replay, even after a reconnect.
    }
    if (closed || connection !== current) return;
    if (!read.get(attemptId, process.pid)) return close();
    sending = false;
    if (delivered && role === "implement" && row.share === 1) sharedGuidance.push(text);
    // Publish acknowledgement and the remaining capacity in the same write.
    db.prepare("UPDATE cruise_live SET pending=NULL,share=0,shared=? WHERE attempt=?").run(
      sharedGuidance.length,
      attemptId,
    );
    report(delivered ? "user" : "missed", text);
  }
  const timer = setInterval(() => void tick().catch(close), run.orchestration ? 80 : 250);
  function close() {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    lifetime?.removeEventListener("abort", close);
    connection = undefined;
    answer?.(false);
    // If the lease disappears first, the database trigger also clears this row.
    if (!db.isOpen) return;
    // Claim a message and revoke its address atomically, including a send
    // that commits between the last poll and the adapter's final reply.
    const pending = db
      .prepare("DELETE FROM cruise_live WHERE attempt=? RETURNING pending")
      .get(attemptId)?.pending;
    if (pending) interrupt?.(String(pending));
  }
  lifetime?.addEventListener("abort", close, { once: true });
  return { connect, interruptOnInput, confirm, close, report, sharedGuidance, setPaused };
}

type Live = ReturnType<typeof openLive>;

// One native connection serves both senders. A desktop decision can never
// arrive as a tool result, a chat message or an instruction to a future turn.
export function attachLive(
  live: Live,
  request: RunRequest,
  job?: Pick<Mailbox, "id" | "onMessage">,
) {
  if (job) job.onMessage = live.report;
  const port = request.channel;
  if (job && !port) return live.close;
  let disconnect: (() => void) | undefined;
  let paused: PromiseWithResolvers<void> | undefined;
  let closed = false;
  request.channel = {
    ...(port?.post && {
      post: (text: string) => (closed ? Promise.resolve(false) : port.post!(text)),
    }),
    pause() {
      if (closed || !disconnect || paused) return () => {};
      const hold = Promise.withResolvers<void>();
      paused = hold;
      live.setPaused(true);
      return () => {
        if (paused !== hold) return;
        paused = undefined;
        hold.resolve();
        live.setPaused(false);
      };
    },
    connect(send) {
      if (closed || disconnect) return () => {};
      // Serialize delivery from the user and the coordinator, never their work.
      let tail = Promise.resolve();
      const queue = (text: string) => {
        const sent = tail.then(async () => {
          while (paused && disconnect === leave) await paused.promise;
          if (closed || disconnect !== leave) throw new Error("Turn ended");
          return send(text);
        });
        tail = sent.catch(() => {});
        return sent;
      };
      const detach = port?.connect(queue);
      const unbind = live.connect(queue);
      function leave() {
        if (disconnect !== leave) return;
        disconnect = undefined;
        paused?.resolve();
        paused = undefined;
        detach?.();
        unbind();
      }
      disconnect = leave;
      return leave;
    },
  };
  return () => {
    closed = true;
    try {
      disconnect?.();
    } finally {
      live.close();
    }
  };
}
