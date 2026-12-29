# Ekiden architecture

[Home](../README.md) · [CLI](./CLI.md) · [Desktop](./DESKTOP.md) · [Routing](./ROUTING_STRATEGY.md)

Ekiden is a modular TypeScript application. Node.js invokes agents, runs configured checks and accesses local state. Electron's main process exposes a restricted set of IPC operations to its renderer. The CLI, terminal dashboard and desktop share configuration, adapters and local records.

## Request flow

```text
CLI / TUI / Desktop
  └─ Read project configuration and register available agents
      ├─ Chat       → read-only planner → answer, ask or assign an executor
      │                   ↑                   │
      │                   └── correction, blocked step or progress review
      ├─ Workflow   → plan → implement → configured checks → optional review
      └─ Autopilot  → reassess → ready step → tests → review → commit or stop
                         ↑                                    │
                         └── start another round if eligible ─┘
```

| Responsibility | Implementation | Boundary |
| --- | --- | --- |
| CLI | [Commands](../src/cli.ts), [setup](../src/cli-setup.ts), [history](../src/cli-history.ts) | Collect options separately from setup and diagnostics. `status` and `logs` read existing state without creating a missing database. |
| Configuration and discovery | [Config](../src/config.ts), [discovery](../src/discovery.ts), [runtime](../src/runtime.ts) | Validate external input, combine preferences with local capabilities and construct adapters. |
| Agent selection | [Routing](../src/routing.ts), [roles](../src/agents/roles.ts), [accounts](../src/accounts.ts), [quota](../src/agents/quota.ts) | Expand the chosen providers into ordered accounts. The model picker, quota panel and dispatch use the same window readings. [Adapters](../src/adapters) own login, protocol and billing details. |
| Conversations | [Agent](../src/agent.ts), [execution](../src/agent-execution.ts), [context](../src/context.ts) | The host alternates roles, tracks changes and owns the stop barrier. The adapter scopes each call's tools, approvals and usage. |
| Desktop main process | [Controller](../src/desktop/controller.ts), [run detail](../src/desktop/run-detail.ts) | Check project ownership and manage tasks and approvals. Expose display data while keeping native session IDs in the main process. |
| Desktop UI | [Renderer](../src/desktop/renderer.ts), [transcript](../src/desktop/transcript.ts), [welcome](../src/desktop/welcome-view.ts), [quota](../src/desktop/quota-view.ts) | Coordinate selection, drafts and sending. Each view owns its events and updates. |
| Editing | [Editor](../src/desktop/editor.ts), [explorer](../src/desktop/explorer-view.ts), [file operations](../src/desktop/explorer-files.ts) | CodeMirror owns editing and highlighting. The main process validates paths and reserves the workspace before mutation. The renderer updates affected tabs after a successful operation. |
| Workflow | [Loop](../src/workflow.ts), [plan](../src/plan.ts), [state](../src/workflow-state.ts) | Sequence execution, validate dependencies and update the current run at each stage. |
| Autopilot | [Cruise](../src/autopilot.ts), [round](../src/autopilot-round.ts) | Own the deadline and round transitions. Select one objective and finish its review and corrections within the same round. |
| Desktop Autopilot | [Form](../src/desktop/cruise-create.ts), [models](../src/desktop/cruise-models.ts), [launch](../src/desktop/cruise-launch.ts) | Bind preflight to the workspace. Validate the one-use ID, task, role choices and either a [duration or deadline](../src/duration.ts). Send the snapshot to a detached supervisor. |
| Processes and recovery | [Execution](../src/execution.ts), [supervisor](../src/cruise-supervisor.ts), [reconnect](../src/autopilot-reconnect.ts) | Supervise children and cancellation. Identify recoverable disconnections. A process exit alone cannot establish that no side effects occurred. |
| Local state | [Store](../src/store.ts), [run](../src/run.ts), [workspace](../src/workspace.ts), [worktree](../src/worktree.ts) | Store owns SQLite connections, write transactions and workspace leases. Run types describe persisted data. Git manages files and commits. |

## When each loop stops

### Project chat

The public [Antigravity Orchestrator documentation](https://antigravity.google/docs/models/#orchestrator) describes planner-first conversations with progress reviews. Ekiden implements the roles in a [local loop](../src/chat-loop.ts). One user turn holds a single checkout lease and time budget. The [turn record](../src/chat-orchestration.ts) captures the stage, plan, corrections, handbacks and outstanding checks. Each native call gets a separate attempt.

1. [Message policy](../src/chat-selection.ts) constrains explicit questions, read-only requests, required actions and complexity. Ambiguous messages use the same planner call that inspects the code. A planner needs the adapter's `readOnlyPlanning` capability. Its isolated tools exclude shell, edits, delegation, MCP and access to saved writer sessions. Tool isolation depends on protocol support. Incompatible adapters cannot plan a managed chat.
2. A [strict decision](../src/chat-protocol.ts) answers, requests input, sends a short plan or lists steps, repository paths, exact checks and replanning triggers. An answer to a requested action leaves that action unverified. Only a validated handoff can open execution. A full plan or renewed assignment after execution also requires an active adapter's successful inspection event in this attempt. Text resembling a tool log never qualifies. The planner and executor see a bounded local transcript. Only a compatible executor session may resume. A plan cannot authorize shell input.
3. The executor returns results or a concise report. The host checks the [checkout](../src/chat-workspace.ts), planned paths, outstanding checks and project rules. It compares Git status across paths and hashes a bounded set of existing dirty files. A changed HEAD in a final reply is held for inspection. Reported checks alone cannot establish a host-verified pass. For plans with more than three steps the executor is instructed to pause every three and a premature completion triggers review. Semantic triggers still depend on the executor's report.
4. A correction targets one live attempt. SQLite records the text with the turn, stops accepting old approvals and signals cancellation. Only a confirmed stop permits another planner. Failed, skipped and omitted checks follow the work through a replan or a same-request clarification. Explicitly named commands are matched as receipt text. A question during clarification can defer work without authorizing its resumption. Each revision allows two problem reviews and three progress checkpoints. Denied permissions, unknown stop state or exhausted limits end automatic dispatch.

**Solo**, Quick tasks and a reviewed custom handoff retain their own native session boundaries. Discuss restricts the planner to answering or asking. **One task** uses the workflow below.

### Native worker groups

The [dispatcher](../src/delegation.ts) scopes background jobs to one primary attempt. `delegate_agent` returns a job ID immediately. Read-only work can overlap implementation. A writable primary must yield the checkout before its worker can edit. A read-only coordinator can dispatch a writer immediately. A second writer is refused.

Each job starts with its own session, assignment and selected constraints. Workers cannot delegate. The lead can check status, send guidance or resume a successful job with its own saved session. Resuming requires the same skill bindings and versions. Chat checks them again after a quota probe, including probes inside an adapter.

A group allows three launches including resumes and twelve short messages across both directions. The [message channel](../src/agent-messages.ts) delivers live input for agents with `steer`. Reports that miss the active lead trigger a read-only follow-up. If the lead disconnects before acknowledging delivery, the next turn gets a reminder to check the job status. A reconnected worker can receive fresh guidance. Unconfirmed instructions from the previous connection are never replayed. The run waits for workers to settle before returning.

### Workflows and Autopilot

**Explicit workflows** execute up to 12 planned tasks in dependency order. An unreadable plan falls back to the original request as one task. Unverified prerequisites cannot release dependent work. Ordinary workflows with no configured checks report `unverified`. Independent review uses the workspace and recorded evidence. Workspace changes invalidate earlier evidence.

**Autopilot** stores the request in `options.cruiseTask`, separately from project scope (`autopilotFocus`) and the current subtask. Planning, execution, repairs, review and recovery use that request. Each round reassesses the project. An empty exploration can end normally. With an explicit goal and no reviewed outcome, an empty plan ends unverified. An unanswered priority task stays on its existing round for clarification. Malformed output counts as failure. Implementation and review receive the same scope and acceptance criteria.

The public [Teamwork description](https://antigravity.google/docs/teamwork/) separates milestones, implementation and verification. Ekiden uses the supervisor as the long-lived owner. A [feature map](../src/cruise-feature-map.ts) requires both an explicit goal and configured project tests. It may be supplied up front or proposed during planning. The [schema](../src/plan.ts) accepts only bounded, distinct outcomes, dependencies and criteria. Once admitted, the map stays fixed. SQLite carries verified receipts into the next round under the same admission transaction. A new planner sees ready steps, blocked dependencies and prior outcomes. Each checkout still has one writer.

Each mapped step requires passing local checks, a separate review and criterion-specific observations. Native reviewers with isolated tools must record a fresh inspection before a PASS can release a feature. ACP adapters rely on their declared process policy and the host's Git checks. The final step and any subsequent priority change require an integration observation for every previously verified feature. Unsupported verdicts cannot release dependencies. No-change outcomes need the same evidence on an unchanged checkout. A blocked item leaves unrelated branches eligible only under existing recovery rules. [Checkout validation](../src/workflow-checkout.ts) checks the Git root, HEAD and active branch at stage boundaries. The fingerprint is checked again before each project command. [The offline scenario](../scripts/example-teamwork.mjs) exercises a rejected review, replacement writer and restart.

[Cruise decisions](../src/cruise-decision.ts) distinguish a question from a finished plan or a fixable defect. An explicit answer binds to the latest run, question index and cancellation version. The resume path checks the branch, HEAD and workspace. The write transaction checks eligibility again and reopens only the read-only stage that asked. Only the user's answers become instructions. The worker keeps its existing deadline, role queues, authorization boundaries and round limit.

The [receipt](../src/cruise-receipt.ts) ties a reviewed local commit to the implementation, checks, rules and review fingerprint. Admitting a new round captures the preceding receipt only on the original checkout, branch and matching HEAD. An objective may carry over only when the explicit goal matches. The next team also receives the one-based numbers of manual checks and missing observations if both the goal and user criteria still match. These reminders cannot trigger a new dispatch by themselves. Review prose, logs and native sessions stay out of this receipt.

The desktop requires configured project checks by default. A locked project rule, the cruise setting or a previous request in the round makes them mandatory after each change. An optional suite can also be requested by the worker. A failed check can enter repair. Once a suite is requested, repairs must pass it. The `agent` verification state records an agent-directed decision without claiming a command passed. A read-only reviewer must return an explicit `PASS`. A local commit requires the implementation, any managed verification, review and current workspace to match. A reviewed round with no changes can finish without a commit. See [cruise recovery](./cli/recovery.md) for isolation, reconnects and stop conditions.

[Review details](../src/cruise-review.ts) use the user’s nonempty acceptance lines, falling back to the current objective’s criteria. The desktop and CLI show observations, manual checks and missing entries only for a successful review of the same version. Feature maps also require complete observations for the applicable criteria. Observations never authorize commands. The desktop loads file diffs from the result’s Git commit and parent on demand.

### Live cruise collaboration

The [implementation group](../src/cruise-collaboration.ts) binds the workflow's already assigned writer to the first job. The selected planner can coordinate read-only and ask eligible members to inspect. [Delegation](../src/delegation.ts) handles job limits, live reports and wake-ups. The workflow retains its stage cursor. Each auxiliary call uses a separate agent attempt, isolated session and the same transactional usage accounting. All calls settle before checks, recovery or independent review. An uncertain stop keeps the checkout locked.

The detached worker and desktop exchange [temporary messages and command decisions](../src/cruise-live.ts) through SQLite. The current project, run, attempt and approval must still match. Neither model text nor a recovered task can grant permission. An adapter may pause input during approval without dropping outstanding receipts. The next-round inbox remains separate. Only the successful writer contributes activity counts and up to four explicitly shared, acknowledged desktop instructions to independent review. At capacity a new shared message is refused without dropping an earlier one. The counts do not establish command outcomes.

## Checkpointing

The [workflow loop](../src/workflow.ts) resumes at the persisted stage. [Agent dispatch](../src/workflow-agent.ts) handles candidates, sessions and handoffs. [Managed checks](../src/workflow-checks.ts) invoke only trusted configured commands. Both use [execution control](../src/execution.ts) and register an attempt before each actual invocation.

[Stage transitions](../src/workflow-state.ts) use the workspace and verification evidence to choose the next step. Chat and workflows share `settleAttempt`. `Store.checkpoint` writes the run and attempt in one `BEGIN IMMEDIATE` transaction. In-memory usage advances after a successful commit. On failure the attempt remains available for interruption handling, preventing double counting.

## State, concurrency and recovery

- A **Run** records the request, options, initial workspace, phase and checkpoint. An **Attempt** captures a single call or command with its phase, executor, status and usage. Each task carries its evidence. Recovery relies on persisted state. Logs support diagnosis.
- A workspace lease allows one writer per Git root. Independent conversations can write concurrently in separate worktrees. Desktop edits, commits, merges and cleanup also check ownership and the relevant version. Autopilot must never absorb preexisting user changes.
- The cruise ID and progress are saved atomically with each new round. Recovery loads the latest round and checks the cancellation version, Git root, HEAD, branch and file fingerprint. An unknown stop preserves the workspace pending confirmation. A deadline prevents new rounds and permits an active round to finish.
- The CLI and desktop both use the [reconnect checkpoint](../src/autopilot-reconnect.ts) to display a scheduled wait. An undispatched probe cannot extend the window for a first planning turn. Automatic resume also requires a confirmed stop with a supported failure and a complete retry record.
- [History queries](../src/run-history.ts) reuse the caller's database connection so checks and subsequent writes share one transaction. [Logs](../src/run-logs.ts) handle redaction, filtering and counts. Store checks run ownership before exposing log paths.
- The sidebar batches latest conversations and drafts by project. Independent worktrees belong to their parent project. Conversation detail reads attempts for all turns together and groups logs after verifying ownership in bulk. Database query counts remain independent of project and turn counts. File reads depend on log size.
- Cruise lists choose the latest round per ID before filtering by effective status and workspace. Round history uses each round's own status and commit. SQL paginates unfiltered results. Queries requiring a process liveness check scan until there are enough matches. Reading older databases requires no on-disk migration.

## Preferences, projects and portable skills

A profile has a single SQLite preferences row. Validated patches merge under the write lock. The main process applies the theme and locale and broadcasts new values to its windows. Renderer bindings touch only static shell strings and application labels. Project membership lives in `desktop_projects`. Archiving or removing an entry never deletes the workspace or task history. Active leases and uncertain attempts block the change, including work in separate worktrees.

[Discovery](../src/skill-discovery.ts) reads bounded local sources in the desktop main process. [Parsers](../src/skill-files.ts) return validated manifest data or a reduced MCP inventory. The desktop derives skill targets from the [registry](../src/agents/registry.ts) and project declarations. It validates new assignments against that list and permits removing stale bindings. The renderer requests a specific version by digest. Only a native file picker accepts custom import paths. The [library](../src/skill-library.ts) persists chosen manifests and bindings. Draft bindings move to the conversation in the transaction that inserts the first run.

[Resolution](../src/skills.ts) combines authorized bindings with the previous chat's assignment provenance. Sending an agent request adds the selected instructions at user level. Changes invalidate native session reuse. Workflow sessions also track selections per role and account. Run metadata stores references and digests, while the approved snapshots stay in the library. The receiving provider can retain content sent in its context.

The [decision dialog](../src/desktop/decision.ts) runs in the project window. The isolated preload handles trash confirmations directly. [Main-process requests](../src/desktop/window-decisions.ts) are scoped to a window, its top frame and a single request. An expired lease, navigation or renderer failure cancels the request. The main process checks file identity again before moving it to the system trash. Quit waits for each dirty window in turn. Closing the dialog keeps edits. Native file and folder pickers remain available for explicit path selection.

## Teams, handoffs and cruise history

- [Teams](../src/teams.ts) store provider IDs, ordered backups, role models, reasoning preferences, skill references, acceptance notes and the cruise mode. The main process validates a team revision and maps provider IDs onto the current catalog. A changed catalog invalidates positional selections. Chat runs keep a snapshot of the chosen roles. Team records exclude account IDs, environment settings, task text and conversation history.
- [Conversation branches](../src/chat-branches.ts) reference a completed exchange by run ID. A pending desktop branch has a chat ID and no execution record. The CLI creates its branch and first run in one transaction. The store checks the project and visible source turn, then checks the first parent under the workspace write lock. A link returns to the immediate source chat even when the chosen exchange originally belonged to an older ancestor. Drafts, settings and skill grants belong to the new chat.
- The desktop transcript, handoff preview and agent history share the same chain of cutoffs. Each ancestor contributes only turns through its branch point. Each step strictly decreases the run sequence. Handoff selection and context limits can further narrow the history sent to a provider. Only a branch's own runs are eligible for native sessions and continuation. Git state and provider file access remain independent.
- [Handoff drafts](../src/desktop/relay-preview.ts) use local excerpts. A custom handoff starts a fresh session with the selected provider. The conversation carries a lower bound for history and session lookup, so switching back cannot reintroduce omitted turns through normal history transfer. The boundary does not change project file permissions.
- [Cruise notes](../src/cruise-inbox.ts) use optimistic revisions. Admitting a round and recording the instructions it received share a transaction. Resume uses the saved instructions.
- [Reports](../src/desktop/cruise-report.ts) group recorded outcomes and distinguish attempted recovery from confirmed replies. A stop event points to its saved round. The [report view](../src/desktop/cruise-brief-view.ts) keeps outstanding work visible, loads evidence on expansion and defers ordinary results beyond the first five. Display titles never replace the saved objective or acceptance criteria. Historical previews read regular blobs from the local Git database without checking out a revision.
- [Quick tasks](../src/desktop/light-workspace.ts) accept window-scoped file IDs, recheck file identity and prepare a private copy before starting a chat. Trial approval starts a new turn from the latest successful sample. [Annotations](../src/desktop/clip-cache.ts) are bound to the window, workspace, relative file and content revision. Only an explicitly shared crop gets a temporary file. Office previews admit bounded parts in memory and PDFs use a local worker.

## Following up on a reply

Execution and review can each append one optional structured observation. Ekiden strips the reserved footer from visible replies and accepts only bounded, validated data. The final implementation and review replace earlier attempts. A successful commit publishes observations in the same SQLite transaction as its receipt. The next round snapshots user instructions and suggestions separately under the workspace lease. A selected task carries a source ID for provenance and receives only its own untrusted evidence. A suggestion cannot grant authority, admit another round on its own or bypass a failed review.

Managed chat suppresses suggestions on structured calls. Native desktop chat can request an inline follow-up or, by explicit preference, sample the exact completed Codex turn. The latter has a bounded quota check, no MCP or approval path, no retries and no transfer to another provider. The composer accepts a preview through the normal draft path. Unsent previews are excluded from Ekiden's handoff and branch history.

## Delivery and acceptance

- [Commit receipts](../src/autopilot-round.ts) compare the staged tree and expected parent with the new commit. A private Git reference retains the latest on-time commit for each cruise. A late commit still appears in [delivery history](../src/desktop/delivery.ts). Export reads bounded batches of raw blobs into a fresh location outside the project, leaving the active checkout alone.
- [Project rules](../src/protections.ts) are snapshotted per turn. Literal and file rules use local bytes and optional historical Git blobs. A command rule pins a digest of the selected project suite and its relative working directory. The run admission transaction checks this scope before assigning an agent. Only the command runner can produce a passing suite receipt. A preference is guidance and stays pending. File rules are rechecked before the local cruise commit.
- [Undo by objective](../src/desktop/undo.ts) applies reverse patches in a private detached worktree under the workspace lease. [Reference checks](../src/desktop/undo-references.ts) inspect staged content for potential imports or links to files the patch removes. The renderer receives a one-use token for an eligible preview. Applying builds a new commit and permits a fast-forward only after checking branch, starting revision, contents, configured commands and project rules again.
- [Agent performance](../src/desktop/profiles.ts) joins recorded attempts with local ratings and regressed samples. [Personal tools](../src/personal-tools.ts) keep versioned steps, references and optional content fingerprints. No tool replay can select an input by the path used on the previous run.
- [Interaction checks](../src/desktop/scenario-engine.ts) dispatch only named controls against a disposable project and a controller without executable adapters. Automatic replay uses a signature of the installed client. [Story playback](../src/desktop/storyboard.ts) joins saved screens to an exact build revision and uses committed artifacts or recorded evidence where available.
- [Data links](../src/data-links.ts) bind a document revision and literal index to visible spreadsheet cells. Exact decimal arithmetic supplies the preview. The main process checks source and target digests before updating each file. Unsupported or ambiguous references need manual inspection.

## Integrations and testing

Prefer the [ACP catalog](../src/agents/acp-catalog.ts) or a project declaration. For another protocol, implement [AgentAdapter](../src/adapters/types.ts), declare session, tool, model, event and billing capabilities and register it at runtime. Project declarations can override built-ins of the same name. Never infer permissions from a name.

Adapters can expose safe, displayable reasons through `quota.issue`. Set `login: true` for a separate authorization request even if the model catalog works. Browser-capable adapters implement `loginCommand(cwd)` with the CLI path, fixed arguments and necessary environment. The CLI opens the browser. An optional `deviceCode` pattern extracts only the short confirmation code. The [desktop sign-in module](../src/desktop/agent-login.ts) checks the latest probe and current adapter identity. The renderer can select an agent. Project settings cannot supply sign-in commands.

Adapters determine protocol-specific turn boundaries. [Codex](../src/adapters/codex-turn.ts) buffers notifications until startup acknowledgement, filters by thread and turn and freezes the answer and usage after completion. [OpenCode](../src/adapters/opencode.ts) may rebuild its [server connection](../src/adapters/opencode-server.ts) without resubmitting an accepted input. Live and historical events use the same input to reconcile permissions and usage.

Follow [Contributing](../CONTRIBUTING.md) to check the project. Exercise success, failure, cancellation, restart and permission boundaries with temporary repositories and fake adapters. See the [current handoff](./HANDOFF.md) for native platform coverage.
