# Connect an agent to Ekiden

[简体中文](./ADAPTER_GUIDE.zh-CN.md) · [Contribute](../CONTRIBUTING.md) · [Compatibility](./COMPATIBILITY.md)

Check the [catalog](../src/agents/acp-catalog.ts) first. A program that already speaks Agent Client Protocol (ACP) over standard input and output can use a project declaration. Use a new native adapter only for a different protocol.

## 1. Declare one local command

This [sample](../examples/agent.json) gives the existing Cursor command a second ID with automatic denial of ACP permission requests. It demonstrates how to register your own executable. A normal Cursor installation can use the built-in entry directly.

```json
{
  "$schema": "../schemas/ekiden.schema.json",
  "agents": {
    "local-cursor": {
      "label": "Local Cursor",
      "command": ["cursor-agent", "acp"],
      "permission": "deny"
    }
  }
}
```

Start the ID with a lowercase letter and use lowercase letters, digits and hyphens. Avoid existing IDs, `auto` and `constructor`. Keep arguments separate, including paths with spaces. A command may run as your user. Review it before use. Denying protocol requests cannot sandbox a program. Omit `permission` to use Ekiden’s approval flow for eligible requests. Leave credentials out of the project.

## 2. Check the declaration from source

After [setup](../CONTRIBUTING.md), run `pnpm build` from the repository root. This check parses the example without launching Cursor.

```sh
pnpm start doctor --config-only --config examples/agent.json
```

If the ID is unknown, compare the spelling under `agents` and in your role settings. For a different repository merge the `agents` entry into its `ekiden.json`. Remove the sample’s relative `$schema` or point it at a local copy of the [schema](../schemas/ekiden.schema.json). Editor hints cover structure. The CLI also checks references and conflicting settings.

## 3. Test the adapter

Start with the local [ACP suite](../tests/acp.test.ts) for approval, session recovery, model changes and cancellation. Ekiden uses `session/resume` when the agent advertises `sessionCapabilities.resume` without `loadSession`. It keeps `session/load` for agents that support both methods or omit capability details. A busy session never triggers a second restore attempt through another method.

```sh
pnpm exec vitest run tests/agents.test.ts tests/acp.test.ts tests/developer-contracts.test.ts
```

**Optional live check** — install and sign in to an approved CLI first. This sends project context and may consume quota. Replace `../my-project` with a disposable checkout. Run this command separately from the configuration check.

```sh
pnpm start run --config examples/agent.json --cwd ../my-project --agent local-cursor --solo "Describe the entry point without changing files."
```

`--solo` pins the test to one agent without delegation or fallback. For a handoff test use a fresh chat, switch agents and verify that the second agent receives the agreed task and constraints. A session ID belongs to its original provider. On a branch, verify that turns after the branch point are absent. Test a refusal and a disconnect before enabling retries. The previous writer must be confirmed stopped.

A project chat planner must enforce `readOnlyPlanning` before the first model request. Only a native implementation can advertise this capability. ACP configuration cannot grant it. Call `assertPlanningRequest` before spawning, isolate the probe as well as the turn, and verify the effective tool set before submitting input. Never attach an existing session, approval channel, delegation or extra tools. Fail closed if the CLI cannot confirm isolation. A role called “plan” alone provides no protection.

Emit `{ type: "progress", text: "…", inspection: true }` only for a successful isolated project inspection matched to the active request. Do not attach file contents or paths. Failures, cancellation and unrelated or duplicate receipts do not qualify. See [adapter tests](../tests/planning-adapters.test.ts).

After the native handshake and quota checks, call `assertSubmission(request.beforeSubmit, signal)` when the hook is present. The host can withdraw the turn if the user intervened or the checkout changed. Keep cancellation distinct from native steering. Managed chat stops the current attempt and waits for a confirmed exit before another planning pass.

For a native adapter, declare `delegate` only when it can host the supplied tools. Declare `steer` only when a new message can reach a specific running turn without starting another one. Call `request.channel?.connect` after confirming the turn ID, acknowledge delivery and disconnect on every exit. Use `post` for explicit reports and questions. Keep logs, tool output and command approvals separate. An adapter without a live channel can still return its result normally. See the [message tests](../tests/delegation.test.ts) and [approval tests](../tests/delegated-approval.test.ts).

## 4. Decide what belongs upstream

| Need | Change | Evidence to include |
| --- | --- | --- |
| One project or private CLI | Keep the project declaration. Set `capabilities` only when verified. | Config check, local command and supported features. |
| Widely used ACP program | Add a row to the [catalog](../src/agents/acp-catalog.ts). Mark download commands with `runner: true` to keep them opt-in. | Detection with and without the executable, approval, missing credentials and a clean exit. |
| A different protocol | Implement [AgentAdapter](../src/adapters/types.ts), declare its [specification](../src/agents/registry.ts) and register the constructor in [runtime](../src/runtime.ts). | Local fixtures for progress, stop, failure category, missing quota data and session recovery. Keep policy in shared routing. |

Run `pnpm docs:compat` after registry changes and `pnpm docs:schema` after configuration changes. Review both generated diffs. Distinguish protocol tests from observations with a real agent, OS and version. Never include a real session transcript.
