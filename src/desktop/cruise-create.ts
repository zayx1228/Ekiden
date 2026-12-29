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
import { mountCruiseBoundaries } from "./cruise-boundaries.js";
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

/** Keep the local date on overnight cruises. The exact timestamp is also
 * available on the hint, including seconds for custom durations. */
export function cruiseClockLabel(at: number, now: number) {
  const [day, time] = localMinute(at).split("T") as [string, string];
  const today = localMinute(now).split("T")[0]!;
  if (day === today) return time;
  const date = day.split("-")[0] === today.split("-")[0] ? day.slice(-5) : day;
  return date + " " + time;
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
  const collaboration = document.getElementById("cruise-collaboration") as HTMLInputElement | null;
  const commandChoice = document.getElementById("cruise-command-choice");
  const requests = document.getElementById("cruise-command-requests") as HTMLInputElement | null;
  const boundaries = mountCruiseBoundaries(api, update);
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
  const restoreModes = element<HTMLButtonElement>("cruise-restore-modes");
  let previousMad = false;
  let previousLive = false;
  restoreModes.onclick = () => {
    if (pending || !preview) return;
    if (previousMad) madRun.checked = true;
    if (previousLive && collaboration) collaboration.checked = true;
    previousMad = previousLive = false;
    update();
  };
  let fixed = false;
  let clockTimer: ReturnType<typeof setTimeout> | undefined;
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
    const time = now();
    const result = fixed
      ? previewFixedDeadline(until?.value ?? "", time)
      : previewCruiseDuration(durationValue(), time);
    if (until) {
      until.ariaInvalid = String(fixed && !result.ok);
      until.disabled = pending;
    }
    if (mode) mode.disabled = pending;
    teams?.lock(pending || !preview);
    // Restoring a draft or switching branches never opts back into prompts.
    if (commandChoice) commandChoice.hidden = !collaboration?.checked;
    if (requests) {
      if (!collaboration?.checked) requests.checked = false;
      requests.disabled = pending || !collaboration?.checked;
    }
    const modes = [
      previousMad && !madRun.checked && t("自动恢复"),
      previousLive && !collaboration?.checked && t("实时协作"),
    ].filter(Boolean);
    restoreModes.hidden = !modes.length;
    restoreModes.disabled = pending || !preview;
    restoreModes.textContent = modes.length
      ? t("重新开启上次的{0}（可能增加用量）", modes.join(t("、")))
      : "";
    for (const preset of presets) preset.ariaPressed = String(selectedPreset === preset.value);
    duration.ariaInvalid = String(!fixed && !result.ok);
    const { invalid, roundLimit, needsWorktree, mapBlocked, mapSummary } = boundaries.update(
      preview,
      pending,
    );
    error.hidden = result.ok && !invalid;
    error.textContent = invalid ? t("轮数上限必须是正整数。") : result.ok ? "" : result.error;
    if (preview) recheck.hidden = !needsWorktree || pending;
    hint.hidden = !result.ok;
    hint.textContent = !result.ok
      ? ""
      : fixed
        ? t("到点后不再开新轮")
        : t("约 {0} 起不再开新轮", cruiseClockLabel(result.deadlineAt, time));
    hint.title = result.ok ? result.deadlineText : "";
    // A draft can stay open for a long time. Recompute when the displayed
    // minute changes, or when an absolute deadline becomes too close.
    clearTimeout(clockTimer);
    if (preview && result.ok && !origin.editTeam && !pending) {
      const delay = fixed
        ? Math.min(60_000, result.deadlineAt - time - 60_000 + 1)
        : 60_000 - (result.deadlineAt % 60_000);
      clockTimer = setTimeout(update, Math.max(1, delay));
    }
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
        ? settings.open
          ? t("请选择可用的 Agent。")
          : t("请展开分工与模型，选择可用的 Agent。")
        : !models.valid() && !settings.open
          ? t("请展开分工与模型，核对模型状态。")
          : origin.editTeam || !result.ok
            ? ""
            : [
                roundLimit,
                mapSummary,
                collaboration?.checked && t("实时协作"),
                collaboration?.checked && (requests?.checked ? t("逐条审批") : t("无人值守")),
              ]
                .filter(Boolean)
                .join(" · ");
    submit.disabled =
      !!origin.editTeam ||
      pending ||
      !preview ||
      !result.ok ||
      invalid ||
      mapBlocked ||
      needsWorktree ||
      !taskFeedback.valid ||
      models?.valid() === false ||
      teams?.valid() === false;
    submit.textContent = pending ? t("正在启动…") : t("开始巡航");
    back.disabled = task.disabled = madRun.disabled = duration.disabled = pending;
    if (collaboration) collaboration.disabled = pending;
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
    const before = task.value;
    preview = undefined;
    retry = teams?.snapshot() ?? retry;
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
      // Git may have switched branches outside this window. Use the inspected
      // checkout, without overwriting input typed during the pending check.
      if (key && key !== draftKey(result, origin)) {
        const edited = task.value !== before ? task.value : undefined;
        restoreDraft(result, origin);
        if (edited !== undefined) task.value = edited;
        madRun.checked = false;
        if (collaboration) collaboration.checked = false;
      }
      preview = result;
      boundaries.inspect(result);
      const path = element("cruise-create-workspace");
      path.title = result.cwd;
      path.textContent = folderName(result.cwd);
      const branch = element("cruise-create-branch");
      branch.title = branch.textContent = result.branch;
      scope.hidden = !result.scope;
      scope.textContent = result.scope ? t("项目范围 · ") + result.scope : "";
      models = mountCruiseModels(api, result.token, result.choices, update, origin.editTeam);
      if (catalog) {
        // A preset may arrive for the first time after a draft was reopened.
        const selectedMode = madRun.checked;
        teams = mountCruiseTeams(api, result.token, models, catalog, origin, update, retry);
        if (key && drafts.has(key)) madRun.checked = selectedMode;
      }
      settings.hidden = false;
      if (settings.open) models.open();
      update();
      if (origin.editTeam && catalog) element("team-name").focus({ preventScroll: true });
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
      const submission = {
        token: preview.token,
        task: task.value.trim(),
        ...(fixed ? { until: timing.deadlineAt } : { duration: timing.input }),
        ...teams?.options(),
        madRun: madRun.checked,
        ...(collaboration?.checked && {
          collaboration: true,
          ...(!requests?.checked && { unattended: true }),
        }),
        ...models?.assignments(),
        ...boundaries.selections(preview),
      };
      const confirmed = boundaries.confirm(preview, madRun.checked);
      if (confirmed) {
        status.textContent = t("核对命令");
        const accepted = await confirmed;
        if (generation !== request) return;
        if (!accepted) {
          pending = false;
          update();
          return;
        }
        status.textContent = t("正在准备第一轮…");
      }
      id = await api.startCruise(submission);
    } catch (reason) {
      if (generation === request) failed(reason);
      return;
    }
    if (generation === request) {
      if (key) drafts.delete(key);
      key = undefined;
      origin.saveDraft?.("");
      started(id);
    }
  }

  task.oninput = update;
  madRun.onchange = () => {
    previousMad = false;
    update();
  };
  if (requests) requests.onchange = update;
  if (collaboration)
    collaboration.onchange = () => {
      previousLive = false;
      update();
    };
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

  // Keep only local selections. A fresh preview checks the team, models and
  // skills again. Cost-changing switches require a new opt-in after closing.
  const drafts = new Map<
    string,
    {
      boundary: ReturnType<typeof boundaries.snapshot>;
      original: string;
      text: string;
      fixed: boolean;
      time: string;
      team: CruiseTeamDraft | undefined;
      mad: boolean;
      live: boolean;
    }
  >();
  let key: string | undefined;
  function reset() {
    clearTimeout(clockTimer);
    if (key && !pending && !origin.editTeam) {
      const text = task.value;
      drafts.set(key, {
        boundary: boundaries.snapshot(),
        original: origin.saveDraft ? text : origin.task,
        team: teams?.snapshot() ?? retry,
        mad: madRun.checked || previousMad,
        live: !!collaboration?.checked || previousLive,
        text,
        fixed,
        time: fixed ? (until?.value ?? "") : durationValue(),
      });
      if (text || origin.task) origin.saveDraft?.(text);
    }
    key = undefined;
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
    previousMad = previousLive = false;
    restoreModes.hidden = true;
    changeClock(false);
    task.value = "";
    selectedPreset = "1h";
    duration.value = "";
    madRun.checked = settings.open = false;
    boundaries.reset();
    if (collaboration) collaboration.checked = false;
    if (requests) requests.checked = false;
  }
  function sourceHint(seed: CruiseSeed) {
    if (seed.question) return t("请在目标中补充你的决定 · {0}", seed.question);
    if (seed.repeatRun)
      return t("请核对沿用的目标和决定。新巡航从当前项目开始，不自动合并上次工作树的改动。");
    return [
      seed.fromWorktree
        ? t("这份草稿来自独立工作树。巡航不会带入那里的未合并改动。")
        : t("草稿取自本地对话，请核对目标、约束和验收条件。"),
      seed.customHandoff
        ? t("巡航会将草稿交给下方各阶段的 Agent，可修改项目文件。单次交接的权限设置不适用于巡航。")
        : "",
    ]
      .filter(Boolean)
      .join(" ");
  }
  type Workspace = { cwd?: string | undefined; branch?: string | undefined } | null | undefined;
  function draftKey(workspace: Workspace, seed: CruiseSeed) {
    if (!workspace?.cwd || seed.editTeam) return;
    return JSON.stringify([
      workspace.cwd,
      workspace.branch,
      seed.draftKey ?? seed.repeatRun ?? seed.task,
      seed.teamId,
      seed.teamRevision,
      seed.customHandoff,
      seed.skills?.filter((skill) => skill.selected).map(({ id, version }) => [id, version]),
    ]);
  }
  function restoreDraft(workspace: Workspace, seed: CruiseSeed, freshWorkspace = false) {
    key = draftKey(workspace, seed);
    const saved = !freshWorkspace && key ? drafts.get(key) : undefined;
    const restore =
      saved && (saved.original === seed.task || saved.text === seed.task) ? saved : undefined;
    if (key && !restore) drafts.delete(key);
    boundaries.reset({
      limit: restore?.boundary.limit ?? "",
      worktree: !!seed.preferWorktree || !!restore?.boundary.worktree,
    });
    retry = restore?.team;
    previousMad = !!restore?.mad;
    previousLive = !!restore?.live;
    task.value = restore?.text ?? seed.task;
    selectedPreset = "1h";
    duration.value = "";
    if (until) until.value = "";
    changeClock(false);
    const value = restore?.time ?? seed.duration;
    if (until && (restore ? restore.fixed : seed.until)) {
      until.value = restore?.time ?? localMinute(seed.until!);
      changeClock(true);
    } else if (value !== undefined) {
      selectedPreset = Array.from(presets).some((b) => b.value === value) ? value : "";
      duration.value = selectedPreset ? "" : value;
    }
  }
  function open(workspace?: Workspace, seed: CruiseSeed = { task: "" }, freshWorkspace = false) {
    reset();
    origin = seed;
    restoreDraft(workspace, seed, freshWorkspace);
    if (source && (seed.fromChat || seed.question || seed.repeatRun)) {
      source.hidden = false;
      source.textContent = sourceHint(seed);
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
      if (source && (origin.fromChat || origin.question || origin.repeatRun))
        source.textContent = sourceHint(origin);
      teams?.languageChanged();
      models?.languageChanged();
      update();
    },
  };
}
