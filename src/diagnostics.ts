import type { Attempt, Phase, RunView } from "./run.js";
import { isFailureKind, runStatuses } from "./run-status.js";

const phases = [
  "plan",
  "implement",
  "test",
  "repair",
  "retest",
  "review",
  "commit",
  "agent",
  "done",
] as const satisfies readonly Phase[];
const checks = [
  "pending",
  "passed",
  "failed",
  "unverified",
  "agent",
] as const satisfies readonly RunView["verification"][];

/** Checkpoints can predate today's types. Never forward a stored object, key,
 * error message or arbitrary string into a report intended for sharing. */
function describeRun(run: RunView, attempts: readonly Attempt[]) {
  const failure = run.failureKind;
  return {
    autopilot: !!run.autopilot,
    phase: phases.find((phase) => phase === run.phase) ?? null,
    status: runStatuses.find((status) => status === run.status) ?? null,
    verification: checks.find((check) => check === run.verification) ?? null,
    ...(failure === "timeout" || isFailureKind(failure) ? { failure } : {}),
    attempts: attempts.length,
    // A crashed owner can leave a running attempt behind. The store derives
    // this lock from the current lease, even before the attempt is reconciled.
    uncertain: run.locked === true || attempts.some((attempt) => attempt?.state === "uncertain"),
  };
}

function version(value: string | undefined) {
  return typeof value === "string" && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(value) ? value : null;
}

export function diagnostics(
  build: { version: string; number?: number },
  run?: RunView,
  attempts: readonly Attempt[] = [],
) {
  return {
    schema: 1,
    ekiden: version(build.version),
    ...(build.number && Number.isSafeInteger(build.number) && build.number > 0
      ? { build: build.number }
      : {}),
    platform: process.platform,
    arch: process.arch,
    node: version(process.versions.node),
    ...(process.versions.electron && { electron: version(process.versions.electron) }),
    ...(run && { run: describeRun(run, attempts) }),
  };
}

export type Diagnostics = ReturnType<typeof diagnostics>;
