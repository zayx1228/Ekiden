# Troubleshooting

[User guide](../DESKTOP.md) · [简体中文](./troubleshooting.zh-CN.md)

Start with the symptom. Before retrying work that could change files, check the current project, worktree and task status. If a stop is unconfirmed, verify the previous process has exited first.

## Download and installation

| Symptom | What to try |
| --- | --- |
| GitHub returns 404 or cloning says repository not found | Check the [release page](https://github.com/zayx1228/Ekiden/releases/latest) and the repository name. A new repository may have no published release yet. |
| Windows has no desktop shortcut | Open the installer edition from Start. For the portable edition, extract the entire ZIP before running `Ekiden.exe`. |
| The checksum differs | Stop. Match the filename and build for the app and `SHA256SUMS`. Download again and [repeat the comparison](./quickstart.md#installation). If it still differs, [report it privately](../../SECURITY.md). |
| Windows shows an unknown publisher or macOS blocks launch | Read the [signing status](../../SECURITY.md#code-signing-policy). Stop if you cannot verify the source. Keep system protections on. Ask your administrator on a managed device or [build from source](../../README.md#installation) where permitted. |

## Running from source

- **Command not found.** Start a new terminal and check `git --version`, `node --version` and `pnpm --version`. Desktop installation does not add a global `ekiden` command. In a source checkout, run `pnpm build` then `pnpm start doctor`. In the app, open **Accounts and quotas** in the top bar.
- **Dependency or Electron download failed.** Check Node.js 24 LTS and the [pinned pnpm version](../../README.md#installation). Verify access to the npm registry and GitHub Releases under your network policy. Once connected, retry `pnpm install --frozen-lockfile` in the checkout. If only the Electron binary is missing, run `pnpm exec install-electron` followed by `pnpm desktop`.
- **Missing `dist/cli.js`.** Run `pnpm build` in the Ekiden folder containing `package.json`. Pass your target project with `--cwd`. Quote paths containing spaces.

## Agents and models

| Symptom | What to try |
| --- | --- |
| The agent is missing | Run its CLI in a terminal and confirm you are signed in. Restart Ekiden after installing tools. Check **Accounts and quotas** and [ACP setup](../cli/configuration.md#connect-an-acp-agent) or [Mac search paths](#macos). |
| The model is missing or marked unavailable | Check the selected account and workspace. Refresh the model list. Update the CLI or select a listed model. A quota reading can arrive before a model catalog. |
| No quota percentage appears | Check the subscription in the provider's own tool. Some agents only report a limit when reached. See [account support](./accounts.md). |

## Conversations and files

| Symptom | What to try |
| --- | --- |
| The branch action is missing | Hover over a successful agent reply or focus it with `Tab`. Use **Load earlier messages** at the top to reach an older reply. [Branching guide](./branching.md) |
| The new chat sees a file that changed later | It shares the current checkout unless you choose a separate [worktree](./worktrees.md). Check the branch and path above the composer. |
| The agent seems to have forgotten earlier messages | Inspect the transfer details. Long history can be shortened. A [custom handoff](./chats.md#control-the-handoff) can also limit the history sent to the agent. |
| A draft will not save, or a branch will not switch | Protect the draft first. Compare with the disk copy, close affected files, then check Git operations and other worktrees. |
| Results or chats appear to be missing | Check the selected project, branch, worktree, filters, archived entries and state directory. In Quick task check `Results/`. In Autopilot expand the round to see its actual checkout. |

## Autopilot

| Symptom | What to try |
| --- | --- |
| A cruise cannot start | Use a local branch with at least one commit. Commit or set aside existing edits yourself. Check the selected roles and any changed acceptance commands, then recheck the project. |
| The time window ended but work continues | Check whether the active round is finishing. Use **Stop cruise** to cancel. Pausing the animation or closing the app leaves the worker running. |
| A cruise stopped or appears to be waiting | Open [Cruise report](./autopilot.md#review-a-cruise). Check the latest event, the reason for waiting and the active worktree before using [recovery commands](../cli/recovery.md). |

## Ask for help safely

Open **Settings → Privacy & security → Preview diagnostics**. From a built source checkout, use `pnpm start status --diagnostics` for the environment. Use `pnpm start status RUN_ID --diagnostics` for a specific run, replacing `RUN_ID` with its ID. The summary already uses JSON. Adding `--json` still returns only the summary.

Review the summary and remove private details before posting steps, expected behavior and actual results in [Q&A](https://github.com/zayx1228/Ekiden/discussions/categories/q-a). Keep raw `status RUN_ID --json` records, full logs and account directories local. Keep tokens and project contents out of screenshots. See [Privacy](../../PRIVACY.md) and [report security issues privately](../../SECURITY.md).

## macOS

**Agents.** Sign in through the provider CLI or [declare an ACP command](../cli/configuration.md#connect-an-acp-agent). Ekiden checks common Homebrew paths, `~/.local/bin`, `~/.opencode/bin` and supported bundles under `/Applications` and `~/Applications`. When launching `Contents/MacOS/Ekiden` from a shell you can set `EKIDEN_CODEX_BIN` or `EKIDEN_OPENCODE_BIN` to an absolute path. Restart the app after installing or updating tools.

**Data and distribution.** Desktop and CLI share `~/.local/state/ekiden` by default. Use `EKIDEN_STATE_DIR` to select another [state directory](../cli/configuration.md). The app uses an ad hoc signature and has no Developer ID notarization.

[Keyboard shortcuts](./shortcuts.md) · [Local data](./projects.md#where-local-data-lives) · [CLI diagnostics](../CLI.md)
