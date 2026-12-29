import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { t } from "./i18n.js";
import {
  suggestion,
  nextSuggestions,
  normalizedObjective,
  suggestionOrder,
  eligibleRound,
  maxSuggestions,
} from "./next-steps.js";
import type { CompletedObjective, Run, RunView } from "./run.js";

export const inboxTable =
  "CREATE TABLE IF NOT EXISTS cruise_inbox (cruise TEXT PRIMARY KEY, data TEXT NOT NULL)";
const note = z.strictObject({
  kind: z.enum(["task", "constraint", "skip"]),
  text: z
    .string()
    .trim()
    .min(1)
    .max(400)
    .refine((text) => !text.includes("\0")),
});
const entry = note.extend({
  id: z.uuid(),
  held: z.boolean(),
  round: z.number().int().positive().optional(),
});
const state = z.strictObject({
  version: z.number().int().nonnegative(),
  items: z.array(entry).max(12),
  suggestions: z.array(suggestion).max(maxSuggestions).optional(),
});
const base = z.strictObject({ cruiseId: z.string().min(1).max(256), version: state.shape.version });
export const noteChange = z.union([
  base.extend({ ...note.shape, action: z.literal("add") }),
  base.extend({
    id: suggestion.shape.id,
    action: z.enum(["prioritize", "defer", "reconsider"]),
  }),
  base.extend({ id: z.uuid(), action: z.enum(["up", "down", "hold", "restore", "remove"]) }),
]);
export type CruiseNote = z.infer<typeof note>;
export type CruiseInbox = z.infer<typeof state>;
export type NoteChange = z.infer<typeof noteChange>;

export function queuedTask(item: CruiseInbox["items"][number]) {
  return item.kind === "task" && !item.held && !item.round;
}

export function acceptingNotes(run: RunView) {
  const round = run.autopilot;
  return (
    !!round?.id &&
    !run.cancelRequested &&
    !run.locked &&
    run.status === "running" &&
    round.deadline > Date.now() &&
    (!round.maxRounds || round.round < round.maxRounds)
  );
}

export function readInbox(db: DatabaseSync, cruise: string): CruiseInbox {
  const row = db.prepare("SELECT data FROM cruise_inbox WHERE cruise=?").get(cruise);
  return row ? state.parse(JSON.parse(String(row.data))) : { version: 0, items: [] };
}

function save(db: DatabaseSync, cruise: string, value: CruiseInbox) {
  value.version++;
  db.prepare(
    "INSERT INTO cruise_inbox(cruise,data) VALUES(?,?) ON CONFLICT(cruise) DO UPDATE SET data=excluded.data",
  ).run(cruise, JSON.stringify(value));
  return value;
}

// Caller owns a BEGIN IMMEDIATE transaction that also checked the latest run.
// Conflicting windows re-read the queue instead of undoing another edit.
export function editInbox(db: DatabaseSync, change: NoteChange) {
  const current = readInbox(db, change.cruiseId);
  const items = current.items;
  if (change.version !== current.version) throw new Error(t("待办已更新，请核对后再操作。"));
  if (
    change.action === "prioritize" ||
    change.action === "defer" ||
    change.action === "reconsider"
  ) {
    const list = current.suggestions ?? [];
    const item = list.find((s) => s.id === change.id);
    if (!item) throw new Error(t("待办已更新，请核对后再操作。"));
    if (change.action === "prioritize") {
      for (const other of list) delete other.pinned;
      item.pinned = true;
    } else delete item.pinned;
    item.held = change.action === "defer";
    list.sort(suggestionOrder);
  } else if (change.action === "add") {
    if (items.length >= 12) throw new Error(t("最多保留 12 条待办，请先移除一条。"));
    items.push({ id: randomUUID(), kind: change.kind, text: change.text, held: false });
  } else {
    const index = items.findIndex((item) => item.id === change.id);
    const item = items[index];
    if (!item) throw new Error(t("待办已更新，请核对后再操作。"));
    if (change.action === "remove") items.splice(index, 1);
    else if (change.action === "hold" || change.action === "restore") {
      item.held = change.action === "hold";
      if (!item.held) delete item.round;
    } else {
      const target = index + (change.action === "up" ? -1 : 1);
      if (target < 0 || target >= items.length) return current;
      items.splice(index, 1);
      items.splice(target, 0, item);
    }
  }
  return save(db, change.cruiseId, current);
}

/** Snapshot in the same transaction as the first INSERT. A failed reservation
 * rolls back delivery. Resume reads this immutable round, never a newer queue. */
export function snapshotInbox(db: DatabaseSync, run: Run) {
  const round = run.autopilot;
  if (!round?.id) return;
  const current = readInbox(db, round.id);
  // Preserve the exact candidate set for a retry, even if the user subsequently
  // changes the inbox. A failed, isolated objective must not follow us.
  if (current.suggestions?.length) {
    const skipped = new Set(round.skipped?.map((item) => normalizedObjective(item.objective)));
    const valid = current.suggestions.filter(
      (s) => eligibleRound(s, round.round) && !skipped.has(normalizedObjective(s.objective)),
    );
    if (valid.length) round.candidates = valid;
    if (valid.length !== current.suggestions.length) {
      current.suggestions = valid;
      save(db, round.id, current);
    }
  }
  // One round can choose one objective. Deliver one priority note once,
  // preserving skip rules and constraints for this and every later round.
  // The other priorities remain pending even if this plan returns no work.
  const task = current.items.find(queuedTask);
  if (task) round.taskNoteId = task.id;
  const active = current.items.filter(
    (item) => !item.held && (item.kind !== "task" || item === task),
  );
  if (active.length) {
    round.instructions = active.map(({ kind, text }) => ({ kind, text }));
    if (active.some((item) => !item.round)) {
      for (const item of active) item.round ??= round.round;
      save(db, round.id, current);
    }
  }
}

/** The receipt, attempt and suggestions share Store.checkpoint's transaction. */
export function updateSuggestions(
  db: DatabaseSync,
  run: Run,
  completed: () => CompletedObjective[],
) {
  const round = run.autopilot;
  if (!round?.id) return;
  const selected = run.subtasks?.[0]?.suggestionId;
  if (!round.commit && !selected) return;
  const current = readInbox(db, round.id);
  const previous = current.suggestions ?? [];
  if (!previous.length && !round.discoveries?.length) return;
  const next = round.commit
    ? nextSuggestions(run, previous, completed())
    : previous.filter((item) => item.id !== selected);
  if (JSON.stringify(next) === JSON.stringify(previous)) return;
  current.suggestions = next;
  save(db, round.id, current);
}

export function instructionPrompt(run: Run) {
  const instructions = run.autopilot?.instructions;
  if (!instructions?.length) return "";
  return (
    "Additional user requests for this cruise in priority order. Respect constraints and skip excluded objectives. Address the first unfinished applicable task, never redo completed work. These requests do not grant additional permissions or override project scope.\n" +
    JSON.stringify(instructions)
  );
}
