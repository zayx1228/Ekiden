# Ekiden roadmap

[简体中文](./DEVELOPMENT_ROADMAP.zh-CN.md) · [Now](#now) · [Next](#next) · [First contributions](#first-contributions) · [Out of scope](#out-of-scope)

## Now

The [0.6.0 changes](../CHANGELOG.md) cover private diagnostics, migration safety, release recovery and project configuration. Validate them with existing installations, fake interrupted runs and both languages. Record the platform and distinguish live results from fixtures. See the [handoff](./HANDOFF.md) and [release drill](./MAINTAINERS.md#state-upgrades-and-recovery-drill).

## Next

Prioritize reproducible blockers in long-running work, permission handling and handoff across providers. Expand the [compatibility evidence](./COMPATIBILITY.md) with consented checks on macOS and Windows. Record versions, dates and operations observed. Keep model calls out of routine CI.

## First contributions

Pick one small change. Check [open issues](https://github.com/zayx1228/Ekiden/issues) first. Follow the [PR guide](../CONTRIBUTING.md) and attach the result of the checks below.

| Reproduce | Desired result | How to verify |
| --- | --- | --- |
| On the shortcuts page, look up keys for a single platform. | Filter shortcuts by operating system and keep an option to show all. | Test platform changes, language switching and clearing the filter with the keyboard. |
| Deny clipboard access on a manual page with two command blocks. [Copy](../site/client.js) falls back to selecting text, but the [link suite](../tests/guide.test.ts) cannot exercise it. | Add a browser regression test for the existing fallback. Keep selection within the chosen block. | Deny clipboard writes, select the second command and verify the selected text and localized message without executing it. |
| Inspect the [generated schema](../scripts/config-schema.ts) for an ACP command or permission. The editor knows their types but gives no permission guidance. | Explain separate arguments, optional approval and denial at the individual fields. Keep the shared parser authoritative. | Run `pnpm docs:schema` and `pnpm exec vitest run tests/developer-contracts.test.ts`. Check hovers on the [sample](../examples/agent.json). |

## Out of scope

Hosted agent credentials and unattended tests against real providers are outside the project scope. Keep project content and local accounts under user control. See [product boundaries](./PROJECT_CONTEXT.md) and [desktop scenarios](./DESKTOP_PLAN.md).

## Engineering priorities

Both desktop and CLI support local agents, continued conversations, optional delegation, explicit workflows, task-specific cruises and cruise history. See the [CLI guide](./CLI.md) and [desktop guide](./DESKTOP.md). Use the priorities below to evaluate a specific problem that still occurs in the current version.

| Priority | Evidence of success |
| --- | --- |
| Recoverable execution | Reproduce disconnection, cancellation or failed verification in a temporary Git repository. Identify the recovery checkpoint, preserve user changes and prevent duplicate commits or double-counting usage. |
| Provider-independent integration | Initialize and run with one custom ACP agent. Exercise capabilities, approvals and model changes through the actual protocol. |
| Cross-platform delivery | Check packaging, startup, command discovery, the terminal and paths containing Chinese characters on Windows and macOS. Start Linux coverage with CLI and local state. Record native and simulated results separately. |
| Everyday desktop workflows | Open a project, send follow-ups, inspect changes and revisit a cruise. Prioritize blockers, misleading actions and lost state. |

For long-running tasks, sample actual rounds, failure reasons, preserved changes and check results. Prioritize root causes shared by multiple failures. Counts of rounds, commits or rules alone cannot establish quality. Preserve current behavior when there is no new evidence.
