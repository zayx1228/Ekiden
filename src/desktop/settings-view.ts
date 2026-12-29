/// <reference lib="dom" />
import { t } from "../i18n.js";
import { confirmAction } from "./sheet.js";
import type { Preferences, ProjectChange, SavedProject } from "../preferences.js";
import type { DesktopApi, DesktopSnapshot } from "./contracts.js";
import type { ComposerDraft } from "./composer-toolbar.js";
import { element, node } from "./elements.js";
import { showSidebarMenu } from "./sidebar.js";
import { errorMessage, folderName, projectNames } from "./ui-text.js";
import { showScenarios } from "./scenario-view.js";
import { showProfiles } from "./profile-view.js";
import { showProtections } from "./protection-view.js";
import { mountAbout } from "./about-view.js";
import { mountTeams } from "./settings-teams.js";
import { mountSkillView } from "./skill-view.js";

interface SettingsHost {
  get(): Preferences;
  apply(next: Preferences): void;
  snapshot(): DesktopSnapshot;
  selected(): string;
  composer(): ComposerDraft | undefined;
  agent(): string;
  editTeam(id?: string): void;
  changeProject(change: ProjectChange): Promise<void>;
  error(error: unknown): void;
}

export function mountSettings(api: DesktopApi, host: SettingsHost) {
  const dialog = element<HTMLDialogElement>("preferences-dialog");
  const error = element("settings-error");
  const menu = element("project-menu");
  const nav = [...dialog.querySelectorAll<HTMLButtonElement>("button[data-section]")];
  const language = element<HTMLSelectElement>("settings-language");
  const theme = element<HTMLSelectElement>("settings-theme");
  const send = element<HTMLSelectElement>("settings-send");
  const predictions = element<HTMLSelectElement>("settings-predictions");
  const reopen = element<HTMLInputElement>("settings-reopen");
  if (api.isMac) element("modifier-enter").textContent = "⌘ + Enter";
  let projectKey = "";
  let changing = false;
  let active = "general";
  const teams = mountTeams(api, host.editTeam, report);
  const about = mountAbout(api, report);
  let failed = 0;
  const warning = () => {
    const tab = nav.find((item) => item.dataset.section === "acceptance");
    for (const button of [element("open-settings"), element("rail-settings"), tab]) {
      if (!button) continue;
      button.toggleAttribute("data-check-failed", failed > 0);
      if (failed)
        button.setAttribute("aria-description", t("有 {0} 个操作验收场景未通过。", failed));
      else if (button.id !== "rail-settings") button.removeAttribute("aria-description");
      else button.setAttribute("aria-description", t("语言、外观、技能和项目"));
    }
  };
  if (!api.inScenario && api.onScenariosChanged) {
    const updateWarnings = async (automatic = false) => {
      failed = (await api.scenarios()).filter((item) => item.enabled && item.latest?.failed).length;
      warning();
      if (automatic && dialog.open && active === "acceptance")
        showScenarios(element("scenario-list"), api);
    };
    api.onScenariosChanged((automatic) => void updateWarnings(automatic).catch(report));
    void updateWarnings().catch(report);
  }
  const profiles = element<HTMLButtonElement>("show-profiles");
  if (profiles) profiles.onclick = () => showProfiles(api);
  const skills = mountSkillView(api, {
    snapshot: host.snapshot,
    selected: host.selected,
    composer: host.composer,
    agent: host.agent,
    open: () => open("skills"),
    report,
    active: () => (dialog.open && (active === "skills" || active === "mcp") ? active : undefined),
  });

  function report(reason?: unknown) {
    if (reason && !dialog.open) return host.error(reason);
    error.hidden = !reason;
    error.textContent = reason ? errorMessage(reason) : "";
  }

  async function change(project: SavedProject, action: ProjectChange["action"]) {
    if (changing) return;
    changing = true;
    try {
      if (action === "remove") {
        const remove = await confirmAction(
          t("从 Ekiden 移除「{0}」？", folderName(project.cwd)),
          t("项目文件、会话和草稿都会保留。重新打开此目录即可找回记录。"),
          t("从列表移除"),
          { danger: true, path: project.cwd, directory: true },
        );
        if (!remove) return;
        const { projects, archivedProjects = [] } = host.snapshot();
        if (
          ![...projects, ...archivedProjects].some(
            (p) => p.root === project.root && p.cwd === project.cwd,
          )
        )
          throw new Error(t("项目列表已变化，请刷新后再试。"));
      }
      report();
      await host.changeProject({ root: project.root, action });
      if (dialog.open && active === "projects" && document.activeElement === document.body)
        nav.find((item) => item.dataset.section === "projects")?.focus({ preventScroll: true });
    } catch (reason) {
      report(reason);
    } finally {
      changing = false;
    }
  }

  function projectMenu(project: SavedProject, anchor: HTMLElement) {
    element("archive-project").onclick = () => {
      menu.hidePopover();
      void change(project, "archive");
    };
    element("remove-project").onclick = () => {
      menu.hidePopover();
      anchor.focus({ preventScroll: true });
      void change(project, "remove");
    };
    element("manage-projects").onclick = () => {
      menu.hidePopover();
      open("projects");
    };
    showSidebarMenu(menu, anchor);
  }

  function projectRow(project: SavedProject, archived: boolean, label: string) {
    const row = node("div");
    row.className = "setting-row";
    const name = node("details");
    const summary = node("summary", label);
    summary.title = project.cwd;
    name.append(summary, node("code", project.cwd));
    const toggle = node("button", archived ? t("恢复") : t("归档"));
    toggle.className = "button";
    toggle.dataset.root = project.root;
    toggle.ariaLabel = toggle.textContent + " · " + label;
    toggle.dataset.action = archived ? "restore-sample" : "archive-sample";
    toggle.onclick = () => void change(project, archived ? "restore" : "archive");
    const remove = node("button", t("移除"));
    remove.className = "remove-item";
    remove.ariaLabel = t("移除") + " · " + label;
    remove.onclick = () => void change(project, "remove");
    row.append(name, toggle, remove);
    return row;
  }

  function refresh() {
    skills.sync();
    if (!dialog.open) return;
    const { projects, archivedProjects = [] } = host.snapshot();
    if (active !== "projects") return;
    const next = JSON.stringify([projects.map(({ root, cwd }) => [root, cwd]), archivedProjects]);
    if (next === projectKey) return;
    projectKey = next;
    const list = element("settings-project-list");
    const names = projectNames([...projects, ...archivedProjects]);
    const restore = list.querySelector<HTMLButtonElement>("button[data-root]:focus")?.dataset.root;
    const expanded = new Set(
      Array.from(list.querySelectorAll("details[open] summary"), (item) =>
        item.getAttribute("title"),
      ),
    );
    list.replaceChildren();
    if (projects.length) {
      if (archivedProjects.length) list.append(node("h3", t("侧栏中的项目")));
      list.append(...projects.map((p) => projectRow(p, false, names.get(p.cwd)!)));
    } else if (!archivedProjects.length) list.append(node("p", t("暂无项目")));
    if (archivedProjects.length)
      list.append(
        node("h3", t("已归档项目")),
        ...archivedProjects.map((p) => projectRow(p, true, names.get(p.cwd)!)),
      );
    for (const details of list.querySelectorAll("details"))
      details.open = expanded.has(details.querySelector("summary")!.title);
    if (restore)
      for (const action of list.querySelectorAll<HTMLButtonElement>("button[data-root]"))
        if (action.dataset.root === restore) action.focus();
  }

  function fields() {
    const value = host.get();
    language.value = value.language;
    theme.value = value.theme;
    send.value = value.sendWith;
    predictions.value = value.predictions;
    reopen.checked = value.reopen;
  }

  function apply(next: Preferences) {
    host.apply(next);
    warning();
    fields();
    projectKey = "";
    if (dialog.open) about.show(active);
    refresh();
  }

  api.onPreferences(apply);
  for (const [key, field] of [
    ["language", language],
    ["theme", theme],
    ["sendWith", send],
    ["predictions", predictions],
    ["reopen", reopen],
  ] as const) {
    field.onchange = async () => {
      report();
      field.disabled = true;
      try {
        await api.updatePreferences({
          [key]: field instanceof HTMLInputElement ? field.checked : field.value,
        });
      } catch (reason) {
        fields();
        report(reason);
      } finally {
        field.disabled = false;
        if (dialog.open && document.activeElement === document.body) field.focus();
      }
    };
  }

  function open(section = "general") {
    report();
    active = section;
    fields();
    for (const item of nav) {
      const selected = item.dataset.section === section;
      item.setAttribute("aria-selected", String(selected));
      item.tabIndex = selected ? 0 : -1;
      element("settings-" + item.dataset.section).hidden = !selected;
    }
    if (!dialog.open) dialog.showModal();
    nav.find((item) => item.dataset.section === section)?.focus();
    element("settings-" + active).scrollTop = 0;
    about.show(active);
    if (active === "teams") {
      if (profiles) profiles.hidden = !host.snapshot().workspace?.root;
      teams();
    }
    if (active === "acceptance") {
      showProtections(element("protection-list"), api, host.snapshot().workspace?.root);
      showScenarios(element("scenario-list"), api);
    }
    if (active === "skills" || active === "mcp") skills.show();
    refresh();
  }
  for (const item of nav) {
    const panel = element("settings-" + item.dataset.section);
    item.id = "preferences-" + item.dataset.section;
    item.setAttribute("role", "tab");
    item.setAttribute("aria-controls", panel.id);
    panel.setAttribute("role", "tabpanel");
    panel.setAttribute("aria-labelledby", item.id);
    item.onclick = () => open(item.dataset.section);
    item.onkeydown = (event) => {
      if (event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey)
        return;
      const available = nav.filter((button) => !button.hidden && !button.disabled);
      const index = available.indexOf(item);
      const count = available.length;
      if (index < 0) return;
      let next: number;
      switch (event.key) {
        case "Home":
          next = 0;
          break;
        case "End":
          next = count - 1;
          break;
        case "ArrowDown":
          next = (index + 1) % count;
          break;
        case "ArrowUp":
          next = (index + count - 1) % count;
          break;
        default:
          return;
      }
      event.preventDefault();
      if (next !== index) open(available[next]!.dataset.section);
    };
  }
  element("open-settings").onclick = element("rail-settings").onclick = () => open();
  element("close-settings").onclick = () => dialog.close();
  return { open, projectMenu, refresh, teams, syncSkills: skills.sync };
}
