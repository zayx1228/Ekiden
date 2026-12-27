import type { DatabaseSync } from "node:sqlite";

import { t } from "./i18n.js";
import { clean } from "./run-logs.js";

/** Localize the generated name at display time. A user rename always wins. */
export function forkTitle(request: string) {
  const label = Array.from(clean(request).replace(/\s+/g, " ").trim()).slice(0, 80).join("");
  return t("分支 · {0}", label);
}

// A normal chat starts with a run. A branch can exist before the user sends
// anything. Keep both tied to a real turn without fabricating a successful run.
const chats = `CREATE TABLE desktop_chats (
  id TEXT PRIMARY KEY,
  title TEXT,
  pinned INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0,
  draft TEXT,
  fork_at TEXT,
  fork_source TEXT,
  fork_order INTEGER,
  anchor TEXT GENERATED ALWAYS AS (COALESCE(fork_at, id)) VIRTUAL REFERENCES runs(id),
  CHECK ((fork_at IS NULL) = (fork_source IS NULL))
)`;

/** Called inside the store's migration transaction. Older versions used the
 * first run as the primary key and some predate persisted drafts. */
export function initializeChats(db: DatabaseSync) {
  const columns = db.prepare("PRAGMA table_info(desktop_chats)").all();
  if (columns.some((column) => column.name === "fork_at")) return;
  if (!columns.length) {
    db.exec(chats);
    return;
  }
  const draft = columns.some((column) => column.name === "draft") ? "draft" : "NULL";
  db.exec(`ALTER TABLE desktop_chats RENAME TO previous_desktop_chats;
    ${chats};
    INSERT INTO desktop_chats (id, title, pinned, archived, draft)
      SELECT id, title, pinned, archived, ${draft} FROM previous_desktop_chats;
    DROP TABLE previous_desktop_chats;`);
}

/** Two bindings: project, chat. Each ancestor contributes only the turns up
 * to its split point. The strictly decreasing upper bound prevents cycles.
 * The anchor's owning chat determines history. fork_source records the chat
 * the user came from, which can itself have inherited the selected exchange.
 * We deliberately do not use this for native session lookup or write leases. */
export const visibleTurns = `WITH RECURSIVE segments(project, chat, through) AS (
  SELECT ?, ?, 9223372036854775807
  UNION ALL
  SELECT s.project, COALESCE(json_extract(r.data, '$.conversation.id'), r.id), r.rowid
    FROM segments s
    JOIN desktop_chats c ON c.id = s.chat
    JOIN runs r ON r.id = c.fork_at
   WHERE COALESCE(r.project_root, r.root) = s.project AND r.rowid < s.through
), visible(seq) AS (
  SELECT r.rowid FROM segments s JOIN runs r
    ON COALESCE(r.project_root, r.root) = s.project
   AND COALESCE(json_extract(r.data, '$.conversation.id'), r.id) = s.chat
   AND r.rowid <= s.through
)`;
