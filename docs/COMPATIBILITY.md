# Compatibility

[User guide](./DESKTOP.md) · [简体中文](./COMPATIBILITY.zh-CN.md)

Check **Accounts and quotas** in the desktop app. In a [source checkout](../README.md#installation), run `pnpm build` then `pnpm start doctor`. A detected app needs a launchable CLI. Sign in to each provider separately.

## Operating systems

| Platform | Desktop download | Automated checks |
| --- | --- | --- |
| Windows x64 | `Ekiden-windows-x64-setup.exe` · `Ekiden-windows-x64.zip` | Unit, CLI, Electron, install and uninstall checks |
| macOS Apple silicon | `Ekiden-macos-arm64.zip` | Unit, CLI and Electron smoke tests |
| Linux x64 | From source | Format, types, lint, tests and CLI build |

Use Node.js 24 LTS, pnpm and Git for source builds. The desktop downloads bundle Electron. Windows ARM and Intel Mac have no dedicated release. See [installation](./guide/quickstart.md) and the [check workflow](../.github/workflows/check.yml).

## Read-only planning on macOS

On 2026-12-29, local checks on macOS 26.5.1 arm64 with Node.js 24.24.0 exercised Codex CLI `0.180.0-alpha.5.1` and OpenCode `2.6.4` against scripted loopback providers. Both planner tool lists excluded writes and shell execution. A cross-provider chat and a two-item cruise used real file operations, project commands, review, repair and local Git commits. These checks cover protocol and tool behavior. They cannot establish model quality, live account availability or unattended endurance.

In writable mode OpenCode also listed a worktree removal tool. The check never invoked it. Treat workspace edit access as significant and inspect the provider's own policy. For least privilege, use **Read-only** or an isolated checkout. A custom ACP command has no enforced planning capability in managed chat.

## Tested versions and limits

In a macOS arm64 desktop check on 2026-12-28, Codex CLI 0.180.0-alpha.5.1 handled planning and review while OpenCode 2.6.4 implemented changes. The check covered [one task](./guide/chats.md#review-one-task), one-time approvals and [resuming a cruise](./guide/autopilot.md#auto-recovery-and-interruptions). Other agents depend on the capabilities of their adapter.

These versions were observed on Windows by 2026-12-23. They do not indicate the minimum or latest version supported by each provider.

| Tool and observed Windows versions | Local fixture coverage |
| --- | --- |
| Codex CLI · `0.177.1`, `0.177.4`, `0.178.0-alpha.5` | [Turn boundaries, account isolation](../tests/codex-turn-isolation.test.ts) |
| OpenCode · `2.4.1` | [Stream loss and recovery without replay](../tests/opencode-turn.test.ts) |
| ZCode · `0.18.3` | [Batch turns, session resume and quota windows](../tests/zcode.test.ts) |
| ACP servers · version varies | [Model selection, permissions and session loading](../tests/acp.test.ts) |

A [Windows check](./HANDOFF.md#verification-and-limits) paired Codex CLI `0.172.0` with a simulated local Responses endpoint for `thread/sample`. It checked stale turns and tool-only replies. Live sampling availability depends on your CLI and account.

## Native adapters

| Agent | Models | Approve a command | Delegate | Stream | Resume after model change | Accounts | Quota pool |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Codex (`codex`) | Catalog | Yes | Yes | Yes | Conditional | Yes | `codex`* |
| OpenCode (`opencode`) | Listed model required | Yes | — | Yes | Conditional | Yes | `opencode-go`* |
| ZCode (`zcode`) | Local config | — | — | — | New session | — | `opencode-go`* |

An asterisk marks a pool that normally needs a known quota. OpenCode and ZCode share Go. Switching between them may leave the same limit in place. A dash means Ekiden does not expose that feature for the adapter. Delegation means hosting the worker tool. A reply can still pass to another agent in the next turn.

Session reuse also depends on the last successful turn, account, workspace, permissions, team, skills and provider. [Branching](./guide/branching.md) always starts a fresh provider session.

Inline follow-ups depend on the agent following the optional output format. [Codex (extra usage)](./guide/chats.md#use-a-suggested-follow-up) needs a CLI that supports `thread/sample` and a known, available quota. It is off by default.

## Agent Client Protocol

| Agent | Launch command | Enable | Accounts |
| --- | --- | --- | --- |
| Claude Agent (`claude`) | `npx @agentclientprotocol/claude-agent-acp` | Declare first | Yes |
| Gemini CLI (`gemini`) | `npx @google/gemini-cli --acp` | Declare first | — |
| GitHub Copilot (`github-copilot-cli`) | `npx @github/copilot --acp` | Declare first | — |
| Cursor (`cursor`) | `cursor-agent acp` | Install locally | — |
| Kimi Code (`kimi-code`) | `npx @moonshot-ai/kimi-code acp` | Declare first | — |
| Qwen Code (`qwen-code`) | `npx @qwen-code/qwen-code --acp --experimental-skills` | Declare first | — |
| Kiro (`kiro`) | `kiro-cli acp` | Install locally | — |
| Google Antigravity (`antigravity`) | `agy acp` | Install locally | — |
| Grok Build (`grok-build`) | `npx @xai-official/grok agent stdio` | Declare first | — |
| Goose (`goose`) | `goose acp` | Install locally | — |
| Auggie (`auggie`) | `npx @augmentcode/auggie --acp` | Declare first | — |

Package runners can download code. Review the command before declaring it. The server determines available model options, permission requests and session loading. Quota percentages can be unavailable. A custom ACP declaration can change the defaults.

Claude account switching requires the exact command above, no environment overrides and a local `claude` CLI with subscription sign-in. Account handoff requires a confirmed limit and a safe retry point.

[Accounts](./guide/accounts.md) · [Configuration](./cli/configuration.md) · [Troubleshooting](./guide/troubleshooting.md)

<!-- Generated by pnpm docs:compat from scripts/compatibility.ts and the adapter registry. -->
