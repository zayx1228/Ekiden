# Ekiden builds Ekiden

[Examples](./README.md) · [简体中文](./self-development.zh-CN.md) · [Read a cruise report](../docs/guide/autopilot.md#review-a-cruise)

We wanted to see what an unattended run had actually delivered. Two early cruises built the list of cruises and the history inside each one. The local stage records show the checks, retries and review decisions.

## A seventh round that stopped

Seven rounds produced six commits. OpenCode implemented the changes. The planning and review roles changed during the cruise.

| Round | Plan / review | Result |
| --- | --- | --- |
| 1 | Codex / Codex | List cruises with `status --cruises`. |
| 2 | Codex / Codex | Limit the number of results. |
| 3 | Codex / ZCode | Start at an offset for paging. |
| 4 | ZCode / ZCode | Restore a chat draft after a restart. The first check failed. OpenCode repaired the change, the next check passed and ZCode approved it. |
| 5 | ZCode / ZCode | Keep drafts for new chats that have never sent a message. |
| 6 | ZCode / ZCode | Browse the paginated list in the desktop app. |
| 7 | ZCode / ZCode | No commit. After a failed check and repair the retest passed, but the reviewer returned `BLOCK`. A further repair failed. |

**What to check in your own report.** Compare the last check, the review verdict and the commit for each round. They answer different questions. A green retest on its own would have hidden the outcome of round seven.

## Six interruptions across three completed rounds

Codex planned and reviewed. OpenCode implemented and repaired. Six attempts were recorded as interrupted. All three rounds eventually passed review and produced commits.

| Round | Interrupted attempts | Result |
| --- | --- | --- |
| 1 | Three during review | Inspect an individual cruise with `status --cruise-history`. |
| 2 | One during repair | Open round history on the desktop. |
| 3 | Two during repair | Combine multiple status filters. |

An interrupted attempt and a failed round are different events. To check a recovery, look for a later reply and verdict within the same round. A recorded retry alone cannot establish that work resumed successfully.

## Inspect your own results

These examples summarize two Windows cruises. Copy a commit ID from a round in your own report. Use `git show --stat <commit>` to see which files changed, then `git show <commit>` to inspect the implementation and tests. Check the local stage records for roles and retries.

[Try a bounded cruise](./README.md#overnight-autopilot) · [Check compatibility](../docs/COMPATIBILITY.md)
