# Agent routing

[Home](../README.md) · [Architecture](./ARCHITECTURE.md) · [Project configuration](./cli/configuration.md) · [Autopilot](./cli/autopilot.md)

## Selecting an agent

Ekiden reads one project configuration file. Explicit preferences and the local registry determine the roles. By default, coordination, planning and review favor agents that can delegate. Implementation favors execution-focused agents with streaming. Ties preserve registration order. Initialization and runtime share the [same capability ranking](../src/routing.ts).

| Entry point | First choice | Handoff rules |
| --- | --- | --- |
| Desktop chat or `run` | Honor a named primary, then an eligible project task route. Otherwise use the task, role preferences and session history. | After dispatch, use project `fallback` only for a qualifying error with a confirmed stop before work starts. Solo disables delegation and provider fallback. |
| Desktop chat or Quick task with a team | Select the team's role for this message. Use the saved model and reasoning choice for that role. | Only the selected role's backups are eligible for provider fallback. A changed or missing team requires a new choice. |
| Reviewed handoff | Start a new session on the selected provider with edited context and explicit skills. | No delegation or substitution by another provider on this turn. Later context transfer starts at this handoff. |
| Explicit workflow | Planning and review use their respective roles. Implementation considers an explicit choice, then `routes`, then the implementation role. | One general fallback is available across the workflow. An explicitly pinned implementer or reviewer stays fixed for its stage. |
| Autopilot | Separate queues for planning, implementation and review. Repairs share the implementation queue. Desktop selections apply per role for this cruise. | Only declared accounts and cruise candidates can take over. The standby reviewer precedes other review fallbacks. Queues are checked at start and on recovery. |

When an automatic preference is unavailable, conversations and ordinary workflows can choose a registered agent with appropriate capabilities. An unavailable manual choice causes an error. Among equally capable replacement reviewers, a different provider takes precedence over another account of the implementer. Autopilot reports missing queue members.

## Live cruise roles

Opt in with **Live collaboration** or `--collaborate`. The actual planner must support delegation and the assigned writer must be a different agent with live input. Otherwise the stage runs without a coordinator. The writer can still receive supported desktop guidance and command approvals. Extra read-only checks are restricted to eligible selected members listed in `delegates`. Each implementation or repair group shares the existing launch and message limits. Only the workflow can change the writer or request a final verdict.

## Assigning chat work

Routine changes, tests, Git operations and terminal commands favor the implementation role. If that agent cannot run a required command, check the coordinator, configured backups and eligible registered replacements. A request for a plan or review uses the corresponding role. An ambiguous follow-up can continue the previous native session.

For complex development or an explicit request to collaborate, automatic routing checks the coordinator, planner and backups in order, preferring the first eligible agent that can delegate. A selected team uses its planner. Workers come from the project's `delegates` list or the selected team's members, excluding the primary provider. The preferred implementer ranks first among workers with the required capabilities. Account availability and quota still apply.

With an eligible worker, the coordinator plans and reviews in read-only mode while the implementer makes changes. Without one, the primary retains its usual tools. Each automatic fallback rechecks whether the candidate or an available worker can run the requested commands. If quota exhaustion removes the last eligible executor, the original error stays visible. Greetings, read-only requests, explicit requests to avoid delegation, Solo and reviewed handoffs disable delegation. See [conversation execution](./ARCHITECTURE.md#when-each-loop-stops) for concurrency and session boundaries.

## Desktop suggestions

[Agent performance](../src/desktop/profiles.ts) groups the current project's latest 500 runs by role, task type, difficulty, provider and model. It counts at most one observation per group and task. An interrupted call alone earns no score. When the same model completes a retry, its recorded attempts contribute to elapsed time and usage. Cancelled runs, uncertain calls, pre-submission failures and provider outages are excluded. Named accounts contribute to their provider. Available recommendations require at least three known outcomes and two positive outcomes, with at least 60% positive. Comparison considers results, explicit ratings, repair cost and regressions. Time and token measurements can break ties when both groups have complete data.

Suggestions are local and opt-in. Applying one updates a draft. Normal registration, candidate, permission and quota checks still apply at dispatch. Team profiles and manually chosen models stay under user control.

## Handing off work

Select the agent first, then apply the [local account order](../src/accounts.ts). The cruise model picker prefers an authenticated account with remaining quota over an exhausted account. It displays one catalog at a time and preserves the configured order. Dispatch checks quota again. Accounts of one provider share its role model, reasoning setting and repair limit. Each keeps its own sessions and quota pool. Default OpenCode and ZCode share their original Go pool. Changing accounts preserves the workflow's cross-provider fallback. Chat and delegation require a confirmed quota error and a confirmed stop before turn submission to switch accounts. Workflows and Autopilot also check the workspace before handoff. A returning account resumes only its own session and receives the context it missed.

1. Check authentication, model availability and capabilities. Creating a README and making the initial commit needs a terminal. The agent executing the command must support shell access, even when a read-only coordinator delegates it. Agents with `shellRequiresApproval` also need a writable turn with a command approver. The approval names the actual executor. A command found in the project grants no authority to run it.
2. Reuse a successful native session in the same project where possible. A change of delegation mode, an incompatible model or an invalid session can require [local history transfer](../src/context.ts). Recheck earlier summaries and command output.
3. Exhaustion or rate limiting prevents retries through the same quota pool. `allowUnknownQuota` applies when an adapter requires a known reading. A depleted pool needs a fresh valid reading before reuse. Usage reports remain available for inspection.
4. Handle disconnections, quota errors, failed checks and review blocks separately. Switching accounts preserves the same agent's repair count. Never automatically replay work after an unconfirmed stop, cancellation, permission error or workspace drift.

## Inspecting decisions

Run `ekiden doctor` to check registration, `ekiden status <id> --json` for options and actual attempts, and `ekiden logs <id>` for routing, usage, work and verification events. See [routing](../src/routing.ts), [adapter contracts](../src/adapters/types.ts) and [examples](../examples).
