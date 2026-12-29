# Run and review a cruise

[User guide](../DESKTOP.md) · [简体中文](./autopilot.zh-CN.md)

Use a cruise for work that needs several reviewed steps. Each round chooses one outcome, gives one agent write access, runs the required checks and asks for an independent review. Ekiden commits approved changes locally. A feature map lets you see which outcomes passed and what still depends on them.

[Start](#start-a-cruise) · [Feature map](#follow-a-feature-map) · [Monitor](#review-a-cruise) · [Recover](#auto-recovery-and-interruptions) · [Export or undo](#keep-or-revise-a-delivery)

## Start a cruise

Open a local Git branch with at least one commit. Preflight inspects the project. Starting a cruise can change files and use quota. To try it without an account, [run the local example](../../examples/README.md#run-an-example-offline).

1. Enter a goal on the project landing page and choose **Set up cruise**. From a conversation, use **Use in cruise** or **Start a cruise** beside a reply. Review the editable draft. Permissions granted for a chat handoff expire with that handoff.
2. Check the folder and branch. If you have edits, handle them first and recheck, or choose **Separate worktree**. It starts from the commit shown using the current project configuration. Your edits stay in the original folder. Ekiden never merges the result automatically.
3. Describe the goal in up to 4,000 characters. Put **Acceptance criteria** in their own field, up to 800 characters in total. Use a separate line for each condition. Try “Test a late response after clearing search” and “Keep keyboard navigation.” Planning, implementation and review receive these instructions together with the project’s `autopilotFocus`.
4. Check the three roles. One agent can fill them all. Expand **Roles and models** for [teams](./agents.md#save-and-use-a-team), fallbacks, model, reasoning level and skills. The writer also handles repairs. A separate read-only session reviews changes. Different providers may receive the task, criteria and handoff information.
5. **Duration** defaults to one hour. The minimum is one minute. Try `90m` or `2h`, or choose **Set end time**. Set a round cap under **Feature map, round limit and collaboration**. The deadline stops new rounds. A round in progress may finish within its own `timeoutSeconds`, which defaults to 900. When available, the live timer shows the time left for the whole cruise and the estimated time left in the current round. Checks, repairs and review share the round timer.
6. If the project has `testCommands`, **Check every round** starts on. Check that the suite covers the behavior you want. Project rules can lock this setting. A feature map always requires the suite. Outside a map the writer can request optional checks. Without a suite, the report labels agent verification separately.
7. Enable **Auto-recovery** to allow repairs after a rejected review or retries after a confirmed interruption. This can use more quota. Choose **Start cruise**. If commands appear, check the directory and exact arguments before confirming. Project checks, evidence commands and worktree setup can run repeatedly with local permissions. History opens when the first round is saved.

![Setting the worktree, acceptance criteria, roles, time limit and required checks for the local example](../assets/cruise-setup-en.png)

Reopen the same draft on the same branch in the same window to restore the goal, timing, team, assignments, skills and acceptance criteria. The same draft keeps its round cap and worktree selection. Recheck the current branch and commands. Auto-recovery and live collaboration need fresh consent. Goal edits return to the original plain draft only if it is still unchanged. Temporary model choices follow the cruise through recovery without changing project settings.

After reopening a project, a saved nonempty cruise draft still leads to setup. Even if you switched to chat before closing, pressing Enter in the restored goal opens a preview. Ordinary chat drafts stay in chat.

Keep the computer awake while the cruise runs. The original deadline and the current round's budget continue during sleep. After wake, a result that missed the round timeout cannot pass review.

## Follow a feature map

Give the planner a concrete goal and configure [project checks](./acceptance.md). Try a request with two observable outcomes in a search project.

> Escape should clear the search box. Keep both arrow keys working. If an earlier search finishes after Escape, leave the results empty. Add a regression test for that sequence.

With a goal and configured `testCommands`, the planner can create a `feature_map` in its usual turn. A simple request can stay a single step. To supply your own map, expand **Feature map, round limit and collaboration** and choose **Import JSON**. Select a file up to 64 KiB, such as [the example](../../examples/feature-map.json). Review each objective, dependency and acceptance criterion before approving the project checks. Launch uses the previewed copy. Reimport the file to pick up later edits. See [the CLI example](../cli/autopilot.md#use-a-feature-map) for the format. Try [`pnpm example:teamwork`](../../examples/README.md#run-an-example-offline) to see the sequence with scripted agents.

Open the cruise record and expand **Feature map**. The list shows each objective and its status, with prerequisites first. Expand a row to see the acceptance criteria, feature ID, dependencies and any recorded round or commit. Open rows stay open during automatic refreshes.

![In a scripted cruise the first item is verified and committed and the dependent item is running](../assets/feature-map-en.png)

1. While the team works on Escape, the late-response fix waits for that dependency. Passing the configured suite and independent review on the same revision unlocks it. Look for the round and commit or **Verified without edits**.
2. For the last runnable feature the reviewer checks earlier outcomes again. In this example, inspect the test that resolves a pending search after Escape. Confirm that both arrow keys still work on the final version. [Numbered observations](../cli/autopilot.md#verify-the-whole-map) show what the reviewer checked.
3. A skipped feature blocks its dependents. Independent work can continue under [auto-recovery](#auto-recovery-and-interruptions). When no work is ready, inspect the blocked row and the original round. The cruise can stop before the deadline.

## Live collaboration

Find **Live collaboration** under **Round limit and live collaboration**. It uses additional model calls and applies only to this cruise, including recovery. It defaults to off.

For unattended work, turn on **Live collaboration** and leave **Allow command requests** off. The team can still coordinate and run confirmed project checks. Enable command requests only if you can review each one within two minutes. This choice resets for a new cruise. Permissions stay in force, and a decision only you can make still pauses the work.

During implementation and repair, one agent edits files. If the planner supports delegation and a different writer supports live input, the planner can investigate risks concurrently and request read-only checks. Each works in its own session. The writer can ask a question and keep working. An idle coordinator can wake for a decision. Other combinations continue one stage at a time. Verification and independent review wait for all active work to finish.

The cruise list and history show the same activity. When only a read-only coordinator remains active, both identify the active read-only member. The coordinator gains no write access. A writer can still be working when **Live team** shows **Live input unsupported** or **Input paused**. CLI `status RUN_ID` uses the same activity and connection checks.

- **Guide the current turn.** In cruise history under **Live team**, select an available member and send a short instruction such as “Keep the existing shortcuts.” A disconnected or reconnecting member appears as **Not connected** or disappears. A valid pending approval remains visible. A stage change or cancellation invalidates the old connection, even if the same agent returns. Messages target one attempt and never replay after a disconnect or handoff.
- **Share guidance with review.** To let the reviewer check a preference, opt in on the message to the writer. The round records up to four explicitly shared and acknowledged instructions from the successful edit. At capacity, all four are kept and direct messages to the writer remain available. This may cross providers. Sharing defaults to off. Use notes for changes to later rounds.
- **Review a command.** The title bar shows pending approvals across projects and time remaining. In the owning project, check the executor, full command and working directory. Choose **Allow once** or **Deny**. A message grants no permission. Refusal or a two-minute timeout stops automatic execution. Leaving the view does not cancel a cruise. Only capable writers can request approval. Preconfigured project checks retain their rules. CLI `status RUN_ID` shows the deadline. Decide under **Live team** on desktop.
- **Check the exchange.** Round details and `ekiden status <run>` count coordinator messages delivered to writers and reports submitted by writers, including earlier repair attempts. Counts exclude pending messages and user guidance. Check the resulting changes to see which advice was followed. Older records without counts omit this line. If a receipt goes missing, look for a `warning` in `ekiden logs <run>`. The warning names the job and direction and omits the message text.
- **Keep an unsent message.** In the same window, return to the same active attempt to continue typing. After a handoff you can copy or discard the unsent message. Ekiden never forwards it automatically or carries over consent to share it with a reviewer.

## Choose what to work on next

During a cruise, open **Add to the next round** to queue a priority task. The next planner handles it before another feature. An unrelated extra task keeps the map intact. If the planner needs a decision, use **Answer and resume**. When all rows are verified, a later change still needs an integration review. Check the status beside the count even at `2/2`.

Suppose OpenCode fixes the file viewer and Codex notices that closing it loses keyboard focus. Once the reviewed change is committed, open **Notes and suggestions** in the cruise record. The preview shows one possible next step. Expand it for the round, agent, role and evidence.

- Choose **Consider first** to prioritize one suggestion. Your own instructions still take precedence.
- Choose **Put on hold** to exclude it from upcoming planning. **Return to queue** makes it eligible again. Changes apply to the next round that has yet to start.
- Leave it alone to let the planner decide. It checks the goal, project notes, recent commits and completed work. It can choose a different task or stop. No extra model request is needed to collect suggestions.

The queue keeps up to six suggestions for at most three subsequent rounds. Changes to a referenced path can retire an observation sooner. A handoff or restart keeps the same planning snapshot. Only the chosen evidence follows the task into implementation and review. Check the round and report for its source. After a cruise ends, you can copy remaining suggestions into another task.

## Review a cruise

The desktop and CLI use the same round records to link commits, open checks and preserved worktrees. For a CLI run, the final output includes a `status RUN_ID` command for each failed round. Review the listed local commits before accepting the work.

Select **View cruise report** for the latest finished cruise, or select an earlier record from the list. The report leads with decisions and unresolved work. For example, round 3 committed a change, round 4 passed its checks but failed review, and round 5 found no new work. The report still flags round 4. Choose **See review** to read why. If a stop is unconfirmed, check the process before planning another cruise.

**Results** puts outstanding checks, incomplete evidence and preserved changes first. It shows five other results initially. Expand the remaining results to see them all. A row uses the first sentence of the task. Expand the row for the handoff sequence and **Round details** for the task, workspace, checks and review. **Codex · Hidden** means the account identifier was withheld for privacy.

When the next round starts on the reviewed revision with the same goal and criteria, it receives reminders about manual checks and missing evidence. Each round needs its own verification.

After a confirmed stop, open **Run details** for timing, handoffs, recoveries, usage across all rounds and the original goal. After closing the terminal, run `ekiden status RUN_ID` with the last round’s ID. **This round** covers that round alone. **Cruise usage** repeats the closing summary, including calls during failed or blocked rounds, handoffs and repairs. You can still see the earlier usage when the last round found no new task.

The token total reported by the tools already includes cached reads. Ekiden counts them once and makes no cost estimate. Missing rounds, call totals or cache readings are marked incomplete. Only confirmed numbers are shown. Older rounds, ordinary tasks and other projects omit the whole-cruise line. It also stays hidden during execution, automatic recovery or an unconfirmed stop.

On the CLI, `succeeded` describes execution. An empty plan runs no verification. When you set a goal or acceptance criteria and no step has yet been completed, the cruise stops as `unverified` and exits with code `1`. Add a reproduction and expected result before starting again. Check [CLI progress and exit codes](../cli/autopilot.md#read-cruise-progress) for incomplete maps and deadlines.

Open criteria include the original number, text, reason, linked commit and round. Read-only reviews can update those items on the same commit without creating a new one. An empty plan can carry forward the preceding trusted delivery. If the evidence, goal, exact criteria, branch or version cannot be linked reliably, acceptance stays **unknown**. Check the [cruise history](../cli/autopilot.md#read-cruise-progress) for the original round.

The checklist numbers your nonempty lines. If you left it blank, it uses the planner’s criteria. Manual checks and missing evidence appear directly below their criteria. Select any other criterion to see the reviewer’s observation. Select a file to inspect the committed diff against its parent.

Each result keeps the evidence from its own round. Repeated read-only reviews of one commit update the summary with the latest verified result without increasing the commit count. A new commit can take over open items only when the original goal, exact criteria and handoff receipt match. A change of branch, workspace or reviewed version leaves the earlier items open.

If a planner or reviewer asks for a decision, open the report and write a complete answer such as “Keep the filters and clear only the search term.” Choose **Answer and resume** and check the workspace and usage notice. Only your answer becomes an instruction for the team in this and subsequent rounds. Each cruise accepts up to ten single-line answers of up to 400 characters. Leave out sensitive information.

The team returns to the stage that asked before the original deadline if the branch and files still match. A paused review goes directly back to review. If time has run out or you prefer to start over, inspect the preserved work before choosing **New draft from current project**. Changes from a separate worktree stay there until you integrate them.

1. A horse icon means a cruise is running for this project. When viewing another record, select **Active cruise** to return to the current run. Use the pending approval shortcut to inspect a command. Open a record to follow a specific cruise. Select **Round history**, then **Cruise details** for the cruise ID. Rounds sharing a checkout omit repeated paths in the list. Expand any round to see its worktree, branch, run ID and local commit.
2. While it runs, open **Add to the next round** or **Notes and suggestions**. Enter a priority, constraint or exclusion and choose **Add**. Reorder, hold, requeue or withdraw notes as needed. Up to 12 notes of 400 characters each can stay on the list. Each round takes the next available priority once. Constraints and exclusions remain active until you hold or remove them. Inclusion records delivery. Check the report for results and choose **Return to queue** to submit a priority again. A reviewed read-only task is counted as completed for the same snapshot, without an empty commit.
3. Open the grouped entry in the sidebar or **Cruise report** in Autopilot. Review outstanding items and expand completed work for checks, review notes and local diffs. Open supported files as committed, even if the working file has changed. Unavailable Git objects and missing records limit the evidence.
4. Open **Relay replay** and use the arrow keys to step through events. Recorded stops appear as pending work. Events without a timestamp show their round number. After a quota limit or an unsuccessful repair, **handoffs with a reply** counts a handoff once the replacement replies in that stage. Check **local commits** and review separately. A quota probe with no recovery evidence remains unconfirmed. Old runs and truncated histories do not confirm a handoff. The report marks partial history and CLI status labels it unconfirmed. **Plan next cruise** brings your goal, acceptance criteria and earlier answers into an editable draft. Check the remaining notes, choose the worktree and confirm any extra usage again.

- The saddle shows the active agent or a custom agent's initial. The caption distinguishes implementation from repairs. A probe, handoff or reconnect does not count as another repair. Local checks and commits use the Ekiden mark.
- Auto-recovery shows the retry reason, next candidate, stage and expected retry time when known. A planning stage that never started cannot begin after the deadline. Signing in or opening a session without submitting a request does not start the round. An unconfirmed process stop blocks automatic replay, even during a preflight probe.
- The horse slows when a valid quota window has less than 25% remaining. The initial reading comes from the handoff. Live readings must match the project and agent. Unknown or expired readings are ignored. At the deadline the active round can finish.
- Filter by status, project or an absolute workspace path. **No implementation** means the planner selected no actionable step. The goal is still unconfirmed. Use **Clarify goal** to add an example or acceptance criterion. A reviewed round without a new commit has its own label.
- **Skipped tasks.** Even when the latest round succeeded, the list and current cruise retain the actual commit count and number of skipped tasks. Check each skipped round and workspace in the **Cruise report** to see what was isolated and what still needs attention.
- **Reviewer could not inspect files.** Check the preserved workspace and choose a reviewer with access to the files. Passing project checks alone cannot release a commit.
- **Stop stage and cause.** Open **Round details** on an unresolved item to check the saved stage and final cause separately. Checks can pass before review blocks delivery or times out. Resolve unconfirmed stops first. When later rounds exist, resume targets only the newest one.
- Automatic refresh reads local records every ten seconds. Active history and pending waits refresh about every two seconds. This does not query agents or quota services. Refresh pauses while creating a cruise or after closing the panel. The animation pause control and system reduced-motion setting affect only the animation.

## Auto-recovery and interruptions

Set up [accounts](./accounts.md) and [fallbacks](./agents.md#save-and-use-a-team) before unattended work. Auto-recovery uses your configured agents. It cannot grant access to an unconfigured provider.

| What happens | What to expect |
| --- | --- |
| A provider confirms a quota limit | Other eligible accounts for that agent go first, then role backups. Auto-recovery can wait for a reset. A recovered favorite gets priority at the next eligible stage. |
| The connection fails and the call has stopped | Auto-recovery retries the stage after 2 and 5 seconds, then tries a backup. A confirmed missing or archived session can be rebuilt with the task and recent evidence. |
| A repair exposes a new issue | Auto-recovery passes on the latest failure. Repeated failures can move to the next executor. A round that cannot be repaired can stay in its original checkout while independent work continues in a separate worktree. Inspect both branches. If a blocked read-only round leaves the checkout unchanged, the report keeps the review finding without directing you to a second worktree. |
| An isolated repair or read-only review exceeds the round timer | With unattended collaboration and Auto-recovery, a confirmed stop can leave the failed changes in place and move to independent work in another worktree. Inspect the skipped round before integrating anything. |
| A new worktree needs setup | Ekiden runs the project's [configured steps](../cli/recovery.md#isolate-failed-work) before planning. Auto-recovery can retry a temporary failure without repeating completed steps. |
| A reviewer needs evidence | Auto-recovery can collect configured checks and request another review even when no files changed. If the evidence is insufficient, check the blocked round in the report. |
| A worker exits unexpectedly | The supervisor checks the saved round, branch, deadline and stop status before recovering. Completed commits stay complete. See [Windows sign-in and process recovery](../cli/recovery.md#process-recovery). |
| Permissions fail, the worktree changes unexpectedly or a stop is uncertain | Check **Cruise details**, the round ID, working directory and logs. Confirm the previous attempt has stopped before [manual recovery](../cli/recovery.md). |

Closing the panel or quitting the app leaves a detached cruise running. Open its history in the owning project. Filtering or paging through rounds keeps the current controls available for instructions, approvals and **Stop cruise**. Confirming a stop preserves existing commits and unfinished files. Pausing the horse only pauses the animation.

To continue an interrupted cruise, check the round and stage in its history. If the stop is uncertain, inspect the files and stop any remaining processes before selecting **Confirm stopped**. This adopts the current files as the checkpoint and leaves the task paused. When offered, select **Resume from checkpoint** and confirm. Ekiden checks the branch, commit and working files again. It keeps completed work, the original team and the original deadline. Temporary command permissions expire. After an interruption, the writer is prompted to inspect partial work and seek fresh approval only for required commands known to be unexecuted and never refused. Check the command and directory again. The saved feature map and verified steps stay with this cruise. Once it finishes, resuming with an empty queue starts no further rounds.

To revise the goal, change the dependencies or continue after a time or round limit, inspect the previous changes and choose the branch to start from. **Plan next cruise** opens an editable draft. The next cruise builds its own evidence. A separate worktree keeps its changes until you integrate them.

## Keep or revise a delivery

- **Version before the deadline** identifies the last eligible local commit by the deadline. **Version after the deadline** lists later work separately. Choose **Replay round** for that exact delivery. **Save a copy** creates a fresh folder outside the project from committed files, even if the working copy has changed. Git history and uncommitted files stay in the project. Links, submodules, oversized files and unsupported paths can prevent export. Agent-selected checks are labeled separately from passing configured commands.
- Expand a delivered result to compare files and check the review. **Accept result** saves local feedback for that committed version. It runs no tests and makes no further commit or push. Select **Accepted** to withdraw it. **Request changes** prepares an editable follow-up.
- Auto-recovery records repeated failures, returns to prior checkouts and repeated actionable review blocks. A later executor can see failed approaches. Expand a result to see who replied at each stage, including agents whose checks failed. A count combines consecutive replies by the same agent in the same role. Older records without reply events show successful attempts only. An uncertain stop still needs attention.
- Choose **Play results** for a timeline of committed documents, file differences and available evidence. Recorded desktop steps appear only for an exact matching build. Long reports start with highlights. Switch to all clips for the full timeline. Pause and choose **Mark for revision** to drag an area and describe a change. **Plan a follow-up** puts the position and note into an editable draft.

### Undo one objective

1. Choose **… → Undo this objective** on a result. Select the rounds and files. Review the preview, later commits affecting those files, conflicts and project rules.
2. If a file will be removed, check potential references by file and line. The scan covers common relative JavaScript and TypeScript imports, document links and asset paths. Inspect dynamic imports, aliases and behavior separately.
3. Optionally select **Run project checks too**. Review the commands before running them with your local permissions in a temporary worktree. A change to the branch, workspace, checks or rules requires a new preview.
4. Confirm only after reviewing the result. Ekiden adds a new local commit to a clean branch. Inspect it under [Source control](./git.md). The original commits remain in history.

[Set project checks](./acceptance.md) · [Run a cruise from the CLI](../cli/autopilot.md) · [Configure recovery](../cli/recovery.md)
