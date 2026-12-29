<p align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="./docs/assets/ekiden.svg#still">
    <img src="./docs/assets/ekiden.svg" width="100%" alt="Ekiden. A relay pony in a blue sash runs beside a lake. Its saddle changes from a pencil to code to a check mark." />
  </picture>
</p>

<h1 align="center">Coding agents on autopilot.</h1>

<p align="center">Ekiden coordinates the coding agents on your machine. Chat starts with a read-only plan. Autopilot checks, reviews and commits one feature at a time.</p>

<p align="center">
  <a href="https://github.com/zayx1228/Ekiden/releases/latest"><strong>Download</strong></a> &nbsp;·&nbsp;
  <a href="https://zayx1228.github.io/Ekiden/media/ekiden-en.mp4">Watch the 40s demo</a> &nbsp;·&nbsp;
  <a href="#try-a-local-relay">Try it locally</a> &nbsp;·&nbsp;
  <a href="https://zayx1228.github.io/Ekiden/">Website</a> &nbsp;·&nbsp;
  <a href="./docs/DESKTOP.md">Docs</a> &nbsp;·&nbsp;
  <a href="./README.zh-CN.md">简体中文</a>
</p>

<!-- guide -->

## Autopilot

> Fix stale results after I clear search. Keep keyboard navigation and add a regression test.

Open a project, enter a goal and select **Set up cruise**. Review the acceptance criteria, team, project checks and time limit. For a goal with several deliverables, the planner can propose a feature map with dependencies. A single writer makes each change. Passing the project checks and independent review unlocks the next feature and allows a local commit.

**When you return**, the feature map shows what passed, the timeline shows who took over and the report lists commits, skipped work and any manual checks. Ekiden never pushes or merges automatically.

![A desktop cruise with scripted agents. Relief took over after a review request and the second review cleared one local commit.](./docs/assets/cruise-report-en.png)

## Try a local relay

Run these commands in the source checkout after [installing dependencies](#installation). Four scripted agents simulate the relay and a rate limit. No provider account is needed. The scheduler, Git worktree, checks and local commit are real.

```sh
pnpm build
pnpm example:cruise
```

1. **Pacer** scopes the fix. **Builder** changes the code. Existing tests pass.
2. **Scout** spots a gap. No test covers a response arriving after the input was cleared. The review blocks the commit.
3. **Builder** hits a simulated rate limit. **Relief** receives the review, keeps the patch and adds the missing test.
4. Checks run again. **Scout** approves and flags keyboard navigation for a manual check. **Pacer** sees the local commit next round and stops.

Expect two rounds, one handoff and one local commit. The script also verifies that the new test fails before the fix and passes afterward, then removes the temporary checkout. [Expected results](./examples/README.md) · [Example source](./scripts/example-cruise.mjs)

For a longer run, try `pnpm example:teamwork`. Two features unlock in order, the reviewer disconnects and a replacement writer adds the missing regression test. The script reopens the database and checks that no work or commits repeat.

## Before you step away

- **Choose the evidence.** When a check suite is configured, the desktop requires it by default after each edit and repair. Without a suite, the report labels the agent's own verification separately. A read-only review still has to pass.
- **Set a time or round limit.** A cruise can finish early if there is no actionable step. A round already running at the deadline can finish. Automatic recovery can use more quota for repairs. At a confirmed limit, Ekiden tries eligible accounts, then configured backups.
- **Before stepping away**, leave **Allow command requests** off under **Live collaboration**. In the CLI use `--collaborate --unattended`. Project checks still run. An unresolved decision or an uncertain stop can pause the cruise. On return, check the commits, skipped steps and outstanding criteria.
- **Keep your edits.** For uncommitted work, start a [separate worktree](./docs/guide/worktrees.md) from the current commit. The edits stay in the original folder. Check the project configuration and commands before letting them run on your machine.

[Set up and review a cruise](./docs/guide/autopilot.md) · [Live collaboration](./docs/guide/autopilot.md#live-collaboration) · [Account failover](./docs/guide/accounts.md) · [Autopilot CLI](./docs/cli/autopilot.md)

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

## Switch agents in one conversation

Choose **Switch to chat** or **New chat**. In the default project chat, a read-only planner answers questions directly. For a small edit it sends a short plan to the executor. For a larger change it names the steps, files, checks and conditions for replanning. Send a correction mid-turn and Ekiden waits for the old call to stop before bringing its progress back to the planner.

Chat labels checks reported by the executor. For project commands and independent review with the final commit left to you, choose **One task**. [Explore chat](./docs/guide/chats.md) or run `pnpm example:chat` to try a live correction, a read-only answer and a quick change offline.

[Edit a handoff](./docs/guide/chats.md#control-the-handoff) · [Branch from a reply](./docs/guide/branching.md) · [Connect your own agent](./docs/ADAPTER_GUIDE.md) · [Quick tasks](./docs/guide/quick-tasks.md) · [Troubleshooting](./docs/guide/troubleshooting.md)

## Get involved

[Contribute](./CONTRIBUTING.md) · [Build an adapter](./docs/ADAPTER_GUIDE.md) · [Roadmap](./docs/DEVELOPMENT_ROADMAP.md) · [Q&A](https://github.com/zayx1228/Ekiden/discussions/categories/q-a) · [Changelog](./CHANGELOG.md)

[Privacy](./PRIVACY.md) · [Security and signing](./SECURITY.md) · [Apache 2.0](./LICENSE) · [Credits and licenses](./docs/guide/licenses.md) · [Notices](./NOTICE)

Electron includes FFmpeg (LGPL 2.1 or later). See `FFmpeg-source.tar.gz` on the [release page](https://github.com/zayx1228/Ekiden/releases/latest) for matching sources and the Electron patch.
