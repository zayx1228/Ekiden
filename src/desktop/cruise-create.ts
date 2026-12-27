/// <reference lib="dom" />
import { t } from "../i18n.js";
import { localMinute, type CruiseSeed } from "./relay-compose.js";
import { showProfiles } from "./profile-view.js";
import { mountCruiseTeams, type CruiseTeamDraft } from "./cruise-teams.js";
import { inspectDuration, validDeadline } from "../duration.js";
import { formatCruiseDeadline, formatCruiseDuration } from "./cruise-deadline.js";
import {
  CRUISE_TASK_HINT_THRESHOLD,
  CRUISE_TASK_MAX_LENGTH,
  inspectCruiseTask,
} from "../cruise-task.js";
import type { CruiseAssignments, CruisePreview, DesktopApi } from "./contracts.js";
import { mountCruiseModels } from "./cruise-models.js";
import { element } from "./elements.js";
import { errorMessage, folderName } from "./ui-text.js";

/** Chinese guidance and error messages for the cruise creation preview form. */
export const CRUISE_DURATION_BLANK_ERROR = "请填写巡航时长，例如 5h、90m 或 60s。";
export const CRUISE_DURATION_FORMAT_ERROR =
  "时长格式无效，请使用整数加单位 h、m 或 s（不区分大小写），例如 5h、90m 或 60s。";
export const CRUISE_DURATION_TOO_SHORT_ERROR = "巡航时长至少为 1 分钟，例如 1m 或 60s。";
export const CRUISE_DURATION_UNSAFE_ERROR =
  "时长过大或系统时间异常，无法安全计算截止时间，请缩短时长后重试。";

const durationErrors = {
  blank: CRUISE_DURATION_BLANK_ERROR,
  format: CRUISE_DURATION_FORMAT_ERROR,
  short: CRUISE_DURATION_TOO_SHORT_ERROR,
  unsafe: CRUISE_DURATION_UNSAFE_ERROR,
} as const;

export function previewFixedDeadline(input: string, now: number) {
  const deadlineAt = new Date(input).getTime();
  if (!validDeadline(deadlineAt, now) || localMinute(deadlineAt) !== input)
    return { ok: false, input, error: t("请选择至少一分钟以后的截止时间。") } as const;
  return { ok: true, input, deadlineAt, deadlineText: formatCruiseDeadline(deadlineAt) } as const;
}

export function previewCruiseDuration(input: string, now: number = Date.now()) {
  const result = inspectDuration(input, now);
  if (typeof result === "string")
    return { ok: false, input, error: t(durationErrors[result]) } as const;
  return {
    ok: true,
    input,
    ...result,
    normalizedDuration: String(result.amount) + result.unit,
    durationText: formatCruiseDuration(result.ms),
    deadlineText: formatCruiseDeadline(result.deadlineAt),
  } as const;
}

export interface CruiseTaskFeedback {
  hint: string;
  over: boolean;
  invalid: boolean;
  valid: boolean;
}

/** Keep the hint quiet until the task nears the shared backend limit. */
export function cruiseTaskFeedback(value: string): CruiseTaskFeedback {
  const check = inspectCruiseTask(value);
  const invalid = check.tooLong || check.hasNul;
  let hint = "";
  if (check.tooLong) {
    hint = t("已超出 ") + check.overBy + t(" 字，请删减后再开始。");
  } else if (check.hasNul) {
    hint = t("任务包含不可用的控制字符，请删去后再开始。");
  } else if (check.remaining <= CRUISE_TASK_HINT_THRESHOLD) {
    hint =
      check.remaining === 0
        ? t("已到 ") + CRUISE_TASK_MAX_LENGTH + t(" 字上限。")
        : t("接近上限，还可输入 ") + check.remaining + t(" 字。");
  }
  return { hint, over: check.tooLong, invalid, valid: check.valid };
}

/** Preparing the form only inspects the current checkout. A successful
 * launch returns the id after the first durable checkpoint. */
export function mountCruiseForm(
  api: Pick<
    DesktopApi,
    "prepareCruise" | "startCruise" | "cruiseCatalog" | "teamCatalog" | "editTeam" | "prepareTeam"
  > &
    Partial<Pick<DesktopApi, "agentProfiles">>,
  now: () => number,
  started: (id: string) => void,
) {
  const task = element<HTMLTextAreaElement>("cruise-create-task");
  const duration = element<HTMLInputElement>("cruise-create-duration");
  const presets = element("cruise-presets").querySelectorAll("button");
  const madRun = element<HTMLInputElement>("cruise-create-mad-run");
  const status = element("cruise-create-status");
  const recheck = element<HTMLButtonElement>("cruise-recheck");
  const settings = element<HTMLDetailsElement>("cruise-settings");
  const submit = element<HTMLButtonElement>("cruise-create-start");
  const back = element<HTMLButtonElement>("cruise-create-back");
  const hint = element("cruise-create-duration-hint");
  const taskHint = element("cruise-create-task-hint");
  const error = element("cruise-create-error");
  const scope = element("cruise-create-scope");
  let generation = 0;
  let preview: CruisePreview | undefined;
  let pending = false;
  let models: ReturnType<typeof mountCruiseModels> | undefined;

  let selectedPreset = "1h";
  const until = document.getElementById("cruise-until") as HTMLInputElement | null;
  const relative = document.getElementById("cruise-relative");
  const label = document.getElementById("cruise-clock-label") as HTMLLabelElement | null;
  const mode = document.getElementById("cruise-time-mode") as HTMLButtonElement | null;
  const source = document.getElementById("cruise-chat-source");
  const suggest = document.getElementById("cruise-fit") as HTMLButtonElement | null;
  if (suggest)
    suggest.onclick = () => {
      const agentProfiles = api.agentProfiles;
      if (!agentProfiles || !preview || pending || !models?.valid()) return;
      const { token } = preview;
      const request = task.value;
      showProfiles(
        { agentProfiles: (item) => api.agentProfiles!(item) },
        {
          task: request,
          token,
          apply: (picks) => {
            if (!models || token !== preview?.token || pending || task.value !== request)
              throw new Error(t("请重新检查当前项目。"));
            const assignments: CruiseAssignments = models.assignments().assignments ?? {};
            for (const { role, index, model } of picks) {
              if (role === "repair" || role === "agent") continue;
              const before = assignments[role];
              const primary = before?.agent ?? preview.choices.primary[role];
              const fallbacks = before?.fallbacks ?? preview.choices.fallbacks?.[role] ?? [];
              const order = fallbacks
                .map((id) => (id === index && primary !== index ? primary : id))
                .filter((id) => id !== index && id >= 0);
              assignments[role] = {
                agent: index,
                ...(model && { model }),
                ...(index === primary &&
                  before?.effort &&
                  model === before.model && { effort: before.effort }),
                ...(before?.fallbacks || fallbacks.includes(index)
                  ? { fallbacks: [...new Set(order)] }
                  : {}),
              };
            }
            models.apply(assignments);
            update();
          },
        },
      );
    };
  const teamHost = document.getElementById("cruise-team-bar");
  let teams: ReturnType<typeof mountCruiseTeams> | undefined;
  let origin: CruiseSeed = { task: "" };
  let retry: CruiseTeamDraft | undefined;
  let fixed = false;
  const durationValue = () => selectedPreset || duration.value.trim();
  function changeClock(absolute: boolean) {
    fixed = absolute;
    if (!until || !mode || !relative || !label) return;
    until.hidden = !fixed;
    relative.hidden = fixed;
    mode.ariaPressed = String(fixed);
    mode.textContent = fixed ? t("按时长运行") : t("指定结束时间");
    label.htmlFor = fixed ? until.id : duration.id;
    label.textContent = fixed ? t("本地结束时间") : t("巡航时长");
  }
  if (mode && until) {
    mode.onclick = () => {
      if (!fixed && !until.value) {
        const preview = previewCruiseDuration(durationValue(), now());
        until.value = localMinute(preview.ok ? preview.deadlineAt : now() + 3_600_000);
      }
      changeClock(!fixed);
      update();
      (fixed ? until : duration).focus();
    };
    until.oninput = update;
  }

  function update() {
    const result = fixed
      ? previewFixedDeadline(until?.value ?? "", now())
      : previewCruiseDuration(durationValue(), now());
    if (until) {
      until.ariaInvalid = String(fixed && !result.ok);
      until.disabled = pending;
    }
    if (mode) mode.disabled = pending;
    teams?.lock(pending || !preview);
    for (const preset of presets) preset.ariaPressed = String(selectedPreset === preset.value);
    duration.ariaInvalid = String(!fixed && !result.ok);
    error.hidden = result.ok;
    error.textContent = result.ok ? "" : result.error;
    hint.hidden = !result.ok;
    hint.textContent = result.ok
      ? t("预计 ") + result.deadlineText + t(" 截止，届时只收尾，不再开新轮。")
      : "";
    const taskFeedback = cruiseTaskFeedback(task.value);
    taskHint.hidden = taskFeedback.hint === "";
    taskHint.textContent = taskFeedback.hint;
    taskHint.dataset.over = String(taskFeedback.over);
    task.ariaInvalid = String(taskFeedback.invalid);
    models?.lock(pending);
    if (suggest) {
      suggest.hidden = !!origin.editTeam || !api.agentProfiles;
      suggest.disabled = pending || !models?.valid();
    }
    if (preview && !pending && models)
      status.textContent = models.needsAgent()
        ? t("请展开分工与模型，选择可用的 Agent。")
        : !models.valid() && !settings.open
          ? t("请展开分工与模型，核对模型状态。")
          : origin.editTeam
            ? ""
            : t("工作区已检查。");
    submit.disabled =
      !!origin.editTeam ||
      pending ||
      !preview ||
      !result.ok ||
      !taskFeedback.valid ||
      models?.valid() === false ||
      teams?.valid() === false;
    submit.textContent = pending ? t("正在启动…") : madRun.checked ? t("开始疯跑") : t("开始巡航");
    back.disabled = task.disabled = madRun.disabled = duration.disabled = pending;
    for (const button of presets) button.disabled = pending;
    return result;
  }

  function failed(reason: unknown) {
    pending = false;
    preview = undefined;
    status.dataset.error = "true";
    status.textContent = errorMessage(reason);
    recheck.hidden = false;
    update();
  }

  async function inspect() {
    const request = ++generation;
    preview = undefined;
    teams?.dispose();
    teams = undefined;
    models?.dispose();
    models = undefined;
    settings.hidden = scope.hidden = recheck.hidden = true;
    status.dataset.error = "false";
    status.textContent = t("正在检查项目…");
    update();
    try {
      const result = origin.editTeam ? await api.prepareTeam() : await api.prepareCruise();
      if (generation !== request) return;
      const catalog = teamHost
        ? await api.teamCatalog({
            token: result.token,
            ...(origin.repeatRun && { from: origin.repeatRun }),
          })
        : undefined;
      if (generation !== request) return;
      preview = result;
      const path = element("cruise-create-workspace");
      path.title = result.cwd;
      path.textContent = folderName(result.cwd);
      const branch = element("cruise-create-branch");
      branch.title = branch.textContent = result.branch;
      scope.hidden = !result.scope;
      scope.textContent = result.scope ? t("项目范围 · ") + result.scope : "";
      models = mountCruiseModels(api, result.token, result.choices, update, origin.editTeam);
      if (catalog)
        teams = mountCruiseTeams(api, result.token, models, catalog, origin, update, retry);
      settings.hidden = false;
      status.textContent = t("工作区已检查。");
      if (settings.open) models.open();
      update();
    } catch (reason) {
      if (generation === request) failed(reason);
    }
  }

  async function start() {
    const timing = update();
    if (!preview || !timing.ok || submit.disabled) return;
    const request = ++generation;
    pending = true;
    status.textContent = t("正在准备第一轮…");
    update();
    let id: string;
    try {
      retry = teams?.snapshot();
      id = await api.startCruise({
        token: preview.token,
        task: task.value.trim(),
        ...(fixed ? { until: timing.deadlineAt } : { duration: timing.input }),
        ...teams?.options(),
        madRun: madRun.checked,
        ...models?.assignments(),
      });
    } catch (reason) {
      if (generation === request) failed(reason);
      return;
    }
    if (generation === request) started(id);
  }

  task.oninput = madRun.onchange = update;
  duration.oninput = () => {
    selectedPreset = "";
    update();
  };
  for (const button of presets)
    button.onclick = () => {
      if (pending) return;
      selectedPreset = button.value;
      duration.value = "";
      update();
    };
  submit.onclick = () => void start();
  recheck.onclick = () => void inspect();
  settings.ontoggle = () => {
    update();
    if (settings.open) {
      models?.open();
      if (!origin.editTeam && !origin.repeatRun) settings.scrollIntoView({ block: "start" });
    }
  };

  function reset() {
    generation++;
    teams?.dispose();
    teams = undefined;
    models?.dispose();
    models = undefined;
    preview = undefined;
    pending = false;
    if (until) until.value = "";
    if (source) source.hidden = true;
    origin = { task: "" };
    retry = undefined;
    changeClock(false);
    task.value = "";
    selectedPreset = "1h";
    duration.value = "";
    madRun.checked = settings.open = false;
  }
  function sourceHint(seed: CruiseSeed) {
    return [
      seed.fromWorktree
        ? t("这份草稿来自独立工作树。巡航将在上方的项目目录运行，不会合并工作树改动。")
        : t("草稿取自本地对话，请核对目标、约束和验收条件。"),
      seed.customHandoff
        ? t("巡航会将草稿交给下方各阶段的 Agent，可修改项目文件。单次交接的权限设置不适用于巡航。")
        : "",
    ]
      .filter(Boolean)
      .join(" ");
  }
  function open(
    workspace?: { cwd?: string | undefined; branch?: string | undefined } | null,
    seed: CruiseSeed = { task: "" },
  ) {
    reset();
    task.value = seed.task;
    if (source && seed.fromChat) {
      source.hidden = false;
      source.textContent = sourceHint(seed);
    }
    origin = seed;
    if (until && seed.until) {
      until.value = localMinute(seed.until);
      changeClock(true);
    } else if (seed.duration) {
      selectedPreset = Array.from(presets).some((b) => b.value === seed.duration)
        ? seed.duration
        : "";
      duration.value = selectedPreset ? "" : seed.duration;
    }
    const path = element("cruise-create-workspace");
    path.title = workspace?.cwd ?? "";
    path.textContent = workspace?.cwd ? folderName(workspace.cwd) : t("未打开项目");
    const branch = element("cruise-create-branch");
    branch.title = branch.textContent = workspace?.branch ?? t("未检测到分支");
    void inspect();
    if (!seed.editTeam) task.focus({ preventScroll: true });
    task.closest(".cruise-create-body")?.scrollTo(0, 0);
  }
  return {
    open,
    reset,
    languageChanged() {
      changeClock(fixed);
      if (preview?.scope) scope.textContent = t("项目范围 · ") + preview.scope;
      if (source && origin.fromChat) source.textContent = sourceHint(origin);
      teams?.languageChanged();
      models?.languageChanged();
      update();
    },
  };
}
