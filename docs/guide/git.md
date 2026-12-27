# Source control

[User guide](../DESKTOP.md) · [简体中文](./git.zh-CN.md)

Open source control with `Ctrl+Shift+G` to switch among Changes, Commit graph and Branches. Use the shortcut again to return to the previous file or conversation. The **Chat** tab always returns to the conversation.

A Git branch tracks file history. To try a different direction in a discussion, use a [chat branch](./branching.md).

## Commit selected files

1. Under **Changes**, select a path and inspect the patch. Unstaged compares disk to the index. Staged compares the index to HEAD. A partially staged file appears twice. Resolve conflicts first.
2. Use **+** or **−** to stage or unstage an entire file. Clear filters and inspect the whole staged list, including files staged before you opened Ekiden.
3. Enter a message and choose **Commit staged changes**. Ekiden rechecks branch, HEAD and index, then commits locally using the repository identity and hooks. Verify the result in **Commit graph**. Push separately in the terminal if desired.

Review staged submodule pointers even if your local diff settings usually hide them. If the branch or staged content changes, refresh and check the new list before committing. Editing only the unstaged part of a file preserves the staged version.

## Review history and compare branches

- **Commit graph** shows actual parent edges in topological order. Filter by branch or search loaded commits without losing the edges. `Enter` and `Shift+Enter` move between results. Select a commit to copy its hash, inspect per-file changes or mark files reviewed. Merge comparisons start at the first parent. Use Back or `Esc` with an empty filter to return to the list.
- **Branches** opens from the branch name beside the composer. Compare two local or remote-tracking branches in either direction, from old tree to new. This does not modify the worktree. Fetch remote references in the terminal and refresh as needed. Reviewed marks belong to the current comparison.
- At the project root select a local branch and confirm the switch, or choose **New branch**, enter a name and select **Create and switch** at HEAD. Unsaved drafts, tracked edits, unfinished Git operations or a branch in another worktree block a switch. Unrelated untracked files can stay. Ekiden prevents assignments that would overwrite untracked files or modify nested repositories. Isolated worktrees keep their branch bindings.
- **File review** supports path filtering, unified and side-by-side views, old and new line numbers and navigation by file or hunk. Filters affect only the displayed list. They do not change commit or merge scope.
- Graph pages hold 120 commits, up to 1,000. Changes shows up to 500 files, prioritizing conflicts and staged paths. Renames can appear as deletion and addition. Per-file patches are capped at 512 KB and untracked text at 256 KB. Long or unrecognized patches fall back to plain text.

[Run tasks in separate worktrees](./worktrees.md) · [Merge chat changes](./worktrees.md#inspect-and-merge-conversation-changes)
