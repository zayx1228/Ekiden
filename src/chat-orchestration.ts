import type { CruiseLive } from "./cruise-live.js";

/** This is the user-visible record of a turn. Provider instructions, tool
 * arguments, private attachments and wire responses do not belong here. */
export interface ChatPlan {
  kind: "quick" | "plan";
  summary: string;
  steps?: string[];
  files?: string[];
  /** Descriptions for the executor. These are never a source of shell input. */
  checks?: string[];
  replanIf?: string[];
}

export interface ChatHandoff {
  reason: "steer" | "blocked" | "mismatch" | "verification" | "checkpoint";
  progress: string;
  /** Only a message received from the user's live channel can set this. */
  steer?: string;
}

export interface ChatOrchestration {
  stage: "planning" | "executing" | "reviewing" | "stopping" | "done";
  planner?: string;
  executor?: string;
  plan?: ChatPlan;
  /** Unfinished work, carried only on a continuation of the same request.
   * This records evidence to collect, never approval to run a command. */
  pending?: {
    checks: string[];
    writing: boolean;
    shell: boolean;
    complex: boolean;
    /** A no-delegation request remains attached to the chosen provider. */
    onlyProvider?: string;
    awaitingInput?: true;
    progress?: string;
  };
  /** A question may interrupt a pending decision. Its answer grants no
   * permission to resume, and neither the plan nor failed checks disappear. */
  deferred?: {
    pending: NonNullable<ChatOrchestration["pending"]>;
    plan?: ChatPlan | undefined;
    failed: boolean;
  };
  history: ChatHandoff[];
}

type UserTurn = { request: string; orchestration?: Pick<ChatOrchestration, "history"> | undefined };

/** Keep user corrections in order and separate from observations, so
 * search, copying and handoff all see the same messages. */
export function chatMessages(turn: UserTurn) {
  const messages = [turn.request];
  for (const item of turn.orchestration?.history ?? [])
    if (item?.reason === "steer" && typeof item.steer === "string" && item.steer)
      messages.push(item.steer);
  return messages;
}

export function chatRequest(turn: UserTurn) {
  return chatMessages(turn).join("\n");
}

/** Never follow a replacement. Only the sole live receiver of this stage
 * may accept the next message, even if another attempt is still visible. */
export function chatAddress(runId: string, state: ChatOrchestration, live?: CruiseLive) {
  if (live?.members.length !== 1) return;
  const member = live.members[0]!;
  if (!member.canSteer || member.pending || member.approval) return;
  if (
    state.stage === "executing"
      ? member.role !== "implement"
      : (state.stage !== "planning" && state.stage !== "reviewing") || member.role !== "inspect"
  )
    return;
  return { runId, attemptId: member.attemptId };
}
