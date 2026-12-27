import type { AgentId } from "./adapters/types.js";
import type { CruiseJourney, Run } from "./run.js";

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
