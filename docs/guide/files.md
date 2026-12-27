# Files and terminal

[User guide](../DESKTOP.md) · [简体中文](./files.zh-CN.md)

Use **Project files** or `Ctrl+Shift+E` to toggle the file tree without leaving the editor. `Ctrl+P` focuses file search. Middle-click a tab to close a file. Unsaved edits still prompt for confirmation. Refreshing a file, leaving unmerged conflict edits or closing a window asks before discarding changes. A file or Git operation in progress blocks closing the window. Split view keeps the conversation beside the file.

## Find, edit and compare files

- **Edit.** Use `Ctrl+G` to jump to a line, `Ctrl+F` to find and `Ctrl+S` to save. The editor highlights syntax and the current line. Place the caret in a name or select a whole identifier to highlight matching occurrences in view. Editing an `.editorconfig` file highlights sections, settings, values and comments. Matches use text boundaries. They do not resolve language scopes.
- **Tabs.** Tabs retain the cursor and undo history. The selected tab scrolls into view when necessary. Identical filenames show the shortest distinct parent paths. A dot marks edits. Closing offers Save, Discard or Cancel. If disk contents have changed, the draft stays open and the save is refused.
- **Explorer.** Right-click a file, folder or blank space. Use `Shift+F10` for a keyboard menu. Create a file or folder, open a document as source or preview, show it beside the chat, reveal it in the system file manager, or open a terminal at its folder. An active terminal stays intact. Stop it before starting another one.

If you edit while saving, press `Ctrl+S` again to queue the new version. Later edits stay unsaved until you save again. After an agent finishes, unchanged files keep their cursor and undo history. Background tabs check the disk when opened.

### File explorer actions

| Task | Shortcut or action |
| --- | --- |
| Move around | Use arrow keys to navigate and expand or collapse folders. |
| Copy or move | Cut with `Ctrl+X`, copy with `Ctrl+C`, then paste with `Ctrl+V`. `Ctrl+D` duplicates a file or folder. Use Command for clipboard shortcuts on macOS. |
| Rename | Press `F2` on Windows or `Enter` on macOS. Press `Enter` to confirm or `Esc` to cancel. |
| Remove | Choose Delete or press `Cmd+Backspace` on macOS. Confirm to move the item to the system trash. |
| Copy text | Use the menu for the name, `Ctrl+Shift+C` for the relative path or `Alt+Shift+C` for the absolute path. |

Save or close affected drafts first. Pasting a duplicate name creates a numbered copy. Moves and renames stop on a collision. Switching worktrees clears the pending file clipboard.

### Compare two saved files

1. Right-click the first file and select **Select for Compare**.
2. Right-click the second file and select **Compare with Selected**.
3. Switch between inline and side-by-side views. Use the change controls to move between differences.

Each file can be up to 256 KB. Untracked files work too. Press `Esc` in the tree to clear a pending comparison or clipboard operation.

## Preview without leaving the chat

- **Markdown.** Switch between preview and source. Local heading links support Unicode, percent encoding, escapes and repeated headings such as `#overview-1`. External, cross-file and invalid links stay closed. Wide tables scroll within the document. Focus a table and use the arrow keys to pan.
- **Illustrations.** Markdown can display up to 20 relative images totaling 8 MiB inside the project. Absolute paths, external locations, restricted directories, links and network resources show a notice. Image references in chat remain text.
- **HTML.** `.html` and `.htm` previews render static headings, paragraphs, lists, tables and code. Preview a draft before saving. Scripts, original styles and attributes, images, SVG, embedded resources, navigation and form submission are disabled. Empty or overly complex content opens in source mode.
- **Images.** Supported bitmaps fit the panel as its size changes. Use `+` or `-` to zoom, `0` to fit, `1` for original size and scroll to inspect details.

See [document and spreadsheet previews](./quick-tasks.md#inspect-and-mark-up-a-result) for Office files and PDF.

## Use the integrated terminal

Use the terminal button or Control and backtick to open a workspace shell. A visible terminal opened from the welcome screen starts once the project is ready. Windows prefers PowerShell 7. Stop the current session before starting a fresh shell in a different directory. Check the directory after switching worktrees. **Hide terminal** leaves the session running. Use **Stop** to end it.

[Review and commit edits](./git.md) · [Keyboard shortcuts](./shortcuts.md)
