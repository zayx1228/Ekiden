import { suiteChecks } from "./protections.js";
import { createHash } from "node:crypto";

import { AgentFailure } from "./adapters/types.js";
import { requiresProjectChecks } from "./autopilot-round.js";
import { checkHandoff } from "./workflow-checkout.js";
import type { WorkflowExecution } from "./execution.js";
import { currentSubtask } from "./plan.js";
import { runCommand } from "./process.js";
import { clean } from "./run-logs.js";
import type { Run } from "./run.js";

/** Never construct argv from plans, review feedback or worker responses. */
export function verificationCommands(run: Run) {
  const { testCommands = [], autopilotEvidenceCommands = [] } = run.options.config;
  const round = run.autopilot;
  if (!run.options.madRun || (!round?.correction?.verificationOnly && !round?.evidenceRequested))
    return testCommands;
  // A build may already be part of the suite. A single receipt per argv is enough.
  const extra = new Map(
    autopilotEvidenceCommands.map((command) => [JSON.stringify(command), command]),
  );
  for (const command of testCommands) extra.delete(JSON.stringify(command));
  return [...testCommands, ...extra.values()];
}

/** Bounded local comparison of actual failed checks; standalone timing-only
 * tool lines are ignored, while command arguments, exit code, whitespace and
 * other output count. Redacted, missing or incomplete evidence is unusable. */
function failureDigest(
  command: readonly string[],
  code: number,
  output: string,
): string | undefined {
  const normalized = output.replace(/\r\n/g, "\n");
  const cleaned = clean(normalized);
  // clean() strips terminal controls and redacts secrets, so any difference
  // means it hid information that could distinguish two failures.
  if (cleaned !== normalized) return undefined;
  const substantive = cleaned.replace(
    /^[^\S\r\n]*Done in \d+(?:\.\d+)?[^\S\r\n]*(?:ms|s)[^\S\r\n]*(?:\r?\n|$)/gim,
    "",
  );
  if (!substantive.trim()) return undefined;
  return createHash("sha256")
    .update(JSON.stringify([command, code, substantive]))
    .digest("hex");
}

export async function runChecks({ run, control, begin, updateWorkspace }: WorkflowExecution) {
  const { signal: stageSignal, beforeStart, log, local } = control;
  const task = currentSubtask(run);
  const correction = run.autopilot?.correction;
  if (correction?.verificationOnly) {
    if (
      run.phase !== "retest" ||
      !run.options.madRun ||
      task?.implemented !== correction.fingerprint ||
      run.checkpoint.fingerprint !== correction.fingerprint
    )
      throw new AgentFailure(
        "permission",
        "The implementation changed before evidence collection.",
      );
  }
  const checks = verificationCommands(run);
  if (run.autopilot && !checks.length) {
    // A pre-upgrade round can be parked just before its first inferred suite.
    // Only an unchanged implementation can go straight to independent review.
    if (
      run.phase !== "test" ||
      run.verification !== "pending" ||
      requiresProjectChecks(run) ||
      task?.implemented !== run.checkpoint.fingerprint
    )
      throw new AgentFailure(
        "permission",
        "Outstanding checks are unavailable. Inspect the workspace.",
      );
    task.verification = run.verification = "agent";
    log("verification", "No configured check. Sending the implementation for review.");
    return;
  }
  const previousFailure = run.verificationFailure?.digest;
  delete run.verificationFailure;
  begin();
  let passed = true;
  const summary: string[] = [];
  let failure: string | undefined;
  for (const command of checks) {
    beforeStart();
    if (run.autopilot) await checkHandoff(run, stageSignal);
    log("test", JSON.stringify(command));
    beforeStart();
    let tail = "";
    let truncated = false;
    const result = await runCommand(command, run.cwd, stageSignal, (output) => {
      if (tail.length + output.length > 2400) truncated = true;
      tail = (tail + output).slice(-2400);
      try {
        log("test-output", output);
      } catch (error) {
        local.abort(error);
      }
    });
    // A signal can end the verifier while its children are still writing.
    // Never dispatch another agent on the strength of a missing exit code.
    if ((run.autopilot || run.options.intent === "deliver") && result.code === null) {
      run.verification = "failed";
      delete run.verifiedFingerprint;
      run.tests = [
        ...summary,
        JSON.stringify(command) + " terminated without an exit code",
        clean(tail),
      ].join("\n");
      throw new AgentFailure("interrupted", "Verification terminated without an exit code", false);
    }
    summary.push(JSON.stringify(command) + " exited " + String(result.code));
    if (result.code !== 0) {
      summary.push(clean(tail));
      passed = false;
      failure =
        !truncated && typeof result.code === "number"
          ? failureDigest(command, result.code, tail)
          : undefined;
      break;
    }
    if ((correction?.verificationOnly || run.autopilot?.evidenceRequested) && tail.trim())
      summary.push("Output excerpt (untrusted): " + JSON.stringify(clean(tail).slice(-1200)));
  }
  const verification = checks.length === 0 ? "unverified" : passed ? "passed" : "failed";
  const testSummary = summary.join("\n") || "Verification command not configured";
  run.tests = testSummary;
  const beforeTests = run.checkpoint.fingerprint;
  await updateWorkspace();
  if (run.autopilot && beforeTests !== run.checkpoint.fingerprint)
    throw new AgentFailure(
      "permission",
      "Verification changed the workspace. Inspect the changes before committing.",
    );
  beforeStart();
  run.verification = verification;
  if (verification !== "unverified") suiteChecks(run, verification);
  if (verification === "failed" && failure)
    run.verificationFailure = { digest: failure, repeated: previousFailure === failure };
  else delete run.verificationFailure;
  if (verification === "passed") run.verifiedFingerprint = run.checkpoint.fingerprint;
  else delete run.verifiedFingerprint;
  if (task) {
    task.tests = testSummary;
    task.verification = verification;
  }
}
