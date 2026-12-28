# Conversations and handoffs

[User guide](../DESKTOP.md) · [简体中文](./chats.zh-CN.md)

## Choose a way to work

Write the goal once in a project chat. Switching modes keeps the draft. A reminder on the project home screen takes you back to an approval, a paused task or a result waiting for review. Opening a reminder never starts work.

| Mode | When to use it |
| --- | --- |
| **Chat & edit** | Ask follow-up questions or make changes. The primary can delegate when allowed. |
| **Discuss** | Ask for a read-only analysis or plan. |
| **One task** | Plan a change, implement it, run configured checks and get an independent review. Ekiden then stops without committing. |
| **[Autopilot](./autopilot.md)** | Work through a goal for a set time, with a local commit for each eligible reviewed change. |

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
| Who helps with the current request | [Delegate part of the work](#work-together-in-one-reply). |
| Where the conversation continues | [Branch from an earlier reply](./branching.md). Both versions stay available. |
| What the next agent receives | [Review the handoff](#control-the-handoff) and edit the excerpt. |
| The files an agent can edit independently | [Use a separate worktree](./worktrees.md). |
| Start without any chat history | Select **New chat**. |

## Use a suggested follow-up

After a successful reply, a useful next question may appear in faint text in the empty composer. Press `Tab` or click the Tab hint to fill a draft. Edit it and send it yourself. Press `Esc` or start typing to dismiss it. Switching agents in the same chat preserves the preview. A new branch starts without it. Existing drafts take priority.

Open **Settings → General → Follow-up suggestions**. **With the reply** asks for an optional line in the same response. **Off** stops asking for suggestions. **Codex sampling** requests a separate suggestion from the same Codex conversation and can use additional quota. Unsupported Codex versions, unavailable quota or a timeout can leave the composer empty. Other agents keep using the original reply. These options apply to chat only.

## Switch agents

1. Ask your first question. When the reply finishes, stay in the chat and open **Primary agent** under the composer.
2. Choose an agent for the next message or use **Auto team** and [set your role preferences](./agents.md). For a specific model, open **Model and reasoning** in the routing menu and choose **Apply to chat**.
3. Send the follow-up and expand its routing record. Switch back the same way. If you have both agents installed, try these messages on a project with a Markdown table of contents.

| Agent | Message |
| --- | --- |
| Codex | Find out why the table of contents breaks on empty headings. Leave the code unchanged for now. |
| OpenCode · DeepSeek | Implement that fix and add a test for a heading containing only spaces. |
| Codex | Review the changes against the original issue. What did we miss? |

Expand the routing record to check the agent, model, quota at dispatch, reported usage including cache reads, and excerpts from delegated work. The transfer label tells you what was sent.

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

In **Chat & edit**, choose **Auto team** or select an agent and allow delegation. With a primary that supports delegation and an available worker, try “Delegate the fix for empty headings and its tests. Check the links yourself and review the diff before replying.”

The arrow between agent names shows a change of primary between replies. Within one reply, expand each delegated task to see progress and messages marked **Coordinator guidance** or **Worker report**.

- The worker starts a separate session with its assignment, applicable constraints and acceptance criteria. Ekiden does not automatically forward the full chat, private attachments or other workers' reports. The agents share the checkout, so each can see changes to files.
- The coordinator can keep inspecting while the worker edits. Only one agent can write at a time. For independent edits in parallel, use [separate worktrees](./worktrees.md).
- Where supported, agents exchange updates while working. Otherwise the primary can review the result after the worker finishes.
- The primary can start up to three jobs per turn, counting each resumed job as another start. Workers cannot delegate further. Worker calls and follow-up reviews can consume quota. In **Team**, choose **Pick one** to let Ekiden select one agent per turn. With a named primary, choose **Only this agent** to prevent delegation and provider switches.

### Guide work in progress

When **Additional requests** appears, select a connected agent and send a short instruction. In chat, the primary and eligible workers can receive messages. In **One task**, only the implementer can receive them during implementation or repair. Check the receipt. Messages target one attempt and grant no permissions. If the recipient changes, you can copy or remove the unsent draft. Put lasting constraints in the original request.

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
| Actions | Find files, source control, models, teams, skills or a settings page. `Ctrl+Shift+P` (`⇧⌘P` on Mac) opens Actions directly. |

The top arrows move between chats in a window. `Ctrl+B` toggles the sidebar. Pinned chats appear above the projects. **Recent chats** works across projects.

To take notes elsewhere, open the chat's project, wait for the reply to finish and choose **… → Copy chat…**. Review the Markdown, remove any sensitive text, then choose **Copy Markdown**. This includes earlier pages of questions and replies, even when collapsed. A branch includes its inherited prefix and its own replies. Drafts, predictions and separate tool logs stay out. The preview is an editable copy. The original stays intact.

Right-click a conversation or use the menu on its row or title. Renaming preserves the original request. Archived conversations remain searchable. Use **Archived** to browse them and **Restore chat** to continue. Wait for a running task to stop before archiving. A completed review with a `BLOCK` result can be archived or followed up immediately.

While a reply streams you can switch chats, stop the turn or type the next draft. Only the submitted draft clears. Scroll up during a long response to keep your position. Return to the bottom to resume following new content. Copy individual code blocks or expand tool output to inspect an error.

## Permissions and interruptions

- **Review a command.** An orange dot indicates an approval request. Check the agent, full command and working directory. Choose **Allow once** or **Deny**. It expires after two minutes, cancellation or window close. One-click approvals are limited to supported commands in writable desktop turns. Refusal preserves any final reply and prevents retries through other agents.
- **Approval scope.** A supported primary or worker can request one-time approval in a writable chat. The implementer in **One task** can also ask during implementation or repair. In [live cruises](./autopilot.md#live-collaboration), respond in cruise history. Read-only roles receive no command approval from this control. Configured project checks follow their own approval rules.
- **Stop a turn.** Select **Stop response** in that chat. Check its status and the files that already changed. Closing a project window requests cancellation of its foreground chats. [Stop a cruise](./autopilot.md#mad-run-and-recovery) separately.
- **Recover a paused task.** If the stop is uncertain, check the actual agent processes, workspace and logs first. Use **Confirm stopped** only once no writer remains. For a paused workflow, choose **Resume task** when offered. Terminal commands need fresh approval. To try another approach and keep the option to resume a paused One task run, choose **New draft**. Sending a new message in the same chat supersedes the checkpoint.

[Choose models and roles](./agents.md) · [Manage skills](./skills.md) · [Troubleshoot a stopped task](./troubleshooting.md)
