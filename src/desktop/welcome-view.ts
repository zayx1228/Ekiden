/// <reference lib="dom" />

import { locale, t } from "../i18n.js";
import type { DesktopApi, DesktopSnapshot } from "./contracts.js";
import { element, icon, node } from "./elements.js";
import {
  WelcomeController,
  recentProjects,
  setupSummary,
  type WelcomeApi,
  type WelcomeResult,
} from "./welcome.js";

const chooseIds = ["workspace", "rail-open-project", "terminal-open-project", "pick-workspace"];

export function mountWelcome(
  api: WelcomeApi & Pick<DesktopApi, "lightSetup" | "snapshot" | "openResource" | "inScenario">,
  host: {
    current(): DesktopSnapshot;
    apply(next: DesktopSnapshot): void;
    pending(): boolean;
    notice(message: string): void;
  },
) {
  const input = element<HTMLTextAreaElement>("task");
  const pickWorkspace = element<HTMLButtonElement>("pick-workspace");
  const newProjectWelcome = element<HTMLButtonElement>("new-project-welcome");
  const welcomeRecents = element("recent-projects");
  const welcomeError = element("welcome-error");
  const welcomeErrorText = element("welcome-error-text");
  const welcomeRetry = element<HTMLButtonElement>("welcome-retry");

  const welcome = new WelcomeController(api, {
    current: host.current,
    apply: host.apply,
    onChange: updateWelcome,
  });
  let welcomeRecentsKey = "";

  const setup = element("welcome-setup");
  const setupTitle = element("setup-title");
  const setupDetail = element("setup-detail");
  const check = element<HTMLButtonElement>("setup-refresh");
  const checkInChat = element<HTMLButtonElement>("agent-refresh");
  const accounts = element<HTMLButtonElement>("setup-accounts");
  const guide = () =>
    void api.openResource("setup").catch(() => {
      host.notice(t("无法打开本地手册。请检查安装是否完整。"));
    });
  element("setup-guide").onclick = element("agent-guide").onclick = guide;
  accounts.onclick = () => {
    if (element("quota").hidden) element("toggle-quota").click();
    else {
      element("refresh-quota").click();
      element("close-quota").focus();
    }
  };
  let git: boolean | undefined;
  let requested = false;
  let checking = false;
  let retried = false;
  function drawSetup() {
    const { workspace, agents } = host.current();
    const summary = git === undefined ? undefined : setupSummary({ git, agents });
    setup.hidden =
      !!workspace || !!api.inScenario || (!!summary && !summary.missing && !welcomeRecents.hidden);
    if (setup.hidden) return;
    const title = checking
      ? t("正在检查环境…")
      : (summary?.title ?? t("读取本机工具失败，请重试。"));
    const detail =
      retried && summary?.missing
        ? t("仍未检测到所需工具。若安装时修改了 PATH，请重启 Ekiden。")
        : (summary?.detail ?? "");
    if (setupTitle.textContent !== title) setupTitle.textContent = title;
    if (setupDetail.textContent !== detail) setupDetail.textContent = detail;
    accounts.hidden = !agents.length;
    check.hidden = !!summary && !summary.missing;
  }
  // Snapshots poll once a second. Only the first welcome and an explicit
  // retry should request local discovery. Neither requests account status.
  async function detect(refresh: boolean) {
    if (checking) return;
    requested = checking = true;
    check.disabled = checkInChat.disabled = true;
    const workspace = host.current().workspace?.cwd;
    drawSetup();
    try {
      const result = await api.lightSetup(refresh);
      git = result.git;
      retried = refresh;
      if (refresh) {
        const next = await api.snapshot();
        if (next.workspace?.cwd !== workspace || host.current().workspace?.cwd !== workspace)
          return;
        host.apply(next);
        if (workspace && !next.agents.length)
          host.notice(t("仍未检测到所需工具。若安装时修改了 PATH，请重启 Ekiden。"));
      }
    } catch {
      git = undefined;
      if (workspace && host.current().workspace?.cwd === workspace)
        host.notice(t("读取本机工具失败，请重试。"));
    } finally {
      checking = false;
      check.disabled = checkInChat.disabled = false;
      drawSetup();
    }
  }
  check.onclick = checkInChat.onclick = () => void detect(true);

  function welcomeBusyControls(busy: boolean) {
    for (const id of [
      ...chooseIds,
      "new-project-welcome",
      "new-task",
      "rail-new-chat",
      "new-project",
    ])
      element<HTMLButtonElement>(id).disabled = busy;
    for (const button of welcomeRecents.querySelectorAll<HTMLButtonElement>("button[data-root]"))
      button.disabled = busy;
    welcomeRetry.disabled = busy;
  }

  function updateWelcome() {
    const recents = recentProjects(host.current().projects);
    const key = locale + JSON.stringify(recents.map((project) => [project.root, project.cwd]));
    if (key !== welcomeRecentsKey) {
      welcomeRecentsKey = key;
      welcomeRecents.replaceChildren(
        ...recents.map((project) => {
          const button = node("button");
          button.type = "button";
          button.className = "recent-project";
          button.dataset.root = project.root;
          button.dataset.path = project.cwd;
          button.title = project.cwd;
          button.setAttribute(
            "aria-label",
            t("打开项目 ") + project.name + t("，路径 ") + project.cwd,
          );
          const name = node("strong", project.name);
          name.className = "recent-project-name";
          const path = node("span");
          path.className = "recent-project-path";
          path.append(node("bdi", project.cwd));
          button.append(icon("FolderClosed"), name, path, icon("ChevronRight"));
          button.onclick = () => void open(() => welcome.openRecent(project.root));
          return button;
        }),
      );
      welcomeRecents.hidden = !recents.length;
      element("welcome-recents").hidden = !recents.length;
    }
    if (!requested && !host.current().workspace && !api.inScenario) void detect(false);
    else drawSetup();
    const state = welcome.view();
    const failed = state.failed;
    welcomeError.hidden = !state.error;
    welcomeErrorText.textContent = state.error ?? "";
    welcomeError.dataset.kind = failed?.kind ?? "";
    welcomeRetry.hidden = !failed;
    welcomeRecents.dataset.failedRoot = failed?.kind === "recent" ? (failed.root ?? "") : "";
    for (const button of welcomeRecents.querySelectorAll<HTMLButtonElement>("button[data-root]"))
      button.dataset.failed = String(
        failed?.kind === "recent" && button.dataset.root === failed.root,
      );
    element("compose").setAttribute("aria-busy", String(state.busy));
    welcomeBusyControls(state.busy);
  }

  function restoreWelcomeFocus(trigger?: HTMLElement, fallback?: HTMLElement) {
    const usable = (target: HTMLElement | undefined) =>
      !!target &&
      target.isConnected &&
      !(target instanceof HTMLButtonElement && target.disabled) &&
      target.getClientRects().length > 0;
    const target =
      (usable(trigger) ? trigger : undefined) ??
      (usable(fallback) ? fallback : undefined) ??
      (usable(pickWorkspace) ? pickWorkspace : input);
    target.focus();
  }

  function focusWelcomeFailure() {
    if (!host.current().workspace && !welcomeRetry.hidden && !welcomeRetry.disabled) {
      welcomeRetry.focus();
      return;
    }
    restoreWelcomeFocus(undefined, host.current().workspace ? input : pickWorkspace);
  }

  function focusOpenedWorkspace(wasWelcome: boolean) {
    if (
      wasWelcome &&
      host.current().workspace &&
      !input.disabled &&
      !element("chat-panel").hidden &&
      !document.querySelector("dialog[open]")
    )
      input.focus();
  }

  async function open(request: () => Promise<WelcomeResult>, trigger?: HTMLElement) {
    if (host.pending()) return;
    const wasWelcome = !host.current().workspace;
    const result = await request();
    if (result.status === "success" || result.status === "opened") {
      focusOpenedWorkspace(wasWelcome);
    } else if (result.status === "cancelled") {
      restoreWelcomeFocus(trigger, wasWelcome ? pickWorkspace : undefined);
    } else if (result.status === "failed") {
      if (host.current().workspace) host.notice(result.message);
      focusWelcomeFailure();
    }
  }
  function choose(event?: Event) {
    const trigger = event?.currentTarget instanceof HTMLElement ? event.currentTarget : undefined;
    void open(() => welcome.chooseWorkspace(), trigger);
  }
  for (const id of chooseIds) element(id).onclick = choose;
  welcomeRetry.onclick = () => void open(() => welcome.retry());

  const projectDialog = element<HTMLDialogElement>("new-project-dialog");
  const projectName = element<HTMLInputElement>("project-name");
  let projectDialogOpener: HTMLElement | undefined;
  function closeProjectDialog(restoreFocus: boolean) {
    if (projectDialog.open) projectDialog.close();
    if (restoreFocus)
      restoreWelcomeFocus(
        projectDialogOpener,
        host.current().workspace ? input : newProjectWelcome,
      );
    projectDialogOpener = undefined;
  }
  function openProjectDialog(opener?: HTMLElement) {
    if (host.pending() || welcome.view().busy) return;
    projectDialogOpener = opener;
    welcome.clearError();
    projectName.value = "";
    element("project-error").hidden = true;
    element("project-error").textContent = "";
    projectDialog.showModal();
    projectName.focus();
  }
  element("new-project").onclick = () => openProjectDialog(element("new-project"));
  newProjectWelcome.onclick = () => openProjectDialog(newProjectWelcome);
  function cancelProject() {
    if (welcome.view().busy) return;
    welcome.clearError();
    closeProjectDialog(true);
  }
  element("cancel-project").onclick = cancelProject;
  projectDialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    cancelProject();
  });
  element<HTMLFormElement>("project-form").onsubmit = async (event) => {
    event.preventDefault();
    const create = element<HTMLButtonElement>("create-project");
    const cancel = element<HTMLButtonElement>("cancel-project");
    if (create.disabled || welcome.view().busy) return;
    const error = element("project-error");
    error.hidden = true;
    error.textContent = "";
    create.disabled = true;
    cancel.disabled = true;
    projectName.disabled = true;
    try {
      const result = await welcome.createProject(projectName.value.trim());
      if (result.status === "success") {
        closeProjectDialog(false);
        projectName.value = "";
        focusOpenedWorkspace(true);
      } else if (result.status === "cancelled") {
        closeProjectDialog(true);
      } else if (result.status === "failed") {
        error.textContent = result.message;
        error.hidden = false;
      }
    } finally {
      create.disabled = false;
      cancel.disabled = false;
      projectName.disabled = false;
      if (!error.hidden && projectDialog.open) projectName.focus();
    }
  };

  function observeGit(detected: boolean) {
    git = detected;
    retried = false;
    drawSetup();
  }

  return { choose, updateWelcome, focusOpenedWorkspace, observeGit };
}
