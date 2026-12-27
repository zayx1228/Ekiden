# Branch from an earlier reply

[User guide](../DESKTOP.md) · [简体中文](./branching.zh-CN.md)

Branch when you want to explore a different answer without changing the original chat. Both chats keep the messages through the selected reply. From that point, each follows its own conversation.

## Create a branch

1. Open the chat. Scroll to a completed agent reply. If you need an older one, select **Load earlier messages** at the top. Each page adds up to 30 turns.
2. Hover over the reply or use `Tab` to reach **Branch from here**. In a narrow window, look for the split arrow between Copy and the cruise flag.
3. Check the divider under that reply in the new chat. The composer starts empty. Choose an agent or leave the existing choice, then type a new question. Creating the branch alone sends nothing to an agent.
4. Use **Open source chat** on the divider to go back one level. Both chats stay in the sidebar. Rename, pin or archive them independently. You can branch again from any completed chat reply in the visible history.

## Try another solution

Suppose you discuss search performance with Codex. In turn 2, OpenCode explains how a local index would work. In turn 3, you ask it to implement the index. Branch from **turn 2** and ask Codex how to evaluate debouncing. The new chat includes the discussion of indexing and leaves out the request to implement it.

![A new branch ending at the OpenCode reply, with Codex selected for the next message](../assets/branch-en.png)

*Desktop example with simulated replies. The new question is still a draft.*

## What carries over

| Item | What happens in the new chat |
| --- | --- |
| Messages and replies | The selected exchange is included. Later turns, tool output from those turns, the source draft and its subsequent edits stay in the source chat. Long histories may be shortened for the model. |
| Agent sessions | The first message starts a fresh provider session, even with the same agent. Switches, delegation, account failover and session recovery use the branch history. An agent returning later can resume only its own branch session. |
| Handoffs and skills | A previous edited handoff still limits the history sent to the model. You can narrow it further in [Review handoff](./chats.md#control-the-handoff). Chat skills must still be authorized at the selected version. Current project and global assignments also apply. |
| Drafts | You can leave and reopen a branch before sending. Each chat keeps its own draft. |
| [Quick task](./quick-tasks.md) | Branching from a sample keeps it in the trial stage, even if you approved the full task later in the source chat. Send a revision in the branch and approve it separately. Both chats use the original task folder. |

> **Check the files separately.** A chat branch leaves the checkout as it is. An agent with file access can still see changes already on disk. For separate edits in a regular project, choose a [worktree](./worktrees.md) before sending. It starts at the current Git commit, which may be newer than the selected reply.

[Branch from the command line](../CLI.md#branch-from-a-reply) · [Compare and merge file changes](./worktrees.md#inspect-and-merge-conversation-changes)
