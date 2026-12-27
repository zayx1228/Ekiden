<p align="center">
  <img src="./desktop/mark.svg" width="66" height="66" alt="" />
</p>

<h1 align="center">Ekiden</h1>

<p align="center"><strong>Switch coding agents without starting the conversation over.</strong></p>

<p align="center">
  <a href="https://zayx1228.github.io/Ekiden/">Website</a> &nbsp; · &nbsp;
  <a href="https://github.com/zayx1228/Ekiden/releases/latest"><strong>Download for Windows &amp; macOS</strong></a> &nbsp; · &nbsp;
  <a href="./docs/DESKTOP.md">User guide</a> &nbsp; · &nbsp;
  <a href="#installation">Run from source</a> &nbsp; · &nbsp;
  <a href="./README.zh-CN.md">简体中文</a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/workspace-dark.png">
  <img src="./docs/assets/workspace-light.png" width="100%" alt="Ekiden desktop with a project, a conversation and a file review in one window">
</picture>

<!-- guide -->

Ekiden brings the agents you already use into one desktop app and CLI. Open a Git project or drop in a document. Start with one signed-in agent. Add another when you want a second opinion or a different tool for the job.

[Autopilot](#autopilot) · [Agent handoff](#switch-agents-in-one-conversation) · [Account failover](#account-failover) · [Installation](#installation)

## Autopilot

Give Ekiden a goal, a time window and a team. Each round selects one useful change, makes it and requests a read-only review. Approved changes become local commits. When time runs out, the active round can finish. Nothing is pushed for you.

[Set up a first cruise](./docs/guide/autopilot.md#start-a-cruise) · [See six commits and the seventh round that stopped](./examples/self-development.md)

![A two-hour cruise with simulated local agents, from selecting models to the first commit](./docs/assets/autopilot.gif)

## Switch agents in one conversation

Ask Codex why search feels slow. Give OpenCode the diagnosis and let it implement the fix. Switch back to Codex for review. You can inspect or edit what the next agent receives, or branch from a specific reply to try a different approach.

[Review a handoff](./docs/guide/chats.md#control-the-handoff) · [Branch a conversation](./docs/guide/branching.md)

![Illustrated handoff from a Codex diagnosis to an OpenCode patch and back to Codex](./docs/assets/handoff.gif)

## Account failover

Choose which accounts can take over and in what order. After a confirmed quota limit, Ekiden checks whether retrying is safe. It tries the next eligible account for the same agent before switching providers. An uncertain task stays paused for review.

[Set account order](./docs/guide/accounts.md) · [Check agent support](./docs/COMPATIBILITY.md)

![Illustrated example of a safe retry on a second Codex account before using a backup agent](./docs/assets/failover.gif)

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

[First conversation](./docs/guide/quickstart.md#ask-about-a-project) · [Quick tasks](./docs/guide/quick-tasks.md) · [Skills](./docs/guide/skills.md) · [CLI](./docs/CLI.md) · [Troubleshooting](./docs/guide/troubleshooting.md)

## Built with Ekiden

We use Ekiden to work on this repository. [Follow a real cruise](./examples/self-development.md) through a review handoff, a failed check and the decision to stop. The animations above use simulated tasks and accounts.

[Contribute](./CONTRIBUTING.md) · [Build an adapter](./docs/ADAPTER_GUIDE.md) · [Roadmap](./docs/DEVELOPMENT_ROADMAP.md) · [Q&A](https://github.com/zayx1228/Ekiden/discussions/categories/q-a) · [Changelog](./CHANGELOG.md)

[Privacy](./PRIVACY.md) · [Security and signing](./SECURITY.md) · [Apache 2.0](./LICENSE) · [Credits and licenses](./docs/guide/licenses.md) · [Notices](./NOTICE)

Electron includes FFmpeg (LGPL 2.1 or later). See `FFmpeg-source.tar.gz` on the [release page](https://github.com/zayx1228/Ekiden/releases/latest) for matching sources and the Electron patch.
