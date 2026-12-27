# Examples

[简体中文](./README.zh-CN.md) · [User guide](../docs/DESKTOP.md) · [Compatibility](../docs/COMPATIBILITY.md)

Start with a copy of a small project or the [sample sales file](./weekly-sales.csv). Desktop requests use your own tools and may cost money. Share only files the selected provider is allowed to read.

**See a real outcome.** [Ekiden builds Ekiden](./self-development.md) follows two cruises through nine commits, six interrupted attempts and a blocked review.

## Run an example offline

In a source checkout with Node.js 24, pnpm and Git, install the locked dependencies and build once. Installation may use the network.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm example:relay
```

The last command sends six messages through the real CLI to two local echo agents. They return exactly what they received. It checks the handoff, branches before a later instruction and checks that both conversations stay separate when switching back. It removes its temporary project and history when done. No provider sign-in or quota is needed.

## First conversation

Open a project. Choose one agent and **Solo**. Send this in a new chat.

> Explain where this project starts. Show the first three files I should read and why. Leave the files unchanged.

Open the cited files, trace the first call and confirm that the workspace diff is unchanged. [Get started](../docs/guide/quickstart.md)

## Agent handoff

Start with a read-only question to Codex about why a search field feels slow. Ask for a single measurable hypothesis. Switch to OpenCode in the same conversation. In **Review handoff**, keep the hypothesis and the requirement to leave files untouched.

> Design a measurement for that hypothesis. Give me a reproducible input and an observable result. Do not edit files.

Check the recorded agent and whether the measurement addresses the earlier hypothesis. [Control the handoff](../docs/guide/chats.md#control-the-handoff)

## Conversation branch

Have the first two turns compare a local index with debouncing. In turn three, choose the index. Go back to the second reply and select **Branch from here**.

> Explore debouncing only. Keep this read-only. List the tradeoffs.

Check the divider and use **Open source chat**. Only the source should contain the third instruction. Files on disk are shared unless you [separate the worktrees](../docs/guide/worktrees.md). [Branching details](../docs/guide/branching.md)

## Account failover

Use two independent subscriptions you are authorized to use. In **Accounts and quotas**, put A above B, enable automatic handoff and add a fallback reviewer in a team. Check the order in the next eligible cruise stage when A naturally reaches a limit. Do not drain an account for this test.

Expect B before the fallback reviewer. An unknown reading alone is insufficient. Inspect the actual reply and account in the timeline. Mad Run gives a recovered A priority at a later eligible stage. [Account rules](../docs/guide/accounts.md)

## Overnight Autopilot

First test a short window on a clean branch with one small goal. Use **Autopilot → New cruise**. Assign a planner, executor and reviewer. Choose a duration and check permissions before extending it overnight.

> Find a broken link in the user guide. Fix one verified link per round. Keep product code unchanged. Check the target and heading. Stop when there is no broken link left.

Review the local diff, test evidence and verdict for each round. At the deadline, new rounds stop. An active round has its own timeout. Check any isolated worktrees before merging. Ekiden does not push these commits. [Cruise controls](../docs/guide/autopilot.md) · [Example configuration](./autopilot.json)

## Parallel development

Start one task to document a setting. For a second chat choose **Local → Separate worktree** before asking for a test of that same setting. Check the displayed paths. Both start from committed files, so share the requirement in writing.

Inspect both diffs under **Chat changes**. Review each commit and the merge target. Rerun the relevant checks after merging. [Merge safely](../docs/guide/worktrees.md)

## Spreadsheet to presentation

Use **Quick task** with [weekly-sales.csv](./weekly-sales.csv) and an agent that can write PPTX files. Keep **Try a sample first** enabled.

> Make a two-slide report. Start with a single sample slide showing week-over-week growth and cite the two source cells. On slide two show the weekly values. Keep the CSV unchanged.

Verify **32.6%**. In **Data sources**, select the growth calculation with `B3` first and `B2` second. Approve the sample and check that the final file shows 1,000 and 1,326. If your tool cannot write slides, request a Markdown brief. [Inspect a result](../docs/guide/quick-tasks.md#follow-numbers-back-to-their-sources)
