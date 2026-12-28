# Run and review a cruise

[User guide](../DESKTOP.md) · [简体中文](./autopilot.zh-CN.md)

Use a cruise when you want several reviewed steps toward a goal. Each round reads `docs/HANDOFF.md` (or `README.md`), the 15 most recent commit subjects and completed objectives. It plans one useful step, implements it, performs any needed checks and asks for a read-only review. Approval applies to that exact change. Ekiden commits locally and reassesses. It can finish early when the goal is met or no worthwhile work remains.

[Start](#start-a-cruise) · [Monitor](#review-a-cruise) · [Recover](#mad-run-and-recovery) · [Export or undo](#keep-or-revise-a-delivery)

## Start a cruise

**Before starting**, use a clean checkout on a local branch with at least one commit. No test script is required. Project preflight does not invoke an agent. Fix any issues and recheck to keep the typed goal. Actual work can consume provider quota.

1. Select **Autopilot** above the composer or the flag in the top bar and **New cruise**. Both can bring in a plain project draft. **Start a cruise** beside a reply uses excerpts from the chat instead. Check the project, branch and scope. Uncommitted files in another worktree stay there. A chat handoff grants no permissions to the cruise.
2. Write a goal and acceptance criteria in 1–4,000 characters. Try “Fix lost drafts after switching projects. Add a regression test and preserve the existing shortcuts.” If project settings include `autopilotFocus`, the goal must stay within it.
3. Choose a duration (one hour by default, minimum one minute), enter `90m`, `2h` or `60s`, or select **Set end time** and check the local date and time. Clearing a custom duration requires a new selection. The deadline stops new rounds. The active round can finish within its separate timeout. The default `timeoutSeconds` is 900 seconds. See [project configuration](../cli/configuration.md) for longer jobs.
4. Pick a [team](./agents.md#save-and-use-a-team) or expand **Roles and models**. Choose the agent, model and available reasoning level for each row. **Planning** selects work, **Execution** also handles repairs, and **Review** evaluates the change. One agent can use different models for each role. Expand the fallback rows to check the order. Use **Refresh models** to retry missing catalogs or keep defaults when available.
5. Check the skills and acceptance preferences. Leave ordinary mode on for a first run, or enable **Mad Run** for the recovery options below. Select **Start cruise** or **Start Mad Run**. The first saved round opens in history. Check the branch and recorded status there.

Reopen the same draft on the same branch in the same window to recover the goal, timing, team, assignments, models, skills and acceptance preferences. Ekiden checks the configuration again. Review any changed roles or skills. Mad Run and live collaboration require a fresh opt-in. Use the reminder to restore both together. Edits return to the original plain draft if it is still unchanged.

These model choices follow this cruise through recovery without changing project settings. Another account of the same agent inherits its role model. A different agent uses its own settings. Keep secrets out of model IDs and labels. The agent can choose checks to suit the task. A failed check requires attention before committing. Autopilot never pushes.

![Choosing a time window and role models, then checking the first local commit](../assets/autopilot.gif)

*Windows desktop with simulated agents.*

## Live collaboration

Turn on **Live collaboration** when starting either a regular cruise or Mad Run. It uses additional model calls and applies only to this cruise, including recovery. It defaults to off. Leave it off for unattended work if you cannot respond to command requests.

During implementation and repair, one agent edits files. If the planner supports delegation and a different writer supports live input, the planner can investigate risks concurrently and request read-only checks. Each works in its own session. The writer can ask a question and keep working. An idle coordinator can wake for a decision. Other combinations continue one stage at a time. Verification and independent review wait for all active work to finish.

- **Guide the current turn.** In cruise history under **Live team**, select a connected member and send a short instruction such as “Keep the existing shortcuts.” Messages target that attempt only and do not replay after a disconnect or handoff. To let the reviewer check a preference, opt in on the message to the writer. The round records up to four most recent explicitly shared and acknowledged instructions from the successful edit. This may cross providers. Sharing defaults to off. Use notes for changes to later rounds.
- **Review a command.** The title bar shows pending approvals and time remaining across projects. Open the owning project to check the executor, full command and working directory. Choose **Allow once** or **Deny**. A message grants no permission. Refusal or a two-minute timeout stops automatic execution. Leaving the view does not cancel a cruise. Only capable writers can request approval. Preconfigured project checks retain their existing rules.
- **Keep an unsent message.** In the same window, return to the same active attempt to continue typing. After a handoff you can copy or discard the unsent message. Ekiden never forwards it automatically or carries over consent to share it with a reviewer.

## Choose what to work on next

Suppose OpenCode fixes the file viewer and Codex notices that closing it loses keyboard focus. Once the reviewed change is committed, open **Notes and suggestions** in the cruise record. The preview shows one possible next step. Expand it for the round, agent, role and evidence.

- Choose **Consider first** to prioritize one suggestion. Your own instructions still take precedence.
- Choose **Put on hold** to exclude it from upcoming planning. **Return to queue** makes it eligible again. Changes apply to the next round that has yet to start.
- Leave it alone to let the planner decide. It checks the goal, project notes, recent commits and completed work. It can choose a different task or stop. No extra model request is needed to collect suggestions.

The queue keeps up to six suggestions for at most three subsequent rounds. Changes to a referenced path can retire an observation sooner. A handoff or restart keeps the same planning snapshot. Only the chosen evidence follows the task into implementation and review. Check the round and report for its source. After a cruise ends, you can copy remaining suggestions into another task.

## Review a cruise

1. A horse icon means a cruise is running for this project. Select **Active cruise** to return to the current run, or use the pending approval shortcut to inspect a command. Open a record to follow a specific cruise. Open **Cruise details** for its ID. Expand a round to find its worktree, branch, run ID and any local commit.
2. While it runs, open **Add to the next round** or **Notes and suggestions**. Enter a priority, constraint or exclusion and choose **Add**. Reorder, hold, requeue or withdraw notes as needed. Up to 12 notes of 400 characters each can stay on the list. Each round takes the next available priority once. Constraints and exclusions remain active until you hold or remove them. Inclusion records delivery. Check the report for results and choose **Return to queue** to submit a priority again. A reviewed read-only task is counted as completed for the same snapshot, without an empty commit.
3. Open the grouped entry in the sidebar or **Cruise report** in Autopilot. Review outstanding items and expand completed work for checks, review notes and local diffs. Open supported files as committed, even if the working file has changed. Unavailable Git objects and missing records limit the evidence.
4. Choose **Play cruise timeline** or jump to a timestamp. A successful relay requires a reply. A quota probe with no recovery evidence remains unconfirmed. Old runs can have partial histories. **Plan next cruise** prepares another editable draft. Check remaining notes before starting.

- The saddle shows the active agent or a custom agent's initial. The caption distinguishes implementation from repairs. A probe, handoff or reconnect does not count as another repair. Local checks and commits use the Ekiden mark.
- Mad Run shows the retry reason, next candidate, stage and expected retry time when known. A planning stage that never started cannot begin after the deadline. Signing in or opening a session without submitting a request does not start the round. An unconfirmed process stop blocks automatic replay, even during a preflight probe.
- The horse slows when a valid quota window has less than 25% remaining. The initial reading comes from the handoff. Live readings must match the project and agent. Unknown or expired readings are ignored. At the deadline the active round can finish.
- Filter by status, project or an absolute workspace path. **No implementation** means the planner selected no actionable step. The goal is still unconfirmed. Use **Clarify goal** to add an example or acceptance criterion. A reviewed round without a new commit has its own label.
- Automatic refresh reads local records every ten seconds. Active history and pending waits refresh about every two seconds. This does not query agents or quota services. Refresh pauses while creating a cruise or after closing the panel. The animation pause control and system reduced-motion setting affect only the animation.

## Mad Run and recovery

Set up [accounts](./accounts.md) and [fallbacks](./agents.md#save-and-use-a-team) before unattended work. Mad Run uses your configured agents. It cannot grant access to an unconfigured provider.

| What happens | What to expect |
| --- | --- |
| A provider confirms a quota limit | Other eligible accounts for that agent go first, then role backups. Mad Run can wait for a reset. A recovered favorite gets priority at the next eligible stage. |
| The connection fails and the call has stopped | Mad Run retries the stage after 2 and 5 seconds, then tries a backup. A confirmed missing or archived session can be rebuilt with the task and recent evidence. |
| A repair exposes a new issue | Mad Run passes on the latest failure. Repeated failures can move to the next executor. A round that cannot be repaired can stay in its original checkout while independent work continues in a separate worktree. Inspect both branches. |
| A new worktree needs setup | Ekiden runs the project's [configured steps](../cli/recovery.md#isolate-failed-work) before planning. Mad Run can retry a temporary failure without repeating completed steps. |
| A reviewer needs evidence | Mad Run can collect configured checks and request another review even when no files changed. If the evidence is insufficient, check the blocked round in the report. |
| A worker exits unexpectedly | The supervisor checks the saved round, branch, deadline and stop status before recovering. Completed commits stay complete. See [Windows sign-in and process recovery](../cli/recovery.md#process-recovery). |
| Permissions fail, the worktree changes unexpectedly or a stop is uncertain | Check **Cruise details**, the round ID, working directory and logs. Confirm the previous attempt has stopped before [manual recovery](../cli/recovery.md). |

Closing the panel or quitting the app leaves a detached cruise running. Open its history in the owning project. Filtering or paging through rounds keeps the current controls available for instructions, approvals and **Stop cruise**. Confirming a stop preserves existing commits and unfinished files. Pausing the horse only pauses the animation.

To continue an interrupted cruise, check the round and stage in its history. If the stop is uncertain, inspect the files and stop any remaining processes before selecting **Confirm stopped**. This adopts the current files as the checkpoint and leaves the task paused. When offered, select **Resume from checkpoint** and confirm. Ekiden checks the branch, commit and working files again. It keeps completed work, the original team and the original deadline. Temporary command permissions expire. After an interruption, the writer is prompted to inspect partial work and seek fresh approval only for required commands known to be unexecuted and never refused. Check the command and directory again. **Plan next cruise** starts a separate draft.

## Keep or revise a delivery

- **Delivered by deadline** identifies the last eligible local commit by the deadline. **Delivered after deadline** lists later work separately. Choose **Replay round** for that exact delivery. **Save a copy** creates a fresh folder outside the project from committed files, even if the working copy has changed. Git history and uncommitted files stay in the project. Links, submodules, oversized files and unsupported paths can prevent export. Agent-selected checks are labeled separately from passing configured commands.
- Expand a delivered result to compare files and check the review. **Accept result** saves local feedback for that committed version. It runs no tests and makes no further commit or push. Select **Accepted** to withdraw it. **Request changes** prepares an editable follow-up.
- Mad Run records repeated failures, returns to prior checkouts and repeated actionable review blocks. A later executor can see failed approaches. Expand a result to see who replied at each stage, including agents whose checks failed. A count combines consecutive replies by the same agent in the same role. Older records without reply events show successful attempts only. An uncertain stop still needs attention.
- Choose **Play results** for a timeline of committed documents, file differences and available evidence. Recorded desktop steps appear only for an exact matching build. Long reports start with highlights. Switch to all clips for the full timeline. Pause and choose **Mark for revision** to drag an area and describe a change. **Plan a follow-up** puts the position and note into an editable draft.

### Undo one objective

1. Choose **… → Undo this objective** on a result. Select the rounds and files. Review the preview, later commits affecting those files, conflicts and project rules.
2. If a file will be removed, check potential references by file and line. The scan covers common relative JavaScript and TypeScript imports, document links and asset paths. Inspect dynamic imports, aliases and behavior separately.
3. Optionally select **Run project checks too**. Review the commands before running them with your local permissions in a temporary worktree. A change to the branch, workspace, checks or rules requires a new preview.
4. Confirm only after reviewing the result. Ekiden adds a new local commit to a clean branch. Inspect it under [Source control](./git.md). The original commits remain in history.

[Set project checks](./acceptance.md) · [Run a cruise from the CLI](../cli/autopilot.md) · [Configure recovery](../cli/recovery.md)
