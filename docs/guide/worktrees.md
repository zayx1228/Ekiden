# Work in parallel with Git worktrees

[User guide](../DESKTOP.md) · [简体中文](./worktrees.zh-CN.md)

A worktree gives one chat its own files and Git branch. You can start from a [conversation branch](./branching.md) and choose a worktree before sending the first message. The conversation starts at the selected reply. Files start at the current Git commit.

## Run tasks in parallel

1. Send a task. When the main checkout is busy, press `Ctrl+N` and look for **Auto-parallel** above the composer. Send another task or explicitly select **Local → Separate worktree**.
2. Ekiden creates a branch and Git worktree from the current commit. Local uncommitted files, installed dependencies and untracked environment files stay in the original directory. A repository without commits starts with an empty worktree. The new worktree shares the project's orchestration settings.
3. Switch conversations in the sidebar. A blue dot marks running tasks. Files, the editor, Git and new terminals follow the selected worktree. Terminals in other worktrees become read-only. Stop affects only the current task.
4. Use **Worktree** above the composer to copy the path. Open **Chat changes** to switch worktrees, inspect files or merge. Archiving preserves branches and files.

When you first move to a worktree, the agent receives the original request and recent messages. Follow-ups reuse the worktree. If it disappears or changes branches, restore the original checkout before proceeding. Keep `EKIDEN_STATE_DIR` outside the project. Worktrees live in its `worktrees` subdirectory.

## Inspect and merge conversation changes

1. In **Chat changes**, select a worktree and open a file. Text diffs have previous and next controls with a hunk counter. Empty, binary or unrecognized diffs skip these controls. Conversations in the main checkout share a single set of changes. Choose an independent worktree before sending each task if you plan to merge them separately.
2. Review the files and message before confirming **Stage and commit all**. This includes untracked files. For selective staging use **Open Git graph → Changes**. Merging the branch requires a clean worktree.
3. Check the source and target. The default target is the locally available remote default branch, then `main`, `master` or the current main-checkout branch. Check out the target in the clean main directory yourself. Ekiden leaves branch switching, stashing and pushing to you.
4. Conflicts appear first. Choose an entire version with **Use Main branch** or **Use Chat**, or edit the text, remove conflict markers and confirm the edit. Resolve each file before confirming the merge. Preview edits are temporary. Save a copy if needed before refreshing or closing. Binary files and versions over 256 KB require whole-file selection. Resolve special cases such as symlinks or submodules in Git.
5. Compare the merged result with the conversation's original changes. Keep the worktree to continue working, or close any terminals and windows using it, move untracked and ignored files somewhere safe and confirm **Remove worktree**. Cleanup preserves the branch, change history and a read-only conversation. It does not force-delete untracked or ignored files.

[Review Git history](./git.md#review-history-and-compare-branches) · [Resolve common issues](./troubleshooting.md)
