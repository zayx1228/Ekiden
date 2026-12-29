/// <reference lib="dom" />
import { workflowRoles } from "../agents/roles.js";
import { t } from "../i18n.js";
import type { AgentId, SelectableModel } from "../adapters/types.js";
import type { AgentProbes } from "../adapters/status.js";
import { canSetEffort, effortLabel, modelCatalog } from "../agents/models.js";
import type { ModelSettings } from "../config.js";
import type { DesktopAgent, DesktopApi, DesktopSnapshot } from "./contracts.js";
import { populateAgentPicker } from "./agent-option.js";
import { ModelSettingsEdit } from "./model-settings-state.js";
import { element, node } from "./elements.js";
import { errorMessage } from "./ui-text.js";

const hasEffort = (agent: DesktopAgent) => agent.models !== "configured";

export function mountModelSettings(api: DesktopApi) {
  const dialog = element<HTMLDialogElement>("model-dialog");
  const form = element<HTMLFormElement>("model-form");
  const status = element("model-status");
  const refresh = element<HTMLButtonElement>("refresh-models");
  const apply = element<HTMLButtonElement>("apply-models");
  const close = element<HTMLButtonElement>("close-models");
  const projectDefault = element<HTMLInputElement>("model-project-default");
  const cache = new Map<string, { probes: AgentProbes; checkedAt: number }>();
  const role = (id: (typeof workflowRoles)[number]) => element<HTMLSelectElement>("role-" + id);
  const agentList = element("model-agents");
  let rows: DesktopAgent[] = [];
  let built = "";
  const model = (id: string) => element<HTMLSelectElement>("agent-model-" + id);
  const reasoning = (id: string) => element<HTMLSelectElement>("reasoning-" + id);
  let root = "";
  const edit = new ModelSettingsEdit();
  let save: (settings: ModelSettings, next?: DesktopSnapshot) => void;
  let generation = 0;
  let reading = false;
  let saving = false;
  let error = "";

  function buildRow(agent: DesktopAgent) {
    const section = node("section");
    section.className = "model-row";
    section.dataset.agent = agent.id;
    const identity = node("div");
    identity.className = "model-agent";
    const info = node("p");
    info.id = "catalog-" + agent.id;
    const name = node("h2", agent.label);
    name.title = agent.label;
    identity.append(name, info);
    section.append(identity);

    function field(label: string, prefix: string) {
      const control = node("label");
      const select = node("select");
      select.id = prefix + agent.id;
      select.setAttribute("aria-label", agent.label + " " + label);
      control.append(node("span", label), select);
      section.append(control);
      return select;
    }

    const modelSelect = field(t("模型"), "agent-model-");
    modelSelect.setAttribute("aria-describedby", info.id);
    if (hasEffort(agent)) {
      field(agent.models === "required-catalog" ? t("推理变体") : t("推理强度"), "reasoning-");
      modelSelect.onchange = () => drawReasoning(agent, "");
    } else {
      section.append(node("p", t("沿用本机配置")));
    }
    return section;
  }

  /** Populate the native role pickers once per opening. A catalog refresh must
   * not interrupt a choice, and an absent agent belongs only to its project. */
  function syncRows(agents: DesktopAgent[], choices: ModelSettings["roles"]) {
    rows = agents;
    const ids = JSON.stringify(agents);
    if (ids !== built) {
      built = ids;
      cache.delete(root);
      agentList.replaceChildren(...agents.map(buildRow));
    }
    for (const id of workflowRoles) populateAgentPicker(role(id), agents, choices?.[id] ?? "");
  }

  function items(id: AgentId): SelectableModel[] {
    const probe = cache.get(root)?.probes[id];
    if (!probe || "error" in probe || !probe.authenticated) return [];
    return modelCatalog(probe);
  }

  function chooseOptions(
    select: HTMLSelectElement,
    value: string,
    empty: string,
    options: HTMLOptionElement[],
  ) {
    const next = options.filter((option) => option.value);
    if (value && !next.some((option) => option.value === value))
      next.push(
        new Option(value + (options.length ? t(" · 当前目录未列出") : t(" · 当前配置")), value),
      );
    select.replaceChildren(new Option(empty, ""), ...next);
    select.value = value;
  }

  function drawReasoning(agent: DesktopAgent, value: string) {
    const chosen = model(agent.id).value;
    const catalog = items(agent.id);
    const entry = chosen
      ? catalog.find((item) => item.id === chosen)
      : agent.models === "catalog"
        ? catalog.find((item) => item.isDefault)
        : undefined;
    const advertised = entry?.efforts ?? [];
    const fallback = entry?.defaultEffort
      ? t("默认 · ") + effortLabel(entry.defaultEffort)
      : t("默认");
    const select = reasoning(agent.id);
    chooseOptions(
      select,
      value,
      fallback,
      advertised.map((name) => {
        const label = effortLabel(name);
        return new Option(
          label.toLowerCase() === name.toLowerCase() ? label : label + " · " + name,
          name,
        );
      }),
    );
    select.disabled = saving || (!advertised.length && !value);
  }

  const noProbes = () => rows.length > 0 && rows.every(({ id }) => !cache.get(root)?.probes[id]);

  function state() {
    refresh.disabled = reading || saving;
    apply.textContent = saving
      ? t("正在保存…")
      : projectDefault.checked
        ? t("保存并应用")
        : t("应用到会话");
    close.disabled = apply.disabled = projectDefault.disabled = saving;
    for (const id of workflowRoles) role(id).disabled = saving;
    for (const agent of rows) {
      model(agent.id).disabled = saving || model(agent.id).options.length <= 1;
      if (saving && hasEffort(agent)) reasoning(agent.id).disabled = true;
    }
    status.textContent =
      error ||
      (saving
        ? ""
        : reading
          ? t("正在读取本机目录…")
          : noProbes()
            ? t("未读到模型目录，仍可调整分工。")
            : "");
    status.dataset.error = String(!!error);
  }

  function render(settings: ModelSettings) {
    const emptyCatalog = noProbes();
    for (const agent of rows) {
      const id = agent.id;
      const list = items(id);
      const nativeDefault = list.find((item) => item.isDefault);
      const empty = nativeDefault
        ? t("默认 · ") + nativeDefault.name
        : agent.models === "required-catalog"
          ? t("自动选择")
          : t("默认");
      chooseOptions(
        model(id),
        settings.models[id] ?? "",
        empty,
        list.map((item) => {
          const option = new Option(item.name, item.id);
          option.title = item.id;
          return option;
        }),
      );
      const info = element("catalog-" + id);
      const probe = cache.get(root)?.probes[id];
      const catalogError = probe && !("error" in probe) ? probe.catalogError : undefined;
      const count =
        agent.models === "configured"
          ? t("{0} 个已配置的模型", list.length)
          : t("{0} 个可选模型", list.length);
      info.textContent = reading
        ? ""
        : catalogError || (probe && "error" in probe)
          ? t("目录读取失败")
          : list.length
            ? ""
            : probe && !probe.authenticated
              ? t("无可用订阅或模型")
              : t("暂无目录");
      info.title = probe && "error" in probe ? probe.error : (catalogError ?? "");
      info.hidden = emptyCatalog || !info.textContent;
      model(id).title = info.title || (list.length ? count : info.textContent);
    }
    for (const agent of rows)
      if (hasEffort(agent)) drawReasoning(agent, settings.efforts[agent.id] ?? "");
    state();
  }

  function values(): ModelSettings {
    // Preserve preferences for agents missing from this machine's current registry.
    const { models, efforts } = edit.values() ?? { models: {}, efforts: {} };
    for (const agent of rows) {
      const value = model(agent.id).value;
      if (value) models[agent.id] = value;
      else delete models[agent.id];
      if (!hasEffort(agent)) continue;
      delete efforts[agent.id];
      const effort = reasoning(agent.id).value;
      if (effort && canSetEffort(agent.models, models[agent.id])) efforts[agent.id] = effort;
    }
    return {
      models,
      efforts,
      roles: {
        plan: role("plan").value as AgentId,
        implement: role("implement").value as AgentId,
        review: role("review").value as AgentId,
      },
    };
  }

  async function read() {
    const token = ++generation;
    const project = root;
    reading = true;
    error = "";
    state();
    try {
      const result = await api.quotas(project);
      if (token === generation) {
        const probes = { ...result.probes };
        for (const [provider, pool] of Object.entries(result.accounts ?? {})) {
          const preferred = pool.order[0]!;
          probes[provider] = result.probes[preferred.id];
        }
        cache.set(project, { checkedAt: result.checkedAt, probes });
      }
    } catch (e) {
      if (token === generation) error = errorMessage(e);
    } finally {
      if (token === generation) {
        reading = false;
        render(values());
      }
    }
  }

  projectDefault.onchange = state;
  refresh.onclick = () => void read();
  const cancel = () => {
    edit.cancel();
    dialog.close();
  };
  close.onclick = cancel;
  dialog.oncancel = (event) => {
    if (saving) event.preventDefault();
    else edit.cancel();
  };
  dialog.onclose = () => {
    edit.cancel();
    ++generation;
    reading = false;
  };
  form.onsubmit = (event) => {
    event.preventDefault();
    if (saving) return;
    const settings = values();
    const persist = projectDefault.checked;
    edit.edit(settings);
    edit.setProjectDefault(persist);
    const commit = edit.commit();
    if (!commit) return;
    if (!commit.projectDefault) {
      save(commit.settings);
      edit.cancel();
      dialog.close();
      return;
    }
    saving = true;
    error = "";
    state();
    void api
      .saveModelDefaults({ root: commit.root, settings: commit.settings })
      .then((snapshot) => {
        save(commit.settings, snapshot);
        edit.cancel();
        dialog.close();
      })
      .catch((e) => {
        error = errorMessage(e);
      })
      .finally(() => {
        saving = false;
        render(edit.values() ?? commit.settings);
      });
  };
  const open = (
    project: string,
    settings: ModelSettings,
    agents: DesktopAgent[],
    applySettings: typeof save,
  ) => {
    if (dialog.open) return;
    root = project;
    save = applySettings;
    error = "";
    const opened = edit.open(project, settings);
    syncRows(agents, opened.roles);
    const previous = cache.get(project);
    reading = !previous || Date.now() - previous.checkedAt > 60_000;
    projectDefault.checked = edit.projectDefault;
    render(opened);
    dialog.showModal();
    if (reading) void read();
  };
  return Object.assign(open, { invalidate: () => cache.clear() });
}
