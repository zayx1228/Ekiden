/** Deterministic live output keyed by run id and event sequence for the chat pane. */

import type { RunOutputSnapshot } from "./contracts.js";

export const STREAM_LIMIT = 64_000;

export interface ActivityEntry {
  event: string;
  message: string;
}

/** Persisted output is used only when this window has no live state for a run. */
export function activityOutput(activity: readonly ActivityEntry[]): string {
  let text = "";
  for (const item of activity) if (item.event === "output") text += item.message;
  return text;
}

export function keepTail(text: string, limit = STREAM_LIMIT): string {
  if (limit <= 0) return "";
  return text.length > limit ? text.slice(-limit) : text;
}

/**
 * Renderer-side copy of a run's live output. The controller's snapshot and
 * monotonically increasing sequence are the only ordering authority; text
 * overlap is never used to guess order or deduplicate repeated output.
 */
export class ChatStreams {
  private readonly runs = new Map<string, RunOutputSnapshot>();

  constructor(private readonly limit = STREAM_LIMIT) {}

  get size(): number {
    return this.runs.size;
  }

  text(runId: string): string | undefined {
    return this.runs.get(runId)?.text;
  }

  seq(runId: string): number | undefined {
    return this.runs.get(runId)?.seq;
  }

  /** Adopt a controller snapshot unless a newer local sequence already exists. */
  snapshot(runId: string, snapshot: RunOutputSnapshot): string {
    const current = this.runs.get(runId);
    const text = keepTail(snapshot.text, this.limit);
    if (
      !current ||
      snapshot.seq > current.seq ||
      (snapshot.seq === current.seq && text !== current.text)
    ) {
      this.runs.set(runId, { text, seq: snapshot.seq });
      return text;
    }
    return current.text;
  }

  /** Apply the next delta in sequence; duplicates, older events and gaps are ignored. */
  append(runId: string, delta: string, seq: number): string | undefined {
    const current = this.runs.get(runId);
    if (!current) {
      if (seq !== 1) return undefined;
      const text = keepTail(delta, this.limit);
      this.runs.set(runId, { text, seq });
      return text;
    }
    if (seq !== current.seq + 1) return undefined;
    const text = keepTail(current.text + delta, this.limit);
    this.runs.set(runId, { text, seq });
    return text;
  }

  release(runId: string): void {
    this.runs.delete(runId);
  }
}

export interface LiveOutputView {
  id: string;
  status: string;
  output?: RunOutputSnapshot | undefined;
  activity: readonly ActivityEntry[];
}

/** Only this window's snapshot/deltas are live; other processes fall back to activity. */
export function liveOutputText(view: LiveOutputView, streams: ChatStreams): string {
  if (view.status !== "running") return "";
  const local =
    view.output !== undefined ? streams.snapshot(view.id, view.output) : streams.text(view.id);
  return local ?? keepTail(activityOutput(view.activity));
}
