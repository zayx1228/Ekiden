/// <reference lib="dom" />
import { workflowRoles } from "../agents/roles.js";
import { t } from "../i18n.js";
import type { Role, SelectableModel } from "../adapters/types.js";
import { canSetEffort, effortLabel } from "../agents/models.js";
import type {
  CruiseAssignments,
  CruiseChoices,
  CruiseRoleCandidate,
  DesktopApi,
} from "./contracts.js";
import { roleOrder } from "./role-order.js";
import { element, node } from "./elements.js";

const labels = {
  get plan() {
    return t("规划");
  },
  get implement() {
    return t("开发与修复");
  },
  get review() {
    return t("审查");
  },
};
const project = "@project";

function candidateModel(candidate: CruiseRoleCandidate) {
  if (candidate.model) return candidate.model;
  if (candidate.modelDefault === "auto") return t("自动选择默认模型");
  if (candidate.modelDefault === "local") return t("未指定（沿用本机配置）");
  return t("默认模型");
}

function candidateEffort(candidate: CruiseRoleCandidate) {
  if (candidate.effort) return effortLabel(candidate.effort);
  return candidate.effortDefault === "local" ? t("未指定（沿用本机配置）") : t("默认");
}

function drawRoleCandidates(target: HTMLElement, candidates: readonly CruiseRoleCandidate[]) {
  const list = node("ol");
  list.className = "cruise-role-candidates";
  for (const [index, candidate] of candidates.entries()) {
    const item = node("li");
    item.className = "cruise-role-candidate";
    item.dataset.rank = String(index);
    const rank = node("span", index === 0 ? t("首选") : t("接力 ") + index);
    rank.className = "cruise-role-rank";
    const name = node("span", candidate.label);
    name.className = "cruise-role-name";
    name.title = candidate.label;
    const detail = node(
      "span",
      t("模型 ") + candidateModel(candidate) + t(" · 推理强度 ") + candidateEffort(candidate),
    );
    detail.className = "cruise-role-config";
    item.append(rank, name, detail);
    list.append(item);
  }
  target.replaceChildren(list);
}

function option(value: string, text: string) {
  const item = node("option", text);
  item.value = value;
  return item;
}

function field(role: Role, key: string, label: string) {
  const select = node("select");
  select.id = "cruise-" + role + "-" + key;
  select.setAttribute("aria-label", labels[role] + " · " + label);
  return select;
}

/** Model catalogs are opt-in, scoped to a single preview and shared by roles.
 * Loading a catalog never changes the user's selection or starts a turn. */
export function mountCruiseModels(
  api: Pick<DesktopApi, "cruiseCatalog">,
  token: string,
  choices: CruiseChoices,
  update: () => void,
  editingTeam = false,
) {
  const refresh = element<HTMLButtonElement>("cruise-refresh-models");
  const status = element("cruise-catalog-status");
  const catalogs = new Map<number, SelectableModel[]>();
  const loading = new Set<number>();
  let active = true;
  let locked = false;

  function build(role: Role) {
    const agent = field(role, "agent", "Agent");
    const model = field(role, "model", t("模型"));
    const effort = field(role, "effort", t("推理强度"));
    const controls = node("div");
    controls.className = "cruise-role-controls";
    const relay = node("details");
    const summary = node("summary");
    const list = node("div");
    relay.append(summary, list);
    relay.className = "cruise-role-relay";
    controls.append(agent, model, effort);
    element("cruise-" + role).replaceChildren(controls, relay);
    agent.replaceChildren(...choices.agents.map((a, index) => option(String(index), a.label)));
    const placeholder = option("-1", t("选择 Agent"));
    placeholder.disabled = true;
    placeholder.hidden = true;
    agent.append(placeholder);
    agent.value = String(choices.primary[role]);
    const index = () => Number(agent.value);
    const order = roleOrder(
      choices,
      role,
      () => labels[role],
      index,
      () => {
        draw();
        report();
      },
    );
    if (choices.fallbacks) relay.append(order.host);
    const current = () => choices.agents[index()]!;
    const primary = () => current().queues[role][0]!;
    const configuredModel = () => (model.value === project ? (primary().model ?? "") : model.value);
    const catalog = () => catalogs.get(index()) ?? [];
    const selected = () =>
      catalog().find((item) =>
        configuredModel() ? item.id === configuredModel() : item.isDefault,
      );
    let valid = true;
    let modelChoice = "";
    let effortChoice = "";

    function drawEffort() {
      const entry = selected();
      const available = canSetEffort(current().source, configuredModel()) && !!entry;
      const levels = available ? entry.efforts : [];
      const options = [
        option(
          "",
          entry?.defaultEffort ? t("默认 · ") + effortLabel(entry.defaultEffort) : t("默认推理"),
        ),
      ];
      if (modelChoice === project && primary().effort)
        options.unshift(option(project, effortLabel(primary().effort!) + t(" · 项目")));
      for (const value of levels) options.push(option(value, t("推理 · ") + effortLabel(value)));
      if (effortChoice && effortChoice !== project && !levels.includes(effortChoice))
        options.push(option(effortChoice, effortLabel(effortChoice) + t(" · 不可用")));
      effort.replaceChildren(...options);
      effort.value = effortChoice;
      effort.title = levels.length ? t("推理强度") : t("当前模型未提供可调推理强度");
      valid =
        order.valid() &&
        (!modelChoice || modelChoice === project || !!entry) &&
        (!effortChoice || effortChoice === project || levels.includes(effortChoice));
      effort.ariaInvalid = String(!valid);
      model.ariaInvalid = String(!valid);
      effort.disabled = locked || (!levels.length && valid);
      const queue = order.queue();
      const chosen: CruiseRoleCandidate = {
        label: primary().label,
        model: configuredModel() || undefined,
        effort: effortChoice === project ? primary().effort : effortChoice || undefined,
        modelDefault:
          current().source === "required-catalog"
            ? "auto"
            : current().source === "configured"
              ? "local"
              : "default",
        effortDefault: current().source === "configured" ? "local" : "default",
      };
      agent.title = [chosen.label, candidateModel(chosen), candidateEffort(chosen)].join(" · ");
      if (!relay.hidden)
        drawRoleCandidates(
          list,
          queue.map((item, i) =>
            i === 0 || item.inheritsSelection ? { ...chosen, label: item.label } : item,
          ),
        );
    }

    function draw() {
      agent.disabled = locked;
      if (index() < 0) return;
      const candidate = primary();
      const entries = catalog();
      const automatic = current().source === "required-catalog" ? t("自动选择模型") : t("默认模型");
      const options = [option("", automatic)];
      if (candidate.model || candidate.effort)
        options.unshift(option(project, (candidate.model ?? automatic) + t(" · 项目")));
      for (const item of entries) options.push(option(item.id, item.id));
      if (
        modelChoice &&
        modelChoice !== project &&
        !entries.some((item) => item.id === modelChoice)
      )
        options.push(option(modelChoice, modelChoice + t(" · 不可用")));
      model.replaceChildren(...options);
      model.value = modelChoice;
      model.title = loading.has(index()) ? t("正在读取模型…") : configuredModel() || automatic;
      model.disabled = locked || (options.length === 1 && !entries.length);
      const queue = order.queue();
      const names = queue.map((item) => item.label);
      summary.textContent =
        (names[0] !== current().label ? names[0] + "  " : "") +
        (names.length > 1 ? t("接力 · ") + names.slice(1).join(" → ") : "");
      if (choices.fallbacks && !summary.textContent) summary.textContent = t("添加候补");
      if (!order.valid()) {
        summary.textContent = t("候补不可用，请移除或替换");
        relay.open = true;
      }
      relay.hidden = !summary.textContent;
      order.draw(locked);
      drawEffort();
    }

    function reset() {
      if (index() < 0) {
        valid = false;
        relay.hidden = true;
        agent.title = t("选择 Agent");
        agent.disabled = locked;
        modelChoice = effortChoice = "";
        model.replaceChildren();
        effort.replaceChildren();
        model.title = effort.title = "";
        model.disabled = effort.disabled = true;
        agent.ariaInvalid = "true";
        return;
      }
      agent.ariaInvalid = "false";
      modelChoice = primary().model || primary().effort ? project : "";
      effortChoice = primary().effort ? project : "";
      draw();
    }
    agent.onchange = () => {
      relay.open = false;
      order.apply(order.selection());
      reset();
      load();
    };
    model.onchange = () => {
      modelChoice = model.value;
      effortChoice = modelChoice === project && primary().effort ? project : "";
      model.title = configuredModel() || t("默认模型");
      drawEffort();
      report();
    };
    effort.onchange = () => {
      effortChoice = effort.value;
      drawEffort();
      report();
    };
    reset();
    return {
      index,
      caption: () => {
        const stage = node("span");
        const name = index() < 0 ? t("不可用") : (order.queue()[0]?.label ?? current().label);
        stage.append(
          node("small", role === "implement" ? t("执行") : labels[role]),
          node("strong", name),
        );
        stage.title = name;
        return stage;
      },
      detail: () => labels[role] + " · " + (index() < 0 ? t("不可用") : agent.title),
      draw,
      languageChanged() {
        agent.setAttribute("aria-label", labels[role] + " · Agent");
        model.setAttribute("aria-label", labels[role] + " · " + t("模型"));
        effort.setAttribute("aria-label", labels[role] + " · " + t("推理强度"));
        placeholder.textContent = t("选择 Agent");
        draw();
      },
      apply(selection: CruiseAssignments) {
        const chosen = selection[role];
        order.apply(chosen?.fallbacks);
        const id = chosen?.agent ?? choices.primary[role];
        agent.value = String(choices.agents[id] ? id : -1);
        relay.open = false;
        reset();
        if (index() < 0) return;
        if (chosen?.model !== undefined) {
          modelChoice = chosen.model;
          effortChoice = chosen.effort ?? "";
          draw();
        }
      },
      valid: () => valid && !loading.has(index()),
      assign(result: CruiseAssignments) {
        if (index() < 0) {
          result[role] = { agent: -1 };
          return;
        }
        const changed =
          (modelChoice !== project && !!(modelChoice || primary().model || primary().effort)) ||
          (effortChoice !== project && !!(effortChoice || primary().effort));
        const fallbacks = order.selection();
        if (changed || fallbacks || index() !== choices.primary[role])
          result[role] = {
            agent: index(),
            ...(fallbacks && { fallbacks }),
            ...(changed && { model: configuredModel() }),
            ...(effortChoice && effortChoice !== project && { effort: effortChoice }),
          };
      },
    };
  }

  const rows = workflowRoles.map(build);
  const valid = () => rows.every((row) => row.valid());
  // A draft can outlive an in-flight catalog request. Only assignments() may launch.
  function snapshot() {
    const result: CruiseAssignments = {};
    for (const row of rows) row.assign(result);
    return result;
  }
  const lineup = document.getElementById("cruise-lineup");
  function summary() {
    if (!lineup) return;
    lineup.replaceChildren(...rows.map((row) => row.caption()));
    lineup.title = rows.map((row) => row.detail()).join("\n");
  }
  summary();
  function report() {
    summary();
    const ids = new Set(rows.map((row) => row.index()));
    const busy = [...ids].some((id) => loading.has(id));
    const missing = [...ids].filter((id) => catalogs.get(id)?.length === 0);
    status.textContent = ids.has(-1)
      ? t("项目指定的 Agent 不可用，请重新选择。")
      : busy
        ? t("正在读取可选模型…")
        : !valid()
          ? t("选中项已不可用，请重新选择。")
          : missing.length
            ? missing.map((id) => choices.agents[id]!.label).join(t("、")) +
              t(" 未返回模型，可沿用默认配置。")
            : editingTeam
              ? ""
              : t("仅本次巡航生效");
    refresh.disabled = locked || busy;
    update();
  }
  function load(force = false) {
    if (!active || locked) return;
    for (const id of new Set(rows.map((row) => row.index()))) {
      if (id < 0 || loading.has(id) || (!force && catalogs.has(id))) continue;
      loading.add(id);
      void api
        .cruiseCatalog({ token, agent: id })
        .catch(() => [])
        .then((entries) => {
          if (!active) return;
          loading.delete(id);
          catalogs.set(id, entries);
          for (const row of rows) if (row.index() === id) row.draw();
          report();
        });
    }
    report();
  }
  refresh.onclick = () => load(true);
  return {
    open: () => load(),
    languageChanged() {
      for (const row of rows) row.languageChanged();
      report();
    },
    apply(selection: CruiseAssignments) {
      for (const row of rows) row.apply(selection);
      load();
    },
    needsAgent: () => rows.some((row) => row.index() < 0),
    valid,
    lock(value: boolean) {
      if (locked === value) return;
      locked = value;
      refresh.disabled = value;
      for (const row of rows) row.draw();
    },
    snapshot,
    assignments() {
      if (!valid()) throw new Error(t("请先检查分工与模型。"));
      const result = snapshot();
      return Object.keys(result).length ? { assignments: result } : {};
    },
    dispose() {
      active = false;
      refresh.onclick = null;
    },
  };
}
