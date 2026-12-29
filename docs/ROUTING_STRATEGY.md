# Agent routing

[Home](../README.md) · [Architecture](./ARCHITECTURE.md) · [Project configuration](./cli/configuration.md) · [Autopilot](./cli/autopilot.md)

## Selecting an agent

Ekiden reads one project configuration file. Explicit preferences and the local registry determine the roles. By default, coordination, planning and review favor agents that can delegate. Implementation favors execution-focused agents with streaming. Ties preserve registration order. Initialization and runtime share the [same capability ranking](../src/routing.ts).

| Entry point | First choice | Handoff rules |
| --- | --- | --- |
| Project chat or `run` | Start with an eligible read-only planner. Answer directly or choose an executor for the validated plan. | A named provider gets first choice for each stage. Only configured backups may substitute. A sent correction can trigger a handback once the active call stops. |
| Team chat | Use the team's planner and executor, including role models and reasoning levels. | Each role is limited to its own queue. Changed or missing teams require a new choice. |
| Solo or Quick task | Use the direct native chat path. Quick tasks retain their file and sample boundaries. | Solo disables external delegation and cross-provider fallback. |
| Reviewed handoff | Start a new session on the selected provider with edited context and explicit skills. | No delegation or substitution by another provider on this turn. Later context transfer starts at this handoff. |
| Explicit workflow | Planning and review use their respective roles. Implementation considers an explicit choice, then `routes`, then the implementation role. | One general fallback is available across the workflow. An explicitly pinned implementer or reviewer stays fixed for its stage. |
| Autopilot | Separate queues for planning, implementation and review. Repairs share the implementation queue. Desktop selections apply per role for this cruise. | Only declared accounts and cruise candidates can take over. The standby reviewer precedes other review fallbacks. Queues are checked at start and on recovery. |

Only native chat and ordinary workflows can search the wider registry for a replacement when an automatic preference is unavailable. An unavailable manual choice causes an error. Among equally capable replacement reviewers, a different provider takes precedence over another account of the implementer. Autopilot reports missing queue members.

## Cruise handoffs

A role change preserves the user goal, acceptance conditions, project scope, explicit decisions and required checks. Writers receive the current step and repair findings. The independent reviewer checks the actual checkout against the original assignment. With the same branch and HEAD, the next planner can see the preceding reviewed commit and check type. See [assignment](../src/autopilot-round.ts) and [receipt](../src/cruise-receipt.ts).

A user decision during planning or review pauses even when auto-recovery is on. A reply can resume just that stage on the same files before the deadline. Reusing a previous lineup does not automatically opt in to more attempts. A new draft starts a separate cruise.

## Live cruise roles

Opt in with **Live collaboration** or `--collaborate`. The actual planner must support delegation and the assigned writer must be a different agent with live input. Otherwise the stage runs without a coordinator. The writer can still receive supported desktop guidance and command approvals. Extra read-only checks are restricted to eligible selected members listed in `delegates`. Each implementation or repair group shares the existing launch and message limits. Only the workflow can change the writer or request a final verdict.

## Assigning chat work

[Project chat](../src/chat-selection.ts) makes a small local decision on each message. Explicit read-only limits and clear questions veto writer activation. The planner can resolve an ambiguous request during its initial inspection. A routing topic such as testing or review cannot by itself authorize a command or require a file change.

With automatic selection, an answer-only task can use its configured task route first. Planning considers the project's planner, coordinator and configured backups with tool isolation. Execution prefers the matching task route, implementation role and configured backups. A request to avoid delegation keeps execution on the selected planner. Shell requirements include explicit terminal requests and planned verification commands. When the adapter requires command approval, the current turn must provide an approver.

The [dispatcher](../src/chat-dispatch.ts) shares a quota ledger across the entire turn. Preflight substitution requires a confirmed stop before submission and an eligible failure. Only the executor can reuse an eligible native session. Review, corrections and expired sessions rebuild context from local history. A [managed turn](./ARCHITECTURE.md#project-chat) keeps one writer, even if the planner supports independent worker groups.

## Desktop suggestions

[Agent performance](../src/desktop/profiles.ts) groups the current project's latest 500 runs by role, task type, difficulty, provider and model. It counts at most one observation per group and task. An interrupted call alone earns no score. When the same model completes a retry, its recorded attempts contribute to elapsed time and usage. Cancelled runs, uncertain calls, pre-submission failures and provider outages are excluded. Named accounts contribute to their provider. Available recommendations require at least three known outcomes and two positive outcomes, with at least 60% positive. Comparison considers results, explicit ratings, repair cost and regressions. Time and token measurements can break ties when both groups have complete data.

Suggestions are local and opt-in. Applying one updates a draft. Normal registration, candidate, permission and quota checks still apply at dispatch. Team profiles and manually chosen models stay under user control.

## Handing off work

Select the agent first, then apply the [local account order](../src/accounts.ts). The cruise model picker prefers an authenticated account with remaining quota over an exhausted account. It displays one catalog at a time and preserves the configured order. Dispatch checks quota again. Accounts of one provider share its role model, reasoning setting and repair limit. Each keeps its own sessions and quota pool. Default OpenCode and ZCode share their original Go pool. Changing accounts preserves the workflow's cross-provider fallback. Chat and delegation require a confirmed quota error and a confirmed stop before turn submission to switch accounts. Workflows and Autopilot also check the workspace before handoff. A returning account can only resume its own compatible session. Isolated planners always start fresh.

1. Check authentication, model availability and capabilities. Creating a README and making the initial commit needs a terminal. The agent executing the command must support shell access, even when a read-only coordinator delegates it. Agents with `shellRequiresApproval` also need a writable turn with a command approver. The approval names the actual executor. A command found in the project grants no authority to run it.
2. Reuse a successful native session in the same project where possible. A change of delegation mode, an incompatible model or an invalid session can require [local history transfer](../src/context.ts). Recheck earlier summaries and command output.
3. Exhaustion or rate limiting prevents retries through the same quota pool. `allowUnknownQuota` applies when an adapter requires a known reading. A depleted pool needs a fresh valid reading before reuse. Usage reports remain available for inspection.
4. Handle disconnections, quota errors, failed checks and review blocks separately. Switching accounts preserves the same agent's repair count. Never automatically replay work after an unconfirmed stop, cancellation, permission error or workspace drift.

## Inspecting decisions

Run `ekiden doctor` to check registration, `ekiden status <id> --json` for options, actual attempts, `run.orchestration`, the current `steer` address and any cruise `features`, and `ekiden logs <id>` for routing, usage, work and verification events. See [routing](../src/routing.ts), [adapter contracts](../src/adapters/types.ts) and [examples](../examples).
