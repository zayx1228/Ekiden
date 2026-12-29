# Autopilot recovery and failover

[CLI guide](../CLI.md) · [简体中文](./recovery.zh-CN.md)

Find the cruise and its latest round before retrying. `CRUISE_ID` identifies the whole cruise. Use the latest `RUN_ID` to inspect the last operation and its logs.

```sh
pnpm start status --cruises
pnpm start status --cruise-history CRUISE_ID
pnpm start status RUN_ID --json
pnpm start logs RUN_ID
```

A `route` event describes a dispatch. When the replacement keeps working after review, `continuing after an earlier relay` refers to the same handoff. A handoff counts once the replacement replies.

## Process recovery

Starting Autopilot or resuming a round launches a supervised worker. The supervisor prints the cruise ID and worker PID. A crash allows up to three retries after 1, 2 and 4 seconds. Recovery reads the latest round using the same cruise ID, deadline, chosen models and round limit. Completed commits are not replayed.

A normal stop, explicit cancellation or isolated task does not consume a crash retry. If the checkout, branch or HEAD changed, or side effects are uncertain, inspect `status <round-id> --json` and the worktree before deciding to resume. Automatic recovery never acknowledges an uncertain stop on your behalf.

A watchdog can take over if the CLI supervisor dies. It waits for the old worker to exit and checks for another owner first. There are at most three takeovers per launch. Normal exits, cancellation, an expired window or an unresolved operation prevent a new dispatch.

### Windows sign-in recovery

Build once with `pnpm build` in a durable checkout and run the following commands.

```powershell
node dist/cli.js recovery install
node dist/cli.js recovery status
```

`recovery install` adds a shortcut for the current Windows user. Remove it with `node dist/cli.js recovery uninstall`. Use the same `--state-dir` before `recovery` if you use a custom location. Reinstall after moving Node or the CLI. Git, agents and project tools must be available at login. Temporary terminal variables are not saved.

On any platform `node dist/cli.js recovery run` scans registered cruises with an exited supervisor and stays with recovered work until it finishes. Investigate stale locks, permission errors and uncertain stops separately.

## Role and account failover

`roles.plan`, `roles.implement` and `roles.review` name the primary agents. Repairs use the implementation queue. `--reviewer` changes only this cruise. `autopilotFallbacks` lists backups in order for each role. A `--standby-reviewer` or `standbyReviewer` precedes the review backups. The CLI option takes priority. Launch and recovery validate every candidate. Ordinary `run` has separate fallback settings.

When a probe or a stopped turn reports `quota` or `rate_limit`, Ekiden tries the next eligible candidate with the current goal and workspace progress. Candidates on an exhausted billing pool wait for confirmed recovery even if unknown readings are allowed. OpenCode Go and ZCode can share a subscription.

**Auto-recovery.** With `--mad-run`, each stage starts probing at the top of its eligible queue. If a preferred account recovers, it gets priority at the next stage. The current agent finishes its work. If every candidate is limited, waits grow from 30 seconds to five minutes or end sooner at a known reset. The wait is cancellable. Ekiden checks the branch, HEAD and worktree again before retrying. Quota waits inside the window pause the round timer. After the deadline, waits cannot extend it. Authentication, permissions, uncertain stops and writes during read-only stages require separate handling.

### Connection and session failures

Use `pnpm start status RUN_ID` with the round ID to see a pending reconnect, the reason, candidate and retry time when recorded. A first planning attempt cannot start once the window closes. A displayed wait alone does not authorize another attempt. Auto-recovery reconnects within the same stage after a confirmed transport stop or a transient failure to read required quota. It waits 2 seconds and then 5 seconds. The third failure advances to the next candidate. If all are temporarily unavailable, waits increase to 15, 30 and then 60 seconds.

A confirmed missing or archived session permits one fresh session per candidate and stage. The replacement receives the relevant plan, existing changes, check results and review feedback. The archived session stays archived. Inspect `logs <round-id>` for `reconnect` events. Unclassified failures, permission problems, an unconfirmed stop or a stale checkpoint prevent automatic replay.

### Retry a repair or change the implementer

A regular cruise allows one repair. In Auto-recovery the executor receives the latest failure. A requested project suite runs again after repairs, so fixing lint can reveal a separate build failure. Each provider gets two unsuccessful repairs per round by default. Set `autopilotRepairLimit` from 1 to 5. Accounts from the same provider share the count. A repeated failed revision or the attempt limit advances to `autopilotFallbacks.implement`. The next executor gets a fresh session with the task, changes and failure evidence. Identical command arguments, exit code and substantive output can trigger a hint to try another approach. This uses a local digest and skips ambiguous, truncated or redacted evidence.

Auto-recovery keeps up to 24 recent repair observations. When a repair leaves the checkout unchanged, returns to a failed checkout, cycles between earlier errors or hits the same error for a third time, the current executor can be retired early. An agent's check report is evidence only. The next executor receives the recent approaches when available. A change in error after a repair still gets its own evaluation.

### Isolate failed work

Each agent sees the remaining round time at dispatch. Planning, editing, checks and independent review share that timer. Switching the writer does not reset it.

An unattended cruise with Auto-recovery (`--unattended --mad-run`) can also preserve an isolated repair or read-only review when the round times out. A review timeout is not a verdict. The checked version must still match and the review must have stopped without a decision. Ekiden first confirms that all operations stopped and checks the branch and files. It leaves the edits uncommitted, excludes the failed objective and can start independent work from the original commit in another worktree. The original deadline, round limit and consecutive failure limit still apply. Ekiden will not restart the same task automatically. An explicit `resume` can continue the interrupted stage while it is still the latest round.

With Auto-recovery, exhausted repair options or another explicit rejection after correction can preserve a failed round, including staged and untracked files. Ekiden creates an isolated worktree under `worktrees/cruise-<round-id>` in the state directory from the original round's starting commit. Planning can continue on independent tasks while the original checkout remains available for inspection. Inspect each branch separately before integrating work.

A new worktree starts without the original checkout's secrets, local changes or installed dependencies. Keep the state directory outside the project. Set `autopilotWorktreeSetup` to the trusted commands required before the first planning turn. Use repeatable commands. Without this list Ekiden runs no installer. On Windows, a declared pnpm install can reuse the original project's store across drives. A new cruise started in an earlier worktree can follow the recorded checkouts in the same state directory back to the original project. Ekiden verifies each Git registration, branch and directory before looking up the store. Keep those checkouts available. Explicit store flags and environment settings take precedence. Offline installs stay offline.

Each successful step has its own checkpoint. In Auto-recovery a confirmed transient failure such as a busy file or connection reset can retry the failed step twice, after 1 and 3 seconds. Recovery keeps the original deadline, checks the branch and files, and skips completed steps. A permanent error, an uncertain exit or a changed checkout stops setup. Both the desktop and `status RUN_ID` show when a valid retry is due. Cancelled, expired or unconfirmed stops do not show an automatic retry.

If an inherited store lacks an offline package, Auto-recovery can retry the same install using the normal store within the same retry limit. It never changes global settings or removes the offline flag. If neither store has the package, inspect the log, populate the cache and resume.

If a [review evidence check](./autopilot.md#choosing-checks-and-accepting-work) is unavailable, fails or leaves the review blocked on missing evidence, the round stays unsuccessful. Within the existing failure and time limits, Auto-recovery can exclude that objective and continue independently. It uses a new worktree for uncommitted edits and reuses a clean checkout.

## Use multiple Codex profiles

The CLI uses `CODEX_HOME` or `~/.codex` by default. Extra profiles in `accountPools.codex` use independently signed-in homes, in order. Use only authorized subscriptions and follow provider terms. Keep account directories stable and outside the repository. Merge the example into a private configuration file and replace the absolute paths. A Windows path can use `D:/agent-homes/work`.

```json
{
  "accountPools": {
    "codex": [
      { "id": "work", "home": "/Users/example/agent-homes/work" },
      { "id": "backup", "home": "/Users/example/agent-homes/backup" }
    ]
  },
  "autopilotFallbacks": { "plan": ["zcode"], "implement": ["codex"], "review": ["zcode"] }
}
```

Check the profile set with `node dist/cli.js doctor --config ../local/cruise.json`, then pass that file to `autopilot`. In this example the review queue is Codex, Codex work, Codex backup and ZCode. Profiles have independent login and session state.

The cruise profile list accepts aliases and absolute home paths. Duplicate directories and conflicting IDs are rejected. The local checkpoint contains paths. Credentials stay with the provider CLI. Keep tokens out of the file. Ordinary `run` ignores this cruise-only list.

With a shared state directory, `run` and `autopilot` both use [desktop account preferences](../guide/accounts.md). A cruise tries enabled desktop accounts first, then any additional `accountPools.codex` profiles, then other configured role candidates. Avoid listing one subscription twice. A recovered cruise uses the original account order.

[Interpret cruise progress](./autopilot.md#read-cruise-progress) · [Manage accounts on desktop](../guide/accounts.md)
