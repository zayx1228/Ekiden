# Current Ekiden handoff

Ekiden 0.7.2 · [README](../README.md) · [Desktop](./DESKTOP.md) · [CLI](./CLI.md) · [Architecture](./ARCHITECTURE.md)

## Current capabilities

- [Project chat](./guide/chats.md) starts with a read-only planner. Questions can end there. A change goes to a writer with a short plan or file-level steps, checks and reasons to replan. A correction pauses execution for a progress review.
- [Autopilot](./guide/autopilot.md) accepts a goal, time limit and optional [feature map](./guide/autopilot.md#follow-a-feature-map). A single writer works on one available feature. A reviewer checks it against the project. The report keeps local commits, handoffs, skipped tasks and manual checks separate.
- [The bilingual site](./MAINTAINERS.md#offline-product-site) and the packaged guide use the same assets. The Mount Fuji relay illustration leads into a desktop recording and a live browser replay of the delayed search response. The MP4 files load on demand.
- Keep the official repository in the distribution manifest. Update checks use the public release feed only on request. A source build has no workflow number.

## Decisions

- Wait for a confirmed stop before switching writers. Keep independent worktrees for concurrent changes. A prior approval never authorizes a later command.
- Preserve the goal, constraints, pending checks and review notes across handoffs. A review that lacks the required inspection cannot clear an item. A successful last round cannot erase earlier unfinished work.
- Validate a [recovery](./cli/recovery.md) against project state and the saved checkpoint. Reopening the client or a completed map must not restart work.

## Verification and limits

- After building, run the [offline examples](../examples/README.md). Chat covers steering, direct answers and executor reuse. Cruise exercises a rejected review, one handoff and a local commit. Teamwork verifies two dependent features and reopens the store to check for duplicates.
- These examples run real CLI processes, project checks, SQLite and Git in temporary projects. The agent and quota responses are scripted. They do not establish the reliability of real providers or the duration of unattended operation.
- Use [Contributing](../CONTRIBUTING.md) for local checks and the [release guide](./MAINTAINERS.md#desktop-releases) for package verification.
- The Linux job scans a clean source snapshot for credentials. The desktop build collects notices from bundled and runtime dependencies. The package check verifies the archive layout, native helpers and upstream license texts. Run these checks on each target before distributing a new build.
- Codex CLI 0.172.0 on Windows used a separate empty profile and a loopback Responses fixture for `thread/sample`. The sample returned text and token counts without another stored turn. The server rejected a stale turn before requesting inference. A tool-only response yielded no draft or action.
- The [suggestion tests](../tests/next-steps.test.ts) cover privacy, deduplication, expiry, queue races and atomic commit receipts. The [recovery tests](../tests/autopilot-resume.test.ts) follow one suggestion across a planning interruption and an agent handoff. The [Codex fixture](../tests/codex-turn-isolation.test.ts) exercises opt-in sampling on a simulated app server. Retest against a compatible account before making live-provider claims.
