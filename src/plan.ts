import { z } from "zod";

import { suggestion } from "./next-steps.js";
import type { Run, Subtask, SubtaskStatus } from "./run.js";

const subtaskSchema = z.object({
  id: z.string().trim().min(1).max(64),
  objective: z.string().trim().min(1).max(4000),
  dependencies: z.array(z.string().trim().min(1).max(64)).max(20).default([]),
  acceptanceCriteria: z.array(z.string().trim().min(1).max(1000)).max(20).default([]),
});

const planSchemas = {
  workflow: z.object({ subtasks: z.array(subtaskSchema).min(1).max(12) }),
  // Keep accepting older planners' ranked candidates. An explicit empty list stops a cruise.
  autopilot: z.strictObject({
    subtasks: z
      .array(
        subtaskSchema.extend({
          suggestionId: suggestion.shape.id.optional(),
        }),
      )
      .max(3),
  }),
};

export function singleSubtask(
  run: Pick<Run, "request">,
  status: SubtaskStatus = "pending",
): Subtask {
  return {
    id: "main",
    objective: run.request,
    dependencies: [],
    acceptanceCriteria: [],
    status,
  };
}

export function ensureSubtasks(run: Run): void {
  if (run.subtasks?.length) return;
  if (run.phase === "plan") return;
  const finished = run.phase === "review" || run.phase === "done";
  const task = singleSubtask(run, finished ? "succeeded" : "running");
  if (finished && run.verification !== "pending") task.verification = run.verification;
  run.subtasks = [task];
  if (!finished) run.activeSubtask = task.id;
}

export function currentSubtask(run: Run): Subtask | undefined {
  return run.subtasks?.find((task) => task.id === run.activeSubtask);
}

export function nextRunnable(run: Run): Subtask | undefined {
  const subtasks = run.subtasks ?? [];
  const byId = new Map(subtasks.map((task) => [task.id, task]));
  return subtasks.find(
    (task) =>
      task.status === "pending" &&
      task.dependencies.every((dependency) => byId.get(dependency)?.status === "succeeded"),
  );
}

export function allSucceeded(run: Run): boolean {
  return !!run.subtasks?.length && run.subtasks.every((task) => task.status === "succeeded");
}

/** New work supersedes the run verdict. Previous subtasks retain their own evidence. */
export function resetVerification(run: Run): void {
  run.verification = "pending";
  delete run.tests;
  delete run.verificationFailure;
  delete run.review;
  delete run.verifiedFingerprint;
  if (run.autopilot) delete run.autopilot.reviewedFingerprint;
}

/** A changed checkout invalidates the entire chain of verification. */
export function invalidateVerification(run: Run): void {
  resetVerification(run);
  for (const task of run.subtasks ?? []) {
    delete task.tests;
    delete task.verification;
  }
}

export function parseSubtaskPlan(
  text: string,
  mode: keyof typeof planSchemas = "workflow",
): Subtask[] | undefined {
  // An example buried in commentary must never authorize autonomous work or signal a stop.
  const candidates =
    mode === "autopilot"
      ? [/^\s*```(?:json)?\s*([\s\S]*?)```\s*$/i.exec(text)?.[1] ?? text]
      : jsonCandidates(text);
  for (const candidate of candidates) {
    let value: unknown;
    try {
      value = JSON.parse(candidate);
    } catch {
      continue;
    }
    const parsed = planSchemas[mode].safeParse(value);
    if (!parsed.success) continue;
    const subtasks = parsed.data.subtasks.map((task) => ({
      ...task,
      dependencies: [...new Set(task.dependencies)],
      status: "pending" as const,
    }));
    if (validGraph(subtasks)) return subtasks;
  }
  return undefined;
}

function validGraph(subtasks: Subtask[]): boolean {
  const ids = new Set<string>();
  for (const task of subtasks) {
    if (ids.has(task.id)) return false;
    ids.add(task.id);
  }
  const byId = new Map(subtasks.map((task) => [task.id, task]));
  for (const task of subtasks) {
    if (task.dependencies.includes(task.id)) return false;
    if (task.dependencies.some((dependency) => !ids.has(dependency))) return false;
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string): boolean => {
    if (visited.has(id)) return false;
    if (visiting.has(id)) return true;
    visiting.add(id);
    for (const dependency of byId.get(id)?.dependencies ?? []) {
      if (visit(dependency)) return true;
    }
    visiting.delete(id);
    visited.add(id);
    return false;
  };
  return !subtasks.some((task) => visit(task.id));
}

function* jsonCandidates(text: string): Generator<string> {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/gi;
  for (const match of text.matchAll(fenced)) {
    const body = match[1]?.trim();
    if (body) yield body;
  }
  yield* balancedObjects(text);
}

function* balancedObjects(text: string): Generator<string> {
  let cursor = 0;
  while (cursor < text.length) {
    const start = text.indexOf("{", cursor);
    if (start === -1) return;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let closed = false;
    for (let index = start; index < text.length; index += 1) {
      const character = text[index];
      if (inString) {
        if (escaped) escaped = false;
        else if (character === "\\") escaped = true;
        else if (character === '"') inString = false;
        continue;
      }
      if (character === '"') inString = true;
      else if (character === "{") depth += 1;
      else if (character === "}") {
        depth -= 1;
        if (depth === 0) {
          yield text.slice(start, index + 1);
          cursor = index + 1;
          closed = true;
          break;
        }
      }
    }
    if (!closed) cursor = start + 1;
  }
}
