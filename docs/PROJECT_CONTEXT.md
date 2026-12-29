# What Ekiden helps you do

[Home](../README.md) · [Architecture](./ARCHITECTURE.md) · [Routing](./ROUTING_STRATEGY.md) · [Roadmap](./DEVELOPMENT_ROADMAP.md)

Give Ekiden a coding goal, the conditions for accepting it and a time limit. Autopilot hands one reviewable step at a time to the user's own agents. A writer changes the project, configured checks verify it and an independent session reviews the same version. Ekiden can commit that step locally and reassess what remains. The person returns to a record of the changes or a concrete question.

The first experience to optimize is a complete relay. Try `pnpm build` and `pnpm example:cruise` to see a missing regression test, a rate limit, a replacement writer and one reviewed commit. The [local example](../scripts/example-cruise.mjs) runs real Git operations and checks with scripted agents. Run [the two-feature example](../scripts/example-teamwork.mjs) with `pnpm example:teamwork` to see dependency release, a disconnected reviewer, a repair and a restart after delivery.

## Three ways to work

| Goal | Entry point | Expected result |
| --- | --- | --- |
| Advance a goal within a time window | [Autopilot](./guide/autopilot.md) on the project home or [CLI](./cli/autopilot.md) | Each local commit requires a read-only review of the exact change. Required checks must pass. Resolve a question at the stage that asked it, or inspect preserved work. |
| Deliver a change with acceptance criteria | [One task](./guide/chats.md#review-one-task) on desktop or [explicit workflow](./cli/workflows.md) | Trace the implementer, changes, checks and independent review. The desktop stops for acceptance without committing. Unverified results stay marked. |
| Discuss, debug or iterate | [Read-only or Chat](./guide/chats.md#choose-a-way-to-work) on desktop, or `run` | The read-only planner answers directly or hands a validated plan to the executor. New guidance stops the active attempt and returns its progress to the planner. |

A completed result can become a reusable tool or a project rule. Users can check sources, revisit an on-time delivery or reverse selected work after previewing the effect. These actions live next to the result or in [desktop settings](./guide/acceptance.md).

Choose an agent yourself or let project preferences and local probes guide the choice. A single compatible agent can handle several roles in separate calls. Default chat requires a planner with restricted tools. Solo offers direct access to one agent. Concurrent work uses separate worktrees. You decide how to integrate the results.

## Product boundaries

Ekiden uses existing CLIs, ACP and the user's authorizations. Agents call models and use their native tools. Ekiden coordinates routing, context transfer, optional checks and recovery. Protocols, authentication, models, tools and quota readings vary by adapter.

Conversations, the state database, worktrees and logs live on your device. Selected agents may still send content to their providers. Local storage provides no guarantee of offline inference or cost.

Model hosting, training, training a routing model, distributed task scheduling and research benchmarks are outside this project. New mechanisms need a concrete problem the current product cannot solve and a way to verify the improvement.
