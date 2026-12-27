/// <reference lib="dom" />
import { t, locale } from "../i18n.js";
import type { ToolDraft, PersonalTool, ToolBinding, SampleCheck } from "../personal-tools.js";
import type { DesktopApi } from "./contracts.js";
import { actionButton, iconButton, node } from "./elements.js";
import { field, sheet, confirmAction, overflowMenu } from "./sheet.js";
import { errorMessage } from "./ui-text.js";

export type ToolOption = Awaited<ReturnType<DesktopApi["personalTools"]>>[number];
function ref({ id, revision }: PersonalTool) {
  return { id, revision };
}
function check(value: SampleCheck) {
  return {
    pending: t("历史样本待确认"),
    matched: t("样本内容未变，格式匹配"),
    format: t("样本与新格式不一致"),
    changed: t("原样本已修改"),
    missing: t("找不到原样本"),
  }[value];
}
export function describeBinding(binding: ToolBinding) {
  return [binding.team?.name ?? binding.primary, binding.model, ...binding.skills]
    .filter(Boolean)
    .join(" · ");
}
function parseFormats(input: string) {
  const values = [
    ...new Set(
      input
        .toLowerCase()
        .split(/[,，、\s]+/u)
        .map((s) => s.replace(/^\./, ""))
        .filter(Boolean),
    ),
  ];
  if (values.length > 16 || values.some((s) => !/^[a-z0-9]{1,12}$/.test(s)))
    throw new Error(t("请填写文件后缀，用逗号分隔。"));
  return values;
}

export function editTool(
  api: DesktopApi,
  source: string,
  existing?: PersonalTool,
  changed?: () => void,
) {
  const { dialog, body, footer, run, status, report } = sheet(
    existing ? t("编辑工具") : t("以后照这样做"),
    t("只保存你在这里确认的步骤、要求和分工。请去掉私人信息，每次使用时重新选择资料。"),
  );
  dialog.classList.add("tool-editor");
  async function load() {
    status.textContent = t("正在读取…");
    const { draft, binding } = existing
      ? { draft: existing, binding: existing.binding }
      : await api.toolSuggestion(source);
    if (!dialog.open) return;
    const form = node("form");
    const name = node("input");
    name.value = draft.name;
    name.maxLength = 48;
    name.required = true;
    const recipe = node("textarea");
    recipe.value = draft.recipe;
    recipe.maxLength = 4000;
    recipe.rows = 4;
    recipe.required = true;
    const pair = node("div");
    pair.className = "tool-formats";
    const inputs = node("input");
    inputs.placeholder = "xlsx, csv";
    inputs.value = draft.inputs.join(", ");
    const outputs = node("input");
    outputs.placeholder = "md, pptx";
    outputs.value = draft.outputs.join(", ");
    pair.append(field(t("必需的资料格式"), inputs), field(t("必需的成果格式"), outputs));
    const checks = node("textarea");
    checks.rows = 2;
    checks.value = draft.checks;
    checks.maxLength = 800;
    const decisions = node("input");
    decisions.value = draft.decisions;
    decisions.maxLength = 600;
    decisions.placeholder = t("例如，数据有冲突时先问我");
    const trial = node("input");
    trial.type = "checkbox";
    trial.checked = draft.trial;
    const sample = node("label", t("先试做"));
    sample.className = "option-line";
    sample.prepend(trial);
    const reuse = node("input");
    reuse.type = "checkbox";
    const assignments = describeBinding(binding);
    const team = node("label", t("复用分工 · {0}", assignments));
    team.className = "option-line";
    reuse.checked = !!assignments;
    team.prepend(reuse);
    team.hidden = !assignments;
    form.append(
      field(t("工具名称"), name),
      field(t("步骤和处理方式"), recipe),
      pair,
      field(t("验收要求"), checks),
      field(t("需要你决定的事项"), decisions),
      sample,
      team,
    );
    const save = actionButton(
      existing ? t("保存新版本") : t("保存工具"),
      () => form.requestSubmit(),
      "primary",
    );
    const cancel = actionButton(t("取消"), () => dialog.close());
    form.onsubmit = (event) => {
      event.preventDefault();
      void run(async () => {
        const next: ToolDraft = {
          name: name.value.trim(),
          recipe: recipe.value.trim(),
          checks: checks.value.trim(),
          decisions: decisions.value.trim(),
          trial: trial.checked,
          kind: draft.kind,
          inputs: parseFormats(inputs.value),
          outputs: parseFormats(outputs.value),
        };
        if (!next.name || !next.recipe) throw new Error(t("请填写工具名称和步骤。"));
        status.textContent = t("正在核对样本…");
        const item = await api.editPersonalTool({
          action: "save",
          source,
          draft: next,
          reuse: reuse.checked,
          ...(existing && { ref: ref(existing) }),
        });
        if (!item) throw new Error(t("工具已更新，请重新选择。"));
        changed?.();
        report();
        body.replaceChildren(
          node("strong", item.name + " · v" + item.revision),
          node("p", check(item.check)),
          node(
            "small",
            t(
              "已保存到轻任务的「我的工具」。本地核对不运行 Agent，内容和样式需要在下次试做时确认。",
            ),
          ),
        );
        footer.replaceChildren(actionButton(t("完成"), () => dialog.close(), "primary"));
      });
    };
    report();
    body.append(form);
    footer.append(cancel, save);
    name.focus();
    name.select();
  }
  void load().catch(report);
}

export function openTools(
  api: DesktopApi,
  choose: (tool: ToolOption) => void,
  closeSource: () => void,
) {
  const { dialog, body, report, status } = sheet(
    t("我的工具"),
    t("复用做法，换一批资料。每次都会创建独立的工作副本。"),
  );
  dialog.classList.add("tool-library");
  let version = 0;
  async function load(id?: string) {
    const ticket = ++version;
    status.textContent = t("正在读取…");
    const tools = await api.personalTools(id);
    if (ticket !== version || !dialog.open) return;
    report();
    body.replaceChildren();
    if (id)
      body.append(
        actionButton(t("返回列表"), () => void load().catch(report), "button", "ChevronLeft"),
      );
    if (!tools.length)
      body.append(node("p", t("完成一项任务后，从成果菜单选择「以后照这样做」。")));
    for (const item of tools) {
      const row = node("article");
      row.className = "library-row";
      const copy = node("div");
      copy.append(
        node("strong", item.name + " · v" + item.revision),
        node(
          "small",
          [
            item.inputs.join(", "),
            item.outputs.length ? "→ " + item.outputs.join(", ") : "",
            check(item.check),
            new Date(item.captured).toLocaleDateString(locale),
          ]
            .filter(Boolean)
            .join(" · "),
        ),
      );
      const details = node("details");
      details.append(
        node("summary", t("查看步骤")),
        node("p", item.prepared),
        node("small", describeBinding(item.binding)),
      );
      copy.append(details);
      row.append(copy);
      if (!id) {
        const update = () => void load().catch(report);
        const use = actionButton(t("使用"), () => {
          dialog.close();
          choose(item);
        });
        const menu = overflowMenu(t("工具操作"), [
          [t("编辑工具"), "Pencil", () => editTool(api, item.source, item, update)],
          [t("历史版本"), "History", () => void load(item.id).catch(report)],
          [
            t("打开原任务"),
            "MessagesSquare",
            async () => {
              try {
                const location = await api.toolLocation(ref(item));
                await api.navigate(location);
                dialog.close();
                closeSource();
              } catch (e) {
                report(e);
              }
            },
          ],
          [
            t("删除工具"),
            "Trash2",
            async () => {
              if (
                !(await confirmAction(
                  t("删除工具"),
                  t("移除「{0}」的所有工具版本。原项目和成果保留。", item.name),
                  t("删除"),
                  { danger: true },
                ))
              )
                return;
              try {
                await api.editPersonalTool({ action: "delete", ref: ref(item) });
                update();
              } catch (e) {
                report(new Error(errorMessage(e)));
              }
            },
          ],
        ]);
        row.append(use, menu);
      } else if (item.revision !== tools[0]?.revision) {
        row.append(
          iconButton(t("恢复为新版本"), "RotateCcw", async () => {
            const latest = tools[0]!;
            const { name, recipe, kind, trial, inputs, outputs, checks, decisions } = item;
            if (!(await confirmAction(t("恢复为新版本"), name + " · v" + item.revision, t("恢复"))))
              return;
            try {
              await api.editPersonalTool({
                action: "save",
                source: item.source,
                ref: ref(latest),
                draft: { name, recipe, kind, trial, inputs, outputs, checks, decisions },
                restore: item.revision,
                reuse: !!describeBinding(item.binding),
              });
              await load();
            } catch (e) {
              report(e);
            }
          }),
        );
      }
      body.append(row);
    }
  }
  void load().catch(report);
}
