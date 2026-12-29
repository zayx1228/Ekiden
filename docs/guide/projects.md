# Settings, projects and local data

[User guide](../DESKTOP.md) · [简体中文](./projects.zh-CN.md)

Use **Settings** at the bottom of the sidebar or press `Ctrl+,` (`⌘,` on Mac). Changes apply to open windows and stay in the local Ekiden profile. Use ↑ and ↓ to switch sections or Home and End to jump to the first or last section.

## Find a setting

- **General** lets you choose English, Simplified Chinese or the system language, select a light or dark theme, change the send shortcut and choose whether to reopen the most recent project. Changing languages preserves drafts, selections and unsaved files. User content, paths, agent output and original logs keep their own language.
- **Projects** shows full paths and lets you restore or remove a listing.
- **Team** stores [role and model choices](./agents.md#save-and-use-a-team) and [performance feedback](./agents.md#agent-recommendations).
- **Acceptance** manages [project rules and desktop scenarios](./acceptance.md).
- **Skills** manages [instructions and assignments](./skills.md). **MCP** shows [local tool declarations](./skills.md#mcp-inventory).
- **Privacy** shows local storage usage and registered accounts. Expand **Storage location** for paths. Use **Show in folder** to locate local data. Inspect [data retention](../../PRIVACY.md) or [report a security issue privately](../../SECURITY.md).

## Check a build or update

Open **Settings → About** and expand **What’s new** to read the release notes. **Copy version info** includes the version, build and revision when known, platform and architecture. You can paste it into a bug report. **Product site and guide** opens the local bilingual manual in your browser. The guides, examples and changelog work without a network connection.

**Check for updates** contacts GitHub only when you ask. No GitHub login is needed. Versions are compared numerically. Build numbers only order releases of the same version from the same repository. Local builds have no release number.

When moving from another distribution, stop active tasks, close the app and back up the entire state folder listed under **Settings → Privacy → Storage location**. Install the official public release manually once. Open it with the same OS account and verify your projects, chats and account list before resuming work. Do not run both clients against the same data at once.

1. Read the [upgrade notes](../../CHANGELOG.md), download the same package type you use now and [verify its checksum](./quickstart.md#installation).
2. Let active work finish. Close all copies of Ekiden before backing up the [state directory](#where-local-data-lives).
3. **Windows installer** users run the newer `Ekiden-windows-x64-setup.exe` and open Ekiden from Start. **Windows portable** users extract the complete ZIP into a new folder and run its `Ekiden.exe`. On **Mac**, extract and replace `Ekiden.app` in Applications.
4. Check the build number in **Settings → About** and confirm your projects and history are available before resuming work.

## Archive, restore or remove a project

Save your edits and stop the project's terminal and running tasks first. Manage an open project in its own window.

| Action | How to do it | What changes |
| --- | --- | --- |
| Hide a project | Right-click the project in the sidebar or open its **…** menu and choose **Archive project**. | Hides it from the sidebar and startup. |
| Show it again | Open **Settings → Projects → Archived projects** and choose **Restore**. | Returns the project to the sidebar. |
| Forget the listing | In **Settings → Projects** choose **Remove from list** for a visible or archived entry. Check the full path and confirm. | Removes the listing. Reopen the same folder to recover chats and drafts. |

All three actions preserve files, branches, worktrees, history and preferences. Press `Esc` or choose **Cancel** in a confirmation to leave the entry alone. To hide just one conversation, use its [chat menu](./chats.md#manage-conversations).

## Where local data lives

Desktop and CLI share a state directory for history, drafts and account preferences. Windows uses `%LOCALAPPDATA%\ekiden`. macOS and Linux use `$XDG_STATE_HOME/ekiden` or `~/.local/state/ekiden`. Set `EKIDEN_STATE_DIR` before starting the app or pass `--state-dir` before the CLI subcommand. Keep this directory outside the project. Treat logs and account folders as private.

[Manage chats](./chats.md#manage-conversations) · [Manage accounts](./accounts.md) · [Keyboard shortcuts](./shortcuts.md)
