# Accounts and quotas

[User guide](../DESKTOP.md) · [简体中文](./accounts.zh-CN.md)

Select the gauge in the top bar to open **Accounts and quotas**. On smaller windows the panel temporarily hides the sidebar. Press `Esc` to return to the previous layout. Each account shows the remaining quota and reset time reported by its tool. The panel refreshes once a minute except during authorization or name editing. Autopilot uses the readings of the account running the current stage.

Only connect accounts you are authorized to use. Follow each provider’s account, plan and quota rules. Keep credentials private. After a confirmed limit, failover requires a stopped attempt and a safe retry point. Check the task history if the outcome is uncertain.

## Sign in and add another account

For tools supporting sign-in, click **Sign in**, confirm the account and workspace and compare any device code with the panel. Ekiden refreshes the quota after authorization. You can close the panel or cancel sign-in. The wait times out after five minutes.

- **OpenCode** may list Go models before Console is connected. Choose a workspace with a Go subscription. If the quota is still missing, confirm the subscription for that workspace.
- **Codex** uses the local CLI's ChatGPT sign-in. Confirm the account in your browser.
- **Claude Code** requires a directly executable `claude` and the recommended `["npx", "@agentclientprotocol/claude-agent-acp"]` under `agents.claude` with no environment overrides. Only Claude subscription sign-in is supported. The CLI does not report a percentage. Handoff requires a recognized limit error and a safe point for replay.
- **Other agents** expose what their adapters support. The panel describes missing configuration, permission errors and timeouts. Unknown quota does not imply exhaustion.

## Manage multiple accounts

1. Use **Add account**, give the account a recognizable name and select **Continue sign-in**. In the browser, confirm you are authorizing a different account. Each tool supports up to 12 accounts including its original default.
2. New accounts go first. **Manage → Set as preferred** moves an account to the top without reordering the others. The default account uses the CLI's original environment. Renaming an account preserves its identity.
3. **Automatic quota failover** is enabled by default. Confirmed exhaustion or rate limiting tries the remaining accounts in order before switching agents. With handoff disabled, only the preferred local account is selected. Explicit project accounts for Autopilot still apply. Check the routing record or cruise history for the actual account. **Available** reflects the last reading.
4. Projects and CLIs sharing a state directory share these settings. Reordering affects new turns, workflows and cruises. Active tasks retain their original order. Removing an account only removes its registration. Login files and provider sessions remain. Keep accounts registered until all tasks using them have finished, including tasks awaiting recovery.

Use only independent subscriptions you are authorized to use under the provider's terms. Signing in twice to one account adds no quota. Names appear in local logs. Keep passwords and tokens out of names. New account directories live under `accounts` in the state directory, which should stay outside the repository.

When combining local accounts with project configuration, point each Codex entry at a distinct `CODEX_HOME`. Ekiden checks the resolved directories on launch and recovery. Different directories can still share a subscription.

## Check the order of a handoff

Suppose you have two Codex accounts and configured ZCode as a backup reviewer for Autopilot.

| Availability | Who reviews the change |
| --- | --- |
| The preferred account is available | Codex account A |
| A has hit its limit and B is available | Codex account B |
| Both accounts have hit their limits | ZCode |
| A recovers during Auto-recovery | The current agent finishes its work. Ekiden tries A first at the next eligible stage. |

You can configure the backup order in a [saved team](./agents.md#save-and-use-a-team) or the [project configuration](../cli/recovery.md#role-and-account-failover). A missing quota reading alone never triggers failover. Two tools may share a billing pool. Reaching a limit on one can affect both.

## Check a missing model or quota

If quota appears before the models, refresh the catalog under **Model settings**. Chat settings show the preferred account. The cruise picker looks first for a usable catalog from a signed-in account without a confirmed limit. If all are limited you can still prepare a team using an available catalog. Check the actual account in the run record.

Each CLI handles sign-in and credentials in a separate terminal process. Ekiden leaves your workbench terminal available and keeps sign-in output and device codes out of the logs. Signing in does not retry previous tasks.

[Choose fallback agents](./agents.md#save-and-use-a-team) · [Auto-recovery and interruptions](./autopilot.md#auto-recovery-and-interruptions)
