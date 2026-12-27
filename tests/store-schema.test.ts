import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished } from "vitest";

import { migrateStore, schemaVersion } from "../src/store-schema.js";
import { Store } from "../src/store.js";

function profile() {
  const directory = mkdtempSync(join(tmpdir(), "ekiden-schema-"));
  onTestFinished(() => rmSync(directory, { recursive: true, maxRetries: 3, force: true }));
  const file = join(directory, "runs.sqlite");
  function inspect(action: (db: DatabaseSync) => void) {
    const db = new DatabaseSync(file);
    try {
      action(db);
    } finally {
      db.close();
    }
  }
  return { directory, file, inspect };
}

const legacy = `
  CREATE TABLE runs (id TEXT PRIMARY KEY, root TEXT NOT NULL, owner INTEGER, data TEXT NOT NULL,
    cancel_requested INTEGER NOT NULL DEFAULT 0);
  INSERT INTO runs VALUES ('run', 'project', NULL, '{"id":"run","status":"cancelled"}', 1);
  CREATE TABLE desktop_projects (root TEXT PRIMARY KEY, cwd TEXT NOT NULL);
  INSERT INTO desktop_projects VALUES ('project', 'project');
  CREATE TABLE desktop_chats (id TEXT PRIMARY KEY REFERENCES runs(id), title TEXT,
    pinned INTEGER NOT NULL, archived INTEGER NOT NULL, draft TEXT);
  INSERT INTO desktop_chats VALUES ('run', 'Title', 1, 0, 'Draft');
`;

function checkVersion(db: DatabaseSync, expected: number) {
  expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(expected);
}

it("initializes a fresh profile, then opens the current schema without taking another write lock", () => {
  const { directory, inspect } = profile();
  expect(Store.openReadOnly(directory)).toBeUndefined();
  expect(readdirSync(directory)).toEqual([]);
  new Store(directory).close();
  inspect((db) => {
    checkVersion(db, schemaVersion);
    expect(db.prepare("PRAGMA journal_mode").get()?.journal_mode).toBe("wal");
    db.exec("BEGIN IMMEDIATE");
    try {
      const second = new Store(directory);
      try {
        expect(second.list()).toEqual([]);
      } finally {
        second.close();
      }
    } finally {
      db.exec("ROLLBACK");
    }
  });
});

it("upgrades unnumbered profiles once without losing chats, drafts, projects or cancellation state", () => {
  const { directory, inspect } = profile();
  inspect((db) => db.exec(legacy));
  new Store(directory).close();
  inspect((db) => {
    checkVersion(db, schemaVersion);
    expect(db.prepare("SELECT * FROM runs").get()).toMatchObject({
      id: "run",
      cancel_requested: 1,
      cancel_version: 1,
      project_root: null,
      cruise_worker: null,
    });
    expect(db.prepare("SELECT * FROM desktop_projects").get()).toMatchObject({
      root: "project",
      archived: 0,
    });
    expect(db.prepare("SELECT * FROM desktop_chats").get()).toMatchObject({
      title: "Title",
      pinned: 1,
      draft: "Draft",
      anchor: "run",
    });
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    // A recent pre-versioning installation already has all columns.
    db.exec("UPDATE runs SET cancel_version = 7; PRAGMA user_version=0");
  });
  new Store(directory).close();
  new Store(directory).close();
  inspect((db) => {
    checkVersion(db, schemaVersion);
    expect(db.prepare("SELECT cancel_version FROM runs").get()?.cancel_version).toBe(7);
  });
});

it("checks the version again if another writer upgrades while waiting for the lock", () => {
  const { inspect } = profile();
  inspect((db) => {
    db.exec(legacy);
    expect(() =>
      migrateStore(db, (action) => {
        db.exec("PRAGMA user_version=" + (schemaVersion + 1));
        action();
      }),
    ).toThrow(/Unsupported Ekiden database version/);
    checkVersion(db, schemaVersion + 1);
    expect(db.prepare("SELECT * FROM runs").get()).not.toHaveProperty("cancel_version");
  });
});

it("rolls back all DDL, data and version after a late failure and allows a corrected retry", () => {
  const { directory, inspect } = profile();
  // The expression index over runs.data is created after the chat table rebuild.
  inspect((db) => db.exec(legacy + "UPDATE runs SET data = 'invalid JSON'"));
  expect(() => new Store(directory)).toThrow(/malformed JSON/i);
  inspect((db) => {
    checkVersion(db, 0);
    expect(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
        .all()
        .map((r) => r.name),
    ).toEqual(["desktop_chats", "desktop_projects", "runs"]);
    expect(db.prepare("SELECT * FROM runs").get()).not.toHaveProperty("cancel_version");
    expect(db.prepare("SELECT * FROM desktop_chats").get()).toEqual({
      id: "run",
      title: "Title",
      pinned: 1,
      archived: 0,
      draft: "Draft",
    });
    db.exec("UPDATE runs SET data = '{}'");
  });
  new Store(directory).close();
  inspect((db) => checkVersion(db, schemaVersion));
});

it.each([0, schemaVersion + 1])(
  "protects compatible read-only history for version %i",
  (version) => {
    const { directory, file, inspect } = profile();
    inspect((db) => db.exec(legacy + "PRAGMA user_version=" + version));
    const before = readFileSync(file);
    if (version > schemaVersion) {
      expect(() => new Store(directory)).toThrow(/Unsupported Ekiden database version/);
      expect(existsSync(join(directory, "logs"))).toBe(false);
    }
    const reader = Store.openReadOnly(directory)!;
    try {
      expect(reader.get("run")).toMatchObject({ id: "run" });
      expect(() => reader.rememberProject("project", "new")).toThrow();
    } finally {
      reader.close();
    }
    expect(readFileSync(file)).toEqual(before);
    expect(readdirSync(directory)).toEqual(["runs.sqlite"]);
  },
);
