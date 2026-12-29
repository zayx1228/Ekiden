import type { AgentId } from "./adapters/types.js";
import { t } from "./i18n.js";
import type { CruiseJourney, Run, WriterMessages } from "./run.js";

export function writerMessages(run: Run): WriterMessages | undefined {
  const messages = run.autopilot?.journey?.messages;
  if (!messages) return;
  const { toWriter, fromWriter } = messages;
  if (![toWriter, fromWriter].every((n) => Number.isSafeInteger(n) && n >= 0)) return;
  if (toWriter || fromWriter) return { toWriter, fromWriter };
}

export function messageSummary({ toWriter, fromWriter }: WriterMessages) {
  return t("执行者收到 {0} 条协调消息，提交了 {1} 条报告", toWriter, fromWriter);
}

/** Written with the next normal checkpoint. Never issue a second save which
 * could separate a dispatch from the state of its attempt. */
export function cruiseEvent(
  run: Run,
  kind: CruiseJourney["events"][number]["kind"],
  agent?: AgentId,
) {
  const journal = run.autopilot?.journey;
  if (!journal) return;
  const { events } = journal;
  // Unattended quota waits can last days. Preserve the latest recoveries,
  // and flag incomplete history rather than imply the older calls succeeded.
  if (events.length >= 128) {
    events.shift();
    journal.truncated = true;
  }
  events.push({ at: Date.now(), phase: run.phase, kind, ...(agent && { agent }) });
}
