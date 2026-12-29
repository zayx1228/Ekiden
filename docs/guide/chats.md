# Conversations and handoffs

[User guide](../DESKTOP.md) · [简体中文](./chats.zh-CN.md)

## Choose a way to work

Choose a mode above the composer. Switching modes keeps the draft. **Use in cruise** opens the setup form for review before starting. A reminder on the project home screen takes you back to an approval, a paused task or a result waiting for review. Opening a reminder never starts work.

| Mode | When to use it |
| --- | --- |
| **Chat** | Start with a read-only answer or plan. An executor makes changes and returns blockers to the planner. |
| **Read-only** | Ask for a read-only analysis or plan. |
| **One task** | Plan a change, implement it, run configured checks and get an independent review. Ekiden then stops without committing. |
| **[Use in cruise](./autopilot.md)** | Work through a goal for a set time, with a local commit for each eligible reviewed change. |

**One task** sends the current draft. To continue from the last answer, choose **Use previous plan**. Expand the plan to edit it or remove it while keeping your own notes. A hidden reference stays out of chat messages.

By default, role assignments determine who implements the change. Picking a primary agent in chat leaves that choice open. Picking an implementer in **One task** applies only to that task. The planner and reviewer still use their assigned roles. Check the project commands and working directory before allowing them. Checks may run again after a repair or review.

### Review one task

Expand **Implementation and review** to inspect the record. **View current changes** and file previews show the workspace now. The summary describes the checkout at completion, including any pre-existing changes. After follow-up questions, choose **Ready for review** above the composer to return to that delivery. **Request changes** includes the original request. Add what needs to change before sending.

The reviewer can check how many commands received approval in each subtask’s last successful implementation attempt. If the first command appears verbatim in the task and fits within 512 characters, the reviewer can also check the matching text, project root, available workspace comparison at approval and any matching tool success receipt. The receipt excludes shell output. Project checks still run separately.

After a passing review, **Accept result** checks that the workspace still matches the checkpoint. Without configured checks, **Accept manually** leaves the task unverified. Acceptance records local feedback for role suggestions. It never commits or pushes. Select **Accepted** to withdraw the feedback.

## Continue a conversation

| What do you want to change? | Choose |
| --- | --- |
| Who answers next | [Switch agents](#switch-agents) in the same chat. |
| How the current request proceeds | [Check the plan or send a correction](#work-together-in-one-reply). |
| Where the conversation continues | [Branch from an earlier reply](./branching.md). Both versions stay available. |
| What the next agent receives | [Review the handoff](#control-the-handoff) and edit the excerpt. |
| The files an agent can edit independently | [Use a separate worktree](./worktrees.md). |
| Start without any chat history | Select **New chat**. |

## Use a suggested follow-up

Follow-up suggestions are available for native replies such as Solo chat. Managed planning, execution and progress reviews skip suggestions and any separate sampling call.

After a successful reply, a useful next question may appear in faint text in the empty composer. Press `Tab` or click the Tab hint to fill a draft. Edit it and send it yourself. Press `Esc` or start typing to dismiss it. Switching agents in the same chat preserves the preview. A new branch starts without it. Existing drafts take priority.

Open **Settings → General → Follow-up suggestions**. **With the reply** asks for an optional line in the same response. **Off** stops asking for suggestions. **Codex (extra usage)** requests a separate suggestion from the same Codex conversation and can use additional quota. Unsupported Codex versions, unavailable quota or a timeout can leave the composer empty. Other agents keep using the original reply. These options apply to chat only.

## Switch agents

1. Ask your first question. When the reply finishes, stay in the chat and open **Primary agent** under the composer.
2. Choose an agent for the next message or use **Auto-select** and [set your role preferences](./agents.md). For a specific model, open **Plan first → Model settings** and choose **Apply to chat**.
3. Send the follow-up and expand its routing record. Switch back the same way. If you have both agents installed, try these messages on a project with a Markdown table of contents.

| Agent | Message |
| --- | --- |
| Codex | Find out why the table of contents breaks on empty headings. Leave the code unchanged for now. |
| OpenCode · DeepSeek | Implement that fix and add a test for a heading containing only spaces. |
| Codex | Review the changes against the original issue. What did we miss? |

Expand the routing record to check the planner, executor, model, quota and reported usage including cache reads. If your chosen agent cannot restrict its planning tools, only configured backups can take that role. Without an eligible planner, the turn stops.

| Transfer | What the agent receives |
| --- | --- |
| New chat | The first request in a chat with no previous turns. |
| Native session | The new message in a compatible session for this chat. |
| History transferred | A fresh session with eligible local history. Long histories indicate omissions. |
| Custom handoff | The excerpts you selected and the new message. If you omit history, only the new message is sent. |
| Incremental sync | Messages since this agent last took a turn in this chat. |
| Context rebuilt | The previous session could not be resumed. A fresh session receives the available history for this chat. |

A [branch](./branching.md) starts with the available history through the selected reply. You can narrow it further. Later turns on the source side stay out of the branch.

## Work together in one reply

**Chat** defaults to **Plan first**. Each message starts with a read-only planner. Install a version of Codex or OpenCode that supports tool isolation. Even when one agent fills both roles, planning always starts in a separate session with no write, terminal or delegation tools.

| Your message | What happens |
| --- | --- |
| Why do old results reappear when I clear search? | The planner inspects the code, answers and ends the turn. |
| Change the placeholder to “Search projects”. | A short plan goes straight to the executor. |
| Refactor search state, fix the race and add a regression test. | Expand **Implementation plan** for steps, files, planned checks and triggers for replanning. The executor works within existing tool permissions. |

![A scripted agent follows an expanded plan as the user drafts a keyboard requirement](../assets/chat-planning-en.png)

After building from source, try [`pnpm example:chat`](../../examples/README.md#run-an-example-offline) for a live correction and a revised plan offline.

Before a full plan or a new handoff after execution, Ekiden checks that this planner made a successful read, directory listing or search. A log line or an earlier attempt cannot supply that record. An empty directory or a search with no matches still counts as an inspection.

One chat carries the relevant history, request and plan across roles. Only a compatible execution session can resume. Each workspace has one writer. Planning, execution and progress reviews each use provider quota. Use [separate worktrees](./worktrees.md) for independent changes in parallel.

### Guide work in progress

When **Send and replan** appears, type a correction such as “Keep arrow navigation and preserve the search API.” Your message stays in the turn. Pending command approvals expire. After a confirmed stop, the planner receives the observed edits, progress and outstanding checks. If the interruption left no complete report, it must inspect the checkout first. You can draft during transitions. An unconfirmed stop prevents another writer from starting in that workspace.

A blocker, interface mismatch, failed verification or an edit outside the planned file list brings work back to the planner. Plans longer than three steps are divided into passes of up to three steps. Each revision allows up to two automatic returns for problems and three progress reviews. At the limit, inspect the files and activity before continuing. If an essential decision is missing, answer the planner's question to continue.

If you need time, say “Stop working. Wait for my confirmation.” After an intervening explanation, say “Continue the original task” to pick up outstanding checks. “Keep explaining” stays in the discussion. A no-delegation restriction follows the interrupted work.

**Check the outcome.** Chat labels checks reported by the executor. To request an exact check, write “Run `pnpm test`”. A different passing command leaves the request unverified. Inspect the files and results if an expected edit or required check is missing. Choose **One task** or [Autopilot](./autopilot.md) for project commands run by Ekiden and independent review.

**Solo** goes directly to one native agent, skipping automatic planning and cross-agent fallback. Use **Read-only** for enforced read-only access. Custom handoffs and Quick tasks have separate access rules. **Additional requests** in **One task** reach only the active implementer and grant no command permissions.

## Control the handoff

Choose **Implement plan** below the latest reply or **One task → Use previous plan** to edit the same reference. The reply’s **…** menu offers **Read-only review** and **Choose recipient**. Check the recipient, scope and draft before sending.

When a discussion asks for a plan without edits, the draft can list that request separately as discussion context. Check file limits, assignments and acceptance criteria. If you previously ruled out terminal commands and now need one, expand the reference and specify what you allow.

1. In an existing chat, open **Review handoff** in the collaboration menu. Pick the recipient and inspect the original goal, constraints, recent requests, skill versions and available tool information.
2. Edit the excerpts, or choose **Omit history and skills** to send only the new request. Review referenced files and annotations too. Local detection can miss private content.
3. If needed, select **Request read-only access**. Choose **Apply to next message**, check the draft and send. This starts a fresh native session with the selected provider for that turn. Later context begins at this boundary. The old local conversation stays available.

Read-only access depends on the receiving agent. Limiting the excerpts does not change native tools or workspace permissions. A cruise has its own roles and permissions.

## Manage conversations

Press `Ctrl+K` (`⌘K` on Mac) or select **Search**. Use ↑ and ↓ to choose a result, `Enter` to open it and `Esc` to return to the previous panel.

| Search in | What you can find |
| --- | --- |
| Chat | Project names and conversation titles, including archived chats. |
| Text | Type a phrase to find questions and replies in the current project's 300 most recent eligible turns. Select one of the 40 newest matches to jump to the question or reply. The search runs locally and skips archived chats, removed worktrees, drafts and tool logs. A shared prefix appears under its original chat. |
| Tasks | See approvals, uncertain stops, deliveries awaiting acceptance and running work across projects. The title bar prioritizes urgent requests. Select a reminder to open its project or the task list. Opening a task never grants permission or starts another run. |
| Actions | Create or open a project. Find files, source control, models or a settings page. `Ctrl+Shift+P` (`⇧⌘P` on Mac) opens Actions directly. |

The top arrows move between chats in a window. `Ctrl+B` toggles the sidebar. Pinned chats appear above the projects. **Recent chats** works across projects.

To take notes elsewhere, open the chat's project, wait for the reply to finish and choose **… → Copy chat…**. Review the Markdown, remove any sensitive text, then choose **Copy Markdown**. This includes earlier pages of questions and replies, even when collapsed. A branch includes its inherited prefix and its own replies. Drafts, predictions and separate tool logs stay out. The preview is an editable copy. The original stays intact.

Right-click a conversation or use the menu on its row or title. Renaming preserves the original request. Archived conversations remain searchable. Use **Archived** to browse them and **Restore chat** to continue. Wait for a running task to stop before archiving. A completed review with a `BLOCK` result can be archived or followed up immediately.

While a reply streams you can switch chats, stop the turn or type the next draft. Only the submitted draft clears. Scroll up during a long response to keep your position. Return to the bottom to resume following new content. Copy individual code blocks or expand tool output to inspect an error.

## Permissions and interruptions

- **Review a command.** An orange dot indicates an approval request. Check the agent, full command and working directory. Choose **Allow once** or **Deny**. It expires after two minutes, cancellation or window close. One-click approvals are limited to supported commands in writable desktop turns. Refusal preserves any final reply and prevents retries through other agents.
- **Approval scope.** A supported executor or direct agent can request one-time approval in a writable chat. The implementer in **One task** can also ask during implementation or repair. In [live cruises](./autopilot.md#live-collaboration), respond in cruise history. Read-only roles receive no command approval from this control. Configured project checks follow their own approval rules.
- **Stop a turn.** Select **Stop response** in that chat. Check its status and the files that already changed. Closing a project window requests cancellation of its foreground chats. [Stop a cruise](./autopilot.md#auto-recovery-and-interruptions) separately.
- **Recover a paused task.** If the stop is uncertain, check the actual agent processes, workspace and logs first. Use **Confirm stopped** only once no writer remains. For a paused workflow, choose **Resume task** when offered. Terminal commands need fresh approval. To try another approach and keep the option to resume a paused One task run, choose **New draft**. Sending a new message in the same chat supersedes the checkpoint.

[Choose models and roles](./agents.md) · [Manage skills](./skills.md) · [Troubleshoot a stopped task](./troubleshooting.md)
