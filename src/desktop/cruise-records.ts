/// <reference lib="dom" />

import { noTaskMessage } from "../cruise-task.js";
import { t, locale } from "../i18n.js";
import type { CruiseListing } from "../store.js";
import type {
  CruiseBrief,
  CruiseResult,
  CruiseRoundOutcome,
  CruiseStop,
  CruiseStopReason,
  DesktopCruise,
  DesktopCruiseRound,
} from "./contracts.js";
import {
  cruiseWaitActive,
  formatCruiseDeadline,
  applyCruiseDeadlineHint,
  parseCruiseDeadline,
  type CruiseDeadlineTarget,
} from "./cruise-deadline.js";
import { historyValue } from "./cruise-history.js";
import { node } from "./elements.js";
import { folderName, statusLabels } from "./ui-text.js";

const sentences = new Intl.Segmenter("en", { granularity: "sentence" });

/** Navigation only. Preserve the actual task, including later constraints, for review and drafts. */
export function cruiseTitle(text = "") {
  const line = text.trim().split(/\r?\n/, 1)[0]!;
  const first = sentences.segment(line).containing(0)?.segment;
  // ICU can split inside a query string or after a numbered list marker.
  if (!first || (first.length < line.length && /[.?!]$/u.test(first)) || /^\d+\.\s*$/u.test(first))
    return line;
  return first.trim().replace(/(?:。|(?<!\.)\.)$/u, "") || line;
}

/** Only a reliably linked follow-up can supersede the original checks. */
function openReviewCount(row: CruiseResult) {
  if (row.reviewContinued) return 0;
  const review = row.latestReviewItems ?? row.reviewItems;
  return review ? Math.max(0, review.total - review.observed) : 0;
}

function missingReview(row: CruiseResult) {
  return row.outcome === "committed" && (!row.reviewItems || row.unverifiedCommit);
}

export function resultWarning(row: CruiseResult) {
  const open = openReviewCount(row);
  if (open) return t("{0} 项待核对", open);
  if (row.earlier?.some(openReviewCount)) return t("之前的轮次待核对");
  if (missingReview(row) || row.earlier?.some(missingReview)) return t("验收信息不完整");
}

/** Keep all unresolved items visible, even on very long cruises. Only ordinary
 * results are deferred. Preserve the original order within each group. */
export function splitResults(results: readonly CruiseResult[]) {
  const flagged: CruiseResult[] = [];
  const ordinary: CruiseResult[] = [];
  for (const row of results) {
    if (row.uncommitted || row.isolated || resultWarning(row)) flagged.push(row);
    else ordinary.push(row);
  }
  const limit = 5;
  return { visible: [...flagged, ...ordinary.slice(0, limit)], more: ordinary.slice(limit) };
}

export function unconfirmedStop(row: CruiseResult) {
  return row.outcome === "stop-unconfirmed" || row.stop?.reason === "stop-unconfirmed";
}

export function priorityConcerns(items: readonly CruiseResult[]) {
  return items.toSorted((a, b) => Number(unconfirmedStop(b)) - Number(unconfirmedStop(a)));
}

/** An observed no-change round belongs in history but is not a new deliverable. */
export function reportSummary(
  report: Pick<
    CruiseBrief,
    | "features"
    | "pendingTasks"
    | "concerns"
    | "results"
    | "ending"
    | "currentProject"
    | "needsInput"
    | "missingHistory"
    | "noTaskReason"
    | "unlinkedAcceptance"
  >,
) {
  const { concerns, results, ending, features } = report;
  const completed = results.filter((r) => r.outcome === "committed");
  // Repeated objectives are grouped for display. Only a verified handoff
  // can transfer an earlier commit's outstanding checks to a later one.
  const commits = completed.flatMap((row) => [...(row.earlier ?? []), row]);
  const incomplete = report.unlinkedAcceptance === "unknown" || commits.some(missingReview);
  const pendingChecks =
    report.unlinkedAcceptance === "pending" || commits.some((row) => openReviewCount(row) > 0);
  const notStarted =
    !features &&
    !report.missingHistory &&
    !concerns.length &&
    !results.length &&
    ending === "no-work";
  function heading() {
    if (report.needsInput) return t("等待你决定");
    if (concerns.length) return t("{0} 项待处理", concerns.length);
    if (report.missingHistory && pendingChecks) return t("轮次记录不完整，仍有验收条件待核对");
    if (report.missingHistory) return t("轮次记录不完整，无法确认全部交付");
    if (report.pendingTasks) return t("还有 {0} 项追加任务未开始", report.pendingTasks);
    if (features && !features.complete)
      return features.verified < features.total
        ? t("功能清单仍有 {0} 项未验收", features.total - features.verified)
        : t("追加改动仍需整体验收");
    if (!completed.length && pendingChecks) return t("只读复核仍有验收条件待核对");
    if (pendingChecks) return t("验收条件待核对");
    if (incomplete) return t("已记录 {0} 项成果，验收信息不完整", completed.length);
    if (features?.complete) return t("功能清单已全部验收");
    if (completed.length) return t("巡航交付了 {0} 项成果", completed.length);
    if (notStarted) return t("这趟没有进入实施");
    if (results.some((item) => item.outcome === "no-change" && item.verdict === "PASS"))
      return t("审查通过，没有新提交");
    return t("本次巡航没有新提交");
  }
  function next() {
    if (!report.currentProject) return t("打开对应项目后可查看详细记录。");
    const stopped = (reason: CruiseStopReason, outcome: CruiseRoundOutcome) =>
      concerns.some((row) => (row.stop ? row.stop.reason === reason : row.outcome === outcome));
    if (concerns.some(unconfirmedStop)) return t("先确认上次执行已经停止，避免重复派发。");
    if (report.needsInput) return report.needsInput;
    if (concerns.some((row) => row.isolated))
      return t("先查看保留的工作区，决定哪些改动值得继续。");
    if (concerns.some((row) => row.stop?.reason === "timeout"))
      return t("先核对超时的阶段和保留的工作区，再决定下一步。");
    if (concerns.some((row) => row.stop?.reason === "repair-failed"))
      return t("先核对修复未通过的记录、审查意见和工作区，再决定如何处理。");
    if (concerns.some((row) => row.stop?.reason === "review-unavailable"))
      return t("请核对保留的现场，选择能只读查看文件的审查者。");
    if (stopped("review-blocked", "review-blocked"))
      return t("先核对审查意见，再把需要修改的部分带到下一趟。");
    if (stopped("checks-failed", "verification-failed"))
      return t("先查看失败的检查，再决定要修复的范围。");
    if (concerns.some((row) => row.uncommitted)) return t("先检查工作区里的未提交改动。");
    if (concerns.length) return t("先展开待处理项，核对最后一次执行的记录。");
    if (report.pendingTasks) return t("打开待办，核对未开始的任务，再决定下一趟的范围。");
    if (features && !features.complete)
      return features.verified < features.total
        ? t("打开功能清单，核对尚未验收的项目和依赖。")
        : t("先核对最新改动是否影响已通过的项目。");
    if (pendingChecks) return t("展开成果，查看还需核对的条件和对应文件。");
    if (report.missingHistory) return t("请先对照巡航历史，核实先前的提交和验收条件。");
    if (incomplete) return t("展开成果，核对原始提交和审查记录。");
    if (features?.complete) return t("展开功能清单，核对每项的验收条件和记录。");
    const reason = ending === "no-work" && noTaskMessage(report.noTaskReason);
    if (reason) return reason;
    if (notStarted) return t("没有选出可执行的步骤，目标仍待确认。可以补充示例或验收条件。");
    if (ending === "deadline" || ending === "max-rounds")
      return t("核对最后一轮，再用原目标继续剩余工作。");
    if (completed.length) return t("展开成果核对文件和审查记录，再决定是否继续。");
    return t("核对本次目标，补充尚未满足的验收条件。");
  }
  return { heading: heading(), next: next(), notStarted };
}

/** Start a new editable draft. Never promote the pending question or raw
 * review to instructions. Leave all overflow visible for the user to edit. */
export function nextCruiseDraft(report: Pick<CruiseBrief, "task" | "decisions">, focus?: string) {
  const { task, decisions } = report;
  return [
    task,
    decisions?.length && [t("上次巡航中你的决定"), ...decisions].join("\n"),
    focus && focus !== task && focus,
  ]
    .filter(Boolean)
    .join("\n\n");
}

function span(className: string, text?: string) {
  const label = node("span", text);
  label.className = className;
  return label;
}

function stateLabel(status: CruiseListing["status"], cancelRequested = false) {
  const stopping = status === "running" && cancelRequested;
  const label = span("cruise-state", stopping ? t("已请求取消") : statusLabels[status]);
  label.dataset.state = stopping ? "cancelled" : status;
  return label;
}

export function deadlineLabel(deadline: string | undefined, short = false) {
  const value = parseCruiseDeadline(deadline);
  if (value === undefined) return t("未设置截止时间");
  if (!short) return formatCruiseDeadline(value);
  return (
    t("截止 ") +
    new Date(value).toLocaleString(locale, {
      month: "numeric",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    })
  );
}

export function roundLabel(cruise: CruiseListing) {
  const { round, maxRounds, completedRounds } = cruise;
  if (round === undefined) return t("轮次未知");
  return [
    t("第 {0} 轮", round),
    maxRounds !== undefined && t("最多 {0} 轮", maxRounds),
    completedRounds !== undefined && t("此前已完成 {0} 轮", completedRounds),
  ]
    .filter(Boolean)
    .join(" · ");
}

function branchName(value?: string) {
  return value?.replace(/^refs\/heads\//, "");
}

/** Abbreviate generated branch names only. Titles and details always use the full ref. */
export function shortCruiseBranch(ref?: string) {
  return branchName(ref)?.replace(
    /^((?:ekiden|codex)\/cruise-[a-f0-9]{8})-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/,
    "$1…",
  );
}

export function cruiseRow(cruise: DesktopCruise, onHistory: (cruiseId: string) => void) {
  const row = node("button");
  row.type = "button";
  row.className = "cruise-record";
  row.dataset.cruise = cruise.cruiseId;
  row.onclick = () => onHistory(cruise.cruiseId);
  const { agent, objective, branch, task, projectName, madRun, features } = cruise.stage ?? {};
  const project = projectName || (cruise.cwd ? folderName(cruise.cwd) : t("未知项目"));
  const goal = cruiseTitle(task || objective);
  const byline = [
    goal && project,
    cruise.round !== undefined && t("第 {0} 轮", cruise.round),
    cruise.status === "running" && agent?.label,
    madRun && t("自动恢复"),
    !goal && shortCruiseBranch(branch),
  ]
    .filter(Boolean)
    .join(" · ");
  const title = span("cruise-record-name");
  const meta = span("cruise-meta");
  meta.append(span("cruise-byline", byline));
  title.append(span("cruise-record-project", goal || project), meta);
  const count = span(
    "cruise-result",
    features
      ? t("已验收 {0}/{1} 项", features.verified, features.total)
      : cruise.commits
        ? t("{0} 次提交", cruise.commits)
        : t("暂无提交"),
  );
  const time = span("cruise-deadline-time", deadlineLabel(cruise.deadline, true));
  time.title = cruise.deadline ?? "";
  time.hidden = !cruise.deadline || cruise.status === "running";
  const hint = span("cruise-deadline-hint");
  const detail = span("cruise-deadline-note");
  const deadline = span("cruise-deadline");
  deadline.append(time, hint, detail);
  const state = stateLabel(cruise.status, cruise.cancelRequested);
  const skipped = cruise.stage?.skipped ?? 0;
  if (cruise.stage?.needsInput) state.textContent = t("等待你决定");
  else if (cruise.status === "succeeded" && skipped > 0) {
    state.textContent = t("{0} 项已跳过", skipped);
    state.dataset.state = "unverified";
    state.dataset.skipped = "true";
  } else if (cruise.status === "succeeded" && features) {
    state.textContent = features.complete ? t("已验收") : t("待验收");
    state.dataset.state = features.complete ? "succeeded" : "unverified";
  } else if (cruise.status === "succeeded" && cruise.stage?.noWork && !cruise.commits) {
    state.textContent = cruise.stage.objective
      ? t("无需改动")
      : cruise.round === 1
        ? t("未进入实施")
        : t("没有下一项");
    state.dataset.state = cruise.stage.objective ? "succeeded" : "unverified";
  } else if (cruise.status === "succeeded" && cruise.commits) {
    state.textContent = t("已交付");
  }
  const original = state.textContent;
  const originalState = state.dataset.state!;
  const target: CruiseDeadlineTarget = {
    cruise,
    update(value, now) {
      const waiting = !cruise.cancelRequested && cruiseWaitActive(cruise.stage, now);
      state.textContent = waiting ? t("等待重试") : original;
      state.dataset.state = waiting ? "running" : originalState;
      if (hint.textContent !== value.text || detail.textContent !== (value.detail ?? ""))
        applyCruiseDeadlineHint({ hint, detail }, value);
      hint.hidden =
        cruise.status !== "running" || value.kind === "unknown" || value.kind === "cancelled";
    },
  };
  meta.append(deadline);
  row.title = [t("查看巡航历程"), task, objective !== task && objective, cruise.cwd]
    .filter(Boolean)
    .join(" · ");
  row.append(title, count, state);
  return { row, deadline: target };
}

export const outcomeLabels: Record<CruiseRoundOutcome, string> = {
  get committed() {
    return t("已提交");
  },
  get "no-task"() {
    return t("没有下一项");
  },
  get "no-change"() {
    return t("无需改动");
  },
  get "needs-input"() {
    return t("等待你决定");
  },
  get "review-blocked"() {
    return t("审查未通过");
  },
  get "verification-failed"() {
    return t("验证失败");
  },
  get "stop-unconfirmed"() {
    return t("停止未确认");
  },
  get running() {
    return t("进行中");
  },
  get cancelled() {
    return t("已取消");
  },
  get ended() {
    return t("暂无提交");
  },
};

export function stopStageLabel(phase?: NonNullable<CruiseStop["phase"]>) {
  if (phase === "setup") return t("工作树初始化");
  if (phase === "plan") return t("规划");
  if (phase === "implement" || phase === "agent") return t("执行");
  if (phase === "repair") return t("修复");
  if (phase === "review") return t("审查");
  if (phase === "test" || phase === "retest") return t("验证");
  if (phase === "commit") return t("本地提交");
  return undefined;
}

export function stopReasonLabel(reason: CruiseStopReason) {
  if (reason === "timeout") return t("本轮超时");
  if (reason === "checks-failed") return t("验证失败");
  if (reason === "repair-failed") return t("修复未通过");
  if (reason === "review-unavailable") return t("审查者无法核对文件");
  if (reason === "review-blocked") return t("审查未通过");
  if (reason === "review-missing-verdict") return t("审查未给出判定");
  return t("停止未确认");
}

/** Display label from the final saved stop when present, otherwise the
 * existing conservative outcome. Never guesses for legacy records. */
export function roundOutcomeLabel(round: Pick<DesktopCruiseRound, "outcome" | "stop" | "commit">) {
  if (round.stop) return stopReasonLabel(round.stop.reason);
  if (round.outcome) return outcomeLabels[round.outcome];
  return round.commit?.trim() ? outcomeLabels.committed : undefined;
}

/** Surface one conclusion, with the phase when it tells the reader what to inspect. */
export function resultStatus(item: CruiseResult) {
  if (item.stop?.reason === "timeout") {
    const stage = stopStageLabel(item.stop.phase);
    if (stage) return t("{0}超时", stage);
  }
  if (item.stop?.reason === "review-blocked" && item.needsVerification)
    return t("审查未通过，需补充验证");
  return roundOutcomeLabel(item) ?? t("巡航记录");
}

const outcomeBriefs: Record<CruiseRoundOutcome, string> = {
  get "needs-input"() {
    return t("本轮已暂停。打开巡航报告，查看需要你决定的问题。");
  },
  get committed() {
    return t("本轮已完成本地提交。");
  },
  get "no-task"() {
    return t("本轮没有选出可继续的任务，巡航已正常收尾。");
  },
  get "no-change"() {
    return t("审查通过，本轮无需改动并正常收尾。");
  },
  get "review-blocked"() {
    return t(
      "审查提出了阻塞或修复意见，本轮未提交。请先核对审查意见与检查点记录，确认工作区现状后再决定如何处理。",
    );
  },
  get "verification-failed"() {
    return t(
      "本轮验证未通过，未产生提交。请先核对验证记录与检查点，确认工作区现状后再决定如何处理。",
    );
  },
  get "stop-unconfirmed"() {
    return t(
      "上次停止尚未确认，旧任务可能仍有副作用。请先核对工作区和检查点，确认旧任务已停止后再操作。",
    );
  },
  get running() {
    return t("本轮仍在进行，结束后可查看结果。");
  },
  get cancelled() {
    return t("本轮已取消，未产生提交。请先确认旧任务已停止，再核对检查点记录和工作区现状。");
  },
  get ended() {
    return t("记录不足以确认本轮结局，未记录提交。请以检查点记录为准核对工作区和下方详情。");
  },
};

function resolveOutcome(round: DesktopCruiseRound): CruiseRoundOutcome {
  if (round.outcome) return round.outcome;
  return round.commit?.trim() ? "committed" : "ended";
}

function stopBrief(round: DesktopCruiseRound, outcome: CruiseRoundOutcome) {
  const reason = round.stop?.reason;
  if (reason === "timeout") {
    const stage = stopStageLabel(round.stop?.phase);
    return stage
      ? t("本轮在{0}阶段超时，未产生提交。请先核对上次尝试和工作区，再决定下一步。", stage)
      : t("本轮超时，未产生提交。请先核对上次尝试和工作区，再决定下一步。");
  }
  if (reason === "checks-failed") return outcomeBriefs["verification-failed"];
  if (reason === "repair-failed")
    return t(
      "本轮修复未通过，未产生有效改动，未提交。请先核对此前的审查意见、检查记录和工作区，再决定如何处理。",
    );
  if (reason === "review-unavailable")
    return t("文件未能独立核实，本轮没有提交。请检查审查者可用的只读工具。");
  if (reason === "review-blocked") return outcomeBriefs["review-blocked"];
  if (reason === "stop-unconfirmed") return outcomeBriefs["stop-unconfirmed"];
  if (reason === "review-missing-verdict")
    return t(
      "审查未给出可判定的 PASS 或 BLOCK 结论，未产生提交。请先核对审查记录和工作区，再查看最新一轮。",
    );
  return outcomeBriefs[outcome];
}

function roundHandoff(round: DesktopCruiseRound) {
  const outcome = resolveOutcome(round);
  const reason = round.stop?.reason;
  const result = reason ? stopReasonLabel(reason) : outcomeLabels[outcome];
  let brief = stopBrief(round, outcome);
  if (round.uncommitted && outcome !== "committed")
    brief += t(" 检查点记录了本轮曾有未提交改动，仍需核对。");
  return { outcome, result, brief };
}

function workspacePath(cwd?: string) {
  const value = cwd?.trim();
  return value ? value : undefined;
}

function workspaceSegments(path: string) {
  return path.split(/[\\/]+/).filter(Boolean);
}

function workspaceKey(path: string) {
  const normalized = path.replace(/\\/g, "/").replace(/\/+$/, "");
  return normalized || "/";
}

function suffixClue(parts: readonly string[], depth: number) {
  return parts.slice(-depth).join("/");
}

function briefWorkspaceClue(parts: readonly string[], fallback: string) {
  if (parts.length === 0) return fallback;
  const name = parts.at(-1) ?? fallback;
  if (parts.length < 2) return name;
  return parts[0] + "/…/" + name;
}

/** Keep the folder name alone unless distinct recorded paths share one; then add
 * the shortest simple parent clue, or a compact root/ellipsis fallback. */
export function historyWorkspaceClues(rounds: readonly DesktopCruiseRound[]) {
  const paths = rounds.map((round) => workspacePath(round.cwd));
  const keys = paths.map((path) => (path ? workspaceKey(path) : undefined));
  const firstByKey = new Map<string, number>();
  for (const [index, key] of keys.entries()) {
    if (key && !firstByKey.has(key)) firstByKey.set(key, index);
  }
  const groups = new Map<string, string[]>();
  const nameByKey = new Map<string, string>();
  for (const key of firstByKey.keys()) {
    const path = paths[firstByKey.get(key)!] ?? key;
    const name = workspaceSegments(path).at(-1) ?? path;
    nameByKey.set(key, name);
    const group = groups.get(name);
    if (group) group.push(key);
    else groups.set(name, [key]);
  }
  const cluesByKey = new Map<string, string>();
  for (const [name, group] of groups) {
    if (group.length === 1) {
      cluesByKey.set(group[0]!, name);
      continue;
    }
    const segments = new Map(
      group.map((key) => [key, workspaceSegments(paths[firstByKey.get(key)!] ?? key)] as const),
    );
    const suffixFor = (key: string, depth: number) => suffixClue(segments.get(key) ?? [], depth);
    for (const key of group) {
      const parts = segments.get(key) ?? [];
      const path = paths[firstByKey.get(key)!] ?? key;
      let clue: string | undefined;
      for (let depth = 2; depth <= 3; depth++) {
        if (depth > parts.length || (depth === parts.length && depth > 2)) break;
        const candidate = suffixFor(key, depth);
        if (group.every((other) => other === key || suffixFor(other, depth) !== candidate))
          clue = candidate;
        if (clue) break;
      }
      cluesByKey.set(key, clue ?? briefWorkspaceClue(parts, path));
    }
  }
  const collisions = new Map<string, string[]>();
  for (const [key, clue] of cluesByKey) {
    const group = collisions.get(clue);
    if (group) group.push(key);
    else collisions.set(clue, [key]);
  }
  const numbered = new Map<string, string>();
  for (const [clue, group] of collisions) {
    if (group.length < 2) continue;
    group.forEach((key, order) => numbered.set(key, clue + " #" + (order + 1)));
  }
  return keys.map((key) => {
    if (!key) return t("工作区未记录");
    return numbered.get(key) ?? cluesByKey.get(key) ?? nameByKey.get(key) ?? t("工作区未记录");
  });
}

export function suggestionOrigin(item: NonNullable<DesktopCruiseRound["origin"]>) {
  return t(
    "第 {0} 轮 · {1} · {2}",
    item.round,
    item.agent,
    item.role === "review" ? t("审查") : t("执行"),
  );
}

/** A shared checkout is in every expanded record. Repeat it in the list only
 * when it distinguishes rounds or a checkout is missing. */
export function historyEntries(rounds: readonly DesktopCruiseRound[]) {
  const first = rounds[0];
  const shared =
    rounds.length > 1 &&
    !!first?.cwd?.trim() &&
    rounds.every((row) => row.cwd === first.cwd && row.branch === first.branch);
  const clues = shared ? [] : historyWorkspaceClues(rounds);
  return rounds.map((row, index) => historyRow(row, clues[index], shared));
}

export function historyRow(round: DesktopCruiseRound, workspaceClue?: string, shared = false) {
  const { outcome, result, brief } = roundHandoff(round);
  const shown =
    round.stop?.reason === "timeout"
      ? "timeout"
      : round.stop?.reason === "repair-failed"
        ? "repair-failed"
        : round.stop?.reason === "review-missing-verdict"
          ? "review-missing-verdict"
          : outcome;
  const row = node("details");
  row.dataset.run = round.runId;
  row.dataset.outcome = shown;
  const title = node("summary");
  title.dataset.state = round.status;
  title.dataset.outcome = shown;
  const label = round.round === undefined ? t("巡航记录") : t("第 {0} 轮", round.round);
  const place = span("cruise-record-name");
  const workspace = workspacePath(round.cwd);
  const clue = workspaceClue ?? (workspace ? folderName(workspace) : t("工作区未记录"));
  const branch = branchName(round.branch);
  const short = shortCruiseBranch(branch);
  const location = short !== branch && branch?.endsWith("/" + clue) ? t("独立工作树") : clue;
  const project = span("cruise-record-project", cruiseTitle(round.objective) || label);
  const source = round.origin && t("来自第 {0} 轮的建议", round.origin.round);
  const fullInfo = [round.objective, source, workspace ?? t("工作区未记录"), branch]
    .filter(Boolean)
    .join(" · ");
  project.title = fullInfo;
  place.append(
    project,
    span(
      "cruise-byline",
      [round.objective && label, source, !shared && location, !shared && short]
        .filter(Boolean)
        .join(" · "),
    ),
  );
  if (round.uncommitted && outcome !== "committed")
    place.append(span("cruise-uncommitted", t("曾有未提交改动")));
  place.title = fullInfo;
  title.title = fullInfo;
  title.append(place, span("cruise-result", result));
  const fields = node("dl");
  const note = span("cruise-handoff", brief);
  const rows: [string, string | undefined, ("code" | "span")?][] = [];
  if (round.objective) rows.push([t("本轮任务"), round.objective, "span"]);
  rows.push([t("状态"), statusLabels[round.status], "span"]);
  if (round.origin) rows.push([t("建议来源"), suggestionOrigin(round.origin), "span"]);
  rows.push(
    [t("工作区"), round.cwd],
    [t("分支"), round.branch],
    [t("提交"), round.commit],
    [t("运行 ID"), round.runId],
  );
  for (const [name, text, tag = "code"] of rows) {
    const pair = node("div");
    const value = node("dd");
    value.append(node(tag, historyValue(text)));
    pair.append(node("dt", name), value);
    fields.append(pair);
  }
  row.append(title, note, fields);
  return row;
}
