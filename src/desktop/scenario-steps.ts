/// <reference lib="dom" />
import { t } from "../i18n.js";
import type { DemoStep, StepAction, StepIssue } from "../scenarios.js";
import type { DesktopApi } from "./contracts.js";
import { actionButton, element, node } from "./elements.js";

const controls: Record<StepAction, string> = {
  "new-project": "#new-project, #new-project-welcome",
  "project-confirm": "#create-project",
  "new-chat": "#new-task, #rail-new-chat",
  agent: "#primary-agent",
  files: "#nav-files",
  file: '#file-tree [data-file="README.md"]',
  code: '#file-tree [data-file="index.ts"]',
  chat: "#view-chat",
  git: "#view-git",
  sidebar: "#sidebar-toggle",
  preferences: "#open-settings, #rail-settings",
  projects: '#preferences-dialog [data-section="projects"]',
  general: '#preferences-dialog [data-section="general"]',
  team: '#preferences-dialog [data-section="teams"]',
  close: "#close-settings",
  archive: '[data-action="archive-sample"]',
  restore: '[data-action="restore-sample"]',
  "project-menu": '.project-line[data-current="true"] .project-more',
  "menu-archive": "#archive-project",
  "project-open": ".project-title",
  routing: "#routing-button",
};
export function stepName(key: StepAction) {
  return {
    "new-project": t("新建项目"),
    "project-confirm": t("创建示例项目"),
    "new-chat": t("新建会话"),
    agent: t("切换 Agent"),
    files: t("项目文件"),
    file: "README.md",
    code: "index.ts",
    chat: t("对话"),
    git: "Git",
    sidebar: t("切换侧栏"),
    preferences: t("设置"),
    projects: t("项目"),
    general: t("通用"),
    team: t("团队"),
    close: t("关闭设置"),
    archive: t("归档项目"),
    restore: t("恢复项目"),
    "project-menu": t("项目操作"),
    "menu-archive": t("归档项目"),
    "project-open": t("打开项目"),
    routing: t("分工与模型"),
  }[key];
}
export function issueText(issue: StepIssue) {
  return {
    launch: t("未能启动示例环境，请检查 Git 后重试。"),
    capture: t("无法获取验收截图"),
    missing: t("控件没有出现或无法使用"),
    obscured: t("控件被遮挡"),
    moved: t("控件位置或尺寸发生较大变化"),
    outcome: t("页面没有达到预期状态"),
    outline: t("鼠标点击出现了焦点描边"),
    timeout: t("未能按时完成"),
  }[issue];
}
const visible = (selector: string) =>
  Array.from(document.querySelectorAll<HTMLElement>(selector)).find(
    (el) => !!el.getClientRects().length && getComputedStyle(el).visibility !== "hidden",
  );
function box(target: HTMLElement): DemoStep["box"] {
  const rect = target.getBoundingClientRect();
  return [rect.left, rect.top, rect.width, rect.height].map((value) =>
    Math.round(value),
  ) as DemoStep["box"];
}
function issue(target: HTMLElement | undefined, before?: DemoStep["box"]): StepIssue | undefined {
  if (!target || target.matches(":disabled") || target.closest("[inert]")) return "missing";
  const [x, y, w, h] = box(target);
  const hit = document.elementFromPoint(x + w / 2, y + h / 2);
  if (!hit || !target.contains(hit)) return "obscured";
  if (
    before &&
    (Math.abs(before[0] - x) > 56 ||
      Math.abs(before[1] - y) > 44 ||
      Math.abs(before[2] - w) > Math.max(52, before[2] * 0.4) ||
      Math.abs(before[3] - h) > 24)
  )
    return "moved";
  return;
}
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
// The bit positions below are stored on disk. Append only, never reorder.
const indicators = [
  ".project-line[data-current=true]",
  "#new-project-dialog[open]",
  "#files-panel",
  "#file-panel",
  "#sidebar",
  "#preferences-dialog[open]",
  "#settings-projects",
  "#settings-teams",
  "#settings-general",
  '[data-action="restore-sample"]',
  "#project-menu:popover-open",
  "#routing-options:popover-open",
  '#view-git[aria-pressed="true"]',
  '#file-tabs [data-active="true"]',
  "#task",
  "#chat-panel",
] as const;
function state() {
  return indicators.reduce<number>((mask, sel, i) => (visible(sel) ? mask | (1 << i) : mask), 0);
}
function reached(step: DemoStep, prior: number) {
  const toggled = (selector: (typeof indicators)[number]) =>
    ((prior ^ state()) & (1 << indicators.indexOf(selector))) !== 0;
  const active = () => !!visible('.project-line[data-current="true"]');
  switch (step.action) {
    case "new-project":
      return !!visible("#new-project-dialog[open]");
    case "project-confirm":
      return active() && !visible("#new-project-dialog[open]");
    case "new-chat":
      return (
        !!visible("#task") &&
        document.activeElement === element("task") &&
        !element<HTMLInputElement>("task").disabled
      );
    case "agent":
      return element<HTMLSelectElement>("primary-agent").value === step.agent;
    case "file":
    case "code":
      return (
        !!visible("#file-panel") &&
        visible('.file-tab[data-active="true"] .file-tab-name')?.textContent ===
          stepName(step.action)
      );
    case "chat":
      return !!visible("#chat-panel");
    case "preferences":
      return !!visible("#preferences-dialog[open]");
    case "projects":
      return !!visible("#settings-projects");
    case "general":
      return !!visible("#settings-general");
    case "team":
      return !!visible("#settings-teams");
    case "close":
      return !visible("#preferences-dialog[open]");
    case "archive":
      return !!visible('[data-action="restore-sample"]');
    case "restore":
      return !visible('[data-action="restore-sample"]');
    case "project-menu":
      return !!visible("#project-menu:popover-open");
    case "menu-archive":
      return !active();
    case "project-open":
      return active();
    case "git":
      return !!visible('#view-git[aria-pressed="true"]');
    case "sidebar":
      return toggled("#sidebar");
    case "routing":
      return toggled("#routing-options:popover-open");
    case "files":
      return toggled("#files-panel");
  }
}
async function settle(step: DemoStep, before: number, expected?: number) {
  const end = Date.now() + 6500;
  do {
    await pause(135);
    if (reached(step, before) && (expected === undefined || expected === state())) {
      await pause(170);
      const after = state();
      if (reached(step, before) && (expected === undefined || expected === after)) {
        step.after = after;
        return;
      }
    }
  } while (Date.now() < end);
  step.issue = "outcome";
}

function sampleDefaults() {
  const name = element<HTMLInputElement>("project-name");
  name.value = "Studio";
  name.readOnly = true;
  element<HTMLButtonElement>("create-project").textContent = t("创建示例项目");
}

/** Only the private fixture invokes this code. No arbitrary selectors, text
 * input, script, file path, URL, coordinate click or shell action is replayed. */
export async function runScenario(api: DesktopApi) {
  const mission = await api.scenarioSession();
  await document.fonts.ready;
  await pause(320);
  if (mission.steps) {
    for (const original of mission.steps) {
      let target = visible(controls[original.action]);
      const until = Date.now() + 4500;
      while ((!target || target.matches(":disabled")) && Date.now() < until) {
        await pause(100);
        target = visible(controls[original.action]);
      }
      const step = { ...original };
      delete step.issue;
      const before = state();
      const problem = issue(target, original.box);
      if (!target || problem) step.issue = problem ?? "missing";
      else {
        step.box = box(target);
        target.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
        target.focus({ preventScroll: true });
        if (original.action === "agent") {
          (target as HTMLSelectElement).value = original.agent!;
          target.dispatchEvent(new Event("change", { bubbles: true }));
        } else target.click();
        if (original.action === "new-project") sampleDefaults();
        await settle(step, before, original.after);
        if (
          target.isConnected &&
          target.matches("button:focus") &&
          parseFloat(getComputedStyle(target).outlineWidth) > 0
        )
          step.issue = "outline";
      }
      await api.scenarioCapture(step);
      if (step.issue) return;
    }
    await api.scenarioDone();
    return;
  }
  const bar = node("div");
  bar.className = "recording-bar";
  const copy = node("div");
  const count = node("strong", mission.name);
  const hint = node("small", t("示例项目 · 请点击要验收的控件，完成后保存"));
  copy.append(count, hint);
  const finish = actionButton(t("保存并验收"), () => void api.scenarioDone(), "primary");
  finish.disabled = true;
  bar.append(copy, finish);
  // Keep Save reachable at the step limit even inside a modal. A manual
  // popover stays over the backdrop without changing the measured layout.
  bar.popover = "manual";
  const placeBar = () => {
    const parent = document.querySelector("dialog:modal") ?? document.body;
    if (bar.parentNode !== parent) parent.append(bar);
    if (!bar.matches(":popover-open")) bar.showPopover();
  };
  placeBar();
  document.addEventListener(
    "toggle",
    (event) => {
      if (event.target instanceof HTMLDialogElement) placeBar();
    },
    true,
  );
  let busy = false;
  let total = 0;
  const capture = async (event: Event) => {
    if (!(event.target instanceof Element) || bar.contains(event.target)) return;
    const action = (Object.keys(controls) as StepAction[]).find(
      (id) => event.target instanceof Element && event.target.closest(controls[id]),
    );
    if (action === "agent" && event.type !== "change") {
      if (busy || total >= 24) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
      return;
    }
    if (action !== "agent" && event.type !== "click") return;
    const target = action && event.target.closest<HTMLElement>(controls[action]);
    if (!action || !target || busy || total >= 24) {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!busy)
        hint.textContent =
          total >= 24
            ? t("已录满 24 步，请保存。")
            : t("暂不支持此操作，请选择项目、会话、文件或设置。");
      return;
    }
    if (target !== visible(controls[action])) {
      event.preventDefault();
      event.stopImmediatePropagation();
      hint.textContent = t("请操作列表中的第一个示例。");
      return;
    }
    const prior = state();
    const step: DemoStep = {
      action,
      box: box(target),
      after: 0,
      ...(action === "agent" && {
        agent: (target as HTMLSelectElement).value as DemoStep["agent"],
      }),
    };
    busy = true;
    finish.disabled = true;
    hint.textContent = t("正在记录…");
    try {
      await pause(0);
      if (action === "new-project") sampleDefaults();
      await settle(step, prior);
      if (step.issue) {
        hint.textContent = issueText(step.issue);
        return;
      }
      bar.style.visibility = "hidden";
      try {
        await pause(80);
        await api.scenarioCapture(step);
      } finally {
        bar.style.visibility = "";
      }
      total++;
      count.textContent = mission.name + " · " + total + "/24";
      hint.textContent = total === 24 ? t("已录满 24 步，请保存。") : stepName(action);
    } catch {
      hint.textContent = t("这一步未能录制，请重试。");
    } finally {
      busy = false;
      finish.disabled = !total;
    }
  };
  document.addEventListener("click", capture, true);
  document.addEventListener("change", capture, true);
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key === "Escape" && visible("#preferences-dialog[open]")) {
        event.preventDefault();
        element("close-settings").click();
      } else if (
        event.key !== "Tab" &&
        event.key !== "Enter" &&
        !(event.target instanceof HTMLSelectElement)
      ) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    },
    true,
  );
  element<HTMLTextAreaElement>("task").readOnly = true;
  // File drops, pasted content and shortcuts never become demo data.
  for (const name of ["drop", "paste", "beforeinput", "dragover", "cut", "contextmenu"])
    document.addEventListener(
      name,
      (event) => {
        event.preventDefault();
        event.stopImmediatePropagation();
      },
      true,
    );
}
