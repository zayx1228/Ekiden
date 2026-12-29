# Autopilot from the command line

[CLI guide](../CLI.md) · [简体中文](./autopilot.zh-CN.md)

The [desktop form](../guide/autopilot.md#start-a-cruise) and CLI use the same scheduler, checkpoints and recovery rules. Try [a scripted local cruise](../../examples/README.md#run-an-example-offline) without using provider quota.

## Start a cruise

Use a local branch with at least one commit. Check `git status`, agent roles and the commands in the project configuration. A real run may consume quota, edit files and create local commits. Use a clean checkout or start a separate worktree.

In an Ekiden source checkout, build and validate the example configuration.

```sh
pnpm build
node dist/cli.js doctor --config-only --config examples/autopilot.json
```

Replace `../my-project` with your Git project. Start with a single round and a concrete goal. Without `--config` the project provides the agents, commands and `autopilotFocus`.

```sh
node dist/cli.js autopilot --cwd ../my-project --for 1h --max-rounds 1 --worktree --task "Fix stale search results after clearing the field" --acceptance "Keep keyboard navigation and test a late response"
```

- `--task` sets the cruise goal (1–4,000 characters). `--acceptance` adds criteria (1–800 characters). Both travel through planning, implementation, repair and review. Omit sensitive values. Arguments can appear in terminal history. Without an explicit goal, Ekiden uses project context to select work.
- `--worktree` starts from the current commit with the project configuration. Uncommitted edits stay in the original folder. The result remains on a separate local branch. Check any configured `autopilotWorktreeSetup` commands first.
- Add `--require-checks` to require configured `testCommands` after changes, including repairs. If no suite exists the request fails. Review all commands first. The flag can add a requirement and cannot relax a saved project rule.
- `--config examples/autopilot.json` replaces the project configuration. The [example](../../examples/autopilot.json) sets a 7,200-second round timeout and an auto-recovery repair limit of two per provider per round. It supplies no `testCommands`. Keep the project configuration to use its tests.

### Use a feature map

Give Ekiden a `--task` and configure at least one trusted `testCommands` entry in the project’s `ekiden.json`. For a goal with several testable outcomes, the planner can propose a `feature_map` in its normal planning turn. Simple tasks and older planners can still use ordinary subtasks. Live collaboration and auto-recovery are optional.

To choose the scope yourself, adapt [examples/feature-map.json](../../examples/feature-map.json) and run a new cruise. Resolve the file path from the shell’s working directory, even with `--cwd`. For the search example, a Node project could use `"testCommands": [["node", "--test", "search.test.mjs"]]`. Run the suite first and verify it exercises the intended behavior.

```sh
node dist/cli.js autopilot --cwd ../my-project --for 1h --max-rounds 4 --worktree --task "Clear the search on Escape. Ignore late results. Keep keyboard navigation." --acceptance "Test a late response after clearing the input." --feature-map examples/feature-map.json
```

The sample lists `race` first. Its dependency on `escape` makes `escape` the only valid first step. For a newly proposed map Ekiden picks the first ready entry. For an imported or saved map the planner chooses one ready ID per round, for example `{"feature_id":"escape"}`. Only verified prerequisites unlock dependents. The map stays fixed across rounds and recovery.

Use a local UTF-8 JSON file up to 64 KiB. Supply an array or an object containing only `feature_map`. The validated compact array must fit in 16 KiB and contain 1–32 items. Each item accepts only these fields.

| Field | Rule |
| --- | --- |
| `id` | Unique, 1–48 characters. Begin with a letter or digit, then use letters, digits, `.`, `_` or `-`. |
| `objective` | 1–400 characters. Objectives must differ after normalizing case and whitespace. |
| `dependencies` | Optional array of up to 16 distinct IDs in the map. Cycles and self-references are invalid. |
| `acceptanceCriteria` | 1–8 distinct, observable results of 1–240 characters each. |

Keep text on one line. Omit credentials, private paths, commands and status fields. The map cannot add commands or mark work complete. Once active, it requires the configured suite after edits and repairs and for verification without edits, even if you omit `--require-checks`. See [how review verifies each feature](#verify-the-whole-map).

### Optional overnight cruise

Inspect the changes, review verdict and quota first. Run this separate command only when you want a new 24-hour cruise with auto-recovery.

```sh
node dist/cli.js autopilot --cwd ../my-project --config examples/autopilot.json --for 24h --mad-run
```

`--for` limits when a new round may start. The active round can finish review and commit within its own timeout. An omitted `timeoutSeconds` defaults to 900 seconds. During an active step, `status RUN_ID` shows the estimated time left in this round when available. Planning, work, checks, repairs and review share this timer. Wait for a confirmed stop before resuming. Stop with `Ctrl+C` or run `node dist/cli.js cancel CRUISE_ID` in a second terminal, replacing `CRUISE_ID` with the cruise ID or any of its round IDs.

Append `--collaborate` for [live collaboration](../guide/autopilot.md#live-collaboration) in either mode. This opts into extra model calls. Open the same project and state directory in the desktop app for live guidance and command approvals. The CLI cannot grant approval.

Use `--unattended` to disable interactive command approvals during implementation, repairs and recovery. Add `--collaborate` if you also want live coordination. Each adapter’s sandbox stays in place. Configured setup and checks still run as selected. A mandatory decision, permission failure or uncertain stop can still end the run.

In unattended mode, reports to a sleeping coordinator are briefly grouped. If the writer finishes in that interval, Ekiden records the report without starting a new turn. A connected coordinator gets updates immediately. Once the writer returns, Ekiden asks the coordinator to finish, stops accepting new inspections and waits for everyone to stop before checks and independent review.

With `--unattended`, the terminal keeps team messages, routing, warnings and checks. It collapses consecutive identical progress events and omits streamed fragments of collaborator replies. Use `ekiden logs RUN_ID --event delegate-output` to inspect those fragments. Recovery keeps the same display mode.

## What each round reads

With an explicit goal, a planner that supports isolated read-only tools can inspect relevant source and test files during planning. Other adapters receive an instruction to use available read-only tools only when `--task`, `--collaborate` and `--unattended` are all set. Otherwise they rely on the supplied evidence. Planning authorizes no writes, commands, network access or delegation. A capable adapter also isolates review of a feature map.

Set `autopilotFocus` to restrict planning to a project goal, such as improving conversation switching. All three roles see it. Scope changes which tasks are eligible and grants no extra permissions.

Every round reads `docs/HANDOFF.md` (falling back to `README.md`), the 15 most recent commit subjects and the objectives already delivered during that cruise. One independently reviewable step runs at a time. Changing an ID or whitespace alone cannot repeat delivered work. A genuinely different objective or acceptance criterion can qualify.

After a local commit, the planner can also see up to six observations from the last three rounds. A planner may cite a provided `suggestionId` on one subtask. Implementation and review receive only the selected evidence. A new agent sees the same snapshot after recovery. User priorities and exclusions still apply. See [Choose what to work on next](../guide/autopilot.md#choose-what-to-work-on-next).

Outside a map, the planner can return `{"subtasks":[]}` to stop. A malformed plan fails. An empty plan selects no work and verifies nothing. With a goal or acceptance criteria and no previously completed step, the round is `unverified` and the cruise exits with code `1` (`goal unverified`). Exploration without either input can end normally with `no work`. An empty plan cannot finish a pending map.

A matching reviewed commit from the immediately preceding round on the same branch carries its commit ID and verification mode forward. Only a shared explicit goal allows a safe objective summary. When the goal and `--acceptance` are unchanged, it also carries the numbers of manual checks and missing observations. The next round uses them as reminders. Each new revision needs its own verification.

A planner can return `{"subtasks":[],"needsInput":"Should clearing search keep the filters?"}`. A reviewer can pause with three lines containing `BLOCK`, `NEEDS_INPUT` and one question. Auto-recovery waits for your choice.

### Answer in the same round

Check the run ID, question number and deadline in `status`. Replace `RUN_ID` and `1` with the displayed values.

```sh
pnpm start status RUN_ID
pnpm start resume RUN_ID --answer "1=Keep the filters and clear only the search term."
```

Before the original deadline, the latest round can resume at planning or review if the branch, commit and files still match. A paused review keeps the existing changes and skips the completed implementation. A stale question number, expired request or uncertain stop blocks the answer. Never combine an answer with `--acknowledge-unknown`.

Write a complete decision on one line, up to 400 characters. The cruise accepts up to ten decisions. They stay in local state and reach agents in this and later rounds. Commands can also appear in shell history. Leave out sensitive information.

## Read cruise progress

Use the latest round ID to inspect the map and the cruise ID to trace earlier attempts.

```sh
pnpm start status RUN_ID
pnpm start status RUN_ID --json
pnpm start status --cruise-history CRUISE_ID
```

**Features** shows verified, pending and blocked counts, the active or next eligible ID, dependencies, criteria and commit evidence. In the detail JSON, inspect `features.items` and `features.complete`. Pending includes active, ready and waiting items. Verification without edits sets `unchanged` to `true` and creates no commit.

- A skipped or excluded item blocks its dependents. Auto-recovery (`--mad-run`) can continue eligible independent work after a confirmed stop. Inspect any preserved worktree. If any feature remains unverified or a user task is still queued at the deadline or round limit, the command exits with code `1`. Run `status RUN_ID --json` on the latest round to see `pendingTasks` when new requests have yet to be assigned. Held tasks and agent suggestions do not count. Cancellation returns `130`.
- A reviewer using isolated Codex or OpenCode tools must inspect the project successfully on this attempt. A missing tool receipt or numbered observation blocks the feature. Inspect the preserved files and use `resume RUN_ID` when offered to retry only the review. ACP commands have their own tool policies.
- A queued user task takes priority within the same limits. A distinct task leaves the map intact. If planning cannot select a step for it, [answer the question](#answer-in-the-same-round). Even at `2/2`, an unresolved follow-up can leave `features.complete` false.
- When offered after a confirmed stop, `pnpm start resume RUN_ID` rechecks the latest checkpoint and keeps the original deadline. A completed map with no queued work dispatches no more agents. To change scope or continue beyond the limits, inspect the delivery branch, then start a new cruise there with the revised goal and map. The new cruise verifies its own results.

When the CLI returns, start with **Local commits** and **Not delivered**. A commit lists its round, short Git ID and objective. Open checks use the original criterion numbers. A linked recheck can resolve one without a new commit. An unknown review still needs inspection.

Once the cruise has stopped, the CLI shows usage across all rounds. After closing the terminal, run `ekiden status RUN_ID` with the last round’s ID. **This round** covers that round alone. **Cruise usage** repeats the closing summary, including calls during failed or blocked rounds, handoffs and repairs. You can still see the earlier usage when the last round found no new task.

The token total reported by the tools already includes cached reads. Ekiden counts them once and makes no cost estimate. Missing rounds, call totals or cache readings are marked incomplete. Only confirmed numbers are shown. Older rounds, ordinary tasks and other projects omit the whole-cruise line. It also stays hidden during execution, automatic recovery or an unconfirmed stop.

When neither the goal nor the plan lists any criteria, the commit says **no acceptance criteria specified**. A missing delivery receipt leaves earlier open checks visible. Even for repeated objectives, only a verified handoff can update those checks. If a check number, its kind or the verification method conflicts with the original review, inspect the original record. A standalone read-only review lists its own open checks by round without attributing them to a different commit. If rounds are missing, inspect the available records with `status --cruise-history CRUISE_ID`.

For a failed round, use the printed `status RUN_ID`. A **preserved worktree** means a later round switched away from a modified checkout. A read-only failure may stay on the same checkout. Check that the earlier process stopped before resuming. An internal reconnect or switch of worktree keeps the cruise running.

`pnpm start status --cruises` shows the latest round per cruise. `pnpm start status --cruise-history CRUISE_ID` shows individual rounds. Both accept `--status`, `--limit` and `--offset`. Filter the list by `--workspace <absolute-path>` or history by `--with-commit`. Both queries are read-only, including on older state directories.

A successful last round can follow skipped work. The cruise list shows the recorded skipped count. Use `status RUN_ID` to see the totals through that round and open its history. The history shows each round’s own state, including **no work** for an empty plan. JSON and status filters use the execution state, including `unverified` for an unverified goal.

Add `--json` to inspect the identifiers and counters. `cruiseId` groups the rounds. `runId` identifies one round for `status`, `logs` or `resume`. In the list, `completedRounds` counts the rounds completed **before** the latest one. For example, after a successful first round, `round` can be `1`, `completedRounds` can be `0`, `status` can be `succeeded` and `commits` can be `1`. Use the history to check individual outcomes and commit hashes.

Use `pnpm start status RUN_ID` to check the last round. In `--json`, `succeeded` describes execution. The CLI shows **no work** when the planner found no independently verifiable improvement. No task was selected and no verification ran. In the attempt list, worktree setup describes environment preparation and does not count as project verification. During a new step, the previous review can confirm evidence for the preceding commit only. The current changes still need their own checks and review. A completed read-only recheck keeps its verification result and review evidence.

- **Stopped early.** If the cruise finished with no active worker, supervisor or queued note, check what remains unverified. A new goal needs a new cruise.
- **Deadline reached.** Planning can finish after the deadline. The report keeps the plan outcome and explains that no new round can start, even with queued notes. The round limit also applies to queued notes. If the deadline passed while waiting for quota before the first planning request, the closing message and status both show the deadline. Check the preserved work before starting a new cruise.
- **Round timed out.** The round used up its own timer. That remains the cause even if it stopped after the cruise deadline. Inspect the last attempt and workspace.
- **Repair failed.** Check the last repair and the workspace. The writer may have left the checkout unchanged, discarded the implementation or restored a rejected version. The earlier review and checks remain available for context.
- **Missing review verdict.** If the reviewer omitted a standalone `PASS` or `BLOCK`, check the preserved changes and use `resume RUN_ID` to retry review on the latest round. Address an explicit block before continuing.
- **Stop unconfirmed.** The workspace may still change. Inspect it and stop any remaining processes before using `resume RUN_ID --acknowledge-unknown`.

Decisions, cancellations, timeouts and failures each have their own guidance. The `autopilot` and `resume` commands show the reason and next step in the selected language. Ekiden translates its own messages, including failed corrections, and preserves user and agent text, raw logs, JSON and exit codes.

The report lists each open criterion by its number and text from the nonempty `--acceptance` lines, the reason (manual check or missing evidence) and the associated commit.

For example, if round 1 committed a change, round 2 flagged a manual check without changing files and round 3 returned an empty plan, round 3 shows the manual check and the commit from round 1. Consecutive read-only reviews update the list without creating another commit. If the latest linked review has no open criteria, the report says so separately. When an empty plan follows a committed delivery and its stored open-item lists are absent or empty, status can confirm the empty lists from that immediate delivery's linked review. Review replies stay in their original rounds.

The first review after a commit must link to that delivery. Later read-only reviews must cover the same version. A missing round, conflicting delivery record or change in goal, original acceptance text, branch, workspace root, starting commit or reviewed version leaves acceptance **unknown**. A commit count alone cannot identify a delivery. If the immediately preceding round's notes are missing, mismatched or conflict with its review, open criteria stay **unknown** instead of borrowing an older delivery. When the commit itself still matches, it remains visible (for example, without a shared `--task`). Use `pnpm start status --cruise-history CRUISE_ID` to find the original round, then check its `RUN_ID` with `status`.

`pnpm start status RUN_ID` shows a pending command decision, its expiry time and where to decide in the desktop app under **Live team**. The notice omits the command, requested directory, request ID and private reason. The run’s `CWD` still appears separately. Status grants no approval and replays no commands. The notice disappears after a decision, expiry, cancellation or stop.

`status RUN_ID` lists confirmed handoffs with the round, reply time when recorded, both agents and the reason for the switch. If an account name looks sensitive or falls outside the supported display formats, the handoff keeps the provider name and shows **Hidden** in place of the account name. Live members, executors, attempts and reconnect candidates follow the same rule for project account IDs. The stored record and `--json` output are unchanged.

During a repair, **Live team** shows who is connected. **Previous executor** and **Previous verification** describe the previous attempt. A repair handoff counts only after the replacement replies in the repair stage. Check review and acceptance separately. Retries by the same agent, replies in other stages and quota switches do not count as repair handoffs. Quota handoffs have their own label. A dispatch without a reply or a missing origin cannot confirm a handoff. Missing or truncated journey history is marked unconfirmed.

For a running live task, `status RUN_ID` lists verified members under **Live team**. Each member needs a live owner process and an ongoing attempt that matches the current stage. A stage change or cancellation invalidates the old connections. A member must reconnect to receive messages, even if the same stage starts again.

An agent can keep working while **live input unsupported** or **input paused** appears beside its name. Only a connected member with no pending message can receive another one. During a disconnect or reconnect, the member appears as **not connected** or disappears. Pending approvals are shown separately.

If the writer disconnects while the read-only coordinator remains online, **Attempts** keeps the writer’s name and shows **activity unconfirmed**. The coordinator retains its read-only role. The live summary omits message text, commands, working directories and approval IDs. The `--json` format is unchanged. The saved `activeAgent` identifies the assignment for recovery and cannot establish who is online.

To request a stop, run `pnpm start cancel CRUISE_ID`. Follow [recovery and failover](./recovery.md) for a worker exit, connection failure or exhausted account.

## Choosing checks and accepting work

A cruise without a feature map or mandatory suite can run without a package manager, test script or `testCommands` entry. The agent decides whether to verify the deliverable. It can inspect a slide deck, check a document, or run suitable checks within the permissions of its tools. It should report what it did or why no check was necessary. An agent-directed round records `agent` and does not claim a command passed.

- A worker can request the project's optional `testCommands` by writing `RUN_CHECKS` alone on the first line. Only the configured argument arrays can run through this route. If an agent's own check still fails, it reports `CHECK_FAILED` on the first line with an explanation.
- An outstanding failure prevents a commit. A read-only reviewer must return a standalone `PASS` on the first line. Ekiden checks for actual implementation changes and verifies the branch, HEAD and reviewed worktree fingerprint before making a local commit. There is no automatic push.

Use one nonempty line per condition in `--acceptance`. Without it, the report uses the current step’s criteria. In an ordinary round, after `PASS`, a reviewer can add lines such as `[A1] search.test.mjs covers late responses` and `[A2?] Exercise the arrow keys on a device`. `pnpm start status RUN_ID` distinguishes reviewer observations, manual checks and missing notes. On a later round without a new plan, it lists linked open conditions from the latest reliable review, including consecutive read-only reviews, with their original numbers, categories, commit and committing round, while the summary keeps execution success separate from pending acceptance. These annotations never count as successful commands or release a blocked change. A failed requirement or missing essential evidence calls for `BLOCK`.

### Verify the whole map

The suite and independent review must cover the same checkout. A bare `PASS`, a repeated placeholder or a manual check cannot verify a feature. Reviewers should report a concrete observation per condition, keeping each note within 400 characters and the entire reply under 16,000 characters.

- With `--acceptance`, use `[F1]`, `[F2]` and so on for the current feature’s criteria. Use `[A1]`, `[A2]` for the user’s nonempty lines. Earlier rounds may mark future work with `[A1?]`. Closing the map requires observations for all user lines.
- Without `--acceptance`, use `[A1]`, `[A2]` for the feature’s criteria.
- On the last runnable feature, recheck every earlier verified feature against the current files. Follow the map’s `integrationCheck` tags in declaration order. Each line needs the exact ID and a distinct result. Work added after the map also needs this integration review.

For the example command, a reviewer who actually observed these results could return the following final review.

```text
PASS
[F1] search.mjs discards the earlier request when the query has been cleared.
[A1] search.test.mjs resolves the old request after Escape and asserts an empty list.
[I1] escape The keyboard test confirms Escape clears the query and both arrows preserve it.
```

Missing observations block delivery. Inspect the saved changes and retry review with `pnpm start resume RUN_ID` when prompted. Ekiden checks the evidence format. Review the tests and observations yourself before accepting the result.

### Handle a blocking review

An explicit `BLOCK` requesting changes ends an ordinary cruise. In Auto-recovery the following options stay within the current workspace lease and time limit.

- When the reviewer lacks the tools to inspect required files, it can reply `BLOCK`, put `CANNOT_INSPECT` on the next line, then name the gap. The round stays unapproved. Ekiden preserves the checkout without rerunning checks or requesting a rewrite. Auto-recovery can move on to an independent task. A denied operation still stops execution.
- When a fresh check can supply missing command output, the reviewer can put `VERIFY_ONLY` on the second line after `BLOCK` and explain what is missing. Auto-recovery collects evidence once per round, including for a read-only investigation or after an edit. It runs the trusted checks and `autopilotEvidenceCommands`, then submits the original findings, exit codes and bounded output for fresh review. A later edit invalidates the results. An unresolved evidence request leaves the round unapproved and can trigger [independent continuation](./recovery.md#isolate-failed-work).
- A concrete defect allows a targeted correction, including a defect discovered after additional evidence. Another actionable block can pass to a different configured executor. A real change and another review are required. Failed checks still count toward the repair limit.
- An unclear block, unexpected workspace change or uncertain stop preserves the work for inspection. A further explicit block after correction may qualify for isolation.

Enabled [project rules](../guide/acceptance.md) from the same Ekiden state directory apply to new runs in this project. A suite rule requires the previously approved commands and project-relative working directory. Review any changes in **Settings → Acceptance** before starting a workflow or cruise. Preferences alone cannot certify a check.

The last eligible on-time commit gets a local `refs/ekiden/deliveries/<cruise-id>` reference when possible. Later commits remain in history. The desktop distinguishes the on-time version from a round that finished after the deadline and can export a copy without resetting the checkout.

Managed checks run only commands from the selected configuration. Plans, review text and documents cannot extend the list. Ekiden's own `ekiden.json` sets up isolated worktrees and provides a build check on request. When using `--config`, include any required setup and evidence commands in that file. For example, a pnpm project can use the following settings.

```json
{
  "autopilotWorktreeSetup": [["pnpm", "install", "--offline", "--frozen-lockfile"]],
  "autopilotEvidenceCommands": [["pnpm", "build"]]
}
```

[Configure roles and models](./configuration.md#models-and-roles) · [Review the delivery in the desktop app](../guide/autopilot.md#keep-or-revise-a-delivery)
