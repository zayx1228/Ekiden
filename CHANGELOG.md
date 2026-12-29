# Ekiden changelog

[简体中文](./CHANGELOG.zh-CN.md) · [Downloads](https://github.com/zayx1228/Ekiden/releases) · [Release process](./docs/MAINTAINERS.md)

The version identifies a set of changes. Each desktop build also has a unique number and commit. This history stays in Git when older downloads rotate out.

## 0.7.2

- Give Autopilot a goal and a time limit. Review a feature map, run work in dependency order and check each change before the next feature starts.
- At a confirmed rate limit, an eligible backup can pick up the patch and review notes. Cruise reports keep skipped work and remaining checks visible even when the last round succeeds.
- Project chat starts with read-only planning. Ask a question, hand off a plan for editing or change direction mid-turn. Ekiden confirms that the previous executor has stopped before it replans.
- Find project actions in the sidebar, start a cruise from a draft and open the evidence behind a review. Settings group teams, checks and privacy controls by task.
- Watch a 40-second desktop demo or replay the search regression in the bilingual guide. The examples use simulated agents and rate limits with real Git commits and checks.
- Before upgrading, let tasks finish, close Ekiden and back up the entire state folder. Check your configured agents and project commands before starting a cruise.

## 0.7.1

- Choose Discuss for a read-only plan, then Implement plan to edit the handoff. One task runs your configured checks and an independent review, then stops without committing.
- The chat lead and implementer are separate choices. Follow-up questions keep the original result available for review. If the files have changed, check them again before accepting.
- In Autopilot and Mad Run, enable live collaboration to guide the writer while the coordinator checks details. Supported agents can ask for one-time command approval. Live collaboration can use additional quota.
- Reopen a cruise draft in the same window and branch to recover your settings. After a confirmed stop, resume from the checkpoint with a fresh approval for any required command.
- Before upgrading, stop active tasks, quit Ekiden and back up the state directory. Keep your existing projects and settings.

## 0.7.0

- Identify agents by letter badges across the desktop and website. Open Credits and licenses from About for software notices and source downloads.
- Coordinate planning, implementation and review in a single chat. Workers can ask the coordinator a question and receive guidance while a task is running.
- Review terminal commands in the desktop app, including requests from a delegated agent. Approvals apply to one command at a time.
- Check for official releases without a GitHub login. When switching from an earlier distribution, stop active tasks, close the app, back up the state folder and install this release manually.

## 0.6.1

- Start with a single agent. The welcome screen helps you find missing tools, check again after installation and reach account setup before opening a project.
- Check the release for your edition on demand. Version numbers take priority over build numbers across repositories. Public builds can check without signing in to GitHub.
- Search the bilingual guide from the desktop, follow a handoff and find the package for your platform. The guide also works offline.
- Desktop releases now include the matching FFmpeg source and Electron patch as a separate archive.

## 0.6.0

- In Settings → Privacy & security, preview a diagnostic summary and choose whether to copy it. The report omits messages, file paths, account names and raw logs.
- Message search keeps your keyboard selection when background tasks update. Changing the project or query clears previous results.
- Desktop downloads now keep the latest successful build of each of the three most recent product versions. Before switching versions, stop all writers and back up your state directory. Older clients may not understand newer data.
- The local database checks its format during upgrade. If a newer version is required, use a compatible Ekiden build or restore a matching backup before writing.
- The bilingual guides separate a single cruise from long runs and clarify installation and updates. Project configuration now has editor suggestions and a guide to connecting new agents.

## 0.5.1

- In Routing and collaboration, choose Auto and As needed to change the preferred planner, implementer and reviewer for the current chat. In Solo, select a primary agent or let Ekiden pick one per message.
- The routing menu and model settings now show the same role preferences. Switching modes keeps your choices. Applying model settings preserves the models and reasoning levels of agents that are temporarily unavailable.
- Sending a message keeps the agent and settings selected when you pressed Send, even if the agent list changes while Ekiden saves the draft.

## 0.5.0

- Press Ctrl+K (⌘K on Mac) to find messages in the current project or check tasks across projects. Approvals and unconfirmed stops come first. Ctrl+Shift+P (⇧⌘P on Mac) opens Actions.
- Choose Copy chat from the conversation menu to review and edit Markdown before copying. A branch includes its own replies and only the source messages up to the branch point.
- Switching projects during a send preserves new drafts and clears the submitted message. File references stay with the chat and worktree that opened them.
- Save again while a write is in progress to queue the latest requested version. Later edits stay unsaved. Unchanged files retain their cursor and undo history after an agent finishes.
- Git now checks the staged content you reviewed, including submodule pointers. Refresh if the staged changes or branch have changed.
- Autopilot respects the deadline when login or session setup fails before the first request. An unconfirmed process stop blocks automatic retries. Logs and handoff excerpts mask more credential formats.
- After updating, remove duplicate Codex login directories from account pools. Select manual-only skills again in new branches and edit any saved teams that used them. These skills are unavailable to saved tools and Autopilot.

## 0.4.0

- Autopilot can follow up on issues found during implementation and review. See the evidence, prioritize a suggestion or put it on hold. The next planner checks the original goal before choosing work.
- A new agent can pick up the selected evidence after a handoff or restart. Suggestions expire after three planning rounds and cannot bypass the review or deadline.
- Desktop chats can suggest a next message. Tab fills an editable draft and Esc dismisses it. Change this in Settings → General. Optional Codex sampling uses extra quota.
- Desktop builds now include a readable third-party notice file. macOS also ships the Electron and Chromium license files in the app resources.
- Packages omit test fixtures, source maps and native helpers for other platforms. ZCode and Augment Code now use simple letter icons.

## 0.3.0

- Install Ekiden for your Windows account with the new x64 installer or keep using the portable ZIP. The installer adds a Start menu entry and leaves your desktop shortcuts alone.
- Close Ekiden before switching builds. Uninstalling from Windows Settings keeps your local history, settings and projects.

## 0.2.0

- Branch from a completed reply and continue with another agent. Later messages stay in the original chat. Files stay in place.
- Check installed builds and copy version details in Settings. Review local data, permissions and account handoffs before you send.
- Find bilingual task guides, agent compatibility and reproducible examples together in the offline product site.
- Upgrade notes · Close earlier clients before opening the new build. The first launch migrates local chat metadata. Back up the state directory while all tasks are stopped if you may need to revert.

## 0.1.0

- Launch reviewed Autopilot rounds with recovery and account failover.
- Switch agents in one chat, review handoffs and manage skills, teams and worktrees.
- Make trial outputs, inspect source data and save reusable tools. Windows and Apple Silicon downloads ship together.

Builds 10–12 introduced in-app confirmations, consolidated reconnect and account handling, and reorganized the guides.
