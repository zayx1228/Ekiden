import type { PersonalTool } from "./personal-tools.js";
import type { Protection, RuleCheck } from "./protections.js";
import type { AgentId, AgentStatus, FailureKind, Role, Usage } from "./adapters/types.js";
import type { Discovery, Suggestion } from "./next-steps.js";
import type { Delivery } from "./cruise-receipt.js";
import type { FeatureCheckpoint } from "./cruise-feature-map.js";
import type { NoTaskReason } from "./cruise-task.js";
import type { CruiseNote } from "./cruise-inbox.js";
import type { RunOptions } from "./config.js";
import type { SkillRef } from "./skills.js";
import type { Transfer } from "./context.js";
import type { ChatOrchestration } from "./chat-orchestration.js";
import type { RoutingDecision } from "./routing.js";
import type { QuotaFailureKind, Status } from "./run-status.js";

/** Persisted run and attempt formats. Old checkpoints may lack optional fields. */
export type Feedback = "accepted" | "declined" | "regression";
export type Phase = Role | "agent" | "test" | "repair" | "retest" | "commit" | "done";
export type SubtaskStatus = "pending" | "running" | "succeeded" | "failed" | "blocked";
export interface Subtask {
  id: string;
  objective: string;
  dependencies: string[];
  acceptanceCriteria: string[];
  status: SubtaskStatus;
  suggestionId?: string | undefined;
  baseline?: string;
  implemented?: string;
  /** Most recent successful writer only. Point into the request, never store shell input. */
  commandEvidence?: {
    approvedCommands: number;
    firstRequested?: {
      start: number;
      length: number;
      atProjectRoot: boolean;
      unchangedAtApproval?: boolean;
      toolSucceeded?: true;
    };
  };
  result?: string;
  tests?: string;
  verification?: "passed" | "failed" | "unverified" | "agent";
}
export interface Workspace {
  root: string;
  fingerprint: string;
  head: string;
  changes: string[];
  identityOnly?: boolean;
  worktree?: ChatWorktree;
}

export interface ChatWorktree {
  project: string;
  root: string;
  branch: string;
  base?: string;
}

/** A reviewed commit or an unchanged task for the current snapshot. */
export interface CompletedObjective {
  readOnly?: true;
  objective: string;
  acceptanceCriteria: string[];
}

export type ProgressIssue = "unchanged" | "restored" | "recurring" | "blocked-again";
export interface RepairObservation {
  executor: string;
  issue?: ProgressIssue;
  digest?: string;
  method?: string;
}
export interface Run {
  id: string;
  cwd: string;
  root: string;
  request: string;
  conversation?: {
    id: string;
    title: string;
    parent?: string;
    constraintTurns?: string[];
    /** Latest workflow in this branch. Null means none, absent on legacy turns. */
    deliveryId?: string | null;
    /** Never resume or include history at or before this user-selected boundary. */
    historyAfter?: string;
  };
  routing?: RoutingDecision;
  orchestration?: ChatOrchestration;
  transfer?: Transfer;
  /** Digests and assignment provenance only. Never copy skill bodies to run history. */
  skills?: SkillRef[];
  skillSessions?: Record<string, string>;
  options: RunOptions;
  toolSample?: PersonalTool["sample"];
  protections?: Protection[];
  ruleChecks?: RuleCheck[];
  initial: Workspace;
  checkpoint: Workspace;
  phase: Phase;
  status: Status;
  verification: "pending" | "passed" | "failed" | "unverified" | "agent";
  /** Local digest of the latest failed verification for repeated-result hints.
   * Never contains raw command line or diagnostic text. */
  verificationFailure?: { digest: string; repeated: boolean };
  plan?: string;
  implementation?: string;
  tests?: string;
  review?: string;
  answer?: string;
  /** An unsent draft for this exact reply. Excluded from conversation transfer. */
  prediction?: string;
  message?: string;
  failureKind?: FailureKind | "timeout";
  autopilot?: {
    /** The whole cruise. Older one-round autopilot runs leave this undefined. */
    id?: string;
    /** The run representing this round; the newest run is the cruise's current round. */
    currentRunId?: string;
    round: number;
    /** Absolute deadline from the first round; resume never extends it. */
    deadline: number;
    /** Display only. Captured from the live execution clock at dispatch.
     * Recovery and quota waits manage their own remaining budget. */
    roundExpiresAt?: number;
    /** The cruise's round cap, when one was set. */
    maxRounds?: number | undefined;
    /** Completed rounds before this one. */
    completedRounds?: number | undefined;
    /** Completed commits before this round. */
    commits?: number | undefined;
    /** Consecutive failures before this round. */
    failures?: number | undefined;
    branch: string;
    commit?: string;
    /** Final Git tree and parent matched the reviewed checkout. */
    delivery?: { at: number; retained: boolean };
    /** Checkout accepted by the read-only reviewer, even without a command suite. */
    reviewedFingerprint?: string;
    /** The fixed, testable outcomes and earlier receipts at the start of this round. */
    featureMap?: FeatureCheckpoint;
    /** Selected by the host only after dependencies clear. */
    featureId?: string;
    /** Once requested, recheck the same suite after a repair. */
    projectChecks?: true;
    noWork?: true;
    noTaskReason?: NoTaskReason;
    /** Terminal decision. No automatic replay while waiting for the user. */
    needsInput?: true;
    decisions?: string[];
    priorDelivery?: Pick<Delivery, "round" | "commit" | "checks"> & {
      objective?: string;
      /** One-based indices into the unchanged user criteria. No review prose. */
      manualChecks?: number[];
      missingEvidence?: number[];
    };
    /** Only structured facts are retained. Provider output belongs to the run, not the replay. */
    journey?: CruiseJourney;
    instructions?: CruiseNote[];
    /** Successful implementation only. No transcripts, approval payloads or private guidance. */
    collaborationEvidence?: {
      writerReports: number;
      coordinatorReplies: number;
      completedInspections: number;
      approvedCommands: number;
      requestedProjectChecks?: true;
      sharedGuidance: string[];
    };
    /** The one priority note delivered with this immutable planning snapshot. */
    taskNoteId?: string;
    /** Immutable planning inputs. Optional observations are never user instructions. */
    candidates?: Suggestion[];
    /** Draft observations from the final implementation and review, published on commit. */
    discoveries?: Discovery[];
    /** Preferred agent per role after a relay; mad-run never stores one. */
    agents?: Partial<Record<Role, AgentId>>;
    /** Limited until a fresh successful probe. Tried pools also stay out of this sweep on resume. */
    limitedPools?: string[];
    triedPools?: string[];
    /** Checkout before this repair's first worker, including across explicit resume. */
    repairBaseline?: string;
    /** One interrupted stage, independent of quota pools and edit attempts. */
    reconnect?: {
      phase: Phase;
      /** Probes can fail without creating an attempt. Never infer this from history. */
      last?: { agent: AgentId; kind: "transport" | "session_missing"; message?: string };
      failures: AgentId[];
      rebuilt: AgentId[];
      sweeps: number;
      /** Wall-clock equivalent of the remaining round timeout at handoff. */
      expires: number;
      /** Only a confirmed, checkpointed stop may set this wake-up time. */
      readyAt?: number;
    };
    /** Only completed, unsuccessful verification repairs consume this allowance. */
    repairs?: {
      failed: { executor: string; repeated: boolean }[];
      fingerprints: string[];
      history?: RepairObservation[];
      exhausted?: true;
    };
    /** Failed tasks left in previous checkouts, never included in this checkout. */
    skipped?: { runId: string; objective: string }[];
    prepareWorktree?: true;
    /** First uncompleted setup command. Only confirmed transient failures set retryAt. */
    setup?: {
      next: number;
      retries: number;
      expires: number;
      retryAt?: number;
      /** An inherited store lacked the requested package. Try the normal offline store once. */
      useDefaultStore?: true;
    };
    /** One evidence pass per round, independent of the corrective edit allowance. */
    evidenceRequested?: "initial" | "afterEdit";
    /** Read-only compatibility with a review interrupted before clarification. */
    verificationQuery?: string;
    /** One evidence recheck or one corrective edit, persisted across resume. */
    correction?: {
      feedback: string;
      fingerprint: string;
      /** Recheck the same implementation without editing it. */
      verificationOnly?: true;
      /** Workspace that failed verification after the correction. */
      failedFingerprint?: string;
    };
  };
  sessions: Partial<Record<Role | "agent", Partial<Record<AgentId, string>>>>;
  executor?: AgentId;
  activeAgent?: AgentId;
  /** A review stopped on quota or rate limiting and was retried on the next candidate. */
  reviewerSwitch?: {
    from: AgentId;
    to: AgentId;
    reason: QuotaFailureKind;
  };
  subtasks?: Subtask[];
  activeSubtask?: string;
  verifiedFingerprint?: string;
  fallbackUsed: boolean;
  tokenSum: number;
}

/** The cruise state written together with the round's first insert. `create`
 * always stores the new run's id as `currentRunId`, so a process that exits
 * before its first save still exposes the whole cruise on reopen. */
export type AutopilotRunSeed = NonNullable<Run["autopilot"]>;

export type CruiseIncident = QuotaFailureKind | "session_missing" | "transport";
export interface WriterMessages {
  toWriter: number;
  fromWriter: number;
}
export interface CruiseJourney {
  startedAt: number;
  /** Mailbox receipts across attempts. No content, instructions or approvals. */
  messages?: WriterMessages;
  stoppedAt?: number;
  truncated?: true;
  events: {
    at: number;
    phase: Phase;
    kind: CruiseIncident | "quota_pending" | "reply" | "resume" | "escalate";
    agent?: AgentId;
  }[];
}

export interface Attempt {
  id: string;
  phase: Phase;
  agent?: AgentId;
  /** Actual agent invocation window. Absent on older records. */
  startedAt?: number;
  finishedAt?: number;
  model?: string;
  state: "running" | "succeeded" | "failed" | "interrupted" | "uncertain";
  beforeTurn?: boolean;
  sessionId?: string;
  subtaskId?: string;
  reason?: string;
  /** Trusted finite category of a failed execution attempt. Absent on older records. */
  failureKind?: FailureKind;
  probe?: AgentStatus;
  usage?: Usage;
  /** Bounded, user-visible worker reply. Never a tool transcript or a native session ID. */
  observation?: string;
}

/** Never infer a live timer from round start, especially after a resume
 * or quota wait. A previously completed attempt has no time left to show. */
export function activeRoundExpiry(run: RunView, active: Attempt | undefined) {
  const at = run.autopilot?.roundExpiresAt;
  if (
    run.status === "running" &&
    !run.locked &&
    !run.cancelRequested &&
    active?.state === "running" &&
    !active.beforeTurn &&
    typeof at === "number" &&
    Number.isSafeInteger(at) &&
    at > 0 &&
    Number.isFinite(new Date(at).getTime())
  )
    return at;
}

/** Setup and undispatched probes do not start a round's first task. */
export function hasPlanAttempt(attempts: readonly Attempt[]) {
  return attempts.some((attempt) => attempt.phase === "plan" && attempt.beforeTurn !== true);
}

/** The persisted sum includes finished attempts. Active attempts only have snapshots. */
export function reportedTokens(run: Run, attempts: Pick<Attempt, "state" | "usage">[]) {
  if (!run.tokenSum && !attempts.some((item) => item.usage)) return undefined;
  return (
    run.tokenSum +
    attempts.reduce(
      (sum, item) => sum + (item.state === "running" ? (item.usage?.total ?? 0) : 0),
      0,
    )
  );
}

/** A stored run with its live state resolved. */
export type RunView = Run & { cancelRequested?: boolean; cancelVersion?: number; locked?: boolean };

/** A follow-up extends the newest turn, once nothing about that turn is unsettled. */
export const continuable = (head: RunView | undefined, turn: string) =>
  head?.id === turn && head.status !== "running" && !head.locked;
