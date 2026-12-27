# Run and review a cruise

[User guide](../DESKTOP.md) · [简体中文](./autopilot.zh-CN.md)

Use a cruise when you want several reviewed steps toward a goal. Each round reads `docs/HANDOFF.md` (or `README.md`), the 15 most recent commit subjects and completed objectives. It plans one useful step, implements it, performs any needed checks and asks for a read-only review. Approval applies to that exact change. Ekiden commits locally and reassesses. It can finish early when the goal is met or no worthwhile work remains.

[Start](#start-a-cruise) · [Monitor](#review-a-cruise) · [Recover](#mad-run-and-recovery) · [Export or undo](#keep-or-revise-a-delivery)

## Start a cruise

**Before starting**, use a clean checkout on a local branch with at least one commit. No test script is required. Project preflight does not invoke an agent. Fix any issues and recheck to keep the typed goal. Actual work can consume provider quota.

1. Select the flag in the top bar and choose **Autopilot → New cruise**. Check the project, branch and scope. Alternatively, use **Start a cruise** beside a reply to draft a goal from the chat. Review the excerpts and open questions. A draft from a separate worktree leaves uncommitted files there.
2. Write a goal and acceptance criteria in 1–4,000 characters. Try “Fix lost drafts after switching projects. Add a regression test and preserve the existing shortcuts.” If project settings include `autopilotFocus`, the goal must stay within it.
3. Choose a duration (one hour by default, minimum one minute), enter `90m`, `2h` or `60s`, or select **Set end time** and check the local date and time. Clearing a custom duration requires a new selection. The deadline stops new rounds. The active round can finish within its separate timeout. The default `timeoutSeconds` is 900 seconds. See [project configuration](../cli/configuration.md) for longer jobs.
4. Pick a [team](./agents.md#save-and-use-a-team) or expand **Roles and models**. Choose the agent, model and available reasoning level for each row. **Planning** selects work, **Execution** also handles repairs, and **Review** evaluates the change. One agent can use different models for each role. Expand the fallback rows to check the order. Use **Refresh models** to retry missing catalogs or keep defaults when available.
5. Check the skills and acceptance preferences. Leave ordinary mode on for a first run, or enable **Mad Run** for the recovery options below. Select **Start cruise** or **Start Mad Run**. The first saved round opens in history. Check the branch and recorded status there.

These model choices follow this cruise through recovery without changing project settings. Another account of the same agent inherits its role model. A different agent uses its own settings. Keep secrets out of model IDs and labels. The agent can choose checks to suit the task. A failed check requires attention before committing. Autopilot never pushes.

![Choosing a time window and role models, then checking the first local commit](../assets/autopilot.gif)

*Windows desktop with simulated agents.*

## Choose what to work on next

Suppose OpenCode fixes the file viewer and Codex notices that closing it loses keyboard focus. Once the reviewed change is committed, open **Notes and suggestions** in the cruise record. The preview shows one possible next step. Expand it for the round, agent, role and evidence.

- Choose **Consider first** to prioritize one suggestion. Your own instructions still take precedence.
- Choose **Put on hold** to exclude it from upcoming planning. **Return to queue** makes it eligible again. Changes apply to the next round that has yet to start.
- Leave it alone to let the planner decide. It checks the goal, project notes, recent commits and completed work. It can choose a different task or stop. No extra model request is needed to collect suggestions.

The queue keeps up to six suggestions for at most three subsequent rounds. Changes to a referenced path can retire an observation sooner. A handoff or restart keeps the same planning snapshot. Only the chosen evidence follows the task into implementation and review. Check the round and report for its source. After a cruise ends, you can copy remaining suggestions into another task.

## Review a cruise

1. A horse icon means a cruise is running for this project. The panel favors an active run for the current project on this page. Open a record to follow a specific cruise. Open **Cruise details** for its ID. Expand a round to find its worktree, branch, run ID and any local commit.
2. While it runs, open **Add to the next round** or **Notes and suggestions**. Enter a priority, constraint or exclusion and choose **Add**. Reorder, hold, requeue or withdraw notes as needed. Up to 12 notes of 400 characters each can stay on the list. Each round takes the next available priority once. Constraints and exclusions remain active until you hold or remove them. Inclusion records delivery. Check the report for results and choose **Return to queue** to submit a priority again. A reviewed read-only task is counted as completed for the same snapshot, without an empty commit.
3. Open the grouped entry in the sidebar or **Cruise report** in Autopilot. Review outstanding items and expand completed work for checks, review notes and local diffs. Open supported files as committed, even if the working file has changed. Unavailable Git objects and missing records limit the evidence.
4. Choose **Play cruise timeline** or jump to a timestamp. A successful relay requires a reply. A quota probe with no recovery evidence remains unconfirmed. Old runs can have partial histories. **Plan next cruise** prepares another editable draft. Check remaining notes before starting.

- The saddle shows the active agent or a custom agent's initial. The caption distinguishes implementation from repairs. A probe, handoff or reconnect does not count as another repair. Local checks and commits use the Ekiden mark.
- Mad Run shows the retry reason, next candidate, stage and expected retry time when known. A planning stage that never started cannot begin after the deadline. Signing in or opening a session without submitting a request does not start the round. An unconfirmed process stop blocks automatic replay, even during a preflight probe.
- The horse slows when a valid quota window has less than 25% remaining. The initial reading comes from the handoff. Live readings must match the project and agent. Unknown or expired readings are ignored. At the deadline the active round can finish.
- Filter by status, project or an absolute workspace path. The history identifies each round's worktree and distinguishes commits, normal completion with no work, rejected reviews, failed checks and edits that need inspection.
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

Closing the panel or quitting the app leaves a detached cruise running. To stop it, open its project and cruise history, clear filters and go to the first page. Choose **Stop cruise** and confirm. Existing commits and unfinished files remain. The animation pause button only pauses movement.

## Keep or revise a delivery

- **On-time delivery** keeps the last eligible local commit made by the deadline. A later success appears separately. **Save a copy** creates a fresh folder outside the project from committed files, even if the working copy has changed. Git history and uncommitted files stay in the project. Links, submodules, oversized files and unsupported paths can prevent export. Agent-selected checks are labeled separately from passing configured commands.
- Mad Run records repeated failures, returns to prior checkouts and repeated actionable review blocks. A later executor can see failed approaches. Expand a result to see who replied at each stage, including agents whose checks failed. A count combines consecutive replies by the same agent in the same role. Older records without reply events show successful attempts only. An uncertain stop still needs attention.
- Choose **Play results** for a timeline of committed documents, file differences and available evidence. Recorded desktop steps appear only for an exact matching build. Long reports start with highlights. Switch to all clips for the full timeline. Pause and choose **Mark for revision** to drag an area and describe a change. **Plan a follow-up** puts the position and note into an editable draft.

### Undo one objective

1. Choose **… → Undo this objective** on a result. Select the rounds and files. Review the preview, later commits affecting those files, conflicts and project rules.
2. If a file will be removed, check potential references by file and line. The scan covers common relative JavaScript and TypeScript imports, document links and asset paths. Inspect dynamic imports, aliases and behavior separately.
3. Optionally select **Run project checks too**. Review the commands before running them with your local permissions in a temporary worktree. A change to the branch, workspace, checks or rules requires a new preview.
4. Confirm only after reviewing the result. Ekiden adds a new local commit to a clean branch. Inspect it under [Source control](./git.md). The original commits remain in history.

[Set project checks](./acceptance.md) · [Run a cruise from the CLI](../cli/autopilot.md) · [Configure recovery](../cli/recovery.md)
