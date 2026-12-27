# Developing Ekiden

Ekiden coordinates coding agents that users have installed or declared locally. Prioritize changes that help people complete real tasks. Account for differences across Windows, macOS and Linux.

## Start with the problem

Read the [README](./README.md), [project goals](./docs/PROJECT_CONTEXT.md), [architecture](./docs/ARCHITECTURE.md), [routing strategy](./docs/ROUTING_STRATEGY.md), [roadmap](./docs/DEVELOPMENT_ROADMAP.md) and [current handoff](./docs/HANDOFF.md). Check the behavior, constraints and acceptance criteria against the code, tests and recent commits before deciding what to change.

Remove unnecessary steps and consolidate duplicate rules before adding branches or dependencies. Explain the evidence and stop if the problem is speculative, rare and low impact, already solved or too costly to maintain. Never invent work to produce a commit every round.

## Respect boundaries

- Use strict TypeScript, Node.js LTS and existing modules. Share local execution logic between CLI and desktop. Keep events and checkpoints in SQLite and local files. Prefer standard protocols and established tools.
- Declare capabilities and limitations through adapters. Let configuration determine roles and candidates. One agent can complete a simple task. Preserve user intent, constraints, progress and acceptance criteria during handoffs. Reuse valid sessions when possible.
- Allow one writer per workspace. Use independent Git worktrees for concurrent writes. Validate external input and handle timeouts, cancellation and errors in asynchronous work. Never replay a task automatically until its previous execution is confirmed stopped.
- Protect user edits, secrets and private content. Preserve sandboxing, approvals, user spending limits and provider restrictions. Dangerous or irreversible operations, sending sensitive content externally and extra billable calls require explicit authorization.

## Deliver and learn

Verify behavior with tests that reproduce the problem. Use local fake adapters for routine integration tests. When real devices or services are necessary, document the platform, authorized scope and remaining gaps. Check the result independently of the agent's completion message. See [Contributing](./CONTRIBUTING.md) for commands.

Keep each rule in the module that enforces it and examples in tests. Update the relevant guide when behavior changes. At a major milestone, replace the handoff snapshot with current capabilities, key decisions, verification evidence, known issues and next steps. Keep the history in Git.
