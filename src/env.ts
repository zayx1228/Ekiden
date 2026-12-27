import { DatabaseSync } from "node:sqlite";

export interface RuntimeInfo {
  nodeVersion: string;
  isLts: boolean;
  sqliteAvailable: boolean;
}

export function getRuntimeInfo(): RuntimeInfo {
  return {
    nodeVersion: process.version,
    isLts: Boolean(process.release.lts),
    sqliteAvailable: checkSqlite(),
  };
}

function checkSqlite(): boolean {
  try {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec("CREATE TABLE smoke_test (id INTEGER PRIMARY KEY)");
    } finally {
      db.close();
    }
    return true;
  } catch {
    return false;
  }
}
