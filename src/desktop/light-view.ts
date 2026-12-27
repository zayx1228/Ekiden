/// <reference lib="dom" />
import { t } from "../i18n.js";
import type { LightFile, LightKind, LightSetup } from "../light-task.js";
import type { ToolBinding } from "../personal-tools.js";
import type { DesktopApi, TeamSummary } from "./contracts.js";
import { element, iconButton, node, icon } from "./elements.js";
import { openTools, describeBinding, type ToolOption } from "./tool-view.js";
import { errorMessage } from "./ui-text.js";

function teamLabel(team: TeamSummary) {
  return team.name + " · " + t("团队") + (team.invalidMounts ? t(" · 不可用") : "");
}

export function inferTask(goal: string, names: string[]): LightKind {
  if (/重命名|改名|文件名|\brename\b/iu.test(goal)) return "rename";
  if (/幻灯片|演示|提案|\b(?:pptx?|presentation|deck|slides?)\b/iu.test(goal)) return "deck";
  if (/翻译|文稿|文章|润色|改写|\b(?:translat\w*|rewrite|article|essay|document)\b/iu.test(goal))
    return "writing";
  if (
    /表格|报表|数据|清洗|统计|电子表|\b(?:csv|xlsx?|excel|spreadsheet|worksheet|rows?)\b/iu.test(
      goal,
    )
  )
    return "sheet";
  if (names.some((name) => /\.pptx?$/iu.test(name))) return "deck";
  if (names.some((name) => /\.(?:xlsx?|csv|tsv)$/iu.test(name))) return "sheet";
  if (names.some((name) => /\.(?:docx?|txt|md)$/iu.test(name))) return "writing";
  return "other";
}
export function kindTitle(kind: LightKind) {
  return {
    deck: t("演示文稿"),
    sheet: t("数据表格"),
    writing: t("文稿"),
    rename: t("批量重命名"),
    other: t("其他"),
  }[kind];
}
export function trialTitle(kind: LightKind) {
  return {
    deck: t("先做 1 页幻灯片"),
    sheet: t("先处理 10 行数据"),
    writing: t("先写或翻译一段"),
    rename: t("先预览新旧文件名"),
    other: t("先做一个小样"),
  }[kind];
}
/** Rebuilding the dropdown selects "auto" in the browser. Only an explicit
 * user change can override a saved assignment, even across setup retries. */
export function lightAssignment(
  binding: ToolBinding | undefined,
  override: string | undefined,
  agents: LightSetup["agents"],
  teams: Pick<TeamSummary, "id" | "revision" | "invalidMounts">[],
) {
  const saved = override === undefined ? binding : undefined;
  const target = override ?? (saved?.team ? "team:" + saved.team.id : (saved?.primary ?? "auto"));
  const found =
    target === "auto" ||
    agents.some((agent) => agent.id === target) ||
    teams.some(
      (team) =>
        !team.invalidMounts &&
        "team:" + team.id === target &&
        (!saved?.team || team.revision === saved.team.revision),
    );
  return { value: found ? target : "", reuse: found && !!saved && !!describeBinding(saved) };
}
export function mountLight(
  api: DesktopApi,
  showError: (e: unknown) => void,
  observeGit: (detected: boolean) => void,
) {
  const dialog = element<HTMLDialogElement>("light-dialog");
  const form = element<HTMLFormElement>("light-form");
  const goal = element<HTMLTextAreaElement>("light-goal");
  const choice = element<HTMLSelectElement>("light-kind");
  const worker = element<HTMLSelectElement>("light-worker");
  const list = element("light-files");
  const trial = element<HTMLInputElement>("light-trial");
  const path = element("light-destination");
  const status = element("light-status");
  const tip = element("trial-label");
  const error = element("light-error");
  const setupActions = element("light-setup");
  const refresh = element<HTMLButtonElement>("light-refresh");
  const start = element<HTMLButtonElement>("light-start");
  const drop = element("light-drop");
  const toolHost = element("tool-current");
  const tools = element<HTMLButtonElement>("my-tools");
  let tool: ToolOption | undefined;
  let reuse = false;
  let override: string | undefined;
  function showTool() {
    if (!toolHost) return;
    toolHost.hidden = !tool;
    if (!tool) return;
    const item = tool;
    const info = node("div");
    const who = describeBinding(item.binding);
    info.append(node("strong", item.name + " · v" + item.revision));
    if (item.inputs.length)
      info.append(node("small", t("必需的资料格式") + " · " + item.inputs.join(", ")));
    if (who) info.append(node("small", reuse || !env || !worker.value ? who : t("已改用本次分工")));
    toolHost.replaceChildren(
      info,
      iconButton(t("解除工具绑定"), "X", () => {
        tool = undefined;
        if (!worker.value) worker.value = "auto";
        override = worker.value;
        reuse = false;
        showTool();
        update();
      }),
    );
  }
  // The local library stays available during setup and without providers.
  function chooseBinding() {
    if (!env) return;
    const assignment = lightAssignment(tool?.binding, override, env.agents, teams);
    worker.value = assignment.value;
    reuse = assignment.reuse;
    if (env.git && env.agents.length) warn();
  }
  if (tools)
    tools.onclick = () =>
      openTools(
        api,
        (item) => {
          tool = item;
          override = undefined;
          reuse = false;
          chooseBinding();
          goal.value = item.prepared;
          choice.value = item.kind;
          trial.checked = item.trial;
          showTool();
          update();
        },
        () => dialog.close(),
      );
  worker.onchange = () => {
    override = worker.value;
    reuse = false;
    if (env?.git && env.agents.length) warn();
    showTool();
    update();
  };
  let files: LightFile[] = [];
  let teams: TeamSummary[] = [];
  let env: LightSetup | undefined;
  let version = 0;
  let busy = false;
  let choosing = false;
  let checking = false;
  const type = () =>
    choice.value === "auto"
      ? inferTask(
          goal.value,
          files.map((file) => file.name),
        )
      : (choice.value as LightKind);
  function warn(e?: unknown) {
    error.hidden = !e;
    error.textContent = e ? errorMessage(e) : "";
  }
  function update() {
    const kind = type();
    const first = choice.options[0]!;
    first.textContent =
      goal.value.trim() || files.length
        ? t(
            "自动 · {0}",
            kindTitle(
              inferTask(
                goal.value,
                files.map((f) => f.name),
              ),
            ),
          )
        : t("自动识别");
    tip.textContent = trial.checked
      ? trialTitle(kind) + t("，确认后再继续。")
      : t("直接完成全部任务。");
    const missing =
      tool?.inputs.filter(
        (ext) => !files.some((item) => item.name.toLowerCase().endsWith("." + ext)),
      ) ?? [];
    const needs = kind === "rename" && !files.length;
    status.textContent = busy
      ? t("正在准备工作副本…")
      : checking
        ? t("正在检查环境…")
        : !env
          ? ""
          : needs
            ? t("请添加要重命名的文件")
            : files.length
              ? t("已选 {0} 个文件", files.length)
              : t("资料可选");
    start.textContent = trial.checked ? t("开始试做") : t("开始制作");
    start.disabled =
      busy ||
      choosing ||
      checking ||
      !env?.agents.length ||
      !env.git ||
      !goal.value.trim() ||
      needs;
    if (missing.length) {
      start.disabled = true;
      status.textContent = t("请按工具要求添加资料 · {0}", missing.join(", "));
    }
    if (env?.agents.length && (!worker.value || worker.selectedOptions[0]?.disabled)) {
      start.disabled = true;
      status.textContent = t("原分工已失效，请为这次任务重新选择。");
    }
    if (tools) tools.disabled = busy || choosing;
    refresh.disabled = busy || choosing || checking;
    if (toolHost) toolHost.inert = busy || choosing;
    dialog.dataset.busy = String(busy || choosing);
    for (const field of [
      choice,
      worker,
      goal,
      trial,
      element<HTMLButtonElement>("light-pick"),
      element<HTMLButtonElement>("light-path"),
      element<HTMLButtonElement>("light-close"),
    ])
      field.disabled = busy || choosing;
    list.inert = busy || choosing;
  }
  function display(next: LightFile[]) {
    files = next;
    list.replaceChildren(
      ...files.map((file) => {
        const row = node("div");
        const name = node("bdi", file.name);
        name.title = file.name;
        const size =
          file.size >= 1048576
            ? (file.size / 1048576).toFixed(1) + " MB"
            : Math.ceil(file.size / 1024) + " KB";
        row.append(
          icon("FileText"),
          name,
          node("small", size),
          iconButton(
            t("移除 {0}", file.name),
            "X",
            () => void pick(async () => display(await api.removeLightFile(file.id))),
          ),
        );
        return row;
      }),
    );
    element("light-pick-label").textContent = files.length
      ? t("添加资料")
      : t("选择资料或拖到这里");
    update();
  }
  function location(value: string) {
    path.title = value;
    const parts = value.split(/[\\/]/u).filter(Boolean);
    const separator = value.includes("\\") ? "\\" : "/";
    path.textContent = parts.length > 3 ? "…" + separator + parts.slice(-2).join(separator) : value;
  }
  async function open() {
    if (dialog.open || document.querySelector("dialog[open]")) return;
    const request = ++version;
    env = undefined;
    files = [];
    teams = [];
    tool = undefined;
    override = undefined;
    reuse = false;
    showTool();
    goal.value = "";
    choice.value = "auto";
    trial.checked = true;
    location("");
    warn();
    checking = true;
    setupActions.hidden = true;
    display([]);
    worker.replaceChildren(new Option(t("自动分配"), "auto"));
    dialog.showModal();
    dialog.querySelector(".studio-body")!.scrollTop = 0;
    goal.focus();
    await loadSetup(request, false);
  }
  async function loadSetup(request: number, retry: boolean) {
    try {
      const [setup, values] = await Promise.all([api.lightSetup(retry), api.listTeams()]);
      if (request !== version) return;
      env = setup;
      observeGit(env.git);
      teams = values;
      location(env.destination);
      worker.replaceChildren(new Option(t("自动分配"), "auto"));
      for (const team of teams) {
        const option = new Option(teamLabel(team), "team:" + team.id);
        option.disabled = !!team.invalidMounts;
        worker.append(option);
      }
      for (const agent of env.agents) worker.append(new Option(agent.label, agent.id));
      chooseBinding();
      showTool();
      if (!env.git || !env.agents.length) {
        const reason = !env.git
          ? !env.agents.length
            ? t("请先安装 Git 和一个 Agent")
            : t("未检测到 Git，安装后重试即可创建独立工作副本。")
          : t("请先安装并登录一个本地 Agent。");
        warn(new Error(retry ? reason + " " + t("若安装时修改了 PATH，请重启 Ekiden。") : reason));
      }
    } catch {
      if (version === request) warn(new Error(t("读取本机工具失败，请重试。")));
    } finally {
      if (version === request) {
        checking = false;
        setupActions.hidden = !!env?.git && !!env.agents.length;
        update();
      }
    }
  }
  element("light-guide").onclick = () =>
    void api
      .openResource("setup")
      .catch(() => warn(new Error(t("无法打开本地手册。请检查安装是否完整。"))));
  refresh.onclick = () => {
    if (refresh.disabled || !dialog.open) return;
    checking = true;
    warn();
    update();
    void loadSetup(version, true);
  };
  async function pick(action: () => Promise<void>) {
    if (choosing || busy) return;
    choosing = true;
    update();
    if (env?.git && env.agents.length) warn();
    try {
      await action();
    } catch (e) {
      warn(e);
    } finally {
      choosing = false;
      update();
    }
  }
  element("light-pick").onclick = () => void pick(async () => display(await api.pickLightFiles()));
  element("light-path").onclick = () =>
    void pick(async () => location(await api.chooseLightDestination()));
  element("light-close").onclick = () => dialog.close();
  dialog.oncancel = (e) => {
    if (busy || choosing) e.preventDefault();
  };
  dialog.onclose = () => {
    version++;
    list.replaceChildren();
    goal.value = "";
    void api.clearLightFiles().catch(showError);
  };
  element("light-project").onclick = element("light-welcome").onclick = () => void open();
  choice.onchange = trial.onchange = goal.oninput = update;
  document.addEventListener("dragover", (event) => {
    if (!event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault();
    if (!busy && !choosing && !document.querySelector("dialog[open]:not(#light-dialog)")) {
      event.dataTransfer.dropEffect = "copy";
      dialog.classList.toggle("receiving", dialog.open);
      drop.hidden = dialog.open;
    }
  });
  const clear = () => {
    drop.hidden = true;
    dialog.classList.remove("receiving");
  };
  document.addEventListener("dragleave", (event) => {
    if (!event.relatedTarget) clear();
  });
  document.addEventListener("drop", clear, true);
  document.addEventListener("dragend", clear);
  api.onLightDrop((data) => {
    clear();
    if (!dialog.open) void open();
    if (!dialog.open) return;
    choosing = !!data.pending;
    update();
    if (data.error) warn(new Error(data.error));
    if (data.files) {
      display(data.files);
      if (env?.git && env.agents.length) warn();
    }
  });
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (start.disabled) return;
    const selected = teams.find((team) => "team:" + team.id === worker.value);
    busy = true;
    warn();
    update();
    try {
      await api.startLight({
        task: goal.value.trim(),
        ...(tool && { tool: { id: tool.id, revision: tool.revision }, reuse }),
        trial: trial.checked,
        kind: type(),
        files: files.map((f) => f.id),
        primary: selected ? "auto" : worker.value,
        ...(selected && { team: { id: selected.id, revision: selected.revision } }),
      });
      dialog.close();
    } catch (e) {
      warn(e);
    } finally {
      busy = false;
      update();
    }
  };
  return {
    languageChanged() {
      if (!dialog.open) return;
      for (const option of worker.options) {
        if (option.value === "auto") option.text = t("自动分配");
        const team = teams.find((team) => "team:" + team.id === option.value);
        if (team) option.text = teamLabel(team);
      }
      showTool();
      display(files);
    },
  };
}
