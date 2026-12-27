# Explicit workflows

[CLI guide](../CLI.md) · [简体中文](./workflows.zh-CN.md)

Use a workflow for a defined change that needs a plan, implementation and a review. For an open-ended exchange, [run a chat](../CLI.md#first-conversation). For several reviewed objectives in sequence, [start Autopilot](./autopilot.md).

## Run a reviewed task

The [workflow example](../../examples/ekiden.json) uses `git diff --check HEAD` to catch whitespace errors in tracked files. Replace it with checks suited to your project. An explicit `--config` replaces the project's default file. If your project declares custom agents, merge the desired settings into its `ekiden.json` and omit `--config`. A workflow can edit the project and run the configured checks there.

```sh
node dist/cli.js run --cwd ../my-project --config examples/ekiden.json --mode workflow --review always "Fix links to empty headings and add regression coverage."
```

In a staged workflow the configured planner, implementer and reviewer take turns. See [account failover](../guide/accounts.md) for availability and quota checks.

The planner can return up to 12 ordered subtasks. Ekiden validates IDs and dependencies, implements one at a time and runs explicitly configured `testCommands` after each. One repair in the same session is allowed. Another failure marks the subtask `failed` and dependent work `blocked`. Resume skips accepted work. A dependency requires a real implementation change and a verified result. Files created only by tests do not count. If a review changes the tree, the previous test result expires. Use fast checks for this workflow.

## Choose the stages and reviewer

- `--mode direct` or `--mode auto --difficulty simple` can go straight to implementation. An explicit workflow executor can skip planning.
- `--review always` requires read-only review. Complex tasks receive review by default.
- `--reviewer <id>` overrides the reviewer for one run. The selected reviewer must be present or declared. Ordinary `run` does not replace a pinned reviewer through `fallback`. Autopilot uses its own role queues.

## Stop, resume and interpret the result

- Cancel with `Ctrl+C` or `pnpm start cancel <id>` using the same state directory. `pnpm start status [id]` and `pnpm start logs <id>` are read-only. Add `--json` to `status` for structured output.
- Once previous work has stopped, `pnpm start resume <id>` continues from the checkpoint and reuses valid sessions. A replacement agent gets the plan and current workspace summary.
- A reviewer must put `PASS` or `BLOCK` alone on its first line. Retry a missing verdict with `resume <id>`. A matching checkpoint preserves prior work. An explicit `BLOCK` ends ordinary review.
- If status says `Stop unconfirmed`, check the running processes and actual files before using `resume --acknowledge-unknown <id>`. Follow-ups and archival stay locked while an earlier attempt may still be writing. Start a new run to address a completed, blocked review.

[Configure agents and commands](./configuration.md) · [Routing rules](../guide/agents.md)
