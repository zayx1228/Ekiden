/// <reference lib="dom" />

import { t, locale } from "../i18n.js";
import type { CruiseListing } from "../store.js";
import type {
  CruiseBrief,
  CruiseRoundOutcome,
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

/** An observed no-change round belongs in history but is not a new deliverable. */
export function reportSummary(
  report: Pick<CruiseBrief, "concerns" | "results" | "ending" | "currentProject">,
) {
  const { concerns, results, ending } = report;
  const completed = results.filter((r) => r.outcome === "committed");
  const notStarted = !concerns.length && !results.length && ending === "no-work";
  const heading = concerns.length
    ? t("有 {0} 项需要你查看", concerns.length)
    : completed.length
      ? t("巡航交付了 {0} 项成果", completed.length)
      : notStarted
        ? t("这趟没有进入实施")
        : results.some((item) => item.outcome === "no-change" && item.verdict === "PASS")
          ? t("审查通过，没有新提交")
          : t("本次巡航没有新提交");
  function next() {
    if (!report.currentProject) return t("打开对应项目后可查看详细记录。");
    if (notStarted) return t("没有选出可执行的步骤，目标仍待确认。可以补充示例或验收条件。");
    if (concerns.some((row) => row.outcome === "stop-unconfirmed"))
      return t("先确认上次执行已经停止，避免重复派发。");
    if (concerns.some((row) => row.isolated))
      return t("先查看保留的工作区，决定哪些改动值得继续。");
    if (concerns.some((row) => row.outcome === "review-blocked"))
      return t("先核对审查意见，再把需要修改的部分带到下一趟。");
    if (concerns.some((row) => row.outcome === "verification-failed"))
      return t("先查看失败的检查，再决定要修复的范围。");
    if (concerns.some((row) => row.uncommitted)) return t("先检查工作区里的未提交改动。");
    if (concerns.length) return t("先展开待处理项，核对最后一次执行的记录。");
    if (ending === "deadline" || ending === "max-rounds")
      return t("核对最后一轮，再用原目标继续剩余工作。");
    if (completed.length) return t("展开成果核对文件和审查记录，再决定是否继续。");
    return t("核对本次目标，补充尚未满足的验收条件。");
  }
  return { heading, next: next(), notStarted };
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

export function cruiseRow(cruise: DesktopCruise, onHistory: (cruiseId: string) => void) {
  const row = node("button");
  row.type = "button";
  row.className = "cruise-record";
  row.dataset.cruise = cruise.cruiseId;
  row.onclick = () => onHistory(cruise.cruiseId);
  const project = span(
    "cruise-record-project",
    cruise.cwd ? folderName(cruise.cwd) : t("未知项目"),
  );
  project.title = cruise.cwd ?? "";
  const { agent, objective, branch, task, madRun } = cruise.stage ?? {};
  const byline = [
    madRun && t("疯跑"),
    cruise.status === "running" && agent?.label,
    cruise.round !== undefined && t("第 {0} 轮", cruise.round),
    task || objective || branchName(branch),
  ]
    .filter(Boolean)
    .join(" · ");
  const title = span("cruise-record-name");
  title.append(project, span("cruise-byline", byline));
  const count = span(
    "cruise-result",
    cruise.commits ? t("{0} 次提交", cruise.commits) : t("暂无提交"),
  );
  const time = span("cruise-deadline-time", deadlineLabel(cruise.deadline, true));
  time.title = cruise.deadline ?? "";
  time.hidden = !cruise.deadline || cruise.status === "running";
  const hint = span("cruise-deadline-hint");
  const detail = span("cruise-deadline-note");
  const deadline = span("cruise-deadline");
  deadline.append(time, hint, detail);
  const state = stateLabel(cruise.status, cruise.cancelRequested);
  if (cruise.status === "succeeded" && cruise.stage?.noWork && !cruise.commits) {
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
      if (hint.textContent !== value.text) applyCruiseDeadlineHint({ hint, detail }, value);
      hint.hidden =
        cruise.status !== "running" || value.kind === "unknown" || value.kind === "cancelled";
    },
  };
  row.title = [t("查看巡航历程"), objective, cruise.cwd].filter(Boolean).join(" · ");
  row.append(title, count, deadline, state);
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

const outcomeBriefs: Record<CruiseRoundOutcome, string> = {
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
    return t("本轮仍在进行，检查点可能继续变化。请等待本轮结束或确认停止后再核对。");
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

function roundHandoff(round: DesktopCruiseRound) {
  const outcome = resolveOutcome(round);
  let brief = outcomeBriefs[outcome];
  if (round.uncommitted && outcome !== "committed")
    brief += t(" 检查点记录了本轮曾有未提交改动，仍需核对。");
  return { outcome, result: outcomeLabels[outcome], brief };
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

export function historyRow(round: DesktopCruiseRound, workspaceClue?: string) {
  const { outcome, result, brief } = roundHandoff(round);
  const row = node("details");
  row.dataset.run = round.runId;
  row.dataset.outcome = outcome;
  const title = node("summary");
  title.dataset.state = round.status;
  title.dataset.outcome = outcome;
  const label = round.round === undefined ? t("巡航记录") : t("第 {0} 轮", round.round);
  const place = span("cruise-record-name");
  const workspace = workspacePath(round.cwd);
  const clue = workspaceClue ?? (workspace ? folderName(workspace) : t("工作区未记录"));
  const branch = branchName(round.branch);
  const project = span("cruise-record-project", round.objective || label);
  const source = round.origin && t("来自第 {0} 轮的建议", round.origin.round);
  const fullInfo = [round.objective, source, workspace ?? t("工作区未记录"), branch]
    .filter(Boolean)
    .join(" · ");
  project.title = fullInfo;
  place.append(
    project,
    span(
      "cruise-byline",
      [round.objective && label, source, clue, branch].filter(Boolean).join(" · "),
    ),
    span("cruise-handoff", brief),
  );
  place.title = fullInfo;
  title.title = fullInfo;
  const state = stateLabel(round.status);
  if (outcome === "no-task") {
    state.dataset.state = "unverified";
    state.textContent = t("未进入实施");
  }
  title.append(place, span("cruise-result", result), state);
  const fields = node("dl");
  for (const [name, text] of [
    ...(round.origin ? [[t("建议来源"), suggestionOrigin(round.origin)]] : []),
    [t("工作区"), round.cwd],
    [t("分支"), round.branch],
    [t("提交"), round.commit],
    [t("运行 ID"), round.runId],
  ]) {
    const pair = node("div");
    const value = node("dd");
    value.append(node("code", historyValue(text)));
    pair.append(node("dt", name), value);
    fields.append(pair);
  }
  row.append(title, fields);
  return row;
}
