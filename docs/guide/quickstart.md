# Install Ekiden and send a first message

[User guide](../DESKTOP.md) · [简体中文](./quickstart.zh-CN.md)

For a first try, ask an agent to explain a project or give it a copy of a document. You need Git and one signed-in agent for either path.

## Installation

1. Install [Git](https://git-scm.com/install/) and one agent. In a new terminal, check `git --version`. Follow the [Codex CLI setup](https://developers.openai.com/codex/cli/) and run `codex login`, or follow the [OpenCode setup](https://opencode.ai/docs/) and connect a provider with `/connect` inside OpenCode. Confirm that `codex --version` or `opencode --version` works. [Other ACP agents](../cli/configuration.md#connect-an-acp-agent) are optional.
2. Open [the latest release](https://github.com/zayx1228/Ekiden/releases/latest), expand **Assets** and download one app package plus `SHA256SUMS` from that same release. The desktop app bundles its runtime.
3. Verify the download, install Ekiden and check **Accounts and quotas** in the top bar. Public downloads need no GitHub sign-in. The agent uses its own account and may charge for requests. If detection fails, check the command in a fresh terminal, then [troubleshoot setup](./troubleshooting.md).

| Download | Use |
| --- | --- |
| `Ekiden-windows-x64-setup.exe` | Install for your Windows account. Open Ekiden from Start. No desktop shortcut is added. |
| `Ekiden-windows-x64.zip` | Extract the entire folder and start `Ekiden.exe`. |
| `Ekiden-macos-arm64.zip` | Extract `Ekiden.app` and move it to Applications. This build is not notarized. |

In the download folder, run the command for your file. Compare the full hash with the matching filename in `SHA256SUMS`, ignoring letter case. If it differs, stop and check the release source and build number.

| Platform | Calculate SHA-256 |
| --- | --- |
| Windows installer (PowerShell) | `Get-FileHash -Algorithm SHA256 .\Ekiden-windows-x64-setup.exe` |
| Windows portable (PowerShell) | `Get-FileHash -Algorithm SHA256 .\Ekiden-windows-x64.zip` |
| Mac (Terminal) | `shasum -a 256 Ekiden-macos-arm64.zip` |

Windows builds are currently unsigned and may show an unknown publisher. Mac builds use an ad hoc signature without notarization. A checksum checks file contents only. It cannot establish the publisher’s identity. If your system blocks the app, read [installation help](./troubleshooting.md#download-and-installation) and the [signing policy](../../SECURITY.md#code-signing-policy).

Follow the [update steps for your package](./projects.md#check-a-build-or-update). Uninstall the Windows installer edition from **Settings → Apps → Installed apps**. Your projects, preferences and history stay on disk.

For a source build, follow [the install commands](../../README.md#installation) with Node.js 24 LTS and pnpm. For the [command line](../CLI.md) alone, run `pnpm build` in place of `pnpm desktop`.

> **Before you send anything**
>
> Ekiden keeps its history on this machine. Your chosen agents can send messages, files and instructions to their services and use your subscriptions. Check the recipient, permissions and selected skills before sharing private material. Use a disposable project or copies for your first task.

## Choose where to start

| What you have | Where to go |
| --- | --- |
| An existing repository | Select **Open project** and choose the Git folder. |
| A new idea | Select **New project** to create a folder and initialize Git. |
| Files for a presentation, spreadsheet or report | Open [Quick task](./quick-tasks.md) and select the files. Ekiden sets up the workspace. |

## Ask about a project

The shortcuts below are for Windows. See [Mac shortcuts](./shortcuts.md) for the equivalent keys.

1. Create a new project by entering a name and selecting a parent directory. Ekiden creates the folder and initializes Git. Use `Ctrl+O` to open an existing Git checkout or choose a recent project. Each project has its own window, tabs and terminal.
2. Select **+** next to the project or press `Ctrl+N`. If no project is open, select one when prompted. The starter actions fill an empty draft so you can edit it before sending.
3. Leave **Auto** selected or pick an installed agent. Type `@` or use **+** in the composer to insert a project path. In an existing codebase, try “Find the entry point, explain how settings load and cite the files you read. Leave the files unchanged.” In an empty folder, try “Plan a personal notes app. Ask me two questions before writing files.”
4. Press `Enter` to send or `Shift+Enter` for a new line. Open a cited file in **Project files** and compare it with the reply. Expand **Tools and activity** for commands and output. Check **Source control → Changes** before asking for edits.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/workspace-dark.png" />
  <img src="../assets/workspace-light.png" width="100%" alt="Codex investigating a broken link to an empty Markdown heading" />
</picture>

### Try one change

In a Git project with at least one commit, choose **Discuss** and ask “Why do older search results sometimes replace newer ones?” Choose **Implement plan**, expand the reference and add “Keep arrow keys working and test out-of-order responses.” Check the proposed roles and allowed commands before sending.

[One task](./chats.md#review-one-task) stops after independent review. Ask a follow-up, then open **Ready for review** to inspect the original changes. For several rounds with reviewed local commits, use [Autopilot](./autopilot.md).

## Find your way around

The sidebar holds projects and conversations. Use the top bar for navigation, files, Git, terminal, Autopilot and account quotas. Hover over a tool or use `Tab` to see its name and shortcut. `Esc` dismisses the hint. By default the app follows the system language, color scheme and accessibility preferences.

**Next** · [Switch agents or manage chats](./chats.md) · [Branch from a reply](./branching.md) · [Solve a setup issue](./troubleshooting.md)
