# Desktop interaction plan

[Desktop guide](./DESKTOP.md) · [Roadmap](./DEVELOPMENT_ROADMAP.md) · [Current handoff](./HANDOFF.md)

Use three everyday scenarios for acceptance. Open a project, deliver a change and inspect an overnight cruise. Draw on [Codex project and conversation navigation](https://developers.openai.com/codex/app/features/) while keeping Ekiden's cross-agent collaboration, subscription quotas and Autopilot. Pick one independently deliverable scenario per round.

## First screen

- Without a project, make opening an existing project the primary action. Offer creation and recent projects nearby. Keep the screen usable after cancelling the system picker. Preserve unavailable entries with a reason.
- In a new project conversation, group project name, branch and composer slightly above center in a column about 780 px wide. Avoid a large gap between title and composer. Keep the layout steady as users type multiple lines, add references and open menus. Dock the composer after the first message.
- Follow system light and dark themes. Separate the sidebar with a subtle border and use blue for selection and primary actions. Keep icons, focus rings, line heights, hover and selection states consistent. Use the Ekiden ribbon mark. The desktop UI prioritizes Chinese, with concrete verbs and hints describing outcomes.

## Navigation and input

- Place new chat, search and open project at the top of the sidebar. Group conversations and activity by project. Collapse recent chats by default. Put Autopilot and quota in the top bar, models and roles by the composer. Remove redundant controls. Icon-only actions retain readable labels and shortcuts. Narrow drawers leave editing space usable.
- Project and conversation search support arrow keys, Enter, Escape and focus restoration. Show the destination when switching projects. Preserve drafts, scroll offsets, worktrees and tabs.
- Distinguish execution location, agent and model. Explain automatic choices, eligible agents and how to resolve missing permissions. Respect IME composition, Enter to send and Shift+Enter for a line break. Support search, insertion, undo and return to the composer for @ references.

## From execution to delivery

- Give users a clear next action when sending, queued, running, awaiting approval, switching quota pools, failed, paused or complete. Stop only the current task. Keep failed input and prevent replay until a stop is confirmed. Direct users to background tasks requiring attention in the project and conversation lists.
- Preserve reading position in long replies. Offer a return to the bottom for new messages. Confirm code copies, collapse long tool output and keep useful error summaries. After viewing a diff, file or terminal, return to the original conversation and position.
- In the explorer, support the mouse and keyboard for files, folders and blank space. Keep drafts safe across moves and deletes. Highlight syntax, the active line and matching names in the editor.
- Connect cruise creation, preflight, confirmation, monitoring, cancellation and recovery. Show workspace, branch, duration, role choices, models, candidates and scope before starting. Let the agents choose checks appropriate to the task. Reuse CLI supervision so closing the window leaves a detached cruise running. Filter history by project and status. Distinguish finishing an active round after the deadline, isolated work, quota waits and pending confirmation. Link commits to rounds and diffs.
- Preserve read-only review, protected branches, provider authorizations, quota restrictions and workspace isolation. Confirm destructive operations with a clear scope. Dismissing a prompt grants no approval.

## Acceptance

Check normal, empty, failed and cancelled paths. Exercise 1360×860, 1024×720, 760×600 and the minimum 720×580. Look for clipping under zoom, incorrect Tab order, Escape handling, focus restoration, long Chinese names and unexplained disabled controls. Cover behavior with unit tests and inspect key screens in compiled Electron. Separate automated results from checks that still require a real user.
