import type { Attempt, RunView } from "./run.js";
import { cliText } from "./cli-language.js";
import { featureLines } from "./cli-feature-map.js";
import { cruiseContext, type CruiseRunContext } from "./cli-cruise-ending.js";
import { cruiseResults, cruiseHistory, waitingForRetry } from "./cruise-results.js";
import { formatCruiseClosing, formatCruiseUsageLine, needsCruiseHistory } from "./report.js";
import { cleanExcerpt } from "./run-logs.js";
import { isFailureKind } from "./run-status.js";
import type { Store } from "./store.js";
import type { CruiseResult } from "./desktop/contracts.js";

function text(value: string, max = 120) {
  const line = cleanExcerpt(value)
    .replace(/\p{Bidi_Control}/gu, "")
    .replace(/[\s\p{Cc}]+/gu, " ")
    .trim();
  const chars = Array.from(line);
  return chars.length <= max ? line : chars.slice(0, max).join("") + "…";
}

function reference(item: CruiseResult) {
  return cliText("Round {0}", item.round ?? "?");
}

function issue(item: CruiseResult, reason?: string) {
  const cause =
    item.outcome === "stop-unconfirmed"
      ? cliText("stop unconfirmed")
      : item.outcome === "review-blocked"
        ? cliText(
            item.stop?.reason === "review-unavailable"
              ? "review could not inspect files"
              : "review blocked",
          )
        : item.outcome === "verification-failed"
          ? cliText("checks failed")
          : item.outcome === "cancelled"
            ? cliText("cancelled")
            : cliText(item.status);
  return [
    reference(item),
    cause,
    item.outcome === "ended" && reason ? cliText(reason) : undefined,
    item.isolated
      ? !item.cwd || /[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u.test(item.cwd)
        ? cliText("preserved worktree")
        : cliText("preserved worktree · {0}", cleanExcerpt(item.cwd))
      : item.uncommitted
        ? cliText("workspace changed")
        : undefined,
    "status " + item.runId,
  ]
    .filter(Boolean)
    .join(" · ");
}

/** Read prior acceptance and the final usage from one chronological stream.
 * Older rounds and active cruises must not pull in a later round's calls. */
export function statusHistory(
  store: Store,
  current: RunView,
  attempts: readonly Attempt[],
  context: CruiseRunContext | undefined,
) {
  const target = current.autopilot;
  if (!target?.id) return {};
  const cruiseId = target.id;
  const needsPrior = needsCruiseHistory(current);
  if (current.status === "running") {
    return { earlier: needsPrior ? store.cruiseRuns(1, 1, undefined, { cruiseId }) : undefined };
  }
  const history = store.cruiseRuns(undefined, undefined, undefined, {
    cruiseId,
    chronological: true,
  });
  if (!context?.latest || context.active || current.locked || waitingForRetry(current, attempts)) {
    return { earlier: needsPrior ? history : undefined };
  }
  const project = current.initial?.worktree?.project ?? current.root;
  const { rounds, readUsage } = cruiseHistory(history, project);
  let newest: string | undefined;
  let sameProject = true;
  function* prior() {
    for (const { run, currentProject } of rounds) {
      if (!currentProject) sameProject = false;
      newest = run.id;
      if (run.id !== current.id) yield run;
    }
  }
  const earlier = prior();
  return {
    earlier,
    usage() {
      // Acceptance may need no history. A successor invalidates this snapshot.
      for (const run of earlier) if (run.autopilot.round >= target.round) return;
      if (sameProject && newest === current.id) return readUsage(store).counts;
    },
  };
}

/** Read a settled cruise in its parent process. A worker replacement or
 * a queued retry is not a finish. Do not emit or store a second result event. */
export function formatCruiseTerminalSummary(store: Store, cruiseId: string) {
  const last = store.latestCruiseRun(cruiseId);
  if (!last || last.status === "running") return;
  const context = cruiseContext(store, last);
  if (!context?.latest || (context.active && !last.locked)) return;
  const history = store.cruiseRuns(undefined, undefined, undefined, {
    cruiseId,
    chronological: true,
  });
  const project = last.initial?.worktree?.project ?? last.root;
  const { rounds, commits, readUsage } = cruiseResults(history, project);
  const failed: { item: CruiseResult; reason?: string }[] = [];
  let newest: string | undefined;
  let missingHistory = false;
  const manual: string[] = [];
  const unknown: string[] = [];
  for (const { run, item, currentProject, gap, independent, conflict } of rounds) {
    if (gap) missingHistory = true;
    newest = item.runId;
    if (!currentProject) return formatCruiseClosing(last, context, store.attempts(last.id));
    const source = reference(item) + " · status " + item.runId;
    if (conflict) unknown.push("  " + source);
    for (const check of independent ?? [])
      manual.push(
        cliText(
          "  - [{0}] {1} · {2} · {3}",
          check.number,
          cliText(check.kind === "manual" ? "manual check" : "missing evidence"),
          source,
          text(check.criterion),
        ),
      );
    if (
      ["ended", "verification-failed", "review-blocked", "stop-unconfirmed", "cancelled"].includes(
        item.outcome ?? "",
      )
    )
      failed.push({
        item,
        ...(item.stop?.reason === "repair-failed"
          ? { reason: "repair failed" }
          : (run.failureKind === "timeout" || isFailureKind(run.failureKind)) && {
              reason: run.failureKind,
            }),
      });
  }
  if (newest !== last.id) return;
  const lines: string[] = featureLines(last);
  let unspecified = false;
  if (missingHistory)
    lines.push(
      cliText(
        "Incomplete history. Earlier delivery and acceptance are unknown. See status --cruise-history {0}.",
        cruiseId,
      ),
    );
  if (commits.size) lines.push(cliText("Local commits"));
  for (const [hash, { item, open }] of commits) {
    const id = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(hash)
      ? hash.slice(0, 12)
      : cliText("commit unknown");
    lines.push(
      "  " +
        [
          reference(item),
          id,
          item.objective && text(item.objective.split(/(?<=[。！？])|(?<=[.!?])\s+/u, 1)[0]!, 84),
        ]
          .filter(Boolean)
          .join(" · "),
    );
    if (item.reviewContinued) continue;
    if (item.unverifiedCommit || !open)
      unknown.push("  " + reference(item) + " · status " + item.runId);
    else if (item.reviewItems?.total === 0) {
      unspecified = true;
      lines.push("    " + cliText("no acceptance criteria specified"));
    }
    for (const check of open ?? [])
      manual.push(
        cliText(
          "  - [{0}] {1} · commit {2} · {3}",
          check.number,
          cliText(check.kind === "manual" ? "manual check" : "missing evidence"),
          id,
          text(check.criterion),
        ),
      );
  }
  if (manual.length) lines.push(cliText("Acceptance pending"), ...manual);
  if (unknown.length)
    lines.push(cliText("Acceptance unknown · check the original records"), ...unknown);
  if (!missingHistory && commits.size && !manual.length && !unknown.length && !unspecified)
    lines.push(
      cliText("Acceptance · no open criteria in the linked reviews. Final acceptance is yours."),
    );
  if (failed.length)
    lines.push(
      cliText("Not delivered"),
      ...failed.map(({ item, reason }) => "  " + issue(item, reason)),
    );
  if (failed.length)
    context.receiptNextStep = cliText(
      "Inspect the undelivered work above before starting another cruise.",
    );
  else if (missingHistory)
    context.receiptNextStep = cliText("Review the available history before accepting.");
  else if (unknown.length || manual.length)
    context.receiptNextStep = cliText("Review the open criteria above before accepting.");
  else if (commits.size)
    context.receiptNextStep = cliText("Inspect the listed commits before accepting.");
  const { counts, attempts } = readUsage(store);
  const closing = formatCruiseClosing(last, context, attempts.get(last.id) ?? []);
  if (!closing && last.status !== "succeeded") return;
  if (counts) lines.push(formatCruiseUsageLine(counts));
  if (closing) lines.push(closing);
  else
    lines.push(
      cliText("Next step: ") + cliText("Inspect the last round with status {0}.", last.id),
    );
  return lines.join("\n");
}
