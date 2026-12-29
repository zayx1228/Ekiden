import type { ReviewItem } from "../cruise-review.js";
import type { NoTaskReason } from "../cruise-task.js";
import type { CruiseAnswer } from "../cruise-decision.js";
import type { Delivery } from "../cruise-receipt.js";
import type { Diagnostics } from "../diagnostics.js";
import type { RuleCheck, Protection, RuleChange } from "../protections.js";
import type { ProgressIssue, WriterMessages } from "../run.js";
import type { buildProfiles, Feedback } from "./profiles.js";
import type { toolSuggestion, toolHistory } from "./tool-service.js";
import type { ToolEdit, PersonalTool, ToolRef } from "../personal-tools.js";
import type { undoChoices, UndoInput, UndoPreview } from "./undo.js";
import type { scenarios, Scenario, ScenarioRequest, DemoStep } from "../scenarios.js";
import type { DataRequest, DataView } from "../data-references.js";
import type { LightTask, LightSetup, LightFile, LightRequest } from "../light-task.js";
import type { TeamRef } from "../teams.js";
import type { Suggestion } from "../next-steps.js";
import type { CruiseLive, CruiseIntervention, TaskGuidance } from "../cruise-live.js";
import type { FeatureMap, FeatureProgress } from "../cruise-feature-map.js";
import type { CruiseInbox, NoteChange, CruiseNote } from "../cruise-inbox.js";
import type { RelayPreview, Handoff, MountOption, MountSelection } from "../relay.js";
import type { ExplorerEdit } from "./explorer-files.js";
import type { ExplorerCommand, ExplorerMenuInput } from "./explorer-menu.js";
import type { AgentProbes } from "../adapters/status.js";
import type {
  AgentId,
  CommandApproval,
  ModelSource,
  PrimaryChoice,
  Role,
  SelectableModel,
} from "../adapters/types.js";
import type {
  Attempt,
  ChatChange,
  ChatHead,
  CruiseListing,
  CruiseRoundListing,
  NewChatDraft,
  Run,
  Status,
} from "../store.js";
import type { AppConfig, ModelSettings } from "../config.js";
import type { AccountAction, AccountPreferences } from "../accounts.js";
import type { Preferences, ProjectChange, SavedProject } from "../preferences.js";
import type { SkillRequest, SkillTarget, SkillCatalog } from "../skills.js";
import type { RunActivityEntry } from "../run-logs.js";
import type { MessageMatch } from "../message-search.js";
import type { WorkspaceLocation } from "../workspace.js";

export type { CruiseLive, CruiseIntervention };
export type { RunActivityEntry } from "../run-logs.js";

/** The renderer only needs the agent identity, quota title and model controls. */
export interface DesktopAgent {
  id: AgentId;
  label: string;
  readOnlyPlanning?: true;
  /** Local SVG symbol for a recognized tool. Custom agents use a monogram. */
  mark?: string;
  /** Quota panel title; a pool shared with another agent is named in it. */
  quotaTitle: string;
  models: ModelSource;
}

export interface DesktopRun {
  intent?: "discuss" | "deliver";
  accountLabels?: Record<string, string>;
  id: string;
  conversationId: string;
  conversationTitle: string;
  request: string;
  status: Run["status"];
  phase: Run["phase"];
  mode: Run["options"]["mode"];
}

export interface ConversationTurn extends DesktopRun {
  orchestration?: Run["orchestration"];
  /** Executor report only. Null means it finished without reporting checks. */
  reportedChecks?: string | null;
  sampleOnly?: true;
  checksByRule?: RuleCheck[];
  primary: AgentId;
  /** The agent this turn actually routed to, when it is still registered. */
  actualPrimary?: AgentId | undefined;
  routing: Run["routing"];
  transfer: Run["transfer"];
  tokens: number | undefined;
  cachedInput: number;
  model?: string | undefined;
  workers: RunDetail["attempts"];
  implementation?: string | undefined;
  answer?: string | undefined;
  review?: string | undefined;
  message?: string | undefined;
  /** Activity of this turn, so older tool calls stay with their message. */
  activity?: RunActivityEntry[];
}

/** Latest cleaned output tail and monotonic sequence of output events for a live run. */
export interface RunOutputSnapshot {
  text: string;
  seq: number;
}

export interface RunEvent {
  runId: string;
  event: string;
  message: string;
  /** Sequence of a live output delta, matching the controller's snapshot sequence. */
  seq?: number | undefined;
}

export interface ProjectEntry {
  name: string;
  path: string;
  kind: "directory" | "file" | "link";
}

export interface TextPreview {
  kind: "text";
  text: string;
  truncated: boolean;
  revision?: string;
  /** Exact bytes read from the source file when this preview came from disk. */
  bytesRead?: number;
}

export interface OfficePreview {
  kind: "office";
  format: "pptx" | "xlsx" | "docx";
  parts: Record<string, string>;
  revision: string;
  bytesRead: number;
}

export type FilePreview =
  | OfficePreview
  | { kind: "pdf"; data: Uint8Array; revision: string; bytesRead: number }
  | TextPreview
  | { kind: "image"; src: string; revision?: string; bytes?: number; bytesRead?: number }
  | { kind: "unavailable"; reason: string; bytesRead?: number };

export interface GitCommit {
  parents: string[];
  id: string;
  short: string;
  refs: string[];
  author: string;
  date: string;
  subject: string;
}

export interface GitBranch {
  ref: string;
  name: string;
  tip: string;
  remote: boolean;
  upstream: string;
  occupied: string;
}

export interface GitRange {
  to: string;
  from?: string;
}
export interface GitFileStat {
  path: string;
  status: string;
  added: number | null;
  deleted: number | null;
}
export type GitPatch = { path: string } & (
  { kind: "staged" | "unstaged" | "untracked" } | ({ kind: "history" } & GitRange)
);
export interface BranchAction {
  root: string;
  branch: string;
  head: string;
  name: string;
  create: boolean;
  tip?: string;
}

export interface GitChange {
  path: string;
  status: string;
}

export function isUnmerged(status: string) {
  return ["DD", "AU", "UD", "UA", "DU", "AA", "UU"].includes(status);
}
export function hasStaged(status: string) {
  return status[0] !== " " && status !== "??" && status !== "!!" && !isUnmerged(status);
}

export interface ProjectGit {
  canSwitch?: boolean;
  branch: string | undefined;
  graph: GitCommit[];
  head: string;
  current: string;
  branches: GitBranch[];
  more: boolean;
  ahead: number;
  behind: number;
  upstream: string;
  conflicts: number;
  total: number;

  changes: GitChange[];
  changesTruncated: boolean;
  stagedCount: number;
  stagedRevision: string;
  detached: boolean;
  limit: number;
}

export interface SessionFile {
  path: string;
  status: string;
  pending: boolean;
  conflict: boolean;
}

export interface ChangeReview {
  id: string;
  source: string;
  target: string;
  revision: string;
  files: SessionFile[];
  state: "local" | "empty" | "pending" | "ready" | "merged" | "removed";
  blocker: string;
  commit?: string;
}

export interface ConflictSide {
  exists: boolean;
  text?: string;
}

export interface SessionPatch {
  diff: string;
  integratedDiff?: string;
  conflict?: {
    ours: ConflictSide;
    theirs: ConflictSide;
    result?: string;
  };
}

export type Resolution =
  { path: string; use: "ours" | "theirs" } | { path: string; use: "manual"; text: string };

export type IntegrationAction = { id: string; revision: string } & (
  | { action: "commit"; message: string }
  | { action: "merge"; choices: Resolution[] }
  | { action: "cleanup" }
);

export type TerminalEvent =
  { id: string; type: "data"; data: string } | { id: string; type: "exit"; code: number };

export interface ProjectChats {
  root: string;
  cwd: string;
  current: boolean;
  runs: ChatHead[];
  /** Unsent drafts for chats that have no run yet. */
  drafts: NewChatDraft[];
}

/** One configured candidate in a cruise role queue. Only display data crosses
 * IPC: no raw config, command, path or credential. */
export interface CruiseRoleCandidate {
  label: string;
  /** A second account of the selected provider follows this role's overrides. */
  inheritsSelection?: true;
  /** Configured model for the agent, inherited from its account parent when applicable. */
  model?: string | undefined;
  /** Model choice when none is configured. `local` means the agent decides itself. */
  modelDefault?: "default" | "auto" | "local" | undefined;
  /** Effective reasoning effort after applying the agent's model rules. */
  effort?: string | undefined;
  /** Effort choice when none applies. `local` means Ekiden has no setting for this agent. */
  effortDefault?: "default" | "local" | undefined;
}

/** Indexes are scoped to the inspected checkout. No adapter IDs or commands
 * from the renderer are ever used to start a process. */
export interface CruiseChoices {
  primary: Record<Role, number>;
  /** Provider indices only. Native accounts stay within each provider. */
  fallbacks?: Record<Role, number[]>;
  agents: {
    label: string;
    source: ModelSource;
    queues: Record<Role, CruiseRoleCandidate[]>;
  }[];
}
export type CruiseAssignments = Partial<
  Record<
    Role,
    {
      agent: number;
      fallbacks?: number[];
      /** Omitted inherits project settings, empty uses the agent's own defaults. */
      model?: string;
      effort?: string;
    }
  >
>;

export interface TeamSelection extends TeamRef {
  name: string;
  planners?: string[];
}
export interface TeamSummary extends TeamSelection {
  invalidMounts?: boolean;
  members: Record<Role, string>;
  skills: string[];
  acceptance: string;
  madRun: boolean;
}
export interface TeamPreset extends TeamSummary {
  assignments: CruiseAssignments;
  mounts?: MountSelection;
  unavailable?: boolean;
}
export interface TeamCatalog {
  /** Never reapply numeric selections to a different provider ordering. */
  orderKey: string;
  presets: TeamPreset[];
  skills: MountOption[];
  recent?: Omit<TeamPreset, keyof TeamSummary> & Pick<TeamSummary, "acceptance" | "madRun">;
}
export type TeamChange =
  | {
      action: "save";
      token: string;
      name: string;
      ref?: TeamRef;
      assignments?: CruiseAssignments;
      acceptance: string;
      madRun: boolean;
      mounts?: MountSelection;
    }
  | { action: "rename"; ref: TeamRef; name: string }
  | { action: "remove"; ref: TeamRef };
export interface CruisePreview {
  dirty?: true;
  head?: string;
  suite?: { digest: string; commands: string; required: boolean };
  /** Only returned when importing. null rejects the file without echoing it. */
  featureMap?: { id: string; items: FeatureMap } | null;
  recoveryCommands?: { setup?: string; evidence?: string };
  choices: CruiseChoices;
  token: string;
  cwd: string;
  branch: string;
  scope?: string;
}

export type FeatureCounts = Pick<FeatureProgress, "verified" | "total" | "blocked" | "complete">;

/** The latest round, with only the additional fields used by the desktop. */
export interface DesktopCruise extends CruiseListing {
  /** Full details are restricted to this project's active history. */
  features?: FeatureProgress;
  canCancel?: boolean;
  /** Present only when the open project can request a checkpoint resume. */
  resumeVersion?: number;
  decision?: { index: number; question: string; phase: "plan" | "review" };
  live?: CruiseLive;
  locked?: true;
  inbox?: CruiseInbox & { accepting: boolean };
  /** A small projection of the latest checkpoint, never the entire run or probe. */
  stage?: {
    features?: FeatureCounts;
    phase: Run["phase"];
    roundExpiresAt?: number;
    branch?: string;
    objective?: string;
    task?: string;
    madRun?: boolean;
    needsInput?: true;
    projectName?: string;
    lineup?: { phase: Role; agent: string; active?: true; responded?: true }[];
    /** Display only. Live interaction stays in the owning project's history. */
    teamActivity?: { readOnly: string } | "offline";
    waiting?: boolean;
    /** Safe retry summary from the current checkpoint; never raw errors or IDs. */
    retry?: {
      reason?: "transport" | "session_missing" | "setup";
      /** Epoch milliseconds for the next attempt, when the checkpoint has one. */
      readyAt?: number;
      /** Earliest cutoff for a setup or first-plan retry, in epoch milliseconds. */
      deadline?: number;
      /** Human label of the next agent, only when the checkpoint fixes it. */
      agent?: string;
    };
    preparing?: boolean;
    noWork?: boolean;
    noTaskReason?: NoTaskReason;
    /** Persisted skipped tasks carried by the latest round. Count only;
     * this does not claim whether their worktrees were isolated. */
    skipped?: number;
    failure?: Run["failureKind"];
    agent?: {
      label: string;
      mark?: string;
      /** Only identities shared with the subscription panel can use its readings. */
      quotaId?: AgentId;
      startedAt?: number;
      quota?: { usedPercent: number; resetsAt?: string | undefined }[];
    };
    previous?: string;
    /** Trustworthy progress from this round's persisted attempts; absent when
     * older records lack enough evidence to tell the stage apart. */
    progress?: {
      /** Repair stages started this round; 0 means the first development. */
      repairs: number;
    };
  };
}

export interface CruiseMilestone {
  kind:
    | "start"
    | "commit"
    | "concern"
    | "preserved"
    | "quota"
    | "quota_pending"
    | "rate_limit"
    | "transport"
    | "session_missing"
    | "relay"
    | "recovered"
    | "return"
    | "resume"
    | "escalate"
    | "stop";
  round: number;
  /** A recorded stop links to its result without copying its review or objective. */
  runId?: string;
  at?: number | undefined;
  phase?: Run["phase"] | undefined;
  agent?: string | undefined;
  from?: string | undefined;
  reason?: "quota" | "repair";
  objective?: string | undefined;
}

export interface CruiseResult extends DesktopCruiseRound {
  /** The final blocked review requested evidence. A past repair is not a current blocker. */
  needsVerification?: true;
  /** A historical commit without a matching delivery receipt can still have review notes. */
  unverifiedCommit?: true;
  /** This round's own itemized review counts, kept with its expandable evidence. */
  reviewItems?: { total: number; observed: number };
  /** A subsequent certified commit covers this same acceptance list. */
  reviewContinued?: true;
  /** Latest reliably linked re-review counts for the cruise summary only. */
  latestReviewItems?: { total: number; observed: number };
  relay?: Pick<CruiseEvidence, "stages" | "earlierStages"> & {
    handoff?: CruiseMilestone;
    correction?: "verify" | "edit";
  };
  verification: Run["verification"];
  verdict?: "PASS" | "BLOCK";
  stalled?: true;
  isolated?: true;
  repeats?: number;
  earlier?: Omit<CruiseResult, "earlier" | "repeats">[];
  editable: boolean;
}

export type { Delivery };

export interface DeliveryWindow {
  otherProject?: true;
  onTime?: Delivery;
  after?: Delivery;
}

/** Tool-reported tokens for one stopped cruise after verifying its call records.
 * Cached reads are already part of the reported total, never added again. */
export interface CruiseUsage {
  /** Confirmed total tokens reported by tools; omitted when no call confirmed a total. */
  reported?: number;
  /** Confirmed cached reads within the reported tokens; omitted when none are confirmed. */
  cachedInput?: number;
  /** Every actual call and round in the project reported total tokens. */
  totalComplete: boolean;
  /** Every actual call and round in the project reported its cached-read part. */
  cacheComplete: boolean;
}

export interface CruiseBrief {
  features?: FeatureCounts;
  pendingTasks?: number;
  decisions?: string[];
  needsInput?: string;
  cruiseId: string;
  runId: string;
  task?: string;
  rounds: number;
  commits: number;
  incidents: number;
  relays: number;
  recoveries: number;
  resumes: number;
  ending: "active" | "unfinished" | "cancelled" | "no-work" | "deadline" | "max-rounds" | "ended";
  startedAt?: number;
  stoppedAt?: number;
  partial: boolean;
  /** Settled usage for the owning project only, omitted while active or for other projects. */
  usage?: CruiseUsage;
  /** The saved rounds have a gap, independently of missing event timestamps. */
  missingHistory?: true;
  /** A standalone review or conflicting handoff has no safe commit to update. */
  unlinkedAcceptance?: "pending" | "unknown";
  noTaskReason?: NoTaskReason;
  events: CruiseMilestone[];
  results: CruiseResult[];
  concerns: CruiseResult[];
  active: boolean;
  currentProject: boolean;
  deadline?: number;
}

export interface CruiseEvidence {
  /** Sanitized task text, requested only when the owning project opens a round. */
  objective?: string;
  messages?: WriterMessages;
  checklist?: ReviewItem[];
  decisions?: string[];
  acceptance?: string;
  correction?: string;
  priorDelivery?: NonNullable<Run["autopilot"]>["priorDelivery"];
  receipt?: AcceptanceReceipt;
  observation?: Pick<Suggestion, "evidence" | "files" | "commit">;
  checksByRule?: RuleCheck[];
  progress?: { agent: string; issue: ProgressIssue; method?: string }[];
  criteria: string[];
  summary?: string;
  checks?: string;
  review?: string;
  note?: string;
  /** Latest stop facts only when the persisted checkpoint identifies them. */
  stop?: CruiseStop;
  stages: { phase: Role | "repair"; agent: string; replies: number }[];
  earlierStages?: true;
  instructions?: CruiseNote[];
}

export interface CruisePage {
  /** Zero-based page index the rows belong to. */
  page: number;
  /** Fixed page size; the renderer never chooses it. */
  size: number;
  cruises: DesktopCruise[];
  hasNext: boolean;
}

/** Persisted, user-facing round endings derived only from checkpoint facts. */
export type CruiseRoundOutcome =
  | "committed"
  | "no-task"
  | "no-change"
  | "needs-input"
  | "review-blocked"
  | "verification-failed"
  | "stop-unconfirmed"
  | "running"
  | "cancelled"
  | "ended";

/** Final stop facts derived only from persisted checkpoint fields. A timeout
 * wins over leftover review, verification or correction records; a locked stop
 * stays unconfirmed instead of claiming any cause. */
export type CruiseStopReason =
  | "timeout"
  | "checks-failed"
  | "repair-failed"
  | "review-blocked"
  | "review-unavailable"
  | "review-missing-verdict"
  | "stop-unconfirmed";

export type CruiseStopPhase = Run["phase"] | "setup";

export interface CruiseStop {
  reason: CruiseStopReason;
  /** Concrete stage when the checkpoint identifies one; never "done" as a stage. */
  phase?: CruiseStopPhase;
}

export interface DesktopCruiseRound extends CruiseRoundListing {
  origin?: Pick<Suggestion, "agent" | "role" | "round">;
  objective?: string;
  /** Omitted only when the record cannot support even a conservative outcome. */
  outcome?: CruiseRoundOutcome;
  /** Omitted when the saved facts do not identify a final stop reason. */
  stop?: CruiseStop;
  /** The round checkpoint differed from its starting workspace and has no commit. */
  uncommitted?: true;
}

/** One fixed-size page of one cruise's persisted rounds, newest first. */
export interface CruiseHistoryPage {
  cruiseId: string;
  /** The open project's controls follow the latest round independently of filters. */
  current?: DesktopCruise;
  /** Zero-based page index the rows belong to. */
  page: number;
  /** Fixed page size; the renderer never chooses it. */
  size: number;
  rounds: DesktopCruiseRound[];
  hasNext: boolean;
}

export interface DesktopBuild {
  version: string;
  /** Older installations may have a separate build number sequence. */
  edition?: "private" | "public";
  number?: number;
  revision?: string;
  notes: { en: string[]; "zh-CN": string[] };
  platform: string;
}
export interface DataOverview {
  directory: string;
  databaseBytes: number | null;
  accounts: { provider: string; count: number; automatic: boolean }[];
}
export type UpdateResult =
  | {
      status: "unavailable" | "invalid" | "unpublished" | "rate-limited" | "timeout";
    }
  | {
      status: "available" | "current" | "local" | "ahead" | "other-edition";
      number: number;
      version: string;
    };

export interface DesktopSnapshot {
  cruiseApproval?: string;
  workspace: WorkspaceLocation | null;
  coordinator: AgentId | null;
  /** Registered agents, whatever registry they came from. */
  agents: DesktopAgent[];
  /** At least one configured backup can isolate the planning tools. */
  planningFallback?: true;
  projectRoles?: AppConfig["roles"];
  runs: ChatHead[];
  modelSettings?: ModelSettings;
  issue?: string;
  projects: ProjectChats[];
  archivedProjects?: SavedProject[];
}

export interface ConversationPage {
  conversation: ConversationTurn[];
  hasEarlier?: boolean;
}

/** A completed workflow checkpoint or a certified local cruise commit. */
export interface AcceptanceReceipt {
  checkpoint: string;
  feedback?: Feedback | undefined;
}

export interface RunDetail extends DesktopRun, ConversationPage {
  outcome?: {
    changed: boolean;
    hadChanges: boolean;
    headMoved: boolean;
    changes: number;
    previews: string[];
    worktree?: string;
    verdict?: "PASS" | "BLOCK" | undefined;
    receipt?: AcceptanceReceipt;
  };
  prediction?: string;
  fork?: { from: string; source: string; pending: boolean };
  light?: LightTask;
  team?: TeamSelection;
  trialReadOnly?: boolean;
  live?: CruiseLive | undefined;
  approval?: (CommandApproval & { id: string; agent: string; expiresAt: number }) | undefined;
  cwd: string;
  primary: AgentId;
  /** The agent this run actually routed to, never a preference or coordinator fallback. */
  actualPrimary?: AgentId | undefined;
  selection: PrimaryChoice;
  collaboration: "auto" | "solo";
  modelSettings: ModelSettings;
  verification: Run["verification"];
  tokenSum: number | undefined;
  message?: string | undefined;
  cancelRequested: boolean;
  /** A stop was never confirmed. Wait for the acknowledgement instead of sending. */
  locked: boolean;
  attempts: Pick<
    Attempt,
    "phase" | "agent" | "model" | "state" | "reason" | "usage" | "observation"
  >[];
  activity: RunActivityEntry[];
  /** Present only for a running task owned by this window's controller. */
  output?: RunOutputSnapshot | undefined;
  verificationOutput?: string | undefined;
  review?: string | undefined;
}

/** Navigation intent captured in the requesting window before the project
 * opens, so a snapshot that arrives first cannot change its meaning. */
export interface DesktopNavigation {
  chat: string | null;
  wasWelcome: boolean;
  task?: boolean;
}

export type LoginResult = "completed" | "cancelled" | "timeout" | "failed" | "busy" | "unavailable";

export interface ClipBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface PreviewClip {
  root: string;
  path: string;
  revision: string;
  bounds: ClipBounds;
  region: ClipBounds;
  page: string;
}
export interface DraftClip {
  /** Exact text inserted on attach. Never passed through IPC as attachment metadata. */
  insertion?: string;
  id: string;
  src: string;
  label: string;
  share: boolean;
}

export interface DesktopApi {
  onCloseRequest(listener: () => Promise<boolean>): void;
  readonly inScenario?: boolean;
  cruiseArtifact(input: {
    id: string;
    path: string;
  }): Promise<{ before?: FilePreview; after?: FilePreview }>;
  captureClip(input: PreviewClip): Promise<{ id: string; src: string }>;
  lightSetup(refresh?: boolean): Promise<LightSetup>;
  pickLightFiles(): Promise<LightFile[]>;
  chooseLightDestination(): Promise<string>;
  onLightDrop(
    listener: (value: { pending?: boolean; files?: LightFile[]; error?: string }) => void,
  ): void;
  removeLightFile(id: string): Promise<LightFile[]>;
  clearLightFiles(): Promise<void>;
  startLight(input: LightRequest): Promise<void>;
  approveTrial(input: {
    id: string;
    primary: PrimaryChoice;
    team?: TeamRef;
    collaboration: "auto" | "solo";
    modelSettings: ModelSettings;
  }): Promise<string>;
  prepareTeam(): Promise<CruisePreview>;
  listTeams(): Promise<TeamSummary[]>;
  editTeam(input: TeamChange): Promise<TeamRef | undefined>;
  teamCatalog(input: { token: string; from?: string }): Promise<TeamCatalog>;
  steerTask(input: TaskGuidance): Promise<void>;
  interveneCruise(input: CruiseIntervention): Promise<void>;
  changeCruiseNote(input: NoteChange): Promise<CruiseInbox>;
  relayPreview(input: { from: string; recipient?: string }): Promise<RelayPreview>;
  cruiseEvidence(runId: string): Promise<CruiseEvidence>;
  deliveryWindow(cruiseId: string): Promise<DeliveryWindow>;
  exportDelivery(runId: string): Promise<string | undefined>;
  protectionSettings(followUp?: string): Promise<{
    root: string;
    rules: Protection[];
    suite?: { digest: string; commands: string };
  }>;
  updateProtection(input: {
    root: string;
    change: RuleChange;
    digest?: string;
  }): Promise<Protection[]>;
  agentProfiles(input: { task: string; token?: string }): Promise<ReturnType<typeof buildProfiles>>;
  resultFeedback(input: {
    id: string;
    vote?: Feedback | null;
    checkpoint?: string;
  }): Promise<Feedback | undefined>;
  toolSuggestion(input: string): Promise<Awaited<ReturnType<typeof toolSuggestion>>>;
  editPersonalTool(input: ToolEdit): Promise<PersonalTool | undefined>;
  personalTools(input: string | undefined): Promise<ReturnType<typeof toolHistory>>;
  toolLocation(input: ToolRef): Promise<{ root: string; chat: string }>;
  undoChoices(input: string): Promise<ReturnType<typeof undoChoices>>;
  previewUndo(input: UndoInput): Promise<UndoPreview>;
  acceptUndo(input: string): Promise<string>;
  scenarios(): Promise<ReturnType<typeof scenarios>>;
  onScenariosChanged(listener: (automatic: boolean) => void): () => void;
  scenario(input: string): Promise<Scenario>;
  changeScenario(input: ScenarioRequest): Promise<void>;
  scenarioSession(): Promise<{ name: string; steps?: DemoStep[] }>;
  scenarioCapture(input: DemoStep): Promise<void>;
  scenarioDone(): Promise<void>;
  dataStamp(input: string): Promise<string>;
  linkedData(input: DataRequest): Promise<DataView>;
  resultFiles(input: string): Promise<{ names: string[]; complete: boolean }>;
  cruiseBrief(cruiseId: string): Promise<CruiseBrief | undefined>;
  readonly isMac: boolean;
  snapshot(): Promise<DesktopSnapshot>;
  buildInfo(): Promise<DesktopBuild>;
  checkUpdate(): Promise<UpdateResult>;
  dataOverview(): Promise<DataOverview>;
  diagnostics(): Promise<Diagnostics>;
  openResource(
    name:
      "releases" | "manual" | "setup" | "privacy" | "security" | "storage" | "changes" | "licenses",
  ): Promise<void>;
  preferences(): Promise<Preferences & { systemLocale: string }>;
  updatePreferences(patch: Partial<Preferences>): Promise<Preferences>;
  onPreferences(listener: (value: Preferences) => void): () => void;
  changeProject(change: ProjectChange): Promise<DesktopSnapshot>;
  skills(input: SkillRequest): Promise<SkillCatalog>;
  skillSummary(input: {
    target: SkillTarget;
    agent: string;
    handoff?: MountSelection;
    team?: TeamRef;
  }): Promise<string[]>;
  previewSkill(input: { id: string; version: string }): Promise<string>;
  importSkill(): Promise<boolean>;
  onSkillsChanged(listener: () => void): () => void;
  chooseWorkspace(): Promise<DesktopSnapshot>;
  createProject(name: string): Promise<DesktopSnapshot>;
  navigate(input: { root: string; chat?: string; task?: boolean }): Promise<void>;
  forkChat(input: {
    root: string;
    chat: string;
    from: string;
  }): Promise<{ id: string; snapshot: DesktopSnapshot }>;
  changeChat(input: { root: string; chat: string; change: ChatChange }): Promise<DesktopSnapshot>;
  reviewChanges(id: string): Promise<ChangeReview>;
  sessionPatch(input: { id: string; revision: string; path: string }): Promise<SessionPatch>;
  integrate(input: IntegrationAction): Promise<ChangeReview>;
  onNavigate(listener: (navigation: DesktopNavigation) => void): () => void;
  quotas(
    root: string | null,
  ): Promise<{ checkedAt: number; probes: AgentProbes; accounts?: AccountPreferences }>;
  changeAccount(
    action: AccountAction,
    root: string | null,
  ): Promise<LoginResult | AccountPreferences>;
  loginAgent(agent: string, root: string | null): Promise<LoginResult>;
  cancelAgentLogin(agent: string): Promise<void>;
  onLoginCode(listener: (value: { agent: string; code: string }) => void): () => void;
  prepareCruise(selection?: { token: string; file: Uint8Array | null }): Promise<CruisePreview>;
  resumeCruise(input: {
    runId: string;
    cancelVersion: number;
    answer?: CruiseAnswer;
  }): Promise<string>;
  cruiseCatalog(input: { token: string; agent: number }): Promise<SelectableModel[]>;
  startCruise(
    input: {
      token: string;
      task: string;
      acceptance?: string;
      madRun: boolean;
      collaboration?: boolean;
      unattended?: boolean;
      suiteDigest?: string;
      featureMapId?: string;
      requireChecks?: boolean;
      worktree?: boolean;
      maxRounds?: number;
      assignments?: CruiseAssignments;
      mounts?: MountSelection;
    } & ({ duration: string } | { until: number }),
  ): Promise<string>;
  /** Read-only newest-round summaries of every cruise, one page at a time.
   * An optional status or non-empty status list filters by each cruise's
   * newest round before paging, matching the listed statuses as a union. An
   * optional non-blank workspace path keeps only cruises whose newest round
   * persisted exactly that path, intersected with any status filter. */
  cruises(input: {
    page: number;
    status?: Status | readonly Status[] | undefined;
    cwd?: string | undefined;
  }): Promise<CruisePage>;
  /** Read-only persisted rounds of one cruise, newest first, one fixed-size
   * page at a time. An optional status or non-empty status list filters by
   * each round's realtime status before paging, matching as a union. An
   * optional boolean keeps only rounds with a persisted non-blank commit. */
  cruiseHistory(input: {
    cruiseId: string;
    page: number;
    status?: Status | readonly Status[] | undefined;
    onlyWithCommit?: boolean | undefined;
  }): Promise<CruiseHistoryPage>;
  saveModelDefaults(input: { root: string; settings: ModelSettings }): Promise<DesktopSnapshot>;
  task(id: string): Promise<RunDetail>;
  findMessages(input: { root: string; query: string }): Promise<MessageMatch[]>;
  earlierTurns(input: { root: string; chat: string; before: string }): Promise<ConversationPage>;
  start(input: {
    task: string;
    intent?: "discuss" | "deliver";
    /** Project verification commands and relative directory explicitly confirmed for this task. */
    suiteDigest?: string;
    clips?: { id: string; share: boolean }[];
    primary: PrimaryChoice;
    followUp?: string;
    /** Local id of a new chat's unsent draft, cleared once the run exists. */
    newDraft?: string;
    /** Exact composer text submitted, so only that draft is cleared on success. */
    draft?: string;
    placement?: "local" | "worktree" | "auto";
    collaboration: "auto" | "solo";
    handoff?: Handoff;
    team?: TeamRef;
    modelSettings?: ModelSettings;
  }): Promise<string>;
  cancel(id: string): Promise<void>;
  decideCommand(input: { run: string; id: string; accept: boolean }): Promise<void>;
  resume(id: string): Promise<string>;
  acknowledge(id: string): Promise<void>;
  onRunEvent(listener: (event: RunEvent) => void): () => void;
  files(path: string, root?: string): Promise<{ entries: ProjectEntry[]; truncated: boolean }>;
  fileIndex(root?: string): Promise<string[]>;
  explorerMenu(input: ExplorerMenuInput): Promise<ExplorerCommand | null>;
  compareExplorer(input: { root: string; path: string; other: string }): Promise<string>;
  editExplorer(input: ExplorerEdit): Promise<string | null>;
  revealEntry(input: { root: string; path: string }): Promise<void>;
  absolutePath(input: { root: string; path: string }): Promise<string>;
  preview(path: string, root?: string, maxBytes?: number): Promise<FilePreview>;
  saveFile(input: {
    root: string;
    path: string;
    revision: string;
    text: string;
  }): Promise<TextPreview>;
  git(root?: string, options?: { ref: string; limit: number }): Promise<ProjectGit>;
  gitFiles(root: string, range: GitRange): Promise<GitFileStat[]>;
  gitPatch(root: string, query: GitPatch): Promise<string>;
  switchBranch(input: BranchAction): Promise<void>;
  commit(id: string, root?: string): Promise<string>;
  diff(path: string, root?: string): Promise<string>;
  setStaged(input: { root: string; path: string; staged: boolean }): Promise<void>;
  createCommit(input: { root: string; message: string; revision: string }): Promise<string>;
  startTerminal(
    size: {
      cols: number;
      rows: number;
    },
    root: string,
    directory?: string,
  ): Promise<{ id: string; cwd: string; shell: string }>;
  terminalInput(id: string, data: string): void;
  resizeTerminal(id: string, cols: number, rows: number): void;
  acknowledgeTerminal(id: string, size: number): void;
  stopTerminal(id: string): Promise<void>;
  onTerminal(listener: (event: TerminalEvent) => void): () => void;
  copy(text: string): Promise<void>;
}
