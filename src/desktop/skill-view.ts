/// <reference lib="dom" />
import { t } from "../i18n.js";
import { confirmAction } from "./sheet.js";
import {
  resolveSkills,
  type SkillCatalog,
  type SkillChange,
  type SkillEntry,
  type SkillOrigin,
  type SkillTarget,
} from "../skills.js";
import type { DesktopApi, DesktopSnapshot } from "./contracts.js";
import type { ComposerDraft } from "./composer-toolbar.js";
import { locale } from "../i18n.js";
import { element, node } from "./elements.js";
import { folderName } from "./ui-text.js";

interface Host {
  snapshot(): DesktopSnapshot;
  selected(): string;
  composer(): ComposerDraft | undefined;
  agent(): string;
  active(): "skills" | "mcp" | undefined;
  report(error?: unknown): void;
  open(): void;
}
type Scope = "global" | "project" | "chat";
export function mountSkillView(api: DesktopApi, host: Host) {
  const quick = element<HTMLButtonElement>("compose-skills");
  const badge = quick.querySelector("small")!;
  const scopes = [...document.querySelectorAll<HTMLButtonElement>(".skill-scope button")];
  const agent = element<HTMLSelectElement>("skill-agent");
  const source = element<HTMLSelectElement>("skill-source");
  const status = element<HTMLSelectElement>("skill-status");
  const search = element<HTMLInputElement>("skill-search");
  const mcpSource = element<HTMLSelectElement>("mcp-source");
  const mcpSearch = element<HTMLInputElement>("mcp-search");
  const list = element("skill-rows");
  const servers = element("mcp-rows");
  let catalog: SkillCatalog | undefined;
  let scope: Scope = "chat";
  let summaryKey = "";
  let summaryTicket = 0;
  let targetKey = "";
  let catalogLocale = locale;
  let generation = 0;
  let busy = false;

  function current(): SkillTarget {
    const project = host.snapshot().projects.find((p) => p.current)?.root ?? "";
    return { project, chat: project ? host.selected() : "" };
  }

  function agentLabel(id: string) {
    if (id === "ekiden") return "Ekiden";
    return catalog?.agents.find((agent) => agent.id === id)?.label ?? id;
  }

  function origin(s: SkillOrigin) {
    return [agentLabel(s.agent), s.account, scopeName(s), s.plugin, s.disabled && t("已停用")]
      .filter(Boolean)
      .join(" · ");
  }

  function scopeName(s: SkillOrigin) {
    const path = host.snapshot().projects.find((p) => p.root === s.project)?.cwd ?? s.project;
    return path ? folderName(path) : t("全局");
  }

  function sourcesFor(entry: SkillEntry) {
    const all = entry.sources;
    if (all.length <= 1) return origin(all[0] ?? { agent: "ekiden" });
    const selected = all.find((s) => s.agent === source.value);
    if (selected) return origin(selected);
    return [t("共享目录"), scopeName(all[0]!), t("{0} 个 Agent", all.length)].join(" · ");
  }

  function summary(force = false) {
    const target = current();
    const primary = host.agent();
    const draft = host.composer();
    // Only send versioned references for a badge, never the private handoff body.
    const selection = draft?.handoff
      ? { handoff: draft.handoff.mounts }
      : draft?.team
        ? { team: { id: draft.team.id, revision: draft.team.revision } }
        : {};
    const head = host.snapshot().runs.find((r) => r.conversationId === target.chat);
    const key = JSON.stringify([target, primary, selection, head?.id, head?.status, locale]);
    if (!force && summaryKey === key) return;
    summaryKey = key;
    const ticket = ++summaryTicket;
    badge.hidden = true;
    quick.disabled = !target.project;
    quick.title = t("会话技能");
    quick.setAttribute("aria-label", quick.title);
    if (!target.project) return;
    void api
      .skillSummary({ target, agent: primary, ...selection })
      .then((names) => {
        if (ticket !== summaryTicket) return;
        badge.textContent = String(names.length);
        badge.hidden = !names.length;
        quick.title = names.length ? t("已挂载技能 · ") + names.join(", ") : t("选择会话技能");
        quick.setAttribute("aria-label", quick.title);
      })
      .catch(() => {
        if (ticket === summaryTicket) summaryKey = "";
      });
  }

  function options(select: HTMLSelectElement, ids: string[], label: string) {
    const selected = select.value;
    select.replaceChildren(
      new Option(label, ""),
      ...[...new Set(ids)].sort().map((id) => new Option(agentLabel(id), id)),
    );
    if (ids.includes(selected)) select.value = selected;
  }

  async function load(refresh = false, change?: SkillChange) {
    if (!host.active()) return;
    const ticket = ++generation;
    const target = current();
    targetKey = JSON.stringify(target);
    catalogLocale = locale;
    host.report();
    busy = true;
    list.setAttribute("aria-busy", "true");
    if (!change) {
      list.replaceChildren(node("p", t("正在扫描本地配置…")));
      servers.replaceChildren(node("p", t("正在扫描本地配置…")));
    }
    try {
      const next = await api.skills({ target, refresh, ...(change && { change }) });
      if (change) summary(true);
      if (ticket !== generation || targetKey !== JSON.stringify(current())) return;
      catalog = next;
      options(
        source,
        next.entries.flatMap((e) => e.sources.map((s) => s.agent)),
        t("全部来源"),
      );
      options(
        mcpSource,
        next.mcp.map((s) => s.agent),
        t("全部来源"),
      );
      options(
        agent,
        [...next.agents.map((a) => a.id), ...next.bindings.map((b) => b.agent).filter(Boolean)],
        t("所有 Agent"),
      );
      render();
    } catch (reason) {
      if (ticket === generation) {
        host.report(reason);
        if (!change) {
          list.replaceChildren();
          servers.replaceChildren();
        } else render();
      }
    } finally {
      if (ticket === generation) {
        busy = false;
        list.removeAttribute("aria-busy");
      }
    }
  }

  function action(text: string, run: () => void) {
    const button = node("button", text);
    button.className = "button mini";
    button.onclick = () => {
      if (!busy) run();
    };
    return button;
  }

  function controls(entry: SkillEntry, active: boolean, inherited: boolean) {
    const { id, version, archived } = entry;
    const tools = node("div");
    tools.className = "skill-actions";
    const details = node("details");
    const label = node("summary", entry.name);
    label.title = entry.name;
    const text = node("p", entry.description);
    const sources = node("small", sourcesFor(entry));
    const info = node("div");
    info.className = "skill-detail";
    const file = node("code", entry.file);
    const preview = node("pre");
    preview.hidden = true;
    const view = (rev: string) => async () => {
      try {
        preview.textContent = await api.previewSkill({ id, version: rev });
        preview.hidden = false;
      } catch (error) {
        host.report(error);
      }
    };
    const ask = (
      title: string,
      description: string,
      label: string,
      operation: "update" | "archive" | "forget",
      revision = version,
    ) =>
      action(label, async () => {
        const ticket = generation;
        if (!(await confirmAction(title, description, label, { danger: operation !== "update" })))
          return;
        if (host.active() !== "skills") return;
        if (ticket !== generation || busy) {
          host.report(new Error(t("技能版本已变化，请刷新后再试。")));
          return;
        }
        await load(false, { id, version: revision, action: operation });
        if (document.activeElement === document.body) search.focus({ preventScroll: true });
      });
    tools.append(action(t("查看说明"), view(version)));
    if (!entry.saved)
      tools.append(action(t("收录"), () => void load(false, { id, version, action: "save" })));
    if (entry.sourceState === "changed" && entry.availableVersion) {
      const rev = entry.availableVersion;
      tools.append(
        action(t("查看新版"), view(rev)),
        ask(
          t("更新「{0}」的快照？", entry.name),
          t("所有挂载该技能的会话都将使用新版说明。"),
          t("更新快照"),
          "update",
          rev,
        ),
      );
    }
    tools.append(
      archived
        ? ask(
            t("从技能库移除「{0}」？", entry.name),
            t("只移除本地快照。原文件会保留，扫描时仍可发现。"),
            t("从技能库移除"),
            "forget",
          )
        : ask(
            t("归档「{0}」？", entry.name),
            t("归档后会取消所有项目和会话中的挂载。原始文件和 Agent 的原生配置会保留。"),
            t("归档"),
            "archive",
          ),
    );
    const binding = (enabled: boolean | null) =>
      void load(false, {
        id,
        version,
        action: "bind",
        scope,
        agent: scope === "chat" ? "" : agent.value,
        enabled,
      });
    const override = scope === "chat" && catalog?.bindings.some((b) => b.id === id && b.chat);
    if (override) tools.append(action(t("恢复继承"), () => binding(null)));
    if (entry.sources.length > 1) info.append(node("small", entry.sources.map(origin).join(" / ")));
    const assigned = catalog?.bindings
      .filter((b) => b.id === id)
      .map((b) => {
        if (b.chat) return b.enabled ? t("本次会话") : t("本次会话已停用");
        return [
          b.project ? t("当前项目") : t("所有项目"),
          b.agent ? agentLabel(b.agent) : t("所有 Agent"),
        ].join(" · ");
      });
    if (assigned?.length) info.append(node("small", t("挂载位置") + " · " + assigned.join(" / ")));
    info.append(file, tools, preview);
    if (scope === "chat" && !override && inherited && active) label.append(node("em", t("继承")));
    label.append(sources);
    details.append(label);
    if (entry.description) details.append(text);
    if (entry.sourceState === "missing")
      details.append(node("small", t("来源未找到，保留已收录的说明。")));
    if (entry.sourceState === "changed")
      details.append(node("small", t("来源已更新，正在使用之前的快照。")));
    if (entry.manualOnly) details.append(node("small", t("仅限手动选择")));
    details.append(info);
    const row = node("article");
    row.dataset.id = id;
    row.append(details);
    if (archived) {
      row.append(action(t("恢复"), () => void load(false, { id, version, action: "restore" })));
    } else {
      const toggle = node("input");
      toggle.type = "checkbox";
      toggle.setAttribute("role", "switch");
      toggle.setAttribute("aria-label", t("挂载 ") + entry.name);
      toggle.checked = active;
      // Previous custom targets remain selectable so their bindings can be removed.
      const unavailable = agent.value && !catalog?.agents.some(({ id }) => id === agent.value);
      toggle.disabled = scope !== "chat" && (!!entry.manualOnly || (!!unavailable && !active));
      toggle.onchange = () => {
        const enabled = toggle.checked;
        toggle.checked = active;
        if (busy) return;
        toggle.disabled = true;
        void binding(enabled ? true : scope === "chat" && inherited ? false : null);
      };
      row.append(toggle);
    }
    return row;
  }

  function render() {
    if (!catalog) return;
    const { entries, mcp, bindings, previous, warnings } = catalog;
    // Keep filters available after a search with no matches. An empty
    // catalog, in contrast, has no source or scope to select.
    element("skill-options").hidden = !entries.length;
    element("mcp-filters").hidden = !mcp.length;
    source.hidden = source.options.length <= 2;
    mcpSource.hidden = mcpSource.options.length <= 2;
    const target = current();
    if (!target.project) scope = "global";
    for (const button of scopes) {
      button.disabled = button.dataset.scope !== "global" && !target.project;
      button.setAttribute("aria-pressed", String(button.dataset.scope === scope));
    }
    element("skill-agent-row").hidden = scope === "chat";
    element("skill-scope-note").textContent = !entries.length
      ? ""
      : scope === "chat"
        ? t("技能随会话交接。")
        : agent.value
          ? t("所选 Agent 使用后，技能会跟随会话接力。")
          : t("对所有 Agent 和巡航生效。");
    const inherited = new Set(
      resolveSkills(
        bindings.filter((b) => !b.chat),
        entries,
        host.agent(),
        previous,
      ).map((ref) => ref.id),
    );
    const enabled = new Set(
      scope === "chat"
        ? resolveSkills(bindings, entries, host.agent(), previous).map((ref) => ref.id)
        : bindings
            .filter(
              (b) =>
                !b.chat &&
                b.project === (scope === "global" ? "" : target.project) &&
                b.agent === agent.value &&
                b.enabled,
            )
            .map((b) => b.id),
    );
    const query = search.value.trim().toLowerCase();
    const shown = entries.filter(
      (e) =>
        e.archived === (status.value === "archived") &&
        (status.value !== "active" || enabled.has(e.id)) &&
        (status.value !== "saved" || e.saved) &&
        (!source.value || e.sources.some((s) => s.agent === source.value)) &&
        [e.name, e.description, ...e.sources.map(origin)].join(" ").toLowerCase().includes(query),
    );
    // Keep the switch under the pointer while the user selects several skills.
    shown.sort(
      (a, b) => a.name.localeCompare(b.name, locale) || a.file.localeCompare(b.file, locale),
    );
    const open = new Set(
      [...list.querySelectorAll<HTMLElement>("article:has(details[open])")].map(
        (el) => el.dataset.id,
      ),
    );
    const focus = list.querySelector<HTMLElement>("article:focus-within")?.dataset.id;
    list.replaceChildren(
      ...shown.map((e) => {
        const row = controls(e, enabled.has(e.id), inherited.has(e.id));
        if (open.has(e.id)) row.querySelector("details")!.open = true;
        return row;
      }),
    );
    if (focus)
      list
        .querySelector<HTMLElement>('article[data-id="' + focus + '"] input')
        ?.focus({ preventScroll: true });
    if (!shown.length)
      list.append(
        node(
          "p",
          entries.length ? t("没有匹配的技能。") : t("导入本地 SKILL.md 文件即可添加技能。"),
        ),
      );
    const q = mcpSearch.value.trim().toLowerCase();
    servers.replaceChildren();
    for (const item of mcp) {
      if (mcpSource.value && item.agent !== mcpSource.value) continue;
      if (!(item.name + " " + origin(item)).toLowerCase().includes(q)) continue;
      const row = node("article");
      const name = node("details");
      const summary = node("summary", item.name);
      summary.append(node("small", origin(item)));
      name.append(summary, node("code", item.file));
      const state = node("small", item.enabled ? t("已配置") : t("已停用"));
      row.append(name, state);
      servers.append(row);
    }
    if (!servers.childElementCount)
      servers.append(
        node("p", mcp.length ? t("没有找到匹配的 MCP 服务。") : t("未配置 MCP 服务。")),
      );
    if (warnings.length)
      for (const container of [list, servers]) {
        const note = node("details");
        note.append(
          node("summary", t("部分位置未能读取，或已达到扫描上限")),
          node("pre", warnings.join("\n")),
        );
        container.append(note);
      }
  }

  for (const item of scopes)
    item.onclick = () => {
      scope = item.dataset.scope as Scope;
      render();
    };
  for (const control of [search, source, status, agent, mcpSearch, mcpSource])
    control.oninput = render;
  element("refresh-skills").onclick = element("refresh-mcp").onclick = () => void load(true);
  element("import-skill").onclick = async () => {
    try {
      if (await api.importSkill()) {
        source.value = "";
        status.value = "saved";
        search.value = "";
        await load(true);
      }
    } catch (reason) {
      host.report(reason);
    }
  };
  quick.onclick = () => {
    scope = "chat";
    source.value = "";
    status.value = "all";
    search.value = "";
    host.open();
  };
  api.onSkillsChanged(() => {
    summary(true);
    if (host.active()) void load();
  });
  return {
    show: () => {
      scope = current().project ? "chat" : "global";
      void load(true);
    },
    sync: () => {
      summary();
      if (host.active() && (targetKey !== JSON.stringify(current()) || catalogLocale !== locale))
        void load();
    },
  };
}
