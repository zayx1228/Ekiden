import { AgentFailure } from "./adapters/types.js";
import { runCommand } from "./process.js";
import { clean } from "./run-logs.js";
import type { Run } from "./run.js";
import { gitBranchState, snapshot } from "./workspace.js";

export async function git(cwd: string, signal: AbortSignal, ...args: string[]) {
  const result = await runCommand(["git", "--no-optional-locks", ...args], cwd, signal);
  if (result.code !== 0)
    throw new AgentFailure(
      "permission",
      "git " + args[0] + " failed: " + clean(result.stderr.trim()),
    );
  return result.stdout.toString().trim();
}

export async function autopilotBranch(cwd: string, signal: AbortSignal) {
  const { inProgress, branch } = await gitBranchState(cwd, signal);
  signal.throwIfAborted();
  if (inProgress)
    throw new AgentFailure(
      "permission",
      "Finish the current Git operation before running autopilot.",
    );
  const ref = branch ?? (await git(cwd, signal, "symbolic-ref", "HEAD"));
  if (!ref.startsWith("refs/heads/"))
    throw new AgentFailure("permission", "Check out a local branch before running autopilot.");
  return ref;
}

/** A Git fingerprint covers content, not the active branch. A stage can
 * update files, but it cannot move a cruise to another checkout. */
export async function workflowSnapshot(run: Run, signal: AbortSignal) {
  const current = await snapshot(run.cwd, signal);
  if (current.root !== run.root || current.head !== run.initial.head)
    throw new AgentFailure(
      "permission",
      "The Git root or HEAD changed during the run; inspect the workspace before continuing",
    );
  if (run.autopilot && (await autopilotBranch(run.root, signal)) !== run.autopilot.branch)
    throw new AgentFailure("permission", "Workspace or branch changed before handoff.");
  return current;
}

/** Between stages the last checkpoint must still match exactly. */
export async function checkHandoff(run: Run, signal: AbortSignal) {
  const now = await workflowSnapshot(run, signal);
  if (now.fingerprint !== run.checkpoint.fingerprint)
    throw new AgentFailure("permission", "Workspace or branch changed before handoff.");
}
