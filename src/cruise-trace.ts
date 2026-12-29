import type { AgentId } from "./adapters/types.js";
import { isQuotaFailure, isReconnectFailure } from "./run-status.js";
import type { CruiseJourney, Phase, Run } from "./run.js";

type JourneyEvent = CruiseJourney["events"][number];

export type CruiseTraceEvent = {
  kind: Exclude<JourneyEvent["kind"], "reply"> | "relay" | "recovered" | "return";
  phase: Phase;
  round: number;
  at?: number;
  agent?: AgentId;
  from?: AgentId;
  reason?: "quota" | "repair";
};

export interface CruiseTrace {
  events: CruiseTraceEvent[];
  incidents: number;
  relays: number;
  recoveries: number;
  resumes: number;
  partial: boolean;
}

function eventTime(value: unknown) {
  return typeof value === "number" && Number.isFinite(new Date(value).getTime())
    ? value
    : undefined;
}

/** Shared by desktop reports and CLI status. Credit a handoff only once the
 * replacement replies in that very stage. Truncated or missing history never
 * confirms one. A new stage or a repeated reply is not another handoff. */
export function traceCruiseRun(
  run: Pick<Run, "autopilot">,
  waiting: Map<string, Set<string>> = new Map(),
): CruiseTrace {
  const roundState = run.autopilot;
  const journey = roundState?.journey;
  const round = roundState?.round ?? 0;
  const events: CruiseTraceEvent[] = [];
  const pending = new Map<Phase, CruiseJourney["events"]>();
  let writer: AgentId | undefined;
  let replacement: AgentId | undefined;
  const truncated = journey?.truncated === true;
  let incidents = 0;
  let relays = 0;
  let recoveries = 0;
  let resumes = 0;
  for (const event of journey?.events ?? []) {
    const { phase, agent } = event;
    const at = eventTime(event.at);
    const mark = { phase, round, ...(at !== undefined && { at }) };
    if (event.kind === "reply") {
      const failures = pending.get(phase) ?? [];
      const limited = failures.findLast((item) => isQuotaFailure(item.kind));
      const lost = failures.findLast((item) => isReconnectFailure(item.kind));
      const role = phase === "repair" ? "implement" : phase;
      const earlier = waiting.get(role) ?? new Set<string>();
      if (agent && earlier.delete(agent)) events.push({ ...mark, kind: "return", agent });
      // Escalation only records dispatch. Wait for that repairer's reply,
      // even when the same provider also took a separate review turn.
      const quotaFrom =
        limited?.agent && agent && limited.agent !== agent ? limited.agent : undefined;
      const tookOver =
        phase === "repair" &&
        replacement !== undefined &&
        agent === replacement &&
        agent !== writer;
      const from = quotaFrom ?? writer;
      if (!truncated && (quotaFrom || (tookOver && writer))) {
        relays++;
        events.push({
          ...mark,
          kind: "relay",
          ...(agent && { agent }),
          ...(from && { from }),
          reason: quotaFrom ? "quota" : "repair",
        });
      }
      replacement = undefined;
      if (role === "implement") writer = agent;
      if (quotaFrom) {
        for (const failed of failures)
          if (failed.agent && failed.agent !== agent && isQuotaFailure(failed.kind))
            earlier.add(failed.agent);
        waiting.set(role, earlier);
      }
      if (lost || (limited && limited.agent === agent)) {
        recoveries++;
        const fromLost = lost?.agent ?? limited?.agent;
        events.push({
          ...mark,
          kind: "recovered",
          ...(agent && { agent }),
          ...(fromLost && { from: fromLost }),
        });
      }
      pending.delete(phase);
      continue;
    }
    if (event.kind === "resume" || event.kind === "escalate" || event.kind === "quota_pending") {
      if (event.kind === "resume") resumes++;
      if (event.kind === "escalate" && phase === "repair") replacement = agent;
      events.push({ ...mark, kind: event.kind, ...(agent && { agent }) });
      continue;
    }
    incidents++;
    const failures = pending.get(phase) ?? [];
    failures.push(event);
    pending.set(phase, failures);
    events.push({ ...mark, kind: event.kind, ...(agent && { agent }) });
  }
  return {
    events,
    incidents,
    relays,
    recoveries,
    resumes,
    partial: !journey || truncated,
  };
}
