import type { DatabaseSync } from "node:sqlite";

import { chatMessages } from "./chat-orchestration.js";
import { cleanExcerpt } from "./run-logs.js";
import { messageWindow, matchLimit } from "./text-limits.js";

export interface MessageMatch {
  chat: string;
  turn: string;
  excerpt: string;
  field: "question" | "answer" | "implementation" | "review";
  /** Zero-based among the user's mid-turn messages, excluding progress reports. */
  steerIndex?: number;
}

/** Keep search local. Read only fields shown in the transcript, in the owning
 * conversation, never a branch's inherited prefix, drafts or tool traces. */
export function findMessages(db: DatabaseSync, root: string, query: string): MessageMatch[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const rows = db
    .prepare(
      `
    SELECT COALESCE(json_extract(r.data, '$.conversation.id'), r.id) AS chat, r.id,
      json_extract(r.data, '$.request') AS question,
      r.data -> '$.orchestration.history' AS history,
      json_extract(r.data, '$.answer') AS answer,
      json_extract(r.data, '$.implementation') AS implementation,
      json_extract(r.data, '$.review') AS review
    FROM runs r
    LEFT JOIN desktop_chats c ON c.id = COALESCE(json_extract(r.data, '$.conversation.id'), r.id)
    LEFT JOIN desktop_integrations i ON i.root = r.root
    WHERE COALESCE(r.project_root, r.root) = ?
      AND COALESCE(c.archived, 0) = 0 AND COALESCE(json_extract(i.data, '$.removed'), 0) = 0
    ORDER BY r.rowid DESC LIMIT ?
  `,
    )
    .iterate(root, messageWindow);
  const matches: MessageMatch[] = [];
  for (const row of rows) {
    const history: unknown = typeof row.history === "string" ? JSON.parse(row.history) : undefined;
    const questions = chatMessages({
      request: String(row.question ?? ""),
      ...(Array.isArray(history) && { orchestration: { history } }),
    });
    const fields: [MessageMatch["field"], unknown, number?][] = questions.map((value, index) =>
      index ? ["question", value, index - 1] : ["question", value],
    );
    fields.push(
      ["answer", row.answer],
      ["implementation", row.implementation],
      ["review", row.review],
    );
    for (const [field, value, steerIndex] of fields) {
      if (typeof value !== "string" || !value.toLowerCase().includes(needle)) continue;
      // Redact before clipping so a credential cannot straddle the excerpt.
      const safe = cleanExcerpt(value);
      const index = safe.toLowerCase().indexOf(needle);
      if (index < 0) continue;
      const start = Math.max(0, index - 32);
      const end = index + needle.length + 62;
      matches.push({
        chat: String(row.chat),
        turn: String(row.id),
        field,
        ...(steerIndex !== undefined && { steerIndex }),
        excerpt:
          (start ? "…" : "") +
          safe.slice(start, end).replace(/\s+/gu, " ") +
          (end < safe.length ? "…" : ""),
      });
      break;
    }
    if (matches.length >= matchLimit) break;
  }
  return matches;
}
