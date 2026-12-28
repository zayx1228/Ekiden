# Your data and permissions in Ekiden

[简体中文](./PRIVACY.zh-CN.md) · [User guide](./docs/DESKTOP.md) · [Report a concern](./SECURITY.md)

Ekiden stores its working records on your device. Agents can use hosted models, send files to their providers, run programs and consume quota. Open **Settings → Privacy & security** to inspect the actual state folder, database size and configured account order policy. Opening that panel reads local metadata only.

## Before sharing a task

| When | What may be used | What you can control |
| --- | --- | --- |
| Sending a message | The chosen agent gets the request and eligible history. A handoff can include the goal, constraints, answers, worker feedback, checks and current Git paths. A compatible native session can contain information retained by that provider. | Check the recipient. Use **Review handoff** for an edited excerpt, explicit skills or a fresh session with history omitted. Recheck referenced files and annotations. |
| Branching a chat | Ekiden starts a new provider session with eligible context through the selected reply. Later turns stay in the original. Files on disk, project rules and global skills can still reflect later changes. | Use a separate worktree for edits. A worktree shares repository metadata. A branch cannot revoke content already sent. |
| Switching, delegating or failing over | Another agent or authorized account can receive task material. Team and cruise roles may use different providers. | Check the role queues and account order before starting. **Solo** disables external delegation and provider fallback in chat. Manage account failover separately. |
| Live collaboration | Participants have separate sessions. Tasks, constraints, explicit reports and guidance can cross providers. Some messages appear in run logs. The round stores activity counts and up to four recent delivered writer instructions explicitly shared for review. This may include a different provider. Pending approvals use local SQLite and are removed on completion. Database journals may retain data. | Opt in per cruise. Keep secrets out of messages. Verify commands and directories and decline unexpected requests. |
| Follow-up suggestions | Ekiden can store a suggested message locally with the reply. Inline suggestions use the original request. Opt-in Codex sampling sends an extra request on that thread and can consume quota. Provider history may retain the underlying output. | Open **Settings → General → Follow-up suggestions**. A preview is never sent as your message until you send the draft. |
| Autopilot observations | After a reviewed commit, the next planner can receive a short objective, evidence, acceptance criteria, relative paths and the commit ID. These can cross provider boundaries. Snapshots stay in local history even after queue expiration. | Check the team before starting. Use **Notes and suggestions** to hold a suggestion for future rounds. |
| Opening a project | Agent commands, skills, hooks, terminal processes, project checks and service declarations can involve local executables. Tools may have your user permissions. | Trust the repository and review configuration before opening it. Read-only requests and confirmations depend on adapter support. A countdown is not a hard limit on a running turn. |
| Using Quick task | Ekiden copies chosen files to a task folder. A model may read working copies and create results. An annotation may include a screenshot. | Share only permitted material. Use **Position only** for annotations and check the draft before sending. |
| Managing skills and MCP | Discovery reads local manifests and configuration. Imported skills include instructions and a source path. Selected skill text and resource locations can travel to a provider. The MCP list is an inventory. | Review imported text and bindings. Inspect tools available to the receiving agent independently. |
| Signing in and checking updates | Agent tools manage sign-in. For the official OpenCode Go profile in ZCode, Ekiden reads its local key and sends an authenticated usage request directly to `opencode.ai`. This request contains no project files or chat text. Custom endpoints are excluded and redirects are refused. Account preferences store labels, order and local identifiers. **Check for updates** requests release metadata from GitHub on demand. This request sends no account credentials. | No provider account is needed for the bundled site. Update checks are manual. Opening external links uses your browser. Never share sign-in folders. |

## What stays on this computer

| Location | Contents and lifetime |
| --- | --- |
| State directory | `runs.sqlite` and its companion files hold requests, replies, task options, project paths, drafts, attempts, settings, skill snapshots and checkpoints. Logs and saved interaction images may include private content. Configuration can contain sensitive values. Treat the whole directory as sensitive. |
| Agent profiles | Native tools keep their own session and login data. Separately managed account folders can be inside Ekiden's state directory. Removing an account from the list leaves the sign-in files and any remote sessions intact. |
| Project and task folders | Working files, Git history, Quick task copies, results, exported deliveries and independent worktrees remain until separately removed. |
| Other locations | Electron's application profile, temporary files, system backups and your clipboard can hold additional data. Model providers control their own retention. |

The default directory is `%LOCALAPPDATA%\ekiden` on Windows and `$XDG_STATE_HOME/ekiden` or `~/.local/state/ekiden` on macOS and Linux. `EKIDEN_STATE_DIR` and the CLI's `--state-dir` can change it. The displayed database size covers SQLite plus its WAL and shared memory files only. Keep the state directory outside shared folders and repositories. Use OS account permissions and disk protection. Do not assume database encryption or complete log redaction.

## Back up, reset or remove records

1. Stop cruises and foreground tasks, including detached or recovering workers. Check for unconfirmed stops. Save unsent drafts and uncommitted work. Review [worktrees](./docs/guide/worktrees.md) before moving anything. Some live under the state directory. Removing them can lose changes.
2. In **Settings → Privacy & security** locate the state directory. Close every Ekiden window and CLI process using it. With all writers stopped, protect a backup of the whole directory. For a restore, close all writers again, retain the current copy and restore the complete matching backup to its original path. Preserve account and worktree paths.
3. To start empty without removing data, use a fresh `EKIDEN_STATE_DIR`. Archiving or removing a project only changes its visibility. There is no per-chat permanent erase command. Avoid editing SQLite or deleting individual journal files.
4. For full local removal, first export anything you need. Stop login recovery if configured, sign out and revoke access at each provider, resolve worktrees and close all processes. Remove only the verified Ekiden state and application profiles you intend to discard. Review copies in other task folders, exports, the clipboard and backups separately. This cannot erase provider records, remote repositories or copies held by others.

## Share a diagnostic summary

Open **Settings → Privacy & security → Preview diagnostics**. Check the text before selecting **Copy summary**. It includes software versions, platform and architecture. When available it also shows the latest task in this workspace by status, stage, verification, failure category, attempt count and unconfirmed stops. Ekiden does not upload the report. Your clipboard can keep copies.

From a [built source checkout](./docs/CLI.md), run `pnpm start status --diagnostics` to preview JSON. For a specific run, replace `RUN_ID` in `pnpm start status RUN_ID --diagnostics` with the run ID. Only the listed fields can appear. Neither surface includes messages, paths, agents, accounts, commands, session IDs or credentials. **Copy version info** remains available under **About Ekiden** for a smaller report.

Keep raw `status --json` and `logs` output private. They can contain conversations, configuration values and other sensitive material.
