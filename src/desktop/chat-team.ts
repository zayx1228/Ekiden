/// <reference lib="dom" />
import { t } from "../i18n.js";
import type { DesktopApi, TeamSelection, TeamSummary } from "./contracts.js";
import { element } from "./elements.js";

/** Keep team selection on this chat draft only. The main process checks its
 * revision again on every send, even after an edit from another window. */
export function mountChatTeam(
  api: DesktopApi,
  host: {
    key(): string;
    get(): TeamSelection | undefined;
    set(value?: TeamSummary): void;
    error(reason: unknown): void;
    reposition(): void;
  },
) {
  const group = element("chat-team");
  const select = element<HTMLSelectElement>("chat-team-picker");
  const detail = element("chat-team-description");
  let version = 0;
  function describe(teams: TeamSummary[]) {
    const current = host.get();
    const team = teams.find(
      (item) => item.id === current?.id && item.revision === current.revision,
    );
    detail.hidden = !current;
    detail.textContent = team
      ? [
          t("规划") + " · " + team.members.plan,
          t("执行") + " · " + team.members.implement,
          t("审查") + " · " + team.members.review,
          team.skills.length ? t("技能") + " · " + team.skills.join(t("、")) : "",
          team.acceptance,
        ]
          .filter(Boolean)
          .join("\n")
      : current
        ? t("团队已更改，请重新选择。")
        : "";
    host.reposition();
  }
  function open() {
    const marker = ++version;
    const key = host.key();
    group.hidden = true;
    void api
      .listTeams()
      .then((teams) => {
        if (version !== marker || key !== host.key()) return;
        const current = host.get();
        group.hidden = !teams.length && !current;
        if (group.hidden) return;
        const changed =
          current &&
          !teams.some((team) => team.id === current.id && team.revision === current.revision);
        select.replaceChildren(
          new Option(t("项目默认"), ""),
          ...teams.map((team) => {
            const option = new Option(
              team.name + (team.invalidMounts ? t(" · 不可用") : ""),
              team.id,
            );
            option.disabled = !!team.invalidMounts;
            return option;
          }),
        );
        if (changed) {
          const old = new Option(current.name + t(" · 已变化"), "stale");
          old.disabled = true;
          select.append(old);
        }
        select.value = changed ? "stale" : (current?.id ?? "");
        select.onchange = () => {
          if (host.key() !== key) return;
          host.set(teams.find((team) => team.id === select.value));
          describe(teams);
        };
        describe(teams);
      })
      .catch((e) => {
        if (marker === version) host.error(e);
      });
  }
  return {
    open,
    close() {
      version++;
      group.hidden = true;
    },
  };
}
