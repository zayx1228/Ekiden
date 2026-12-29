import { forkTitle, visibleTurns } from "./chat-branches.js";
import { findMessages } from "./message-search.js";
import type { Reference } from "./data-references.js";
import { isWorkflowPhase } from "./agents/roles.js";
import { scenarios, readScenario, storeScenario } from "./scenarios.js";
import { toolRecords, requireTool, writeTool, type ToolRef } from "./personal-tools.js";
import { readProtections, saveProtection, checkSuiteApproval } from "./protections.js";
import { applyDecision, inheritDecisions, type CruiseAnswer } from "./cruise-decision.js";
import { snapshotPriorDelivery } from "./cruise-review.js";
import { snapshotFeatureMap } from "./cruise-feature-map.js";
import { migrateStore } from "./store-schema.js";
import { t } from "./i18n.js";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { accountPreferences, changeAccounts, type AccountAction } from "./accounts.js";

import { agentId, type AgentId, type AgentStatus } from "./adapters/types.js";
import { modelSettingsSchema, type ModelSettings, type RunOptions } from "./config.js";
import { invalidateVerification } from "./plan.js";
import {
  acceptingNotes,
  editInbox,
  noteChange,
  queuedTask,
  readInbox,
  snapshotInbox,
  updateSuggestions,
} from "./cruise-inbox.js";
import {
  guidance,
  intervene,
  intervention,
  liveLeases,
  openLive,
  pendingCruiseApproval,
  pendingCruiseApprovals,
  readLive,
  type LiveLease,
  type LiveRole,
} from "./cruise-live.js";
import { eligibleRound } from "./next-steps.js";
import { cruiseEvent } from "./cruise-events.js";
import { readTeams, changeTeam, type TeamProfile, type TeamRef } from "./teams.js";
import { SkillLibrary } from "./skill-library.js";
import {
  defaultPreferences,
  preferenceFields,
  type ProjectChange,
  type SavedProject,
} from "./preferences.js";
import {
  appendLog,
  countLogs,
  logQuery,
  readActivity,
  readLogs,
  summarizeLogEvents,
} from "./run-logs.js";
import {
  alive,
  draftsFor,
  headsFor,
  cruiseListing,
  cruisePage,
  cruiseRoundListing,
  lastPrimary,
  latestDelivery,
  readRuns,
  readStoredRun,
  transferHistory,
  type RunListing,
  type ChatHead,
  type NewChatDraft,
  type CruiseListing,
  type CruiseRoundListing,
} from "./run-history.js";
import type { Status } from "./run-status.js";
import {
  continuable,
  type Attempt,
  type AutopilotRunSeed,
  type CompletedObjective,
  type Feedback,
  type Run,
  type RunView,
  type Workspace,
} from "./run.js";

export { continuable };

/** Plain ids continue a chat. An explicit fork starts a new one atomically
 * with its first message, used when there is no desktop draft step. */
export type FollowUp = string | { fork: string };
export { runStatuses, type Status } from "./run-status.js";
export type {
  Attempt,
  AutopilotRunSeed,
  ChatWorktree,
  CompletedObjective,
  Phase,
  Run,
  RunView,
  Subtask,
  SubtaskStatus,
  Workspace,
} from "./run.js";
export type {
  RunListing,
  ChatHead,
  NewChatDraft,
  CruiseListing,
  CruiseRoundListing,
} from "./run-history.js";
export { clean, compareLogTimestamps, parseLogTimestamp, type LogTimestamp } from "./run-logs.js";

const gitObject = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const checkoutOrigin = z.object({
  project: z.string().min(1).max(4096),
  root: z.string().min(1).max(4096),
  branch: z.string().min(1).max(4096),
});
const integrationRecord = z.object({
  base: gitObject,
  source: gitObject,
  target: z.string().min(1),
  previous: gitObject.optional(),
  commit: gitObject,
  removed: z.boolean(),
});
export type IntegrationRecord = z.infer<typeof integrationRecord>;

/** Raised when a new cruise round would be inserted after a between-round
 * cancellation won the race. The check and insert share one write transaction,
 * so the cancelled round is never created. */
export class CruiseCancelRequested extends Error {
  constructor() {
    super("Autopilot cruise was cancelled between rounds.");
    this.name = "CruiseCancelRequested";
  }
}

export type ChatChange =
  | { title: string }
  | { pinned: boolean }
  | { archived: boolean }
  | { draft: string; afterSend?: { origin: string; expected: string } | undefined };

/** A local identity for a composer draft whose first message has not been sent
 * yet. Once a run exists the conversation id replaces it. */
export const isNewChatDraftId = (id: string) => /^draft:\S{1,80}$/.test(id);

// Unknown persisted fields can also be evidence of a dispatched turn.
const probeFields = new Set([
  "id",
  "phase",
  "agent",
  "startedAt",
  "state",
  "beforeTurn",
  "subtaskId",
  "reason",
]);

/** A pending record is an undispatched probe only when its explicit marker is
 * present, it belongs to a real workflow agent phase and valid agent, and no
 * field proves or suggests an actual turn ran. Never inspect free-form reason
 * text for this safety boundary. */
function undispatchedProbe(attempt: Attempt): boolean {
  return (
    attempt.beforeTurn === true &&
    isWorkflowPhase(attempt.phase) &&
    agentId.safeParse(attempt.agent).success &&
    Object.keys(attempt).every((key) => probeFields.has(key))
  );
}

/** Owner of the SQLite connection, workspace leases and synchronous write transactions. */
export class Store {
  private readonly db: DatabaseSync;
  readonly skills: SkillLibrary;
  private readonly hasAttempts: boolean = true;

  constructor(
    readonly directory: string,
    readonly cruiseWorkerId?: string,
    options: { readOnly?: boolean } = {},
  ) {
    const file = join(directory, "runs.sqlite");
    const readOnly = options.readOnly ?? false;
    if (!readOnly) mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(file, { readOnly, timeout: 5000 });
    try {
      if (readOnly) {
        // Compatible history queries can inspect a profile without upgrading it.
        this.db.exec("PRAGMA query_only=ON");
        this.hasAttempts = this.tableExists("attempts");
      } else {
        this.db.exec("PRAGMA foreign_keys=ON");
        migrateStore(this.db, (action) => this.transaction(action));
        this.db.exec("PRAGMA journal_mode=WAL");
        mkdirSync(join(directory, "logs"), { recursive: true, mode: 0o700 });
      }
      this.skills = new SkillLibrary(this.db, (action) => this.transaction(action));
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  /** Open an existing state database without creating, migrating or modifying it. */
  static openReadOnly(directory: string): Store | undefined {
    if (!existsSync(join(directory, "runs.sqlite"))) return undefined;
    return new Store(directory, undefined, { readOnly: true });
  }

  close(): void {
    this.db.close();
  }

  private transaction<T>(action: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const value = action();
      this.db.exec("COMMIT");
      return value;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private reserve(
    root: string,
    selected?: string,
    acknowledge = false,
  ): { tokens: number; pending: Attempt[] } {
    this.requireEditIdle(root);
    const holder = this.workspaceOwner(root);
    if (holder) throw new Error("Workspace is already in use by run " + holder.id);
    let reportedTokens = 0;
    const pending: Attempt[] = [];
    for (const row of this.db
      .prepare(
        "SELECT a.run_id, a.data FROM attempts a JOIN runs r ON r.id = a.run_id " +
          "WHERE r.root = ? AND a.state IN ('running', 'uncertain') ORDER BY a.rowid",
      )
      .all(root) as { run_id: string; data: string }[]) {
      if (row.run_id !== selected || !acknowledge)
        throw new Error(
          "Run " +
            row.run_id +
            " may still have side effects. Inspect it before resuming with --acknowledge-unknown.",
        );
      const attempt = JSON.parse(row.data) as Attempt;
      pending.push(attempt);
      if (attempt.state === "running") reportedTokens += attempt.usage?.total ?? 0;
      this.saveAttempt(row.run_id, { ...attempt, state: "interrupted" });
    }
    this.db
      .prepare(
        "UPDATE runs SET owner = NULL, cruise_worker = NULL WHERE root = ? AND owner IS NOT NULL",
      )
      .run(root);
    return { tokens: reportedTokens, pending };
  }

  private requireEditIdle(root: string) {
    const lease = this.db.prepare("SELECT owner FROM workspace_edits WHERE root = ?").get(root);
    if (typeof lease?.owner === "number" && alive(lease.owner)) {
      throw new Error(t("编辑器或 Git 正在写入工作区。"));
    }
    if (lease) this.db.prepare("DELETE FROM workspace_edits WHERE root = ?").run(root);
  }

  async editWorkspace<T>(root: string, action: () => Promise<T>): Promise<T> {
    this.transaction(() => {
      if (this.workspaceBusy(root)) {
        throw new Error(t("此工作区有任务正在运行，请等待它结束。"));
      }
      this.reserve(root);
      this.db
        .prepare("INSERT INTO workspace_edits (root, owner) VALUES (?, ?)")
        .run(root, process.pid);
    });
    try {
      return await action();
    } finally {
      this.db
        .prepare("DELETE FROM workspace_edits WHERE root = ? AND owner = ?")
        .run(root, process.pid);
    }
  }

  create(
    cwd: string,
    workspace: Workspace,
    request: string,
    options: RunOptions,
    conversation?: Run["conversation"],
    followUp?: FollowUp,
    autopilot?: AutopilotRunSeed,
    draftId?: string,
  ): Run {
    const direct =
      options.mode === "direct" ||
      // In a reviewed desktop task a named writer only pins implementation.
      (!!options.agent && options.intent !== "deliver") ||
      (options.mode === "auto" && options.difficulty === "simple");
    const id = randomUUID();
    const run: Run = {
      id,
      cwd,
      root: workspace.root,
      request,
      ...(conversation && { conversation }),
      options,
      initial: workspace,
      checkpoint: workspace,
      phase: options.mode === "agent" ? "agent" : direct ? "implement" : "plan",
      status: "running",
      verification: "pending",
      sessions: {},
      fallbackUsed: false,
      tokenSum: 0,
      ...(autopilot && { autopilot: { ...autopilot, currentRunId: id } }),
    };
    return this.transaction(() => {
      // A cancel from another process may land after the loop's final read.
      // This write transaction serialises with requestCancel, so an existing
      // cruise flag refuses the insert instead of starting another round.
      if (autopilot?.id) {
        const latest = this.latestCruiseRun(autopilot.id);
        if (latest?.cancelRequested) throw new CruiseCancelRequested();
        if (latest?.autopilot && latest.autopilot.round >= autopilot.round)
          throw new Error("Another process already advanced this cruise");
        snapshotPriorDelivery(run, latest);
        inheritDecisions(run, latest);
        snapshotFeatureMap(run, latest);
        snapshotInbox(this.db, run);
      }
      const project = workspace.worktree?.project;
      const rules = this.protections(project ?? run.root).filter((item) => item.enabled);
      if (rules.length) {
        if (options.mode !== "agent")
          checkSuiteApproval(rules, run.root, cwd, options.config.testCommands);
        run.protections = rules;
      }
      if (project && this.integration(run.root)?.removed)
        throw new Error(t("该会话的工作树已清理。"));
      // A worktree can take time to prepare. Check the parent again under the write lock.
      if (conversation && followUp) {
        if (typeof followUp !== "string")
          this.insertFork(project ?? run.root, conversation.id, followUp.fork);
        const previous = this.requireContinuation(
          project ?? run.root,
          conversation.id,
          typeof followUp === "string" ? followUp : conversation.id,
          conversation.parent,
        );
        if (options.mode === "agent")
          run.conversation = {
            ...conversation,
            deliveryId: !previous || options.handoff ? null : latestDelivery(this.db, previous),
          };
      }
      this.reserve(run.root);
      if (draftId && !conversation && isNewChatDraftId(draftId)) {
        this.skills.adoptDraft(project ?? run.root, draftId, run.id);
      }
      this.db
        .prepare(
          "INSERT INTO runs (id, root, owner, data, project_root, cruise_worker) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(
          run.id,
          run.root,
          process.pid,
          JSON.stringify(run),
          project ?? null,
          autopilot?.id ? (this.cruiseWorkerId ?? null) : null,
        );
      return run;
    });
  }

  get(id: string): Run {
    const row = this.db.prepare("SELECT data FROM runs WHERE id = ?").get(id);
    if (!row) throw new Error("Run not found: " + id);
    return readStoredRun(row.data as string);
  }

  list(): RunListing[] {
    return this.recent().map((run) => {
      return {
        id: run.id,
        phase: run.phase,
        status: run.status,
        cwd: run.cwd,
        subtaskTotal: run.subtasks?.length ?? 0,
        subtaskSucceeded:
          run.subtasks?.filter((subtask) => subtask.status === "succeeded").length ?? 0,
      };
    });
  }

  private readRuns(where: string, ...params: (number | string)[]) {
    return readRuns(this.db, this.hasAttempts, where, ...params);
  }

  recent(root?: string): RunView[] {
    return root === undefined
      ? this.readRuns("ORDER BY rowid DESC LIMIT 50")
      : this.readRuns("WHERE root = ? ORDER BY rowid DESC LIMIT 50", root);
  }

  references(root: string): Reference[] {
    const row = this.db.prepare("SELECT data FROM data_links WHERE root=?").get(root);
    return row ? (JSON.parse(String(row.data)) as Reference[]) : [];
  }

  saveReferences(root: string, records: Reference[]) {
    if (!records.length) {
      this.db.prepare("DELETE FROM data_links WHERE root=?").run(root);
      return;
    }
    if (records.length > 256) throw new Error(t("每个项目最多关联 256 个数字。"));
    this.db
      .prepare("INSERT OR REPLACE INTO data_links(root,data) VALUES(?,?)")
      .run(root, JSON.stringify(records));
  }

  scenarios() {
    return scenarios(this.db);
  }
  scenario(id: string) {
    return readScenario(this.db, id);
  }
  changeScenario(id: string, value: Parameters<typeof storeScenario>[2]) {
    return this.transaction(() => storeScenario(this.db, id, value));
  }

  tools(id?: string) {
    return toolRecords(this.db, id);
  }
  requireTool(ref: ToolRef) {
    return requireTool(this.db, ref);
  }
  writeTool(ref: ToolRef | undefined, data?: Parameters<typeof writeTool>[2]) {
    return this.transaction(() => writeTool(this.db, ref, data));
  }

  profileHistory(root: string) {
    const runs = this.readRuns(
      "WHERE COALESCE(project_root,root)=? ORDER BY rowid DESC LIMIT 500",
      root,
    );
    const ids = runs.map((run) => run.id);
    const rows = this.db
      .prepare("SELECT * FROM result_feedback WHERE run_id IN (SELECT value FROM json_each(?))")
      .all(JSON.stringify(ids));
    return {
      runs,
      attempts: this.attemptsFor(ids),
      feedback: new Map(rows.map((row) => [String(row.run_id), row.vote as Feedback])),
    };
  }

  feedback(id: string, change?: Feedback | null) {
    if (change === null) this.db.prepare("DELETE FROM result_feedback WHERE run_id=?").run(id);
    else if (change)
      this.db
        .prepare("INSERT OR REPLACE INTO result_feedback(run_id,vote) VALUES(?,?)")
        .run(id, change);
    return this.db.prepare("SELECT vote FROM result_feedback WHERE run_id=?").get(id)?.vote as
      Feedback | undefined;
  }

  protections(root: string) {
    return readProtections(this.db, root);
  }

  changeProtection(root: string, input: Parameters<typeof saveProtection>[2]) {
    return this.transaction(() => saveProtection(this.db, root, input));
  }

  preferences() {
    const row = this.db.prepare("SELECT data FROM user_preferences WHERE id = 1").get();
    return preferenceFields.parse({
      ...defaultPreferences,
      ...(row ? JSON.parse(String(row.data)) : {}),
    });
  }

  updatePreferences(value: unknown) {
    const patch = preferenceFields.partial().parse(value);
    return this.transaction(() => {
      const next = preferenceFields.parse({ ...this.preferences(), ...patch });
      this.db
        .prepare("INSERT OR REPLACE INTO user_preferences (id, data) VALUES (1, ?)")
        .run(JSON.stringify(next));
      return next;
    });
  }

  rememberProject(root: string, cwd: string): void {
    this.db
      .prepare("INSERT OR REPLACE INTO desktop_projects (root, cwd) VALUES (?, ?)")
      .run(root, cwd);
  }

  savedProjects(archived = false): SavedProject[] {
    return this.db
      .prepare("SELECT root, cwd FROM desktop_projects WHERE archived = ? ORDER BY rowid DESC")
      .all(Number(archived)) as unknown as SavedProject[];
  }

  /** Only changes membership of the desktop list. Reopening the same repository
   * can recover its conversations, drafts, worktrees and project preferences. */
  changeProject({ root, action }: ProjectChange) {
    this.transaction(() => {
      if (action !== "restore") {
        const roots = this.db
          .prepare("SELECT ? AS root UNION SELECT DISTINCT root FROM runs WHERE project_root = ?")
          .all(root, root);
        for (const row of roots) {
          const key = String(row.root);
          this.requireEditIdle(key);
          if (
            this.workspaceBusy(key) ||
            this.db
              .prepare(
                "SELECT 1 FROM attempts a JOIN runs r ON r.id = a.run_id WHERE r.root = ? AND a.state IN ('running', 'uncertain') LIMIT 1",
              )
              .get(key)
          )
            throw new Error(t("项目中仍有运行中或尚未确认停止的任务。"));
        }
      }
      const result =
        action === "remove"
          ? this.db.prepare("DELETE FROM desktop_projects WHERE root = ?").run(root)
          : this.db
              .prepare("UPDATE desktop_projects SET archived = ? WHERE root = ? AND archived <> ?")
              .run(Number(action === "archive"), root, Number(action === "archive"));
      if (!result.changes) throw new Error(t("项目列表已变化，请刷新后再试。"));
    });
  }

  findMessages(root: string, query: string) {
    return findMessages(this.db, root, query);
  }

  /** The sidebar refreshes as a unit. Read each collection once for all open projects. */
  projects() {
    const projects = this.savedProjects();
    if (!projects.length) return [];
    const roots = projects.map(({ root }) => root);
    const heads = headsFor(this.db, roots);
    for (const { project, id, expiresAt } of pendingCruiseApprovals(this.db)) {
      const head = heads.get(String(project))?.find((run) => run.id === id && run.cruising);
      if (head) {
        head.awaitingApproval = true;
        head.approvalExpiresAt ??= Number(expiresAt);
      }
    }
    const drafts = draftsFor(this.db, roots);
    return projects.map(({ root, cwd }) => ({
      root,
      cwd,
      runs: heads.get(root)!,
      drafts: drafts.get(root)!,
    }));
  }

  teams() {
    return readTeams(this.db);
  }
  writeTeam(profile?: TeamProfile, ref?: TeamRef) {
    return this.transaction(() => {
      if (profile?.mounts) this.skills.selected(profile.mounts);
      return changeTeam(this.db, profile, ref);
    });
  }

  accounts() {
    const row = this.db.prepare("SELECT data FROM local_accounts WHERE id = 1").get();
    return accountPreferences.parse(row ? JSON.parse(String(row.data)) : {});
  }

  changeAccount(change: AccountAction, addedId?: string) {
    return this.transaction(() => {
      const data = changeAccounts(this.accounts(), change, addedId);
      this.db
        .prepare("INSERT OR REPLACE INTO local_accounts(id, data) VALUES (1, ?)")
        .run(JSON.stringify(data));
      return data[change.provider]!;
    });
  }

  modelDefaults(root: string): ModelSettings | undefined {
    const row = this.db.prepare("SELECT data FROM desktop_model_defaults WHERE root = ?").get(root);
    return row ? modelSettingsSchema.parse(JSON.parse(String(row.data))) : undefined;
  }

  saveModelDefaults(root: string, settings: ModelSettings) {
    this.db
      .prepare("INSERT OR REPLACE INTO desktop_model_defaults(root, data) VALUES (?, ?)")
      .run(root, JSON.stringify(settings));
  }

  /** Bind a new chat to a completed, visible exchange, never to a moving
   * chat head, its draft, settings, or provider sessions. */
  forkChat(project: string, chat: string, from: string) {
    return this.transaction(() => this.insertFork(project, randomUUID(), from, chat));
  }

  private insertFork(project: string, id: string, from: string, source?: string) {
    const turn = this.describe(from);
    const chat = source ?? turn.conversation?.id ?? turn.id;
    if (
      turn.options.mode !== "agent" ||
      turn.status !== "succeeded" ||
      turn.locked ||
      !this.db
        .prepare(
          `${visibleTurns}
        SELECT 1 FROM visible v JOIN runs r ON r.rowid = v.seq
        WHERE r.id = ?`,
        )
        .get(project, chat, from)
    )
      throw new Error(t("只能从当前会话中已完成的回复创建分支。"));
    this.db
      .prepare(
        `INSERT INTO desktop_chats(id, fork_at, fork_source, fork_order)
         SELECT ?, ?, ?, MAX(rowid) FROM runs`,
      )
      .run(id, from, chat);
    this.skills.fork(project, chat, id, turn.skills ?? []);
    return id;
  }

  /** A pending branch has a stable conversation id, but no run of its own.
   * Only chat operations can resolve it. Logs, cancellation and recovery
   * always require a real run id. */
  chatTurn(id: FollowUp): { run: RunView; fork?: string } {
    if (typeof id !== "string") return { run: this.describe(id.fork), fork: randomUUID() };
    const run = this.readRuns(
      `WHERE id = COALESCE((SELECT fork_at FROM desktop_chats WHERE id = ?), ?)`,
      id,
      id,
    )[0];
    if (!run) throw new Error("Run not found: " + id);
    if (run.id === id) return { run };
    if (this.conversation(run.initial.worktree?.project ?? run.root, id, 1).length)
      throw new Error(t("请从会话的最新可用回合继续。"));
    return { run, fork: id };
  }

  /** Check before preparing a worktree and again under the write lock. Only
   * the first send in a pending branch may name an inherited parent. */
  requireContinuation(project: string, chat: string, from: string, parent?: string) {
    const settings = this.chatSettings(chat);
    if (settings?.archived) throw new Error(t("请先恢复已归档的会话。"));
    const latest = this.conversation(project, chat, 1)[0];
    if (latest && continuable(latest, from) && (!parent || parent === from)) return latest;
    if (
      !latest &&
      from === chat &&
      parent &&
      settings?.forkAt === parent &&
      this.visibleConversation(project, chat, 1)[0]?.id === parent
    )
      return;
    throw new Error(t("请等待当前回合结束，然后从会话的最新回合继续。"));
  }

  chatSettings(id: string) {
    const row = this.db
      .prepare(
        `SELECT c.title, c.pinned, c.archived, c.draft, c.fork_at AS forkAt,
           CASE WHEN c.title IS NULL THEN substr(json_extract(r.data, '$.request'),1,200) END AS forkLabel,
           c.fork_source AS sourceChat
           FROM desktop_chats c LEFT JOIN runs r ON r.id=c.fork_at WHERE c.id=?`,
      )
      .get(id) as
      | {
          title: string | null;
          pinned: number;
          archived: number;
          draft: string | null;
          forkAt: string | null;
          sourceChat: string | null;
          forkLabel: string | null;
        }
      | undefined;
    if (!row) return;
    const { forkLabel, ...settings } = row;
    if (forkLabel !== null) settings.title = forkTitle(forkLabel);
    return settings;
  }

  newChatDrafts(root: string): NewChatDraft[] {
    return draftsFor(this.db, [root]).get(root)!;
  }

  newChatDraft(root: string, id: string): string | undefined {
    const row = this.db
      .prepare("SELECT draft FROM desktop_drafts WHERE root = ? AND id = ?")
      .get(root, id) as { draft: string } | undefined;
    return row ? String(row.draft) : undefined;
  }

  saveNewChatDraft(project: string, id: string, draft: string): void {
    if (!this.db.prepare("SELECT 1 FROM desktop_projects WHERE root = ?").get(project))
      throw new Error(t("项目不存在。"));
    if (
      !draft.trim() &&
      !this.db
        .prepare("SELECT 1 FROM skill_bindings WHERE project=? AND chat=? LIMIT 1")
        .get(project, id)
    ) {
      this.removeNewChatDraft(project, id);
      return;
    }
    this.db
      .prepare(
        "INSERT INTO desktop_drafts(root, id, draft) VALUES (?, ?, ?) ON CONFLICT(root, id) DO UPDATE SET draft = excluded.draft",
      )
      .run(project, id, draft);
  }

  removeNewChatDraft(project: string, id: string): void {
    this.db.prepare("DELETE FROM desktop_drafts WHERE root = ? AND id = ?").run(project, id);
  }

  /** Clear a rendered chat's saved draft only while it still holds the sent
   * text. The comparison and update are one statement, so another connection's
   * newer save can never be overwritten by an older send. */
  clearChatDraft(project: string, id: string, submitted: string): boolean {
    if (!submitted.trim()) return false;
    const result = this.db
      .prepare(
        `UPDATE desktop_chats SET draft = NULL
         WHERE id = ? AND draft = ?
           AND EXISTS (
             SELECT 1 FROM runs r
             WHERE COALESCE(r.project_root, r.root) = ?
               AND COALESCE(json_extract(r.data, '$.conversation.id'), r.id) = ?
           )`,
      )
      .run(id, submitted, project, id);
    return Number(result.changes) > 0;
  }

  /** After a new chat's first run exists, clear its local draft only if it is
   * still the submitted text. A newer saved draft moves onto the real
   * conversation in the same transaction, so no duplicate unsent chat stays. */
  settleNewChatDraft(project: string, id: string, conversation: string, submitted?: string): void {
    this.transaction(() => {
      const current = this.newChatDraft(project, id);
      if (current === undefined) return;
      if (current === submitted || !current.trim()) {
        this.removeNewChatDraft(project, id);
        return;
      }
      const existing = this.chatSettings(conversation);
      // A conflict leaves both drafts accessible. Never discard the source
      // just because another window has already populated the destination.
      if (existing?.draft?.trim() && existing.draft !== current) return;
      this.removeNewChatDraft(project, id);
      if (!existing) {
        this.db
          .prepare("INSERT INTO desktop_chats(id, draft) VALUES (?, ?)")
          .run(conversation, current);
      } else if (!existing.draft?.trim()) {
        this.db
          .prepare(
            "UPDATE desktop_chats SET draft = ? WHERE id = ? AND (draft IS NULL OR trim(draft) = '')",
          )
          .run(current, conversation);
      }
    });
  }

  changeChat(project: string, id: string, change: ChatChange): void {
    if ("draft" in change && isNewChatDraftId(id)) {
      if (change.afterSend) throw new Error(t("发送完成后需要真实会话。"));
      this.saveNewChatDraft(project, id, change.draft);
      return;
    }
    this.transaction(() => {
      const head = this.visibleConversation(project, id, 1)[0];
      if (!head || !this.db.prepare("SELECT 1 FROM desktop_projects WHERE root = ?").get(project))
        throw new Error(t("项目或会话不存在。"));
      if ("archived" in change && change.archived && (head.status === "running" || head.locked))
        throw new Error(t("请先停止任务或处理阻塞，再归档会话。"));
      if ("draft" in change && change.afterSend) {
        // Both comparisons and any move share this BEGIN IMMEDIATE. A late
        // renderer must not overwrite another window's save on either key.
        const { origin, expected } = change.afterSend;
        const saved = this.chatSettings(id)?.draft;
        if (saved && saved !== expected && saved !== change.draft) return;
        if (origin !== id) {
          if (!isNewChatDraftId(origin)) throw new Error(t("草稿标识无效。"));
          const source = this.newChatDraft(project, origin);
          if (source !== undefined && source !== expected && source !== change.draft) return;
          if (source !== undefined) this.removeNewChatDraft(project, origin);
        }
      }
      // A blank draft for a chat with no settings leaves no empty metadata row.
      if ("draft" in change && !change.draft.trim() && !this.chatSettings(id)) return;
      this.db.prepare("INSERT OR IGNORE INTO desktop_chats(id) VALUES (?)").run(id);
      if ("title" in change)
        this.db.prepare("UPDATE desktop_chats SET title = ? WHERE id = ?").run(change.title, id);
      else if ("pinned" in change)
        this.db
          .prepare("UPDATE desktop_chats SET pinned = ? WHERE id = ?")
          .run(Number(change.pinned), id);
      else if ("archived" in change)
        this.db
          .prepare("UPDATE desktop_chats SET archived = ? WHERE id = ?")
          .run(Number(change.archived), id);
      else
        this.db
          .prepare("UPDATE desktop_chats SET draft = ? WHERE id = ?")
          .run(change.draft.trim() ? change.draft : null, id);
    });
  }

  private workspaceOwner(root: string) {
    return this.db
      .prepare("SELECT id, owner FROM runs WHERE root = ? AND owner IS NOT NULL")
      .all(root)
      .find(({ owner }) => typeof owner === "number" && alive(owner));
  }

  workspaceBusy(root: string) {
    return !!this.workspaceOwner(root);
  }

  ownsWorktree(project: string, root: string) {
    return (
      !this.integration(root)?.removed &&
      !!this.db
        .prepare("SELECT 1 FROM runs WHERE project_root = ? AND root = ? LIMIT 1")
        .get(project, root)
    );
  }

  /** Only an Ekiden checkout with its original project association. A new
   * cruise opened directly on that checkout has no project_root of its own. */
  recordedWorktree(root: string) {
    const row = this.db
      .prepare(
        "SELECT project_root, data -> '$.initial.worktree' AS checkout FROM runs " +
          "WHERE root = ? AND project_root IS NOT NULL ORDER BY rowid DESC LIMIT 1",
      )
      .get(root);
    if (!row || typeof row.checkout !== "string" || this.integration(root)?.removed) return;
    const result = checkoutOrigin.safeParse(JSON.parse(row.checkout));
    if (result.success && result.data.project === row.project_root) return result.data;
  }

  integration(root: string): IntegrationRecord | undefined {
    const row = this.db.prepare("SELECT data FROM desktop_integrations WHERE root = ?").get(root);
    return row && integrationRecord.parse(JSON.parse(String(row.data)));
  }

  saveIntegration(root: string, record: IntegrationRecord) {
    this.db
      .prepare("INSERT OR REPLACE INTO desktop_integrations(root, data) VALUES (?, ?)")
      .run(root, JSON.stringify(record));
  }

  chatHeads(root: string): ChatHead[] {
    return headsFor(this.db, [root]).get(root)!;
  }

  conversation(root: string, id: string, count: number): RunView[] {
    return this.readRuns(
      "WHERE COALESCE(project_root, root) = ? AND COALESCE(json_extract(data, '$.conversation.id'), id) = ? ORDER BY rowid DESC LIMIT ?",
      root,
      id,
      count,
    );
  }

  /** Display the same immutable lineage as handoff, without treating an
   * inherited source turn as an eligible parent for an ordinary reply. */
  visibleConversation(project: string, chat: string, count: number, before?: string) {
    // Only a turn in this lineage can serve as a cursor.
    const cursor = before
      ? "WHERE seq < (SELECT v.seq FROM visible v JOIN runs r ON r.rowid=v.seq WHERE r.id=?)"
      : "";
    return this.readRuns(
      `WHERE rowid IN (${visibleTurns} SELECT seq FROM visible ${cursor} ORDER BY seq DESC LIMIT ?) ORDER BY rowid DESC`,
      project,
      chat,
      ...(before ? [before] : []),
      count,
    );
  }

  lastPrimary(run: Run, agent: AgentId): Run | undefined {
    return lastPrimary(this.db, run, agent);
  }

  transferHistory(run: Run, after?: string) {
    return transferHistory(this.db, run, after);
  }

  describe(id: string): RunView {
    const run = this.readRuns("WHERE id = ?", id)[0];
    if (!run) throw new Error("Run not found: " + id);
    return run;
  }

  openLive(
    run: Run,
    attemptId: string,
    agent: AgentId,
    role: LiveRole,
    signal?: AbortSignal,
    supportsInput = true,
  ) {
    return this.transaction(() =>
      openLive(this.db, run, attemptId, agent, role, signal, supportsInput),
    );
  }

  cruiseLive(run: RunView, identify: Parameters<typeof readLive>[2]) {
    return readLive(this.db, run, identify);
  }

  /** Safe live lease summaries for list and CLI projections in one batched read. */
  liveLeases(ids: readonly string[], now = Date.now()): Map<string, LiveLease[]> {
    if (!this.hasAttempts) return new Map(ids.map((id) => [id, []]));
    return liveLeases(this.db, ids, now);
  }

  cruiseApproval(project: string) {
    return pendingCruiseApprovals(this.db).find((row) => row.project === project)?.cruise as
      string | undefined;
  }

  cruiseApprovalExpiry(runId: string) {
    return pendingCruiseApproval(this.db, runId);
  }

  steerTask(project: string, value: unknown) {
    const input = guidance.parse(value);
    this.transaction(() => {
      const run = this.describe(input.runId);
      if (run.autopilot) throw new Error(t("请在巡航历程中补充要求。"));
      intervene(this.db, project, run, input);
      // The transient mailbox expires on cancellation or a lost lease. A
      // managed chat acknowledges a user message only after it is durable.
      // Native steering and permission decisions remain strictly transient.
      if (run.orchestration) {
        const message = {
          reason: "steer",
          steer: input.text,
          progress: t("已收到新要求，尚未处理。"),
        };
        this.db
          .prepare(
            `UPDATE runs SET data = json_insert(data,
          '$.orchestration.history[#]',json(?)) WHERE id=?`,
          )
          .run(JSON.stringify(message), run.id);
      }
    });
  }

  interveneCruise(project: string, value: unknown) {
    const input = intervention.parse(value);
    this.transaction(() =>
      intervene(this.db, project, this.latestCruiseRun(input.cruiseId), input),
    );
  }

  inbox(cruise: string) {
    return readInbox(this.db, cruise);
  }

  private tableExists(name: string) {
    return !!this.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(name);
  }

  /** Unassigned user tasks are distinct from constraints and agent suggestions. */
  pendingTasks(cruise: string) {
    if (!this.tableExists("cruise_inbox")) return 0;
    return this.inbox(cruise).items.filter(queuedTask).length;
  }

  pendingNotes(cruise: string) {
    if (!this.tableExists("cruise_inbox")) return false;
    const { items, suggestions } = this.inbox(cruise);
    if (items.some((item) => !item.held && !item.round)) return true;
    // Only a user pin made after the last snapshot warrants one more look.
    // An agent suggestion by itself must never override a no-work verdict.
    const pin = suggestions?.find((item) => item.pinned && !item.held);
    if (!pin) return false;
    const last = this.latestCruiseRun(cruise)?.autopilot;
    return (
      !!last &&
      eligibleRound(pin, last.round + 1) &&
      !last.candidates?.some((item) => item.id === pin.id && item.pinned)
    );
  }

  changeCruiseNote(project: string, input: unknown) {
    const change = noteChange.parse(input);
    return this.transaction(() => {
      const run = this.latestCruiseRun(change.cruiseId);
      if (!run || (run.initial.worktree?.project ?? run.root) !== project || !acceptingNotes(run))
        throw new Error(t("这趟巡航已不再接收下一轮待办。"));
      return editInbox(this.db, change);
    });
  }

  /** The newest persisted round of a cruise, even when an older round's id is passed in. */
  latestCruiseRun(cruiseId: string): RunView | undefined {
    return this.readRuns(
      "WHERE json_extract(data, '$.autopilot.id') = ? ORDER BY rowid DESC LIMIT 1",
      cruiseId,
    )[0];
  }

  /** Commits carry forward across checkouts. A reviewed no-change task
   * suppresses repeats only while looking at the exact same snapshot. */
  completedObjectives(cruiseId: string, fingerprint?: string): CompletedObjective[] {
    // Use -> rather than json_extract() so each selected field retains its JSON
    // encoding: JSON.parse() then decodes strings losslessly (including lone
    // UTF-16 surrogates, NUL characters) and represents large numbers exactly
    // as JavaScript numbers rather than converting to text.
    const rows = this.db
      .prepare(
        `SELECT
           data -> '$.subtasks[0].objective' AS objective,
           data -> '$.subtasks[0].acceptanceCriteria' AS acceptanceCriteria,
           data -> '$.autopilot.commit' AS commit_json,
           data ->> '$.autopilot.reviewedFingerprint' AS reviewed
         FROM runs
         WHERE json_type(data, '$.autopilot.id') = 'text'
           AND json_extract(data, '$.autopilot.id') = ?
           AND json_type(data, '$.verification') = 'text'
           AND json_extract(data, '$.verification') IN ('passed', 'agent')
           AND (json_type(data, '$.autopilot.commit') = 'text' OR (
             json_type(data, '$.autopilot.commit') IS NULL
             AND json_type(data, '$.autopilot.noWork') = 'true'
             AND data ->> '$.status' = 'succeeded' AND data ->> '$.phase' = 'done'
             AND data ->> '$.subtasks[0].status' = 'succeeded'
             AND reviewed = ?
             AND data ->> '$.initial.fingerprint' = reviewed
             AND data ->> '$.checkpoint.fingerprint' = reviewed
             AND data ->> '$.subtasks[0].implemented' = reviewed
             AND (data ->> '$.verification' = 'agent' OR data ->> '$.verifiedFingerprint' = reviewed)
           ))
           AND json_type(data, '$.subtasks[0].objective') = 'text'
         ORDER BY rowid`,
      )
      .all(cruiseId, fingerprint || null) as {
      objective: string | null;
      acceptanceCriteria: string | null;
      commit_json: string | null;
    }[];
    return rows.flatMap((row) => {
      if (row.objective === null) return [];
      let commit: unknown;
      let objective: unknown;
      try {
        commit = row.commit_json === null ? undefined : JSON.parse(row.commit_json);
        objective = JSON.parse(row.objective);
      } catch {
        return [];
      }
      if (typeof objective !== "string") return [];
      // JavaScript trim() defines blankness for history dedupe; SQLite trim()
      // only strips ASCII spaces and would let tabs/newlines/non-ASCII blanks
      // through as completed commits or objectives.
      if (row.commit_json !== null && (typeof commit !== "string" || !commit.trim())) return [];
      if (!objective.trim()) return [];
      let acceptanceCriteria: string[];
      if (row.acceptanceCriteria === null) {
        // Missing acceptanceCriteria is a legacy record. An explicit JSON null
        // is malformed history and must not collide with a new task.
        acceptanceCriteria = [];
      } else {
        let parsed: unknown;
        try {
          parsed = JSON.parse(row.acceptanceCriteria);
        } catch {
          return [];
        }
        if (parsed === null) return [];
        if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) return [];
        acceptanceCriteria = parsed;
      }
      return [
        {
          objective,
          acceptanceCriteria,
          ...(row.commit_json === null && { readOnly: true as const }),
        },
      ];
    });
  }

  /** Stream one page for the CLI and desktop projections. Filtering and live
   * owner checks must agree, even for incomplete legacy checkpoints. */
  cruiseRuns(
    limit: number | undefined,
    offset: number | undefined,
    status: Status | readonly Status[] | undefined,
    filter: {
      cruiseId?: string;
      onlyWithCommit?: boolean | undefined;
      cwd?: string | undefined;
      chronological?: boolean;
    },
  ) {
    return cruisePage(this.db, limit, offset, status, filter, this.hasAttempts);
  }

  /** Round filters apply to the individual record, including legacy records. */
  cruiseHistory(
    cruiseId: string,
    limit?: number,
    offset?: number,
    status?: Status | readonly Status[],
    onlyWithCommit?: boolean,
  ): CruiseRoundListing[] {
    if (typeof cruiseId !== "string" || cruiseId.trim() === "")
      throw new Error("Cruise ID must not be blank");
    if (onlyWithCommit !== undefined && typeof onlyWithCommit !== "boolean")
      throw new Error("Cruise commit filter must be a boolean");
    const rows = this.cruiseRuns(limit, offset, status, { cruiseId, onlyWithCommit });
    return Array.from(rows, cruiseRoundListing);
  }

  /** Workspace filtering uses only the persisted path. */
  cruises(
    limit?: number,
    offset?: number,
    status?: Status | readonly Status[],
    includeWorkspace?: boolean,
    cwd?: string,
  ): CruiseListing[] {
    if (includeWorkspace !== undefined && typeof includeWorkspace !== "boolean")
      throw new Error("Cruise workspace option must be a boolean");
    if (cwd !== undefined && (typeof cwd !== "string" || cwd.trim() === "" || cwd.includes("\0")))
      throw new Error("Cruise workspace filter must be a non-blank string without NUL characters");
    const rows = this.cruiseRuns(limit, offset, status, { cwd });
    return Array.from(rows, (run) => cruiseListing(run, includeWorkspace));
  }

  /** An address may be an ordinary run, any round of a cruise, or the cruise id
   * itself. Only the newest persisted round is a meaningful cancel target. */
  private cancelTarget(id: string): { run: RunView; cruise: boolean } {
    const run = this.readRuns("WHERE id = ?", id)[0];
    const cruiseId = run?.autopilot?.id ?? (run ? undefined : id);
    if (cruiseId !== undefined) {
      const latest = this.latestCruiseRun(cruiseId);
      if (latest) return { run: latest, cruise: true };
    }
    if (!run) throw new Error("Run not found: " + id);
    return { run, cruise: false };
  }

  /** An ordinary run needs a live owner. A cruise id or any round id addresses
   * its newest persisted round, which may already be between rounds. */
  requestCancel(id: string): void {
    this.transaction(() => {
      const { run, cruise } = this.cancelTarget(id);
      const row = this.db.prepare("SELECT owner FROM runs WHERE id = ?").get(run.id);
      const active = run.status === "running" && typeof row?.owner === "number" && alive(row.owner);
      // A cruise can be cancelled between rounds, when its newest round has
      // already finished. An ordinary run keeps requiring a live owner.
      if (!cruise && !active) throw new Error("Run is not active: " + id);
      this.db
        .prepare(
          "UPDATE runs SET cancel_requested = 1, cancel_version = cancel_version + 1 WHERE id = ?",
        )
        .run(run.id);
    });
  }

  cancelRequested(id: string): boolean {
    return Boolean(
      this.db.prepare("SELECT cancel_requested FROM runs WHERE id = ?").get(id)?.cancel_requested,
    );
  }

  /** The cancel flag written on the newest round also covers the gap before the
   * next round exists. Reopening the database preserves it. */
  cruiseCancelRequested(cruiseId: string): boolean {
    return Boolean(
      this.db
        .prepare(
          "SELECT cancel_requested FROM runs WHERE json_extract(data, '$.autopilot.id') = ? ORDER BY rowid DESC LIMIT 1",
        )
        .get(cruiseId)?.cancel_requested,
    );
  }

  /** Compare the round and request observed before the resume preflight.
   * Call only inside the same write transaction as the clear/claim. */
  private checkCruiseResume(cruiseId: string, runId: string, version: number) {
    const latest = this.latestCruiseRun(cruiseId);
    if (!latest || latest.id !== runId)
      throw new Error("Another process already advanced this cruise");
    if ((latest.cancelVersion ?? 0) !== version) throw new CruiseCancelRequested();
  }

  clearCruiseCancel(cruiseId: string, runId: string, version: number): void {
    this.transaction(() => {
      this.checkCruiseResume(cruiseId, runId, version);
      this.db.prepare("UPDATE runs SET cancel_requested = 0 WHERE id = ?").run(runId);
    });
  }

  /** The CLI's --acknowledge-unknown confirmation: settle any unconfirmed stop
   * and adopt the inspected workspace as the new checkpoint. */
  private confirmStop(run: Run, workspace: Workspace, acknowledge: boolean): void {
    if (run.root !== workspace.root) throw new Error("The Git root changed");
    if (run.initial.head !== workspace.head) {
      throw new Error("Git HEAD changed. Start a new run on the current commit.");
    }
    const changed = run.checkpoint.fingerprint !== workspace.fingerprint;
    if (changed && !acknowledge) {
      throw new Error(
        "Workspace changed after the checkpoint. Inspect it before resuming with --acknowledge-unknown.",
      );
    }
    const { tokens, pending } = this.reserve(run.root, run.id, acknowledge);
    run.tokenSum += tokens;
    if (acknowledge) {
      // The user confirmed cleanup. Keep sessions only when every pending
      // record proves that no turn was dispatched and the checkout is unchanged.
      const probesOnly = !changed && pending.length > 0 && pending.every(undispatchedProbe);
      if (!probesOnly) run.sessions = {};
      run.checkpoint = workspace;
      if (changed) {
        invalidateVerification(run);
        if (run.autopilot) delete run.autopilot.repairBaseline;
      }
    }
  }

  resume(
    id: string,
    workspace: Workspace,
    acknowledge: boolean,
    cancelVersion = 0,
    answer?: CruiseAnswer,
  ): Run {
    return this.transaction(() => {
      const run = this.get(id);
      if (run.autopilot?.id) this.checkCruiseResume(run.autopilot.id, id, cancelVersion);
      if (run.options.mode === "agent") {
        throw new Error("Send a new message in the conversation instead of replaying this turn.");
      }
      if (answer) {
        if (acknowledge || this.describe(id).cancelRequested) throw new CruiseCancelRequested();
        applyDecision(run, answer);
      } else if (run.phase === "done") {
        // Older runs used a terminal phase even when the reviewer returned no verdict.
        if (
          run.status !== "blocked" ||
          run.message !== "Review returned no explicit PASS verdict"
        ) {
          throw new Error("Run has already finished");
        }
        run.phase = "review";
      }
      this.confirmStop(run, workspace, acknowledge);
      if (run.options.intent === "deliver")
        this.requireContinuation(
          run.initial.worktree?.project ?? run.root,
          run.conversation?.id ?? id,
          id,
        );
      if (run.autopilot?.journey) {
        delete run.autopilot.journey.stoppedAt;
        cruiseEvent(run, "resume");
      }
      const previous = this.attempts(id).findLast(
        (attempt) =>
          attempt.beforeTurn !== true &&
          attempt.phase === run.phase &&
          agentId.safeParse(attempt.agent).success &&
          (!run.activeSubtask || attempt.subtaskId === run.activeSubtask),
      );
      if (!run.activeAgent && previous?.agent) run.activeAgent = previous.agent;
      run.status = "running";
      delete run.message;
      delete run.failureKind;
      this.db
        .prepare(
          "UPDATE runs SET owner = ?, data = ?, cruise_worker = ?, cancel_requested = 0 WHERE id = ?",
        )
        .run(
          process.pid,
          JSON.stringify(run),
          run.autopilot?.id ? (this.cruiseWorkerId ?? null) : null,
          id,
        );
      return run;
    });
  }

  /** Confirm that a blocked workflow turn's unconfirmed stop is safe to release.
   * The workspace stays paused, so this never replays a task or starts a turn. */
  acknowledgeWorkflowStop(id: string, workspace: Workspace): Run {
    return this.transaction(() => {
      const view = this.describe(id);
      if (view.options.mode === "agent") {
        throw new Error("Only a workflow run can be acknowledged here.");
      }
      if (view.status !== "blocked" || !view.locked) {
        throw new Error("The workflow turn has no unconfirmed stop to acknowledge.");
      }
      const run = this.get(id);
      this.confirmStop(run, workspace, true);
      run.status = "blocked";
      run.message = "Workflow stop acknowledged. Resume the task to continue.";
      delete run.failureKind;
      // Acknowledging a stop does not authorize resuming a cancelled cruise.
      this.db
        .prepare("UPDATE runs SET data = ?, cancel_requested = ? WHERE id = ?")
        .run(JSON.stringify(run), run.autopilot?.id && view.cancelRequested ? 1 : 0, id);
      return run;
    });
  }

  acknowledgeAgentStop(id: string): Run {
    return this.transaction(() => {
      const view = this.describe(id);
      if (view.options.mode !== "agent" || view.status !== "blocked") {
        throw new Error("Only a blocked agent turn can be acknowledged.");
      }
      const run = this.get(id);
      run.tokenSum += this.reserve(run.root, id, true).tokens;
      run.phase = "done";
      run.status = "cancelled";
      run.message = "Worker stop acknowledged. Send a new message to continue.";
      this.db
        .prepare("UPDATE runs SET data = ?, cancel_requested = 0 WHERE id = ?")
        .run(JSON.stringify(run), id);
      return run;
    });
  }

  save(run: Run): void {
    if (run.autopilot?.journey && run.status !== "running")
      run.autopilot.journey.stoppedAt ??= Date.now();
    if (run.orchestration) {
      // An event from the old process may checkpoint after a second SQLite
      // connection accepted a correction and before the owner drained it.
      // Keep the append-only tail until the owner reports the confirmed stop.
      const length = run.orchestration.history.length;
      const saved = this.db
        .prepare(
          `UPDATE runs SET data = CASE
        WHEN json_array_length(data, '$.orchestration.history') > :length
        THEN json_set(:next, '$.orchestration.history', json_extract(data, '$.orchestration.history'))
        ELSE :next END WHERE id = :id AND owner = :owner
        RETURNING json_array_length(data,'$.orchestration.history') AS recorded`,
        )
        .get({
          length,
          next: JSON.stringify(run),
          id: run.id,
          owner: process.pid,
        });
      if (!saved) throw new Error("Lost workspace lease");
      if (run.phase === "done" && Number(saved.recorded) > length)
        run.orchestration.history = this.get(run.id).orchestration!.history;
      return;
    }
    const update = this.db
      .prepare("UPDATE runs SET data = ? WHERE id = ? AND owner = ?")
      .run(JSON.stringify(run), run.id, process.pid);
    if (!update.changes) throw new Error("Lost workspace lease");
  }

  release(run: Run): void {
    this.db
      .prepare("UPDATE runs SET owner = NULL, cruise_worker = NULL WHERE id = ? AND owner = ?")
      .run(run.id, process.pid);
  }

  /** Only the supervisor has observed this particular worker exit. A PID
   * may already be reused. Never settle attempts or clear cancellation here. */
  releaseExitedCruiseWorker(cruiseId: string, workerId: string): void {
    this.db
      .prepare(
        "UPDATE runs SET owner = NULL, cruise_worker = NULL WHERE cruise_worker = ? AND json_extract(data, '$.autopilot.id') = ?",
      )
      .run(workerId, cruiseId);
  }

  supervisorActive(id: string) {
    if (!this.tableExists("cruise_supervisors")) return false;
    const row = this.db.prepare("SELECT owner,worker FROM cruise_supervisors WHERE id = ?").get(id);
    return (
      !!row && (alive(Number(row.owner)) || (row.worker !== null && alive(Number(row.worker))))
    );
  }

  orphanedSupervisors() {
    const rows = this.db.prepare("SELECT id, token, owner FROM cruise_supervisors").all() as {
      id: string;
      token: string;
      owner: number;
    }[];
    return rows.filter((row) => !alive(row.owner));
  }

  /** Fence a stale watcher or a concurrent login scan with the old token.
   * A surviving worker must finish before another supervisor can dispatch. */
  claimSupervisor(id: string, token: string, previous?: string) {
    return this.transaction(() => {
      const row = this.db.prepare("SELECT * FROM cruise_supervisors WHERE id = ?").get(id) as
        { token: string; owner: number; worker: number | null; restarts: number } | undefined;
      if (previous !== undefined && row?.token !== previous) return "superseded";
      if (row && (alive(row.owner) || (row.worker !== null && alive(row.worker)))) return "busy";
      const restarts = previous && row ? row.restarts + 1 : 0;
      if (previous) {
        const run = this.latestCruiseRun(id);
        if (
          !run?.autopilot ||
          run.cancelRequested ||
          run.status === "cancelled" ||
          run.locked ||
          run.status === "running" ||
          run.autopilot.deadline <= Date.now() ||
          restarts > 3
        ) {
          this.retireSupervisor(id, previous);
          return "stopped";
        }
      }
      this.db
        .prepare(
          "INSERT OR REPLACE INTO cruise_supervisors(id,token,owner,worker,restarts) VALUES (?,?,?,NULL,?)",
        )
        .run(id, token, process.pid, restarts);
      return "claimed";
    });
  }

  recordCruiseWorker(id: string, token: string, pid: number | null) {
    const updated = this.db
      .prepare("UPDATE cruise_supervisors SET worker = ? WHERE id = ? AND token = ?")
      .run(pid, id, token);
    if (!updated.changes) throw new Error("Lost cruise supervisor lease");
  }

  retireSupervisor(id: string, token: string) {
    this.db.prepare("DELETE FROM cruise_supervisors WHERE id = ? AND token = ?").run(id, token);
  }

  begin(
    run: Run,
    agent?: AgentId,
    reason?: string,
    probe?: AgentStatus,
    model?: string,
    phase = run.phase,
    beforeTurn = false,
  ): Attempt {
    const attempt: Attempt = { id: randomUUID(), phase, state: "running" };
    if (agent) attempt.startedAt = Date.now();
    if (run.activeSubtask) attempt.subtaskId = run.activeSubtask;
    if (agent) attempt.agent = agent;
    if (model) attempt.model = model;
    if (reason) attempt.reason = reason;
    if (probe) attempt.probe = probe;
    if (beforeTurn) attempt.beforeTurn = true;
    this.checkpoint(run, attempt);
    return attempt;
  }

  saveAttempt(runId: string, attempt: Attempt): void {
    if (
      attempt.state !== "running" &&
      attempt.startedAt !== undefined &&
      attempt.state !== "uncertain"
    )
      attempt.finishedAt ??= Date.now();
    this.db
      .prepare(
        [
          "INSERT INTO attempts(id, run_id, state, data) VALUES (?, ?, ?, ?)",
          "ON CONFLICT(id) DO UPDATE SET state = excluded.state, data = excluded.data",
        ].join("\n"),
      )
      .run(attempt.id, runId, attempt.state, JSON.stringify(attempt));
  }

  checkpoint(run: Run, attempt: Attempt): void {
    this.transaction(() => {
      this.save(run);
      this.saveAttempt(run.id, attempt);
      const cruise = run.autopilot?.id;
      if (
        cruise &&
        attempt.state === "succeeded" &&
        (attempt.phase === "plan" || (attempt.phase === "commit" && run.autopilot?.commit))
      ) {
        updateSuggestions(this.db, run, () => this.completedObjectives(cruise));
      }
    });
  }

  attempts(id: string): Attempt[] {
    if (!this.hasAttempts) return [];
    return this.db
      .prepare("SELECT data FROM attempts WHERE run_id = ? ORDER BY rowid")
      .all(id)
      .map((row) => JSON.parse(row.data as string) as Attempt);
  }

  /** Attempts of many turns in one read. A turn without records maps to an empty list. */
  attemptsFor(ids: string[]): Map<string, Attempt[]> {
    const groups = new Map(ids.map((id) => [id, [] as Attempt[]]));
    if (!ids.length || !this.hasAttempts) return groups;
    const rows = this.db
      .prepare(
        "SELECT run_id, data FROM attempts WHERE run_id IN (SELECT value FROM json_each(?)) ORDER BY rowid",
      )
      .all(JSON.stringify(ids));
    for (const row of rows)
      groups.get(String(row.run_id))!.push(JSON.parse(row.data as string) as Attempt);
    return groups;
  }

  /** The id becomes a path segment, so only a stored run may own a log file. */
  private logPath(id: string, known?: ReadonlySet<string>): string {
    const stored = known
      ? known.has(id)
      : this.db.prepare("SELECT 1 FROM runs WHERE id = ?").get(id);
    if (!stored || id.includes("/") || id.includes("\\") || id.includes("\0"))
      throw new Error("Run not found: " + id);
    return join(this.directory, "logs", id + ".jsonl");
  }

  /** Check all log owners in one statement, even for a long conversation. */
  activitiesFor(ids: string[]) {
    const stored = this.db
      .prepare("SELECT id FROM runs WHERE id IN (SELECT value FROM json_each(?))")
      .all(JSON.stringify(ids));
    const known = new Set(stored.map((row) => String(row.id)));
    return new Map(ids.map((id) => [id, readActivity(this.logPath(id, known))]));
  }

  log(id: string, entry: { event: string; message: string }): void {
    appendLog(this.logPath(id), entry);
  }

  logs(id: string, ...filters: Parameters<typeof logQuery>): string {
    const query = logQuery(...filters);
    return readLogs(this.logPath(id), query);
  }

  logCount(id: string, ...filters: Parameters<typeof logQuery>): number {
    const query = logQuery(...filters);
    return countLogs(this.logPath(id), query);
  }

  logEventSummary(
    id: string,
    contains?: string,
    message?: string,
    since?: string,
    until?: string,
  ): [string, number][] {
    const query = logQuery(undefined, contains, undefined, undefined, message, since, until);
    return summarizeLogEvents(this.logPath(id), query);
  }
}
