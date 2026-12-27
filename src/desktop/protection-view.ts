/// <reference lib="dom" />
import { t } from "../i18n.js";
import type { Protection, RuleCheck, RuleDraft } from "../protections.js";
import type { DesktopApi } from "./contracts.js";
import { actionButton, iconButton, node } from "./elements.js";
import { confirmAction, field, sheet } from "./sheet.js";
import { errorMessage, folderName } from "./ui-text.js";

const kinds = () => ({
  preference: t("由 Agent 核对，人工确认"),
  contains: t("文件必须包含"),
  excludes: t("文件不能包含"),
  preserve: t("保持文件内容不变"),
  cover: t("限制 PPT 封面字数"),
  suite: t("巡航时运行项目检查"),
});
const proof = (rule: Protection) =>
  rule.comparison?.before === "failed" && rule.comparison.after === "passed";
function describe(rule: Protection) {
  const text = [kinds()[rule.kind], rule.path, rule.value].filter(Boolean).join(" · ");
  if (rule.kind === "suite") return text;
  if (proof(rule)) return text + " · " + t("旧版复现，新版通过");
  if (rule.comparison?.after === "passed") return text + " · " + t("样本通过，旧版待确认");
  return text + " · " + t("待确认");
}

export function checkSummary(checks?: RuleCheck[]) {
  return checks
    ?.map((item) =>
      [
        item.title,
        { passed: t("通过"), failed: t("未通过"), missing: t("无法核对"), manual: t("待确认") }[
          item.state
        ],
      ].join(" · "),
    )
    .join("\n");
}

export type ResultContext = { id: string; title: string; commit?: string; root?: string };

export function protect(api: DesktopApi, source?: ResultContext, changed?: () => void) {
  const { body, footer, report, dialog, status, run } = sheet(
    source ? t("保护这次修复") : t("添加验收规则"),
    t("本项目之后的任务都会收到这些条件。自动检查失败会阻止巡航提交。"),
  );
  const form = node("form");
  const title = node("input");
  title.required = true;
  title.maxLength = 400;
  title.value = source?.title.trim().split("\n")[0]?.slice(0, 240) ?? "";
  title.placeholder = t("例如，切换 Agent 时保留已有记录");
  const kind = node("select");
  const path = node("input");
  const options = node("datalist");
  options.id = "rule-files-" + crypto.randomUUID();
  path.setAttribute("list", options.id);
  path.maxLength = 512;
  path.placeholder = t("例如，src/sidebar.ts");
  const value = node("input");
  value.maxLength = 400;
  const pathRow = field(t("项目内的文件"), path);
  const valueRow = field(t("需要匹配的原文"), value);
  const preview = node("small");
  preview.style.display = "block";
  preview.style.whiteSpace = "pre-wrap";
  const submit = actionButton(t("保存规则"), () => form.requestSubmit(), "primary");
  submit.disabled = true;
  const cancel = actionButton(t("取消"), () => dialog.close());
  footer.append(cancel, submit);
  form.append(
    field(t("验收要求"), title),
    field(t("检查方式"), kind),
    pathRow,
    options,
    valueRow,
    preview,
  );
  body.append(form);
  let config: Awaited<ReturnType<DesktopApi["protectionSettings"]>> | undefined;
  const update = () => {
    const file = !["preference", "suite"].includes(kind.value);
    const literal = ["contains", "excludes", "cover"].includes(kind.value);
    path.required = file;
    path.disabled = pathRow.hidden = !file;
    value.required = literal;
    value.disabled = valueRow.hidden = !literal;
    valueRow.firstElementChild!.textContent =
      kind.value === "cover" ? t("最多字数") : t("需要匹配的原文");
    value.placeholder = kind.value === "cover" ? "60" : "";
    preview.textContent =
      kind.value === "suite"
        ? t("只在巡航和工作流运行以下项目检查，命令变更后需重新确认。") +
          " " +
          config?.suite?.commands
        : kind.value === "preference"
          ? t("此项作为偏好发送给 Agent，不会标为自动通过。")
          : source?.commit
            ? t("将比较提交前后的文件。无法复现旧问题时会注明待确认。")
            : t("以当前工作区文件为样本。删除文件或无法读取时，检查不会通过。");
  };
  kind.onchange = () => {
    value.value = "";
    update();
  };
  form.onsubmit = (event) => {
    event.preventDefault();
    const current = config;
    if (!current) return;
    const draft: RuleDraft = {
      kind: kind.value as RuleDraft["kind"],
      title: title.value.trim(),
      ...(source && { sample: source.id }),
      ...(!path.disabled && { path: path.value.trim() }),
      ...(!value.disabled && { value: value.value.trim() }),
    };
    if (!draft.title || (draft.kind === "cover" && !/^[1-9]\d{0,3}$/.test(draft.value ?? "")))
      return report(new Error(t("请检查文件路径和验收条件。")));
    void run(async () => {
      const next = await api.updateProtection({
        root: current.root,
        change: { action: "add", rule: draft },
        ...(draft.kind === "suite" && current.suite && { digest: current.suite.digest }),
      });
      changed?.();
      const added = next.find((item) => item.title === draft.title);
      body.replaceChildren(
        node("strong", draft.title),
        node("p", added ? describe(added) : t("已保存")),
      );
      footer.replaceChildren(actionButton(t("完成"), () => dialog.close(), "primary"));
      dialog.querySelector("h2")!.textContent = t("已添加验收保护");
    });
  };
  status.textContent = t("正在读取…");
  void api
    .protectionSettings()
    .then(async (settings) => {
      if (!dialog.open) return;
      if (source?.root && settings.root.toLowerCase() !== source.root.toLowerCase())
        throw new Error(t("当前项目已切换。"));
      config = settings;
      for (const [key, name] of Object.entries(kinds())) {
        if (key === "suite" && !settings.suite) continue;
        kind.add(new Option(name, key));
      }
      if (source?.commit) {
        const files = await api
          .gitFiles(source.root ?? settings.root, { to: source.commit })
          .catch(() => []);
        for (const file of files.slice(0, 200))
          if (file.status !== "D") options.append(new Option(file.path, file.path));
        if (options.options.length === 1) path.value = options.options[0]!.value;
      }
      update();
      report();
      submit.disabled = false;
      title.focus();
      title.select();
    })
    .catch(report);
}

export function showProtections(host: HTMLElement, api: DesktopApi, root?: string) {
  if (!root) {
    host.replaceChildren(node("p", t("请先打开 Git 工作区。")));
    return;
  }
  const token = (host.dataset.ticket = crypto.randomUUID());
  const load = () => showProtections(host, api, root);
  const error = node("p");
  const actions = node("div");
  actions.className = "inline-actions";
  actions.append(
    actionButton(t("添加验收规则"), () => protect(api, undefined, load), "button", "Plus"),
  );
  const rows = node("div");
  host.replaceChildren(
    node("p", t("只在「{0}」生效。修改从下一次任务开始。", folderName(root))),
    actions,
    rows,
    error,
  );
  void api
    .protectionSettings()
    .then((settings) => {
      if (host.dataset.ticket !== token) return;
      const edit = async (change: Parameters<DesktopApi["updateProtection"]>[0]["change"]) => {
        rows.inert = true;
        try {
          await api.updateProtection({ root: settings.root, change });
          if (host.dataset.ticket === token) load();
        } catch (e) {
          error.textContent = errorMessage(e);
          rows.inert = false;
        }
      };
      for (const rule of settings.rules) {
        const row = node("article");
        row.className = "library-row";
        const meta = node("div");
        const suite = settings.suite;
        const outdated = rule.kind === "suite" && (!suite || suite.digest !== rule.digest);
        const caption = node(
          "small",
          outdated
            ? suite
              ? t("检查命令或运行目录已变化，请重新确认。")
              : t("项目没有配置检查命令。")
            : describe(rule),
        );
        if (outdated) caption.className = "needs-confirmation";
        if (proof(rule)) caption.className = "passed";
        meta.append(node("strong", rule.title), caption);
        const toggle = node("input");
        toggle.type = "checkbox";
        toggle.checked = rule.enabled;
        toggle.role = "switch";
        toggle.disabled = outdated && !rule.enabled;
        row.append(meta);
        if (outdated && suite)
          row.append(
            actionButton(
              t("核对命令"),
              async () => {
                if (
                  await confirmAction(t("更新这条规则的检查命令？"), suite.commands, t("确认更新"))
                )
                  void edit({ action: "approve", id: rule.id, digest: suite.digest });
              },
              "button",
            ),
          );
        toggle.ariaLabel = rule.title;
        toggle.onchange = () => {
          const enabled = toggle.checked;
          toggle.checked = !enabled;
          void edit({ action: "enable", id: rule.id, enabled });
        };
        row.append(
          toggle,
          iconButton(t("删除规则"), "Trash2", async () => {
            if (await confirmAction(t("删除规则"), rule.title, t("删除"), { danger: true }))
              void edit({ action: "remove", id: rule.id });
          }),
        );
        rows.append(row);
      }
      if (!settings.rules.length)
        rows.append(node("p", t("在已完成的任务上选择「保护这次修复」，或在这里添加。")));
    })
    .catch((e) => {
      error.textContent = errorMessage(e);
    });
}
