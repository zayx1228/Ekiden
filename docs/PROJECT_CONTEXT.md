# What Ekiden helps you do

[Home](../README.md) · [Architecture](./ARCHITECTURE.md) · [Routing](./ROUTING_STRATEGY.md) · [Roadmap](./DEVELOPMENT_ROADMAP.md)

You might discuss a plan with one tool, implement it with another and ask a third to review it. Switching tools can lose the original constraints, approaches you tried, uncommitted changes and evidence of which checks actually ran. Ekiden keeps that context in one local project so the next agent can pick up the work.

## Three ways to work

| Goal | Entry point | Expected result |
| --- | --- | --- |
| Discuss, debug or iterate | [Discuss or Chat & edit](./guide/chats.md#choose-a-way-to-work) on desktop, or `run` | A direct answer or a continued session. When agents change, the reason is visible and the relevant context goes with the request. |
| Deliver a change with acceptance criteria | [One task](./guide/chats.md#review-one-task) on desktop or [explicit workflow](./cli/workflows.md) | Trace the implementer, changes, checks and independent review. The desktop stops for acceptance without committing. Unverified results stay marked. |
| Advance the project within a time window | [Autopilot](./cli/autopilot.md) | Agents choose appropriate checks. Each local commit requires an independent review of the exact change. The cruise can finish when no worthwhile work remains and preserves unsafe or incomplete work for inspection. |

A completed result can become a reusable tool or a project rule. Users can check sources, revisit an on-time delivery or reverse selected work after previewing the effect. These actions live next to the result or in [desktop settings](./guide/acceptance.md).

Choose an agent yourself or let project preferences and local probes guide the choice. A single agent can complete the task without delegation. Concurrent work uses separate worktrees. You decide how to integrate the results.

## Product boundaries

Ekiden uses existing CLIs, ACP and the user's authorizations. Agents call models and use their native tools. Ekiden coordinates routing, context transfer, optional checks and recovery. Protocols, authentication, models, tools and quota readings vary by adapter.

Conversations, the state database, worktrees and logs live on your device. Selected agents may still send content to their providers. Local storage provides no guarantee of offline inference or cost.

Model hosting, training, training a routing model, distributed task scheduling and research benchmarks are outside this project. New mechanisms need a concrete problem the current product cannot solve and a way to verify the improvement.
