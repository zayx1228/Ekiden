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
import type { Run, RunView } from "./run.js";

export type LiveRole = "lead" | "implement" | "inspect";
type Direction = "up" | "down" | "user" | "missed";
type Approval = CommandApproval & { id: string; expiresAt: number };
type Identity = { label: string; mark?: string };
export interface CruiseLive {
  members: (Identity & {
    attemptId: string;
    role: LiveRole;
    canSteer: boolean;
    pending?: boolean;
    approval?: Approval;
  })[];
  messages: { label: string; direction: Direction; text: string }[];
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
    text: messageText.refine((text) => cleanExcerpt(text) === text),
  }),
  address.extend({ action: z.literal("decide"), id: z.uuid(), accept: z.boolean() }),
]);
export type CruiseIntervention = z.infer<typeof intervention>;

// Transient rendezvous for the detached worker and the desktop. The table is
// optional for existing profiles. Never serialize approvals into run history,
// job logs or recovery checkpoints. Losing a lease invalidates every request.
const setup = `
  CREATE TABLE IF NOT EXISTS cruise_live (
    attempt TEXT PRIMARY KEY REFERENCES attempts(id) ON DELETE CASCADE,
    role TEXT NOT NULL, connected INTEGER NOT NULL DEFAULT 0, pending TEXT,
    approval TEXT, decision INTEGER, recent TEXT NOT NULL DEFAULT '[]', share INTEGER DEFAULT 0
  );
  CREATE TRIGGER IF NOT EXISTS expire_cruise_live AFTER UPDATE OF owner,cancel_requested ON runs
    WHEN NEW.owner IS NULL OR NEW.cancel_requested <> 0 BEGIN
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
  AND json_extract(r.data,'$.status')='running'`;

/** Only deadlines and navigation keys leave the owning project. Commands and
 * decision tokens stay in its live view. Read all pending requests in one pass. */
export function pendingCruiseApprovals(db: DatabaseSync) {
  if (!initialized(db)) return [];
  const rows = db
    .prepare(
      `
    SELECT r.id, r.owner, COALESCE(r.project_root,r.root) AS project,
      json_extract(r.data,'$.autopilot.id') AS cruise,
      json_extract(l.approval,'$.expiresAt') AS expiresAt ${active}
    AND l.decision IS NULL AND l.approval IS NOT NULL AND cruise IS NOT NULL
    AND expiresAt > ? ORDER BY expiresAt`,
    )
    .all(Date.now());
  return rows.filter((row) => alive(Number(row.owner)));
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
    .prepare(
      `SELECT l.*,json_extract(a.data,'$.agent') AS agent ${active} AND r.id=? ORDER BY l.rowid`,
    )
    .all(run.id);
  if (!rows.length) return;
  const messages: (CruiseLive["messages"][number] & { at: number })[] = [];
  const members = rows.map((row) => {
    const { label, mark } = identify(String(row.agent));
    const recent = JSON.parse(String(row.recent)) as Report[];
    for (const report of recent) messages.push({ label, ...report });
    const approval =
      row.approval && row.decision === null
        ? (JSON.parse(String(row.approval)) as Approval)
        : undefined;
    return {
      attemptId: String(row.attempt),
      role: row.role as LiveRole,
      label,
      ...(mark && { mark }),
      canSteer: !!row.connected,
      ...(row.pending && { pending: true }),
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
  if (
    "shareWithReview" in input &&
    input.shareWithReview &&
    !db
      .prepare("SELECT 1 FROM cruise_live WHERE attempt=? AND role='implement'")
      .get(input.attemptId)
  )
    throw stale();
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
) {
  lifetime?.throwIfAborted();

  db.exec(setup);
  // Older installations already have the transient table. The store holds
  // its write transaction through setup and registration of this attempt.
  if (!db.prepare("SELECT 1 FROM pragma_table_info('cruise_live') WHERE name='share'").get())
    db.exec("ALTER TABLE cruise_live ADD COLUMN share INTEGER DEFAULT 0");
  const inserted = db
    .prepare(
      `INSERT INTO cruise_live(attempt,role) SELECT a.id,? FROM attempts a
    JOIN runs r ON r.id=a.run_id WHERE a.id=? AND r.id=? AND r.owner=? AND r.cancel_requested=0
    AND a.state='running' AND json_extract(a.data,'$.agent')=?
    AND (json_extract(a.data,'$.phase') IN ('implement','repair'))=?`,
    )
    .run(role, attemptId, run.id, process.pid, agent, role === "implement" ? 1 : 0);
  if (!inserted.changes) throw new Error("Inactive attempt");
  const read = db.prepare(
    `SELECT l.pending,l.decision,l.share ${active} AND l.attempt=? AND r.owner=?`,
  );
  let connection: { send: (text: string) => Promise<void> } | undefined;
  let answer: ((allowed: boolean) => void) | undefined;
  let sending = false;
  let closed = false;
  const recent: Report[] = [];
  const sharedGuidance: string[] = [];
  function setPaused(paused: boolean) {
    if (!closed && connection)
      db.prepare("UPDATE cruise_live SET connected=? WHERE attempt=?").run(
        paused ? 0 : 1,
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
    if (closed || connection) return () => {};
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

  async function tick() {
    if (closed || (!answer && !connection)) return;
    const row = read.get(attemptId, process.pid);
    if (!row) return close();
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
    sending = false;
    db.prepare("UPDATE cruise_live SET pending=NULL,share=0 WHERE attempt=?").run(attemptId);
    if (delivered && role === "implement" && row.share === 1) {
      sharedGuidance.push(text);
      if (sharedGuidance.length > 4) sharedGuidance.shift();
    }
    report(delivered ? "user" : "missed", text);
  }
  const timer = setInterval(() => void tick().catch(close), 250);
  function close() {
    if (closed) return;
    closed = true;
    clearInterval(timer);
    lifetime?.removeEventListener("abort", close);
    connection = undefined;
    answer?.(false);
    // If the lease disappears first, the database trigger also clears this row.
    if (db.isOpen) db.prepare("DELETE FROM cruise_live WHERE attempt=?").run(attemptId);
  }
  lifetime?.addEventListener("abort", close, { once: true });
  return { connect, confirm, close, report, sharedGuidance, setPaused };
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
