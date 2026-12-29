import { cliText } from "./cli-language.js";
import type { Command } from "commander";

import { formatCruisePage, formatRunDetail, formatRunList } from "./report.js";
import { diagnostics } from "./diagnostics.js";
import { logTimeWindow } from "./run-logs.js";
import { runStatuses, type Status } from "./run-status.js";
import { Store } from "./store.js";
import { statusHistory } from "./cruise-terminal.js";
import { cruiseContext } from "./cli-cruise-ending.js";
import { chatAddress } from "./chat-orchestration.js";
import { featureProgress } from "./cruise-feature-map.js";

type StatusOptions = {
  json?: boolean;
  diagnostics?: boolean;
  cruises?: boolean;
  cruiseHistory?: string;
  withCommit?: boolean;
  workspace?: string;
  status?: string[];
  limit?: string;
  offset?: string;
};
type LogOptions = {
  head?: string;
  tail?: string;
  contains?: string;
  event?: string[];
  message?: string;
  since?: string;
  until?: string;
  count?: boolean;
  eventSummary?: boolean;
};

function integer(value: string | undefined, flag: "--offset" | "--limit" | "--head" | "--tail") {
  if (value === undefined) return;
  const n = Number(value);
  const allowZero = flag === "--offset";
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < (allowZero ? 0 : 1))
    throw new Error(
      flag +
        cliText(" must be a ") +
        (allowZero ? cliText("non-negative") : cliText("positive")) +
        cliText(" safe integer"),
    );
  return n;
}

function requestedStatuses(values: string[] | undefined): Status[] | undefined {
  if (values === undefined) return undefined;
  const statuses: Status[] = [];
  for (const requested of values) {
    const matched = runStatuses.find((value) => value === requested);
    if (matched === undefined)
      throw new Error(cliText("--status must be one of ") + runStatuses.join(", "));
    if (!statuses.includes(matched)) statuses.push(matched);
  }
  return statuses;
}

function statusFilters(id: string | undefined, opts: StatusOptions) {
  if (opts.withCommit && opts.cruiseHistory === undefined)
    throw new Error(cliText("--with-commit is available only with --cruise-history"));
  if (
    opts.workspace !== undefined &&
    (opts.workspace.trim() === "" || opts.workspace.includes("\0"))
  )
    throw new Error(cliText("--workspace must be a non-blank path without NUL characters"));
  if (opts.cruiseHistory !== undefined) {
    if (opts.cruiseHistory.trim() === "")
      throw new Error(cliText("--cruise-history requires a non-blank cruise ID"));
    if (opts.cruises)
      throw new Error(cliText("--cruise-history cannot be combined with --cruises"));
    if (id !== undefined)
      throw new Error(cliText("--cruise-history shows one cruise; omit the run ID"));
    if (opts.workspace !== undefined)
      throw new Error(cliText("--workspace cannot be combined with --cruise-history"));
  }
  if (opts.workspace !== undefined && !opts.cruises)
    throw new Error(cliText("--workspace is available only with --cruises"));
  const paged = opts.cruises || opts.cruiseHistory !== undefined;
  if (!paged) {
    if (opts.status !== undefined)
      throw new Error(cliText("--status is available only with --cruises or --cruise-history"));
    if (opts.limit !== undefined)
      throw new Error(cliText("--limit is available only with --cruises or --cruise-history"));
  }
  if (opts.offset !== undefined && (!paged || opts.limit === undefined))
    throw new Error(
      cliText("--offset is available only with --cruises --limit or --cruise-history --limit"),
    );
  const limit = integer(opts.limit, "--limit");
  const offset = integer(opts.offset, "--offset");
  const statuses = requestedStatuses(opts.status);
  if (opts.cruises && id !== undefined)
    throw new Error(cliText("--cruises lists cruises; omit the run ID"));
  return { limit, offset, statuses };
}

function logFilters(opts: LogOptions) {
  if (opts.eventSummary) {
    for (const flag of ["event", "count", "head", "tail"] as const)
      if (opts[flag] !== undefined)
        throw new Error(cliText("--event-summary cannot be combined with --") + flag);
  }
  const tail = integer(opts.tail, "--tail");
  const head = integer(opts.head, "--head");
  if (head !== undefined && tail !== undefined)
    throw new Error(cliText("--head and --tail are mutually exclusive"));
  if (opts.contains?.trim() === "")
    throw new Error(cliText("--contains must not be empty or whitespace"));
  if (opts.event?.some((value) => !value.trim()))
    throw new Error(cliText("--event must not be empty or whitespace"));
  if (opts.message?.trim() === "")
    throw new Error(cliText("--message must not be empty or whitespace"));
  logTimeWindow(opts.since, opts.until, "--since", "--until");
  return [tail, opts.contains, head, opts.event, opts.message, opts.since, opts.until] as const;
}

function collect(value: string, previous: string[] = []) {
  return [...previous, value];
}

/** Validate the full command before opening any database. History never
 * takes a workspace lease or initializes an empty state directory. */
export function registerHistory(program: Command, directory: () => string) {
  function read(action: (store: Store | undefined) => void) {
    const store = Store.openReadOnly(directory());
    try {
      action(store);
    } finally {
      store?.close();
    }
  }

  program
    .command("status")
    .description(cliText("List recent runs or cruises, or show one run and its attempts"))
    .argument("[id]", cliText("Run ID"))
    .option("--cruises", cliText("List autopilot cruises by their newest round"))
    .option(
      "--cruise-history <cruiseId>",
      cliText("List every persisted round of one cruise, newest first"),
    )
    .option(
      "--with-commit",
      cliText(
        "Show only cruise history rounds with a persisted commit (requires --cruise-history)",
      ),
    )
    .option(
      "--status <state>",
      cliText(
        "Show cruises or cruise history rounds with this status; repeat to match any of them (requires --cruises or --cruise-history)",
      ),
      collect,
    )
    .option(
      "--workspace <path>",
      cliText(
        "Show only cruises whose newest round persisted this exact workspace cwd (case-sensitive; preserves spaces and Unicode; the path need not exist; requires --cruises)",
      ),
    )
    .option(
      "--limit <n>",
      cliText(
        "Show only the N most recent cruises or rounds (requires --cruises or --cruise-history)",
      ),
    )
    .option(
      "--offset <n>",
      cliText(
        "Skip the N most recent cruises or rounds (requires --cruises or --cruise-history and --limit)",
      ),
    )
    .option("--json", cliText("Print raw JSON for local use. May contain private data."))
    .option(
      "--diagnostics",
      cliText("Preview limited diagnostic JSON for sharing. Add a run ID to include its status."),
    )
    .action((id: string | undefined, opts: StatusOptions) => {
      if (opts.diagnostics) {
        if (Object.keys(opts).some((key) => key !== "diagnostics" && key !== "json"))
          throw new Error(cliText("--diagnostics does not accept list filters"));
        const build = { version: program.version() ?? "" };
        let summary = diagnostics(build);
        if (id !== undefined) {
          try {
            read((store) => {
              if (!store) throw new Error();
              summary = diagnostics(build, store.describe(id), store.attempts(id));
            });
          } catch {
            // An invalid ID or a corrupt checkpoint can contain private input.
            throw new Error(cliText("Cannot read this run. Check the run ID and local state."));
          }
        }
        console.log(JSON.stringify(summary, null, 2));
        return;
      }
      const { limit, offset, statuses } = statusFilters(id, opts);
      read((store) => {
        if (!opts.json && (opts.cruiseHistory !== undefined || opts.cruises)) {
          // Human labels need the saved round. Stream the same filtered page
          // without loading any additional runs or adding fields to JSON.
          const filter =
            opts.cruiseHistory === undefined
              ? { cwd: opts.workspace }
              : { cruiseId: opts.cruiseHistory, onlyWithCommit: opts.withCommit };
          const runs = store?.cruiseRuns(limit, offset, statuses, filter) ?? [];
          console.log(formatCruisePage(runs, opts.cruiseHistory !== undefined));
        } else if (opts.cruiseHistory !== undefined) {
          const rows =
            store?.cruiseHistory(opts.cruiseHistory, limit, offset, statuses, opts.withCommit) ??
            [];
          console.log(JSON.stringify(rows, null, 2));
        } else if (opts.cruises) {
          const rows = store?.cruises(limit, offset, statuses, undefined, opts.workspace) ?? [];
          console.log(JSON.stringify(rows, null, 2));
        } else if (id) {
          if (!store) throw new Error(cliText("Run not found: ") + id);
          const run = store.describe(id);
          const attempts = store.attempts(id);
          const steer =
            run.orchestration &&
            chatAddress(
              run.id,
              run.orchestration,
              store.cruiseLive(run, (agent) => ({ label: agent })),
            );
          const context = cruiseContext(store, run);
          if (opts.json) {
            console.log(
              JSON.stringify(
                {
                  run,
                  attempts,
                  steer,
                  features: featureProgress(run),
                  pendingTasks: context?.pendingTasks,
                },
                null,
                2,
              ),
            );
            return;
          }
          const { earlier, usage } = statusHistory(store, run, attempts, context);
          console.log(
            formatRunDetail(
              run,
              attempts,
              earlier,
              store.cruiseApprovalExpiry(run.id),
              context,
              usage,
            ),
          );
          if (steer)
            console.log(
              cliText(
                'Send guidance · steer {0} "MESSAGE" --attempt {1}',
                steer.runId,
                steer.attemptId,
              ),
            );
        } else {
          const rows = store?.list() ?? [];
          console.log(opts.json ? JSON.stringify(rows, null, 2) : formatRunList(rows));
        }
      });
    });

  program
    .command("logs")
    .description(cliText("Print a run's persisted JSONL events"))
    .argument("<id>", cliText("Run ID"))
    .option(
      "--head <count>",
      cliText("Print only the first N log records; mutually exclusive with --tail"),
    )
    .option(
      "--tail <count>",
      cliText("Print only the last N log records; mutually exclusive with --head"),
    )
    .option("--contains <text>", cliText("Print only log records containing literal text"))
    .option(
      "--event <type>",
      cliText(
        "Print only log records whose persisted event field exactly matches any given type (case-sensitive); repeatable",
      ),
      collect,
    )
    .option(
      "--message <text>",
      cliText(
        "Print only log records whose decoded JSON message field contains literal text (case-sensitive)",
      ),
    )
    .option(
      "--since <timestamp>",
      cliText(
        "Print only log records whose persisted at timestamp is at or after this ISO 8601 timestamp with explicit timezone",
      ),
    )
    .option(
      "--until <timestamp>",
      cliText(
        "Print only log records whose persisted at timestamp is at or before this ISO 8601 timestamp with explicit timezone",
      ),
    )
    .option("--count", cliText("Print only the number of matching log records"))
    .option(
      "--event-summary",
      cliText("Print a JSON object counting matching records by persisted event type"),
    )
    .action((id: string, opts: LogOptions) => {
      const filters = logFilters(opts);
      read((store) => {
        if (!store) throw new Error(cliText("Run not found: ") + id);
        if (opts.eventSummary) {
          const summary = store.logEventSummary(
            id,
            opts.contains,
            opts.message,
            opts.since,
            opts.until,
          );
          // Preserve lexical order even for numeric-looking event names.
          process.stdout.write(
            "{" +
              summary.map(([event, count]) => JSON.stringify(event) + ":" + count).join(",") +
              "}\n",
          );
        } else
          process.stdout.write(
            opts.count ? store.logCount(id, ...filters) + "\n" : store.logs(id, ...filters),
          );
      });
    });
}
