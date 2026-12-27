import type { DatabaseSync } from "node:sqlite";

import { initializeChats } from "./chat-branches.js";
import { inboxTable } from "./cruise-inbox.js";
import { dataTable } from "./data-references.js";
import { toolsTable } from "./personal-tools.js";
import { protectionTable } from "./protections.js";
import { scenarioTable } from "./scenarios.js";
import { skillSchema } from "./skill-library.js";
import { teamsTable } from "./teams.js";

// Entries are ordered by target PRAGMA user_version, starting at one.
// Append migrations. Never renumber a version that may already be on disk.
const migrations = [baseline];
export const schemaVersion = migrations.length;

function version(db: DatabaseSync) {
  const value = Number(db.prepare("PRAGMA user_version").get()?.user_version);
  if (!Number.isInteger(value) || value < 0 || value > schemaVersion) {
    throw new Error(
      `Unsupported Ekiden database version ${value} (supported through ${schemaVersion}). Update Ekiden before writing to this profile.`,
    );
  }
  return value;
}

export function migrateStore(db: DatabaseSync, transaction: (action: () => void) => void) {
  // Reject future databases before changing persistent journal settings. A
  // current database needs no schema write lock, even for a second client.
  if (version(db) === schemaVersion) return;
  transaction(() => {
    // Another CLI or desktop process could have migrated during BEGIN IMMEDIATE.
    const current = version(db);
    if (current === schemaVersion) return;
    for (const apply of migrations.slice(current)) apply(db);
    db.exec("PRAGMA user_version = " + schemaVersion);
  });
}

// Version zero covers both an empty database and every unnumbered release.
function baseline(db: DatabaseSync) {
  db.exec(
    [
      "CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, root TEXT NOT NULL, owner INTEGER, data TEXT NOT NULL)",
      "CREATE INDEX IF NOT EXISTS runs_root ON runs(root)",
      "CREATE TABLE IF NOT EXISTS desktop_projects (root TEXT PRIMARY KEY, cwd TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0)",
      "CREATE TABLE IF NOT EXISTS user_preferences (id INTEGER PRIMARY KEY CHECK(id = 1), data TEXT NOT NULL)",
      "CREATE TABLE IF NOT EXISTS desktop_model_defaults (root TEXT PRIMARY KEY, data TEXT NOT NULL)",
      "CREATE TABLE IF NOT EXISTS local_accounts (id INTEGER PRIMARY KEY CHECK(id = 1), data TEXT NOT NULL)",
      "CREATE TABLE IF NOT EXISTS result_feedback (run_id TEXT PRIMARY KEY REFERENCES runs(id), vote TEXT NOT NULL)",
      ...skillSchema,
      protectionTable,
      toolsTable,
      scenarioTable,
      dataTable,
      inboxTable,
      teamsTable,
      "CREATE TABLE IF NOT EXISTS desktop_drafts (root TEXT NOT NULL, id TEXT NOT NULL, draft TEXT NOT NULL, PRIMARY KEY (root, id))",
      "CREATE TABLE IF NOT EXISTS desktop_integrations (root TEXT PRIMARY KEY, data TEXT NOT NULL)",
      "CREATE TABLE IF NOT EXISTS workspace_edits (root TEXT PRIMARY KEY, owner INTEGER NOT NULL)",
      "CREATE TABLE IF NOT EXISTS attempts (id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id), state TEXT NOT NULL, data TEXT NOT NULL)",
      "CREATE INDEX IF NOT EXISTS attempts_run ON attempts(run_id)",
      // Reserving a workspace reads only unsettled attempts, never the whole history.
      "CREATE INDEX IF NOT EXISTS attempts_state ON attempts(state)",
      // Only in-flight CLI cruises have a supervisor lease. No command,
      // credentials or manual acknowledgement are replayed from this table.
      "CREATE TABLE IF NOT EXISTS cruise_supervisors (id TEXT PRIMARY KEY, token TEXT NOT NULL, owner INTEGER NOT NULL, worker INTEGER, restarts INTEGER NOT NULL)",
    ].join(";\n"),
  );
  const columns = db.prepare("PRAGMA table_info(runs)").all();
  if (!columns.some((column) => column.name === "cancel_requested")) {
    db.exec("ALTER TABLE runs ADD COLUMN cancel_requested INTEGER NOT NULL DEFAULT 0");
  }
  if (!columns.some((column) => column.name === "cancel_version")) {
    db.exec("ALTER TABLE runs ADD COLUMN cancel_version INTEGER NOT NULL DEFAULT 0");
    db.exec("UPDATE runs SET cancel_version = 1 WHERE cancel_requested <> 0");
  }
  if (!columns.some((column) => column.name === "project_root")) {
    db.exec("ALTER TABLE runs ADD COLUMN project_root TEXT");
  }
  if (!columns.some((column) => column.name === "cruise_worker")) {
    db.exec("ALTER TABLE runs ADD COLUMN cruise_worker TEXT");
  }
  if (
    !db
      .prepare("PRAGMA table_info(desktop_projects)")
      .all()
      .some((column) => column.name === "archived")
  ) {
    db.exec("ALTER TABLE desktop_projects ADD COLUMN archived INTEGER NOT NULL DEFAULT 0");
  }
  initializeChats(db);
  db.exec("CREATE INDEX IF NOT EXISTS runs_project ON runs(COALESCE(project_root, root))");
  db.exec(
    "CREATE INDEX IF NOT EXISTS runs_chat ON runs(COALESCE(project_root, root), COALESCE(json_extract(data, '$.conversation.id'), id))",
  );
}
