/// <reference lib="dom" />
import { t } from "../i18n.js";
import { confirmAction } from "./sheet.js";
import type { DesktopApi, TeamSummary } from "./contracts.js";
import { actionButton, element, iconButton, node } from "./elements.js";

export function mountTeams(
  api: DesktopApi,
  edit: (team?: string) => void,
  report: (error?: unknown) => void,
) {
  const host = element("team-list");
  let version = 0;
  let busy = false;
  function row(team: TeamSummary) {
    const item = node("article");
    const title = node("header");
    const name = node("strong", team.name);
    const ref = { id: team.id, revision: team.revision };
    const details = node("dl");
    const add = (title: string, value: string) => {
      if (value) details.append(node("dt", title), node("dd", value));
    };
    add(t("规划"), team.members.plan);
    add(t("执行"), team.members.implement);
    add(t("审查"), team.members.review);
    const more = node("details");
    more.append(node("summary", t("技能和验收条件")));
    if (team.skills.length) more.append(node("p", team.skills.join(t("、"))));
    if (team.acceptance) more.append(node("p", team.acceptance));
    const rename = node("form");
    rename.hidden = true;
    const input = node("input");
    input.maxLength = 48;
    input.required = true;
    input.ariaLabel = t("团队名称");
    const save = actionButton(t("保存"), () => {}, "button");
    save.type = "submit";
    input.oninput = () => {
      save.disabled = !input.value.trim() || input.value.trim() === team.name;
    };
    const cancel = actionButton(
      t("取消"),
      () => {
        rename.hidden = true;
        title.hidden = false;
        begin.focus();
      },
      "button",
    );
    rename.append(input, save, cancel);
    const begin = iconButton(t("重命名"), "Pencil", () => {
      input.value = team.name;
      save.disabled = true;
      rename.hidden = false;
      title.hidden = true;
      input.focus();
      input.select();
    });
    rename.onsubmit = (event) => {
      event.preventDefault();
      if (!save.disabled) void change({ action: "rename", name: input.value.trim(), ref });
    };
    title.append(name);
    if (team.invalidMounts) title.append(node("small", t("技能已变化")));
    if (team.madRun) title.append(node("small", t("自动恢复")));
    const remove = iconButton(t("删除团队"), "Trash2", async () => {
      if (
        await confirmAction(
          t("删除团队「{0}」？", team.name),
          t("已启动的任务和账号不会受影响。"),
          t("删除团队"),
          { danger: true },
        )
      )
        await change({ action: "remove", ref });
    });
    title.append(
      actionButton(t("编辑分工"), () => edit(team.id), "button mini"),
      begin,
      remove,
    );
    item.append(title, rename, details);
    if (team.skills.length || team.acceptance) item.append(more);
    return item;
  }
  async function load() {
    const request = ++version;
    try {
      const teams = await api.listTeams();
      if (version !== request) return;
      host.replaceChildren(...teams.map(row));
      if (!teams.length) host.append(node("p", t("团队保存在本机，可在不同项目中复用。")));
    } catch (e) {
      if (request === version) report(e);
    }
  }
  async function change(input: Parameters<DesktopApi["editTeam"]>[0]) {
    if (busy) return;
    busy = host.inert = true;
    report();
    try {
      await api.editTeam(input);
      await load();
      if (input.action === "remove" && document.activeElement === document.body)
        element("new-team").focus({ preventScroll: true });
    } catch (e) {
      report(e);
    } finally {
      busy = host.inert = false;
    }
  }
  element("new-team").onclick = () => edit();
  return () => void load();
}
