/// <reference lib="dom" />
import { workflowPhases } from "../agents/roles.js";
import { t, locale } from "../i18n.js";
import { actionButton, node } from "./elements.js";
import type { DesktopApi } from "./contracts.js";
import type { Feedback, Profile, Subject } from "./profiles.js";
import { sheet } from "./sheet.js";
import { errorMessage } from "./ui-text.js";

export function feedback(
  api: DesktopApi,
  id: string,
  changed?: (value: Feedback | undefined) => void,
) {
  const { body, dialog, run, report } = sheet(
    t("使用反馈"),
    t("只保存在本机，用于本项目的分工建议。"),
  );
  const votes: Record<Feedback, string> = {
    accepted: t("已采纳"),
    declined: t("未采纳"),
    regression: t("问题再次出现"),
  };
  void api
    .resultFeedback({ id })
    .then((current) => {
      for (const vote of [...(Object.keys(votes) as Feedback[]), null]) {
        if (!vote && !current) continue;
        const active = vote === current;
        const button = actionButton(
          vote ? votes[vote] : t("清除反馈"),
          () =>
            void run(async () => {
              const value = await api.resultFeedback({ id, vote });
              changed?.(value);
              dialog.close();
            }),
          "feedback-option",
          active ? "Check" : undefined,
        );
        button.ariaPressed = String(active);
        body.append(button);
      }
    })
    .catch(report);
}
function category(context: Subject) {
  const field = {
    general: t("通用"),
    ui: t("界面设计"),
    backend: t("后端开发"),
    office: t("办公文档"),
    debugging: t("修复问题"),
    implementation: t("开发"),
    planning: t("规划"),
    refactoring: t("重构"),
    testing: t("测试"),
    documentation: t("文档"),
    review: t("审查"),
  }[context.field];
  return (
    field + " · " + { simple: t("简单"), normal: t("常规"), complex: t("复杂") }[context.difficulty]
  );
}
function role(row: Profile) {
  return {
    plan: t("规划"),
    implement: t("执行"),
    review: t("审查"),
    agent: t("对话"),
    repair: t("修复"),
  }[row.role];
}
function ratio(n: number, total: number) {
  return total ? Math.round((100 * n) / total) + "% · " + n + "/" + total : "—";
}
function metrics(row: Profile) {
  const values = [
    [t("完成"), ratio(row.delivered, row.samples)],
    [t("首次通过"), ratio(row.firstPass, row.reviewed)],
    [t("审查通过"), ratio(row.passed, row.reviewed)],
    [t("平均修复"), (row.repairs / row.samples).toFixed(1)],
    [t("用户采纳"), ratio(row.adopted, row.rated)],
    [t("复发记录"), String(row.regressions)],
    [
      t("平均用时"),
      row.timed
        ? t("{0} 秒", Math.round(row.milliseconds / 1000 / row.timed)) +
          " · " +
          row.timed +
          "/" +
          row.samples
        : "—",
    ],
    [
      t("平均用量"),
      row.metered
        ? Math.round(row.tokens / row.metered).toLocaleString(locale) +
          " token · " +
          row.metered +
          "/" +
          row.samples
        : "—",
    ],
  ];
  const stats = node("dl");
  for (const [label, value] of values) stats.append(node("dt", label), node("dd", value));
  return stats;
}

type ProfileOptions = {
  task: string;
  token?: string;
  apply?: (picks: Profile[]) => void;
  chat?: boolean;
};
export function showProfiles(
  api: Pick<DesktopApi, "agentProfiles">,
  options: ProfileOptions = { task: "" },
) {
  const { body, dialog, footer, report } = sheet(t("Agent 能力档案"));
  dialog.classList.add("profile-sheet");
  body.append(node("small", t("正在读取…")));
  const { task, token } = options;
  void api
    .agentProfiles({ task, ...(token && { token }) })
    .then(({ context, profiles: history }) => {
      if (!dialog.open) return;
      body.replaceChildren();
      const order = [...workflowPhases, "agent"];
      const profiles = history.filter((item) => !token || item.role !== "agent");
      if (!profiles.length) {
        body.append(node("p", t("本项目还没有可比较的任务记录。")));
        return;
      }
      const picks = profiles
        .filter(
          (item) =>
            item.recommended && (options.chat ? item.role === "agent" : item.role !== "agent"),
        )
        .sort((a, b) => order.indexOf(a.role) - order.indexOf(b.role));
      const chosen = new Set(picks);
      const apply = actionButton(
        options.chat ? t("选为主 Agent") : t("应用建议"),
        () => {
          try {
            options.apply?.(picks.filter((item) => chosen.has(item)));
            dialog.close();
          } catch (error) {
            report(new Error(errorMessage(error)));
          }
        },
        "primary",
      );
      const header = node("div");
      const filters = node("select");
      filters.ariaLabel = t("任务类型");
      filters.add(new Option(t("全部任务"), ""));
      for (const field of new Set(profiles.map(category))) filters.add(new Option(field, field));
      if (task.trim() && profiles.some((p) => category(p) === category(context)))
        filters.value = category(context);
      const roles = node("select");
      roles.ariaLabel = t("角色");
      roles.add(new Option(t("全部角色"), ""));
      for (const value of new Set(profiles.map(role))) roles.add(new Option(value, value));
      if (options.chat && profiles.some((p) => p.role === "agent")) roles.value = t("对话");
      header.className = "inline-actions";
      header.append(filters, roles);
      if (task.trim()) {
        body.append(node("strong", category(context)));
        if (!picks.length) body.append(node("p", t("同类任务的验收证据不足，沿用当前分工。")));
        for (const pick of picks) {
          const detail = [pick.label, pick.model].filter(Boolean).join(" / ");
          if (!token || !options.apply) {
            body.append(node("p", role(pick) + " · " + detail));
            continue;
          }
          const line = node("label");
          line.className = "profile-choice";
          const box = node("input");
          box.type = "checkbox";
          box.checked = true;
          box.onchange = () => {
            if (box.checked) chosen.add(pick);
            else chosen.delete(pick);
            apply.disabled = !chosen.size;
          };
          line.append(box, node("span", role(pick)), node("strong", detail));
          body.append(line);
        }
      } else if (options.apply) body.append(node("p", t("先描述任务，再来查看推荐。")));
      const hint = node("details");
      hint.className = "profile-hint";
      hint.append(
        node("summary", t("统计方式")),
        node(
          "p",
          t("仅统计本项目最近 500 个任务。按角色、类型和难度分别比较，缺失数据用横线表示。"),
        ),
        node(
          "p",
          t(
            "每种分工至少需要 3 次可判断的结果。推荐参考交付、修复次数、采纳和复发情况。只收到回复不等于验收通过。审查者提出有效阻断也算履职。耗时和用量只统计有记录的样本。",
          ),
        ),
      );
      const list = node("div");
      body.append(header, list, hint);
      const draw = () => {
        const visible = profiles.filter(
          (row) =>
            (!filters.value || filters.value === category(row)) &&
            (!roles.value || roles.value === role(row)),
        );
        list.replaceChildren();
        for (const row of visible) {
          const item = node("details");
          item.className = "profile-row";
          const head = node("summary");
          const copy = node("div");
          copy.append(
            node("strong", [row.label, row.model].filter(Boolean).join(" · ")),
            node("small", [role(row), category(row), t("{0} 次任务", row.samples)].join(" · ")),
          );
          head.append(copy);
          if (picks.includes(row)) head.append(node("span", t("建议")));
          else if (row.index < 0) head.append(node("small", t("不可用")));
          else if (row.firm < 3) head.append(node("small", t("样本不足")));
          item.append(head, metrics(row));
          list.append(item);
        }
        if (!visible.length) list.append(node("p", t("没有符合筛选条件的记录。")));
      };
      filters.onchange = roles.onchange = draw;
      draw();
      if (options.apply && picks.length) {
        footer.append(
          actionButton(t("取消"), () => dialog.close()),
          apply,
        );
      }
    })
    .catch((e) => {
      body.replaceChildren();
      report(e);
    });
}
