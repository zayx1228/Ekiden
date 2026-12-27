# Project configuration

[CLI guide](../CLI.md) · [简体中文](./configuration.zh-CN.md)

The default file is `ekiden.json` in the target project. An explicit `--config` reads only the named file. `EKIDEN_<ID>_BIN` overrides executable discovery, for example `EKIDEN_CODEX_BIN`.

Runs, drafts and logs are local to the current user. Windows uses `%LOCALAPPDATA%\ekiden`. macOS and Linux use `$XDG_STATE_HOME/ekiden` or `~/.local/state/ekiden`. Use the same state directory for the desktop app and CLI to share history and account preferences. Place `--state-dir <path>` before the subcommand to override it.

## Create and validate a project file

`pnpm start init --cwd ../my-project` creates the file. `--force` is required to replace an existing one. Initialization refreshes roles, coordinator and fallback order. Valid ACP declarations, model preferences, routing, accounts, scope and commands are preserved. Omitted fields use runtime defaults. Initialization probes agents without running project checks or worktree setup.

Command arrays and repair counts are checked separately. An invalid explicit timeout resets to 900 seconds. Check a damaged configuration with `doctor --config-only` before overwriting it. Conflicting declarations cannot launch tools.

```json
{
  "models": { "opencode": "opencode-go/deepseek-v4.1-flash" },
  "routes": { "debugging": "codex" },
  "fallback": ["codex", "opencode"],
  "standbyReviewer": "zcode",
  "autopilotFallbacks": {
    "plan": ["zcode", "antigravity"],
    "implement": ["codex"],
    "review": ["antigravity", "claude"]
  },
  "agents": { "gemini": { "command": ["npx", "@google/gemini-cli", "--acp"] } },
  "timeoutSeconds": 900,
  "testCommands": [["git", "diff", "--check"]]
}
```

Check the file before starting a task. This command reads configuration locally without invoking an agent.

```sh
pnpm start doctor --config-only --cwd ../my-project
```

## Models and roles

This example assigns three agents in `ekiden.json`.

```json
{
  "roles": { "plan": "codex", "implement": "opencode", "review": "zcode" },
  "models": {
    "opencode": "opencode-go/deepseek-v4.1-flash",
    "zcode": "deepseek-v4.1-flash"
  }
}
```

Run `pnpm start run --mode workflow --review always "Describe the task"` to send the plan and acceptance criteria to OpenCode, then pass implementation notes, changes and available evidence to ZCode. ZCode may also implement or serve as a fallback.

OpenCode and ZCode share quota when using the same Go account. `doctor` reports the percentage used. A quota stop on that pool excludes the other client until recovery. ZCode reports output and usage at the end of a batch turn.

Use provider IDs in `models` and `efforts`, for example `{"efforts":{"my-agent":"high"}}`. An OpenCode variant also requires a model. OpenCode prefers the default enabled Go model and ZCode prefers the valid local default for its Go provider. Each can fall back to the first catalog entry. An explicit invalid selection fails. Use `efforts.codex` and `efforts.opencode` for new settings. Ekiden reads `codexEffort` or `opencodeVariant` only when the corresponding entry is missing. Invalid explicit settings still fail validation.

## Connect an ACP agent

Native adapters handle Codex App Server, a private OpenCode v2 service and the ZCode batch CLI. Discovery checks `EKIDEN_<ID>_BIN`, then PATH and supported app bundles on macOS. A detected GUI app still needs a launchable CLI for dispatch.

Declare an ACP process in `ekiden.json` using its stdio JSON-RPC command.

```json
{
  "agents": {
    "my-agent": {
      "label": "My Agent",
      "command": ["my-agent-acp", "--stdio"]
    }
  }
}
```

- The `command` array contains the executable and arguments. `label` and `env` are optional.
- Optional `capabilities` include `shell` and `streaming`, both true by default, and `resumeSameModel`, false by default. Disable unavailable features. Turn on `resumeSameModel` if changing the model requires a fresh session.
- Set `"shellRequiresApproval": true` in `capabilities` for an agent that needs confirmation for each command. Automatic chat routing then considers it for terminal tasks only in writable desktop turns with approval available. Ekiden declines its ACP execution requests without confirmation, even with `"permission": "allow"`. This setting cannot sandbox tools that run outside ACP.
- Permission requests are denied by default. A desktop primary can ask for one-off approval for an explicit command with `allow_once`. Set `"permission": "deny"` for unconditional denial. Reserve `"permission": "allow"` for trusted tools and projects because it allows non-interactive execution. Planning and review deny permission requests.
- Use the new ID with `--agent my-agent`, `roles`, `fallback` or `routes`. `doctor` checks version, sign-in and the model catalog.
- Installed catalog CLIs such as Cursor, Kiro, Antigravity (`agy acp`) and Goose register when available on PATH. Runners such as `npx` can download packages and require an explicit declaration.
- ACP model and effort choices come from `model` and `thought_level` options in `session/new`. Choose them in the desktop settings or set `models` and `efforts` by agent ID.

Use `--task-type debugging` to activate a matching route. Ekiden never infers a test command from `package.json` when `testCommands` is omitted.

[Configure account failover](./recovery.md#role-and-account-failover) · [Choose Autopilot checks](./autopilot.md#choosing-checks-and-accepting-work)
