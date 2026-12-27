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
    add(t("技能"), team.skills.join(t("、")));
    add(t("验收习惯"), team.acceptance);
    const rename = node("form");
    rename.hidden = true;
    const input = node("input");
    input.maxLength = 48;
    input.required = true;
    input.ariaLabel = t("团队名称");
    const save = actionButton(t("保存"), () => {}, "button");
    save.type = "submit";
    const cancel = actionButton(
      t("取消"),
      () => {
        rename.hidden = true;
        title.hidden = false;
      },
      "button",
    );
    rename.append(input, save, cancel);
    const begin = iconButton(t("重命名"), "Pencil", () => {
      input.value = team.name;
      rename.hidden = false;
      title.hidden = true;
      input.focus();
      input.select();
    });
    rename.onsubmit = (event) => {
      event.preventDefault();
      void change({ action: "rename", name: input.value.trim(), ref });
    };
    title.append(name);
    if (team.invalidMounts) title.append(node("small", t("技能已变化")));
    if (team.madRun) title.append(node("small", t("疯跑模式")));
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
    return item;
  }
  async function load() {
    const request = ++version;
    try {
      const teams = await api.listTeams();
      if (version !== request) return;
      host.replaceChildren(...teams.map(row));
      if (!teams.length)
        host.append(node("p", t("还没有团队。新建一个团队，或从巡航的分工中保存。")));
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
