# Contributing to Ekiden

[简体中文](./CONTRIBUTING.zh-CN.md) · [First contributions](./docs/DEVELOPMENT_ROADMAP.md#first-contributions) · [Ask a question](https://github.com/zayx1228/Ekiden/discussions/categories/q-a) · [Suggest an idea](https://github.com/zayx1228/Ekiden/discussions/categories/ideas)

Start with a reproducible problem. For example, open the terminal before choosing a project, then pick a Git repository. The terminal should start in that repository. Covering this sequence with a test protects the experience on both Windows and macOS.

Read the [code of conduct](./CODE_OF_CONDUCT.md) and [privacy guide](./PRIVACY.md). For security issues follow [private reporting](./SECURITY.md). Contributions to the project follow the [Apache 2.0 license](./LICENSE).

## Your first pull request

Use Git, Node.js 24 LTS and the pnpm version pinned in `package.json`. These tests use local fixtures. From the root of a clean checkout, start with one file.

```sh
pnpm install --frozen-lockfile
pnpm env:check
pnpm exec vitest run tests/guide.test.ts
```

1. Read the [roadmap](./docs/DEVELOPMENT_ROADMAP.md) or the [troubleshooting guide](./docs/guide/troubleshooting.md). Search for duplicates before opening a [bug report](https://github.com/zayx1228/Ekiden/issues/new/choose). For a report, preview and inspect the summary under **Settings → Privacy & security**. Leave out raw logs and `status --json`.
2. Fork the repository and clone your fork. Create a topic branch with `git switch -c fix/guide-links`. For example, correct a broken section link in the English and Chinese guides. Confirm the guide test reproduces it before changing the link, then run it again.
3. Review `git diff` and `git diff --check`. Commit only the intended files. Run `git push -u origin fix/guide-links` and open a pull request from your fork to the upstream `main` branch. Describe the problem, how to reproduce it, the result and any untested platform. Keep unrelated changes separate.

## Test while editing

Run `pnpm test:changed` for the working tree, or `pnpm test:changed origin/main` to include commits. It includes new files and uses Vitest’s import graph for source changes. Use `pnpm test:docs` for just the guide and release links. Cruise and workflow changes also exercise the CLI supervisor. Changes to the site, desktop entry points or desktop modules without direct test imports build and exercise the app in a graphical session. Headless Linux builds without opening Electron. An unknown input falls back to the full suite. Pass a single test path to `pnpm test` for the shortest loop.

## Check the complete change

`pnpm check` runs the formatter, type checker and linter in parallel. It collects diagnostics from all three even when one fails. The full suite starts only if all three pass. When formatting fails, `pnpm format:check` includes line and column hints for up to five files. It can show spaces, line breaks and punctuation without copying source lines or applying edits. Standalone supervisor tests transpile the current sources once into a temporary directory shared by the CLI and its workers.

```sh
pnpm check
pnpm build
pnpm test:examples
```

The example checks parse project configurations and exercise a relay with test processes. On Windows or macOS, `pnpm test:desktop` includes the build, so you can substitute it for `pnpm build` above.

Desktop acceptance uses hidden windows and temporary profiles. It exercises interaction replay, layout checks, confirmations, keyboard focus, privacy controls, conversation branching and agent switching. The cruise scenario runs a team of scripted ACP agents in a temporary repository. It checks goal preview, worktree isolation, command approval, a decision in the same round, failover, the reviewed diff and the next draft.

Run `pnpm desktop` to launch the development client. Desktop and CLI share local history by default. For debugging, point `EKIDEN_STATE_DIR` at a fresh directory outside the repository to isolate sessions and worktrees.

## Where to start

| Area | Entry points |
| --- | --- |
| CLI arguments and project configuration | [CLI](./src/cli.ts) · [Configuration](./src/config.ts) |
| Agent selection and context transfer | [Routing](./src/routing.ts) · [Context](./src/context.ts) |
| Agent integration | [Connect an agent](./docs/ADAPTER_GUIDE.md) · [Adapter contract](./src/adapters/types.ts) · [ACP catalog](./src/agents/acp-catalog.ts) |
| Desktop UI and IPC | [Window](./src/desktop/window.ts) · [Renderer](./src/desktop/renderer.ts) · [HTML and CSS](./desktop) |
| Workflow and Autopilot | [Rounds](./src/autopilot.ts) · [Stages](./src/workflow.ts) · [Review and commits](./src/autopilot-round.ts) |
| Storage and recovery | [Store](./src/store.ts) · [Architecture](./docs/ARCHITECTURE.md) |

## Before submitting

- Keep the change focused. Add regression coverage for behavior changes. Run a single file with `pnpm exec vitest run tests/brand.test.ts`.
- Use fake adapters for routine workflows. Confirm authorization, quota and project scope before making live calls. Keep secrets, private repository content and real conversations out of logs, screenshots and examples.
- For UI changes, record the platform, window size and color scheme tested. For platform-specific paths, commands and shortcuts, distinguish native results from simulations.
- Run `pnpm check` for formatting, types, ESLint and tests in order. A formatting error stops the command and leaves files untouched. Run `pnpm build` once the checks pass.
- Update the relevant [guide](./docs) for changes to commands, interface entry points or settings. Replace the [current handoff](./docs/HANDOFF.md) at major milestones. Leave past conclusions and experiments in Git.
- When changing an adapter, run `pnpm docs:compat`. The tests compare the generated English and Chinese [compatibility tables](./docs/COMPATIBILITY.md) to the registry.
- After changing configuration, run `pnpm docs:schema` and check the generated [JSON Schema](./schemas/ekiden.schema.json). For desktop IPC keep the [bridge](./desktop/preload.cjs), [API](./src/desktop/contracts.ts) and main handlers in sync. Run `pnpm exec vitest run tests/developer-contracts.test.ts`. Runtime checks for the sender and arguments still matter.
- Verify the [offline site](./docs/MAINTAINERS.md#offline-product-site) and update both changelogs for a new version.

## Maintaining main

Prefer a reviewed PR for changes to release permissions, state migrations and agent approvals. Pushes to `main`, `codex/**` and `release/**` and PRs targeting `main` run the [Linux checks](./.github/workflows/check.yml). The daily **Desktop** workflow skips website, documentation, example and test-only updates, as well as CI or publishing changes that leave the client unchanged. Run **Check** manually to verify all platforms without publishing. See the [backup and release procedure](./docs/MAINTAINERS.md#desktop-releases).

- Run `pnpm guard:install` once per clone to enable a local pre-push hook. It preserves custom hooks. If one exists, review and integrate [the script](./scripts/pre-push.sh) manually.
- For a direct push, commit first and run `pnpm verify:main` in a clean checkout. This checks the runtime, builds once, runs desktop acceptance on Windows and macOS, exercises the examples and runs the full checks. The supervisor tests reuse that build. A standalone `pnpm test` reads the source tree even if an older build exists. A new verification invalidates the previous result. The hook rejects deletion, non-fast-forward updates and commits without the matching successful result. Topic branches are unaffected.
- Only @zayx1228 can [push or merge into `main`](https://github.com/zayx1228/Ekiden/rules/30618938). Open a PR for [owner review](./docs/CODEOWNERS). New changes to the diff dismiss prior approvals. A [separate rule](https://github.com/zayx1228/Ekiden/rules/30618199) blocks force pushes and deletion of `main` for everyone, including the owner.

## References and attribution

Early engineering references include [Codex](https://github.com/openai/codex), [OpenCode](https://github.com/anomalyco/opencode), [Agent Bridge](https://github.com/Fei-Craft/Agent-Bridge), [Claw Orchestrator](https://github.com/Enderfga/claw-orchestrator) and [Oh My OpenAgent](https://github.com/code-yeongyu/oh-my-openagent). See the [desktop credits](./docs/MAINTAINERS.md#credits-and-implementation-notes) for details of reused work.

Preserve dependency licenses and attribution, including [Lucide](./desktop/LICENSE-LUCIDE.txt), [OpenCode](./desktop/LICENSE-OPENCODE.txt) and the [renderer libraries](./desktop/LICENSE-RENDERER.txt).

Before reusing code, prompts or artwork, verify that the license allows distribution with Ekiden, record the source file and revision, and retain the required notices. For example, [Oh My OpenAgent’s license](https://github.com/code-yeongyu/oh-my-openagent/blob/256be58a181d186bd09326c58fe701d8488188f0/LICENSE.md) restricts redistribution. Do not include its materials under Ekiden’s Apache-2.0 license.
