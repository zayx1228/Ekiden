# Autopilot from the command line

[CLI guide](../CLI.md) · [简体中文](./autopilot.zh-CN.md)

Start from a clean Git worktree on a local branch with an existing commit. The [desktop form](../guide/autopilot.md#start-a-cruise) can supply a goal and separate role models. These are saved with the cruise. Supervision, cancellation and recovery use the same runtime as the CLI.

## Start a cruise

A cruise can spend provider quota, change files and make local commits. Check the goal and roles first. Run `git status` in the target project to confirm the worktree is clean.

Build and validate the [example](../../examples/autopilot.json) in the Ekiden checkout. An explicit `--config` replaces the project’s `ekiden.json`. This example allows 7,200 seconds per round and leaves the objective open. To use your project’s roles, commands and `autopilotFocus`, review that configuration and omit `--config examples/autopilot.json` from the launch command.

```sh
pnpm build
node dist/cli.js doctor --config-only --config examples/autopilot.json
```

Replace `../my-project` with your project path. Start with one round.

```sh
node dist/cli.js autopilot --cwd ../my-project --config examples/autopilot.json --for 5h --max-rounds 1
```

### Optional overnight cruise

Inspect the changes, review verdict and quota first. Run this separate command only when you want a new 24-hour Mad Run.

```sh
node dist/cli.js autopilot --cwd ../my-project --config examples/autopilot.json --for 24h --mad-run
```

`--for` limits when a new round may start. The active round can finish review and commit within its own timeout. An omitted `timeoutSeconds` defaults to 900 seconds. Stop with `Ctrl+C` or run `node dist/cli.js cancel CRUISE_ID` in a second terminal, replacing `CRUISE_ID` with the cruise ID or any of its round IDs.

Append `--collaborate` for [live collaboration](../guide/autopilot.md#live-collaboration) in either mode. This opts into extra model calls. Open the same project and state directory in the desktop app for live guidance and command approvals. The CLI cannot grant approval.

## What each round reads

Set `autopilotFocus` to restrict planning to a project goal, such as improving conversation switching. All three roles see it. Scope changes which tasks are eligible and grants no extra permissions.

Every round reads `docs/HANDOFF.md` (falling back to `README.md`), the 15 most recent commit subjects and the objectives already delivered during that cruise. One independently reviewable step runs at a time. Changing an ID or whitespace alone cannot repeat delivered work. A genuinely different objective or acceptance criterion can qualify.

After a local commit, the planner can also see up to six observations from the last three rounds. A planner may cite a provided `suggestionId` on one subtask. Implementation and review receive only the selected evidence. A new agent sees the same snapshot after recovery. User priorities and exclusions still apply. See [Choose what to work on next](../guide/autopilot.md#choose-what-to-work-on-next).

The planner can return `{"subtasks":[]}` when the goal is met or evidence is insufficient. Malformed plans fail. A round with no actual changes cannot create an empty commit.

## Read cruise progress

`pnpm start status --cruises` shows the latest round per cruise. `pnpm start status --cruise-history CRUISE_ID` shows individual rounds. Both accept `--status`, `--limit` and `--offset`. Filter the list by `--workspace <absolute-path>` or history by `--with-commit`. Both queries are read-only, including on older state directories.

Add `--json` to inspect the identifiers and counters. `cruiseId` groups the rounds. `runId` identifies one round for `status`, `logs` or `resume`. In the list, `completedRounds` counts the rounds completed **before** the latest one. For example, after a successful first round, `round` can be `1`, `completedRounds` can be `0`, `status` can be `succeeded` and `commits` can be `1`. Use the history to check individual outcomes and commit hashes.

To request a stop, run `pnpm start cancel CRUISE_ID`. Follow [recovery and failover](./recovery.md) for a worker exit, connection failure or exhausted account.

## Choosing checks and accepting work

A cruise needs no package manager, test script or `testCommands` entry. The agent decides whether to verify the deliverable. It can inspect a slide deck, check a document, or run suitable checks within the permissions of its tools. It should report what it did or why no check was necessary. An agent-directed round records `agent` and does not claim a command passed.

- A worker can request the project's optional `testCommands` by writing `RUN_CHECKS` alone on the first line. Only the configured argument arrays can run through this route. If an agent's own check still fails, it reports `CHECK_FAILED` on the first line with an explanation.
- An outstanding failure prevents a commit. A read-only reviewer must return a standalone `PASS` on the first line. Ekiden checks for actual implementation changes and verifies the branch, HEAD and reviewed worktree fingerprint before making a local commit. There is no automatic push.

An explicit `BLOCK` ends an ordinary cruise. In Mad Run the following options stay within the current workspace lease and time limit.

- When evidence alone is missing, the reviewer can put `VERIFY_ONLY` on the second line after `BLOCK` and explain what is missing. Mad Run collects evidence once per round, including for a read-only investigation or after an edit. It runs the trusted checks and `autopilotEvidenceCommands`, then submits the original findings, exit codes and bounded output for fresh review. A later edit invalidates the results. An unresolved evidence request leaves the round unapproved and can trigger [independent continuation](./recovery.md#isolate-failed-work).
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
