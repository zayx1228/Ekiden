/// <reference lib="dom" />

import type { FeatureProgressItem } from "../cruise-feature-map.js";
import { locale, t } from "../i18n.js";
import type { DesktopCruise } from "./contracts.js";
import { node } from "./elements.js";

function featureRow(item: FeatureProgressItem) {
  const row = node("li");
  row.dataset.status = item.status;
  const label = {
    verified: t("已验收"),
    waiting: t("等待依赖"),
    blocked: t("受阻"),
    ready: t("待开始"),
    active: t("执行中"),
  }[item.status];
  const details = node("details");
  details.dataset.feature = item.id;
  const title = node("summary");
  title.append(node("span", item.objective), node("strong", label));
  if (item.status === "active") row.setAttribute("aria-current", "step");
  const acceptance = node("div");
  const criteria = node("ul");
  for (const criterion of item.acceptanceCriteria) criteria.append(node("li", criterion));
  acceptance.append(node("span", t("验收条件")), criteria);
  details.append(title, acceptance);
  const evidence = [
    item.round && t("第 {0} 轮", item.round),
    item.commit?.slice(0, 12),
    item.unchanged && t("已核验，无需修改"),
    item.blockedBy?.length
      ? t("受阻于 {0}", item.blockedBy.join(", "))
      : item.dependencies.length && t("依赖 {0}", item.dependencies.join(", ")),
  ]
    .filter(Boolean)
    .join(" · ");
  const record = node("p");
  record.append(node("code", item.id));
  if (evidence) record.append(" · " + evidence);
  details.append(record);
  row.append(details);
  return row;
}

// Planners may declare the dependent outcome first. Keep prerequisites above
// it, without moving rows when their status changes or altering the saved map.
function featureRows(items: FeatureProgressItem[]) {
  const remaining = new Map(items.map((item) => [item.id, item]));
  const rows: HTMLLIElement[] = [];
  const add = (id: string) => {
    const item = remaining.get(id);
    if (!item) return;
    remaining.delete(id);
    item.dependencies.forEach(add);
    rows.push(featureRow(item));
  };
  for (const item of items) add(item.id);
  return rows;
}

/** A single line during a run. Keep the disclosure, keyboard focus and the
 * reader's position on a polling refresh. Clear private data on navigation. */
export function mountFeatureMap(host: HTMLDetailsElement) {
  const summary = node("summary");
  const list = node("ol");
  let previous: string | undefined;
  let key: string | undefined;
  return (cruise?: DesktopCruise) => {
    const graph = cruise?.features;
    if (!cruise || !graph) {
      if (previous) host.replaceChildren();
      host.hidden = true;
      host.open = false;
      previous = key = undefined;
      return;
    }
    const snapshot = JSON.stringify([locale, cruise.cruiseId, graph]);
    if (snapshot === key) return;
    const sameMap = previous === cruise.cruiseId;
    const expanded = new Set<string>();
    let focused: string | undefined;
    if (sameMap) {
      for (const entry of list.querySelectorAll("details")) {
        if (entry.open) expanded.add(entry.dataset.feature!);
        if (entry.querySelector("summary") === document.activeElement)
          focused = entry.dataset.feature;
      }
    } else {
      host.open = false;
      host.replaceChildren(summary, list);
    }
    previous = cruise.cruiseId;
    key = snapshot;
    const { verified, total, blocked, activeId, nextId, items } = graph;
    const progress = node("progress");
    progress.max = total;
    progress.value = verified;
    progress.setAttribute("aria-label", t("验收进度"));
    const active = activeId ?? nextId;
    const focus = items.find((item) => item.id === active)?.objective;
    const hint = [
      blocked && t("{0} 项受阻", blocked),
      focus && (activeId ? t("执行中 · {0}", focus) : t("下一项 · {0}", focus)),
      verified === total && !graph.complete && t("追加改动仍需整体验收"),
    ]
      .filter(Boolean)
      .join(" · ");
    summary.replaceChildren(
      node("strong", t("功能清单")),
      progress,
      node("span", t("已验收 {0}/{1} 项", verified, total)),
    );
    if (hint) {
      const detail = node("small", hint);
      detail.title = hint;
      if (activeId && !blocked) detail.className = "feature-current";
      summary.append(detail);
    }
    list.replaceChildren(...featureRows(items));
    for (const entry of list.querySelectorAll("details")) {
      entry.open = expanded.has(entry.dataset.feature!);
      if (focused && entry.dataset.feature === focused)
        entry.querySelector("summary")?.focus({ preventScroll: true });
    }
    host.hidden = false;
  };
}
