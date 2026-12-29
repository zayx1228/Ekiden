# Ekiden command line

[简体中文](./CLI.zh-CN.md) · [User guide](./DESKTOP.md) · [Install from source](../README.md#installation)

Run `pnpm install --frozen-lockfile` and `pnpm build` in the Ekiden checkout. The examples use `pnpm start` to run `node dist/cli.js`. Add `--help` after a subcommand to see its options.

Try `pnpm example:cruise` first. Four local stand-ins demonstrate a blocked review, a handoff and one real commit in a temporary repository, with no accounts. For your own project, start with [Autopilot](./cli/autopilot.md) to set the goal, criteria and deadline.

| Goal | Guide |
| --- | --- |
| Repeat until a deadline | [Autopilot](./cli/autopilot.md) · [Progress](./cli/autopilot.md#read-cruise-progress) · [Checks](./cli/autopilot.md#choosing-checks-and-accepting-work) |
| Handle a quota limit or an interruption | [Recovery and failover](./cli/recovery.md) · [Windows sign-in recovery](./cli/recovery.md#windows-sign-in-recovery) |
| Run a defined change through review | [Explicit workflows](./cli/workflows.md) |
| Ask a question or try another approach | [First chat](#first-conversation) · [Branch from a reply](#branch-from-a-reply) |
| Select tools and models | [Project configuration](./cli/configuration.md) · [Connect ACP](./cli/configuration.md#connect-an-acp-agent) |
| Inspect or stop local work | [Run commands](#inspect-or-stop-a-run) · [Terminal dashboard](#terminal-dashboard) |

## First conversation

Sign in to your agents through their own CLIs. Replace `../my-project` with a local Git project. Planning, execution and progress reviews each use the corresponding provider's quota.

```powershell
pnpm start doctor --cwd ../my-project
```

Default chat needs a planner with restricted tools. Confirm that a compatible Codex or OpenCode CLI is installed and signed in.

```sh
pnpm start run --cwd ../my-project "Explain the entry point without making changes."
```

To continue, replace `RUN_ID` with the ID printed by the first turn.

```sh
pnpm start run --cwd ../my-project --continue RUN_ID "How does that entry point load settings?"
```

## Correct a turn in progress

By default, each `run` message starts with a read-only planner. Questions and code explanations can end there. Small changes go straight from a brief plan to the executor. A complex plan also lists steps, paths, verification commands and triggers for replanning. A proposed command grants no permission. Chat labels checks reported by the executor. Use a [staged workflow](./cli/workflows.md) or [Autopilot](./cli/autopilot.md) for project commands and independent review.

While a turn is running, open a second terminal using the same state directory. Replace `RUN_ID` with the printed run ID and `ATTEMPT_ID` with `steer.attemptId` from the status output.

```sh
pnpm start status RUN_ID --json
pnpm start steer RUN_ID "Keep keyboard controls and test clearing search." --attempt ATTEMPT_ID --cwd ../my-project
```

The `steer` field appears when the current call can accept a correction. Old IDs and other projects are rejected. Once a message is queued, Ekiden requests a stop. After confirmation, the planner gets the observed changes, failed checks and new instructions. Check `run.orchestration` for the stage, current plan and review history.

## Branch from a reply

Use `--fork` with the run ID of a successful chat turn in this project. The command creates a separate chat and sends its first message. The source chat can have newer turns. Its later messages stay out of the branch.

```sh
pnpm start run --cwd ../my-project --fork RUN_ID "Explore a different approach. Leave the files unchanged."
```

Continue the new branch using the ID it just printed in place of `NEW_RUN_ID`.

```sh
pnpm start run --cwd ../my-project --continue NEW_RUN_ID "Compare the tradeoffs."
```

Use one of `--fork` and `--continue` per command in the default `agent` mode. `--continue` requires the latest available turn. Add `--agent <id>` to switch providers. The first branch message starts a fresh session without rolling back files. See [what a branch inherits](./guide/branching.md#what-carries-over).

## Check the environment and sign-in

| Goal | Command |
| --- | --- |
| Check Node.js and SQLite | `pnpm env:check` |
| Validate configuration offline | `pnpm start doctor --config-only --config examples/ekiden.json` |
| Inspect sign-in and quota status | `pnpm start doctor` |
| Choose project roles | `pnpm start init --wizard --cwd ../my-project` |
| List recent runs | `pnpm start status` |
| Watch local runs without quota probes | `pnpm start tui --cwd ../my-project --no-quota` |

`doctor --config-only --cwd ../my-project` reads configuration without starting agents or accessing the network. Use `--config <file>` to name a file or `--json` for script output. Missing files, invalid JSON, bad fields and unknown agent references produce a nonzero exit status. Invalid JSON is reported without quoting the file.

`doctor` probes locally launchable agents for version, authentication, model catalogs and available quota windows. It also lists ACP entries and launch commands for opt-in runners. ZCode reads the rolling, weekly and monthly windows for its configured OpenCode Go key. `init` assigns roles, a coordinator and fallbacks from the signed-in candidates. Use `--wizard` in an interactive terminal to confirm the assignments.

Codex also reads `model` and `model_reasoning_effort` from `~/.codex/config.toml`. A local default can be tried even if App Server omits it from `model/list`. The provider may still reject it. Update an outdated CLI or set `EKIDEN_CODEX_BIN` to the executable you want.

## Control routing

Automatic chat uses the project's planning and implementation roles. A task route can prioritize the agent answering a question or executing a plan. A team restricts each role to its own candidates. A turn stops if no eligible planner can restrict its tools. See [how Ekiden selects agents](./guide/agents.md).

- `--agent <id>` chooses a preferred agent for this chat. A missing installation causes an error. If the agent lacks read-only planning, a configured `fallback` can plan and the preferred agent can still execute. Use `--agent auto` to restore automatic selection.
- `--solo` starts a direct session without automatic planning, delegation or cross-agent fallback. Follow-ups with `--continue` keep this mode. Start a new chat to return to managed turns.
- `--task-type` and `--difficulty` override local classification for one turn. Usage totals include reported worker usage. Some providers report late or omit usage entirely.
- `pnpm start status <id>` shows the selected agent, reason and handoff mode. `--agent auto` selects a conversational primary. `--mode auto` controls the [staged workflow](./cli/workflows.md).

## Language and skills

Run `pnpm start --lang zh-CN --help` or `pnpm start --lang en doctor --runtime-only`. The command-line option takes precedence over `EKIDEN_LANGUAGE` and the language saved in **Settings → General** for the selected `--state-dir`. Use `system` to follow the OS. Help can read existing preferences without creating a database. Commands, flags, JSON keys, user input and third-party output retain their original spelling.

Chat, explicit workflows and Autopilot use the [skill assignments](./guide/skills.md) from the same local profile. Inspect global and project assignments before starting a run with another provider.

## Inspect or stop a run

`RUN_ID` identifies a turn or workflow. `CRUISE_ID` identifies a cruise across multiple rounds. Confirm the previous attempt has stopped before resuming any task.

| Action | Command |
| --- | --- |
| Inspect a turn | `pnpm start status RUN_ID --json` |
| Read events | `pnpm start logs RUN_ID` |
| List rounds | `pnpm start status --cruise-history CRUISE_ID` |
| Request a stop | `pnpm start cancel RUN_ID` or `pnpm start cancel CRUISE_ID` |
| Resume eligible work | `pnpm start resume RUN_ID` |
| Check Windows sign-in recovery | `pnpm start recovery status` |

### Share a diagnostic summary

Use `pnpm start status --diagnostics` for the environment alone. For one turn, replace `RUN_ID` in `pnpm start status RUN_ID --diagnostics` with its ID. Preview the summary locally, remove anything private and share only what helps reproduce the issue.

Keep the raw output from `status RUN_ID --json` and full logs local. They can contain private material. When `--diagnostics` is present, the CLI always prints the summary, even with `--json`. See [Privacy](../PRIVACY.md).

## Terminal dashboard

```powershell
pnpm build
pnpm start tui --cwd ../my-project
```

The dashboard shows the worktree, branch, recent tasks and active model. During checks and after completion, it shows the last recorded model. With no runs, it shows configured roles and models.

- Use `↑` and `↓` to browse, `A` to follow the active run, `P` to pause or resume refresh, `R` for a manual refresh and `Q` to quit. Repeated refreshes during an outstanding probe are combined.
- Status refreshes every second. Quota refreshes every minute and displays the remaining percentage, with bars and reset countdowns on wide screens.
- `--once` prints a snapshot. `--no-quota` skips provider probes. Select the same state directory as the run, for example `pnpm start --state-dir ../local/state tui --no-quota`.

The dashboard draws on the workspace and quota views in [Orca](https://github.com/stablyai/orca) and keyboard navigation in [orcatui](https://github.com/lhjnano/orcatui).
