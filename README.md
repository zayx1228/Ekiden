<p align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="./docs/assets/ekiden.svg#still">
    <img src="./docs/assets/ekiden.svg" width="100%" alt="Ekiden. A relay pony in a blue sash runs beside a lake. Its saddle changes from a pencil to code to a check mark." />
  </picture>
</p>

<h1 align="center">Switch agents mid-task.</h1>

<p align="center">Ekiden brings your coding agents into one conversation, on desktop and in the terminal.</p>

<p align="center">
  <a href="https://github.com/zayx1228/Ekiden/releases/latest"><strong>Download</strong></a> &nbsp;·&nbsp;
  <a href="#try-a-local-relay">Demo</a> &nbsp;·&nbsp;
  <a href="https://zayx1228.github.io/Ekiden/">Website</a> &nbsp;·&nbsp;
  <a href="./docs/DESKTOP.md">Docs</a> &nbsp;·&nbsp;
  <a href="./README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <img src="./docs/assets/branch-en.png" width="100%" alt="Codex suggests a local index. OpenCode weighs the cost of keeping it fresh. A branch explores debouncing instead.">
  <br><sub>One search box, two approaches. Shown with a sample task.</sub>
</p>

<details>
<summary><strong>Watch a handoff</strong> &nbsp; Why does search feel slow?</summary>

![Illustrated handoff from a Codex diagnosis of slow search to an OpenCode patch and back to Codex for review](./docs/assets/handoff.gif)

</details>

<details>
<summary><strong>See the desktop</strong> &nbsp; From plan to diff</summary>

Start with a question about a broken table of contents. Why do links to empty headings jump to the top of the page?

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/workspace-dark.png">
  <img src="./docs/assets/workspace-light.png" width="100%" alt="Ekiden workspace with project chats on the left and a proposed fix for empty headings on the right">
</picture>

After implementation, open the diff and check how the new code handles an empty heading.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/review-dark.png">
  <img src="./docs/assets/review-light.png" width="100%" alt="Reviewing the change to heading anchors in the file diff">
</picture>

</details>

<details>
<summary><strong>Your call</strong> &nbsp; Tests passed. Ready to commit?</summary>

**Try clearing the search box.** Imagine typing “cat” and deleting it before the results arrive. The field is empty, yet a list of cats pops up.

The tests covered typing but missed clearing the field. Ask the writer to add a regression test for that late response. Autopilot needs both passing checks and an independent review before it commits.

[See how to review a cruise](./docs/guide/autopilot.md#review-a-cruise)

</details>

<!-- guide -->

## Switch agents in one conversation

The pony passes a blue sash. Your agents pass a brief you can read and edit. Try it with a bug like this one.

“Search freezes every time I type. Find out why before changing any code.”

1. Ask an agent to investigate. If it suggests two fixes, branch from its reply to explore both.
2. Open **Routing and collaboration → Review handoff**. Choose a writer, check the goal and constraints, and edit the excerpts. Select **Apply to next message** and send your request.
3. Switch back for review, inspect the diff and decide when to commit.

Agents can also work together within a reply. A lead that supports delegation can keep investigating while the writer edits. Only one agent writes to a workspace at a time. In desktop chats, compatible workers can ask you to approve a command. Check the command and directory, then allow it once or deny it. [Explore delegation and approvals](./docs/guide/chats.md#work-together-in-one-reply).

One agent is enough to start. Or have Codex investigate, OpenCode implement and a fresh session review the patch. Claude Agent, Gemini CLI, Kimi Code and other tools can join through ACP. [Check agent capabilities](./docs/COMPATIBILITY.md).

[Edit a handoff](./docs/guide/chats.md#control-the-handoff) · [Branch from a reply](./docs/guide/branching.md) · [Connect your own agent](./docs/ADAPTER_GUIDE.md)

## Autopilot

Give a cruise a goal like “Keep drafts when I switch projects. Add a regression test and preserve the keyboard shortcuts.” Choose a time window and a team. Each round tackles one reviewable change. Only approved changes become local commits. Autopilot never pushes. The active round can finish after the deadline.

- **Leave a note for the next round.** Add “Keep drafts in brand-new chats too” and move it up the queue.
- **Review the result.** Open the cruise report to compare checks, review decisions and committed changes.
- **Recover from interruptions.** Mad Run can retry or switch agents after confirming the previous attempt stopped. If its status is uncertain, check the workspace first.

[Start a cruise](./docs/guide/autopilot.md#start-a-cruise) · [Plan the next round](./docs/guide/autopilot.md#choose-what-to-work-on-next) · [Review a delivery](./docs/guide/autopilot.md#review-a-cruise)

### Account failover

When an account hits a confirmed limit, Ekiden checks whether retrying is safe. It tries eligible accounts for the same agent in your chosen order before considering a fallback agent. If it can't confirm the previous attempt stopped, it pauses.

[Set account order](./docs/guide/accounts.md#manage-multiple-accounts) · [Watch a handoff between accounts](./docs/assets/failover.gif)

## Installation

[Get the latest release](https://github.com/zayx1228/Ekiden/releases/latest) and [verify its checksum](./docs/guide/quickstart.md#installation). Desktop builds include the app runtime. Install Git and sign in to at least one [supported agent](./docs/COMPATIBILITY.md). Agent requests can consume quota.

| Platform | Start here |
| --- | --- |
| Windows x64 | Run the unsigned `setup.exe` or extract the portable ZIP and open `Ekiden.exe`. |
| Apple silicon | Extract the ARM64 ZIP and move `Ekiden.app` to Applications. Ad hoc signed, not notarized. |
| Linux | Run from source with Node.js 24 LTS and pnpm. |

### Run from source

```sh
npm install --global pnpm@12.26.0
git clone https://github.com/zayx1228/Ekiden.git ekiden
cd ekiden
pnpm install --frozen-lockfile
pnpm env:check
pnpm desktop
```

## Try a local relay

Once dependencies are installed, open another terminal in the checkout. The demo uses a temporary Git repository and two simulated local agents. No provider login or model calls are needed.

```sh
pnpm build
pnpm example:relay
```

Over six messages, the original chat takes the Copper route and a branch explores Indigo. When the first agent returns, the script checks that each conversation kept its own history. For independent file edits, use [separate worktrees](./docs/guide/worktrees.md).

[First conversation](./docs/guide/quickstart.md#ask-about-a-project) · [Quick tasks](./docs/guide/quick-tasks.md) · [Skills](./docs/guide/skills.md) · [CLI](./docs/CLI.md) · [Troubleshooting](./docs/guide/troubleshooting.md)

## Get involved

[Contribute](./CONTRIBUTING.md) · [Build an adapter](./docs/ADAPTER_GUIDE.md) · [Roadmap](./docs/DEVELOPMENT_ROADMAP.md) · [Q&A](https://github.com/zayx1228/Ekiden/discussions/categories/q-a) · [Changelog](./CHANGELOG.md)

[Privacy](./PRIVACY.md) · [Security and signing](./SECURITY.md) · [Apache 2.0](./LICENSE) · [Credits and licenses](./docs/guide/licenses.md) · [Notices](./NOTICE)

Electron includes FFmpeg (LGPL 2.1 or later). See `FFmpeg-source.tar.gz` on the [release page](https://github.com/zayx1228/Ekiden/releases/latest) for matching sources and the Electron patch.
