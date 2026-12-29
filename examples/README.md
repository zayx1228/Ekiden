# Examples

[简体中文](./README.zh-CN.md) · [User guide](../docs/DESKTOP.md) · [Compatibility](../docs/COMPATIBILITY.md)

Start with a copy of a small project or the [sample sales file](./weekly-sales.csv). Desktop requests use your own tools and may cost money. Share only files the selected provider is allowed to read.

## Run an example offline

In a source checkout with Node.js 24, pnpm and Git, install the locked dependencies and build once. Installation may use the network.

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm example:teamwork
```

After the build, this example runs offline without signing in. Four scripted ACP agents work in a temporary Git project. Ekiden runs its CLI, supervisor, SQLite checkpoints, project tests and local commits. The original checkout contains an uncommitted note.

1. Pacer proposes a feature map during planning. The late-response fix depends on Escape handling, so Builder implements Escape first. Scout verifies it with the keyboard test.
2. During the second review, a simulated disconnect interrupts Scout. The supervisor resumes that review without repeating the edit or the initial checks. Existing tests pass. Scout returns `BLOCK` because the late response has no regression test.
3. Builder hits a simulated rate limit. Relief takes the handoff and adds the test. Ekiden reruns the suite. Scout checks both features together on the final version.

Expect `2/2 verified · 2 rounds`. The script runs the same final suite against both commits. The regression test fails on the first and passes on the second. Resuming the completed cruise dispatches no further work. The script checks the original note and removes the temporary project.

This exercises orchestration and recovery with scripted replies and faults. Real model judgment, provider quotas and overnight reliability need a separate trial. For a real project, adapt [feature-map.json](./feature-map.json) and follow [the CLI guide](../docs/cli/autopilot.md#use-a-feature-map). The offline example generates its own map.

For review with a manual check, run `pnpm example:cruise`. It produces `2 rounds · 1 relay · 1 local commit`. The output lists the regression test under `Reviewer reported` and keyboard navigation under `Manual check`.

For one project chat, run `pnpm example:chat`. A scripted local Codex protocol server reads a temporary TypeScript file. A second CLI process interrupts the executor with a correction. Ekiden replans, edits the comment and answers a question without starting another writer. A short follow-up reuses the compatible execution session. The script checks the file and runs `node --check sample.ts` independently. No installed agent or sign-in is needed.

For conversation branching, run `pnpm example:relay`. Two scripted agents exchange six messages to check that instructions in the two branches stay separate.

## First conversation

Open a project and start a new chat with an agent that supports read-only planning. Send the following request.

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

Expect B before the fallback reviewer. An unknown reading alone is insufficient. Inspect the actual reply and account in the timeline. Auto-recovery gives a recovered A priority at a later eligible stage. [Account rules](../docs/guide/accounts.md)

## Overnight Autopilot

First test a short window on a clean branch with one small goal. Use **Autopilot → New cruise**. Check the planner, executor, reviewer and project tests. Choose a duration and review permissions before extending it overnight.

> Find a broken link in the user guide. Fix one verified link per round. Keep product code unchanged. Check the target and heading. Stop when there is no broken link left.

Review the local diff, test evidence and verdict for each round. At the deadline, new rounds stop. An active round has its own timeout. Check any isolated worktrees before merging. Ekiden does not push these commits. [Cruise controls](../docs/guide/autopilot.md) · [Example configuration](./autopilot.json)

## Parallel development

Start one task to document a setting. For a second chat choose **Local → Separate worktree** before asking for a test of that same setting. Check the displayed paths. Both start from committed files, so share the requirement in writing.

Inspect both diffs under **Chat changes**. Review each commit and the merge target. Rerun the relevant checks after merging. [Merge safely](../docs/guide/worktrees.md)

## Spreadsheet to presentation

Use **Quick task** with [weekly-sales.csv](./weekly-sales.csv) and an agent that can write PPTX files. Keep **Try a sample first** enabled.

> Make a two-slide report. Start with a single sample slide showing week-over-week growth and cite the two source cells. On slide two show the weekly values. Keep the CSV unchanged.

Verify **32.6%**. In **Data sources**, select the growth calculation with `B3` first and `B2` second. Approve the sample and check that the final file shows 1,000 and 1,326. If your tool cannot write slides, request a Markdown brief. [Inspect a result](../docs/guide/quick-tasks.md#follow-numbers-back-to-their-sources)
