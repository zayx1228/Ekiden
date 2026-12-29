import { checkUpdate, dataOverview, guideEntry, installedBuild, releaseUrl } from "./about.js";
import { diagnostics } from "../diagnostics.js";
import { clipboardLimit } from "../text-limits.js";
import { setLanguage, t, locale } from "../i18n.js";
import { homedir } from "node:os";
import { basename, join } from "node:path";

import {
  app,
  clipboard,
  dialog,
  ipcMain,
  Menu,
  nativeTheme,
  shell,
  type BrowserWindow,
} from "electron";
import { z } from "zod";

import { lightRequest } from "../light-task.js";
import { LightSources } from "./light-workspace.js";
import { findExecutable } from "../process.js";
import { macBinDirs } from "../agents/registry.js";
import { agentId } from "../adapters/types.js";
import { BRAND } from "../brand.js";
import { projectChange, type Preferences } from "../preferences.js";
import { createAdapters, stateDirectory } from "../runtime.js";
import { clean, Store } from "../store.js";
import { workspaceKey, workspaceLocation, type WorkspaceLocation } from "../workspace.js";
import { ScenarioEngine } from "./scenario-engine.js";
import { DesktopController } from "./controller.js";
import { captureBounds } from "./clip-cache.js";
import { createGitProject, imagePreviewLimit, projectName } from "./project.js";
import { showExplorerMenu } from "./explorer-native.js";
import { DesktopTerminal } from "./terminal.js";
import { DesktopSkills } from "./skill-service.js";
import { welcomeErrorMessage } from "./welcome.js";
import {
  desktopUrl,
  openWindow,
  registerDesktopScheme,
  serveDesktop,
  showStartupError,
} from "./window.js";
import { requestDecision } from "./window-decisions.js";

interface ProjectWindow {
  window: BrowserWindow;
  controller: DesktopController;
  terminal: DesktopTerminal;
  sources: LightSources;
  preparing?: AbortController;
}

function taskDestination() {
  // Redirected or disabled Documents folders can be unavailable on Windows.
  // The user can still choose a destination before creating a task.
  try {
    return join(app.getPath("documents"), "Ekiden");
  } catch {
    return join(homedir(), "Ekiden");
  }
}

function report(error: unknown) {
  return clean(error instanceof Error ? error.message : String(error));
}

function loginCodeSender(window: BrowserWindow) {
  return (agent: string, code: string) => {
    if (!window.isDestroyed()) window.webContents.send("desktop:login-code", { agent, code });
  };
}

const workspaceFlag = process.argv.indexOf("--workspace");
const requestedWorkspace =
  (workspaceFlag >= 0 ? process.argv[workspaceFlag + 1] : undefined) ??
  process.env.EKIDEN_DESKTOP_WORKSPACE;

// Keep the same grayscale antialiasing on opaque and translucent surfaces
// on Windows. Subpixel rendering creates colored fringes around small glyphs.
if (process.platform === "win32") app.commandLine.appendSwitch("disable-lcd-text");
app.setName(BRAND.label);
app.setAppUserModelId(BRAND.appId);
registerDesktopScheme();

if (!app.requestSingleInstanceLock({ workspace: requestedWorkspace ?? "" })) app.quit();
else
  void start().catch(async (error: unknown) => {
    await showStartupError(t("无法启动 Ekiden"), report(error));
    app.quit();
  });

async function start() {
  await app.whenReady();
  setLanguage("system", app.getSystemLocale());
  const mac = process.platform === "darwin";
  if (mac) {
    // Finder doesn't load shell profiles. Preserve the caller's search order
    // and add common developer install locations without sourcing user scripts.
    const home = homedir();
    process.env.PATH = [
      ...new Set([
        ...(process.env.PATH ?? "").split(":").filter(Boolean),
        "/opt/homebrew/bin",
        "/usr/local/bin",
        "/usr/bin",
        "/bin",
        join(home, ".local/bin"),
        ...macBinDirs.map((dir) => join(home, dir)),
        join(home, ".npm-global/bin"),
        join(home, "Library/pnpm"),
      ]),
    ].join(":");
  }
  const assets = join(app.getAppPath(), "desktop");
  const directory = stateDirectory();
  const library = new Store(directory);
  const skills = new DesktopSkills(library);
  const scenarios = new ScenarioEngine(library, assets);
  app.once("quit", () => library.close());
  function applyPreferences(value: Preferences) {
    nativeTheme.themeSource = value.theme;
    setLanguage(value.language, app.getSystemLocale());
  }
  const initial = library.preferences();
  applyPreferences(initial);
  const windows = new Map<number, ProjectWindow>();
  const closing = new Set<Promise<void>>();
  let quitting = false;
  let quitRequested = false;

  // Ask one project at a time. Cancelling Quit must not shut down the
  // acceptance engine or leave a discard permission on another window.
  function closeNextProject() {
    if (!quitRequested || quitting) return;
    const next = [...windows.values()].find(({ window }) => !window.isDestroyed());
    if (next) next.window.close();
    else app.quit();
  }
  app.on("before-quit", (event) => {
    if (!windows.size) {
      scenarios.stop();
      return;
    }
    event.preventDefault();
    if (quitRequested) return;
    quitRequested = true;
    closeNextProject();
  });
  serveDesktop(assets, join(import.meta.dirname, "renderer.js"));

  function focus({ window }: ProjectWindow) {
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  }

  function stopTerminal(terminal: DesktopTerminal) {
    try {
      terminal.stop();
    } catch (error) {
      console.error(report(error));
    }
  }

  function updateTitle({ controller, window }: ProjectWindow) {
    const location = controller.location;
    const title = location ? `${basename(location.cwd)} · ${BRAND.label}` : BRAND.label;
    if (!window.isDestroyed()) window.setTitle(title);
  }

  function createProjectWindow(location: WorkspaceLocation | null) {
    const controller = new DesktopController(
      new Store(directory),
      createAdapters(),
      location,
      (event) => {
        if (!window.isDestroyed()) window.webContents.send("desktop:run-event", event);
      },
      (id) => {
        for (const other of windows.values()) {
          const deadline = other.controller.approvalDeadline(id);
          if (deadline) return deadline;
        }
      },
    );
    const window = openWindow(assets);
    const windowId = window.id;
    const terminal = new DesktopTerminal((event) => {
      if (!window.isDestroyed()) window.webContents.send("desktop:terminal-event", event);
    });
    const context: ProjectWindow = {
      window,
      controller,
      terminal,
      sources: new LightSources(taskDestination()),
    };
    windows.set(windowId, context);
    updateTitle(context);
    window.on("page-title-updated", (event) => event.preventDefault());
    let discardOnce = false;
    let asking = false;
    window.webContents.on("will-prevent-unload", (event) => {
      // The first unload stays blocked while the user decides. Only an explicit
      // discard permits the retry, including an application-wide Quit on macOS.
      if (discardOnce) {
        discardOnce = false;
        event.preventDefault();
        return;
      }
      if (asking) return;
      asking = true;
      if (quitRequested) focus(context);
      void requestDecision(window, "close").then((accepted) => {
        asking = false;
        if (window.isDestroyed()) return;
        if (!accepted) {
          quitRequested = false;
          return;
        }
        discardOnce = true;
        window.close();
      });
    });
    window.webContents.on("render-process-gone", () => {
      controller.cancelAgentLogin();
      stopTerminal(terminal);
    });
    window.webContents.on("did-start-loading", () => controller.cancelAgentLogin());
    window.on("closed", () => {
      context.preparing?.abort();
      context.sources.clear();
      windows.delete(windowId);
      stopTerminal(terminal);
      const job = controller
        .close()
        .catch((error: unknown) => console.error(report(error)))
        .finally(() => closing.delete(job));
      closing.add(job);
      if (quitRequested) setImmediate(closeNextProject);
    });
    // Closing during initial navigation can reject loadURL before "closed"
    // fires. A modal launch error here would block a normal Quit on macOS.
    let closingWindow = false;
    window.once("close", () => {
      closingWindow = true;
    });
    void window.loadURL(desktopUrl).catch(async (error: unknown) => {
      if (!closingWindow && !window.isDestroyed()) {
        window.hide();
        await showStartupError(t("无法加载项目窗口"), report(error));
        if (!window.isDestroyed()) window.destroy();
      }
    });
    return context;
  }

  const hasGit = () => !!findExecutable("git", app.getPath("home"), true);

  async function openProject(path: string, origin?: ProjectWindow, expectedRoot?: string) {
    if (!hasGit()) throw new Error(t("未找到 Git，请安装后重启 Ekiden。"));
    let location: WorkspaceLocation;
    try {
      location = await workspaceLocation(path, AbortSignal.timeout(15_000));
    } catch (error) {
      throw new Error(welcomeErrorMessage(error, t("无法打开项目")), { cause: error });
    }
    if (!location.root) throw new Error(t("请选择一个 Git 工作区目录。"));
    if (quitting || quitRequested || origin?.window.isDestroyed()) return;
    const key = workspaceKey(location.root);
    if (expectedRoot && key !== expectedRoot)
      throw new Error(t("此项目的 Git 根目录已变化，请重新打开项目。"));
    const existing = [...windows.values()].find(({ controller }) => {
      const root = controller.location?.root;
      return root && workspaceKey(root) === key;
    });
    let target: ProjectWindow;
    if (existing) {
      target = existing;
      focus(existing);
    } else if (origin && !origin.controller.location) {
      origin.controller.attach(location);
      updateTitle(origin);
      target = origin;
    } else target = createProjectWindow(location);
    if (existing) library.rememberProject(key, existing.controller.directory());
    return target;
  }

  const snapshot = (context: ProjectWindow) => context.controller.view();

  function senderProject(event: Pick<Electron.IpcMainEvent, "sender" | "senderFrame">) {
    if (event.senderFrame?.url !== desktopUrl || event.senderFrame.parent) return;
    return [...windows.values()].find(({ window }) => window.webContents === event.sender);
  }

  const handle = (channel: string, action: (context: ProjectWindow, value: unknown) => unknown) => {
    ipcMain.handle("desktop:" + channel, (event, value: unknown) => {
      if (scenarios.has(event)) return scenarios.dispatch(event, channel, value);
      const context = senderProject(event);
      if (!context) throw new Error("Invalid desktop IPC sender");
      return action(context, value);
    });
  };
  const listen = (channel: string, action: (context: ProjectWindow, value: unknown) => void) => {
    ipcMain.on("desktop:" + channel, (event, value: unknown) => {
      const project = senderProject(event);
      if (!project) return;
      try {
        action(project, value);
      } catch (error) {
        console.error(report(error));
      }
    });
  };

  handle("snapshot", snapshot);
  const trackScenario = (job: Promise<void>, automatic = false) => {
    closing.add(job);
    const done = () => {
      closing.delete(job);
      if (!quitting)
        for (const target of windows.values())
          if (!target.window.isDestroyed())
            target.window.webContents.send("desktop:scenarios-changed", automatic);
    };
    void job.then(done, done);
    return job;
  };
  handle("scenarios", () => library.scenarios());
  handle("scenario", (_context, id) => library.scenario(z.uuid().parse(id)));
  handle("change-scenario", (_context, value) => trackScenario(scenarios.change(value)));
  function rejectOutsideScenario() {
    throw new Error("Invalid demo window");
  }
  handle("scenario-session", rejectOutsideScenario);
  handle("scenario-capture", rejectOutsideScenario);
  handle("scenario-done", rejectOutsideScenario);
  function skillsChanged(except?: ProjectWindow) {
    for (const target of windows.values()) {
      if (target !== except && !target.window.isDestroyed())
        target.window.webContents.send("desktop:skills-changed");
    }
  }
  handle("skills", (context, input) =>
    skills.catalog(
      input,
      () => snapshot(context),
      () => skillsChanged(context),
    ),
  );
  handle("skill-summary", (context, input) => skills.summary(input, snapshot(context)));
  handle("preview-skill", (_context, input) => skills.preview(input));
  handle("import-skill", async (context) => {
    const selection = await dialog.showOpenDialog(context.window, {
      title: t("选择技能目录中的 SKILL.md"),
      properties: ["openFile"],
      filters: [{ name: "SKILL.md", extensions: ["md"] }],
    });
    const path = selection.filePaths[0];
    if (selection.canceled || !path) return false;
    try {
      await skills.importFile(path);
      skillsChanged(context);
      return true;
    } catch (error) {
      throw new Error(t("无法导入。请选择有效的 SKILL.md 文件，大小不超过 128 KiB。"), {
        cause: error,
      });
    }
  });
  handle("build-info", () => installedBuild());
  let checking: ReturnType<typeof checkUpdate> | undefined;
  const lifetime = new AbortController();
  app.once("will-quit", () => lifetime.abort());
  handle("check-update", () => {
    checking ??= installedBuild()
      .then((build) =>
        checkUpdate(build, AbortSignal.any([lifetime.signal, AbortSignal.timeout(12_000)])),
      )
      .finally(() => {
        checking = undefined;
      });
    return checking;
  });
  handle("data-overview", () => dataOverview(directory, library.accounts()));
  handle("diagnostics", async ({ controller }) => {
    try {
      const build = await installedBuild();
      const root = controller.location?.root;
      const run = root ? library.recent(workspaceKey(root))[0] : undefined;
      return diagnostics(build, run, run ? library.attempts(run.id) : []);
    } catch {
      // Never send raw database or filesystem errors over this channel.
      throw new Error(t("暂时无法生成摘要，请收起后重试。"));
    }
  });
  handle("open-resource", async (_context, name) => {
    if (name === "storage") return shell.showItemInFolder(join(directory, "runs.sqlite"));
    if (name === "releases") return shell.openExternal(releaseUrl);
    const site = app.isPackaged
      ? join(process.resourcesPath, "guide")
      : join(app.getAppPath(), "build", "site");
    const failure = await shell.openPath(join(site, guideEntry(name, locale)));
    if (failure) throw new Error(t("无法打开本地手册。请检查安装是否完整。"));
  });
  handle("preferences", () => ({ ...library.preferences(), systemLocale: app.getSystemLocale() }));
  handle("update-preferences", (_context, patch) => {
    const next = library.updatePreferences(patch);
    applyPreferences(next);
    for (const { window } of windows.values()) {
      if (!window.isDestroyed()) window.webContents.send("desktop:preferences-changed", next);
    }
    return next;
  });
  handle("change-project", (context, value) => {
    const change = projectChange.parse(value);
    for (const other of windows.values()) {
      const root = other.controller.location?.root;
      if (!root || workspaceKey(root) !== change.root) continue;
      if (other !== context) {
        focus(other);
        throw new Error(t("项目已在另一个窗口打开，请在该窗口管理项目。"));
      }
      if (other.terminal.active) throw new Error(t("请先停止当前项目的终端。"));
    }
    const next = context.controller.changeProject(change);
    updateTitle(context);
    return next;
  });
  handle("workspace", async (context) => {
    const location = context.controller.location;
    const selection = await dialog.showOpenDialog(context.window, {
      title: t("打开 Git 工作区"),
      properties: ["openDirectory"],
      ...(location && { defaultPath: location.cwd }),
    });
    const path = selection.canceled ? undefined : selection.filePaths[0];
    if (path) {
      try {
        await openProject(path, context);
      } catch (error) {
        throw new Error(welcomeErrorMessage(error, t("无法打开项目")), { cause: error });
      }
    }
    return snapshot(context);
  });
  handle("create-project", async (context, value) => {
    try {
      if (!hasGit()) throw new Error(t("未找到 Git，请安装后重启 Ekiden。"));
      const parsed = projectName.safeParse(value);
      if (!parsed.success) {
        const custom = parsed.error.issues.find((issue) => /[\u3400-\u9fff]/.test(issue.message));
        throw new Error(custom?.message ?? t("请输入有效的项目文件夹名称。"));
      }
      const name = parsed.data;
      const selection = await dialog.showOpenDialog(context.window, {
        title: t("选择新项目的上级目录"),
        properties: ["openDirectory"],
      });
      const parent = selection.filePaths[0];
      if (!selection.canceled && parent) {
        const path = await createGitProject(parent, name, AbortSignal.timeout(15_000));
        await openProject(path, context);
      }
    } catch (error) {
      throw new Error(welcomeErrorMessage(error, t("无法创建项目")), { cause: error });
    }
    return snapshot(context);
  });
  const navigate = (
    target: ProjectWindow,
    chat: string | null,
    wasWelcome: boolean,
    task = false,
  ) => {
    const contents = target.window.webContents;
    const select = () => {
      if (!contents.isDestroyed()) contents.send("desktop:navigate", { chat, wasWelcome, task });
    };
    if (contents.isLoadingMainFrame()) contents.once("did-finish-load", select);
    else select();
  };
  handle("light-setup", ({ sources, controller }, refresh) => {
    if (refresh === true) controller.discoverLocalAgents(createAdapters);
    return {
      agents: controller.lightAgents(),
      destination: sources.destination,
      git: hasGit(),
    };
  });
  handle("pick-light-files", async ({ window, sources }) => {
    const chosen = await dialog.showOpenDialog(window, {
      properties: ["openFile", "multiSelections"],
      title: t("选择资料"),
    });
    return chosen.canceled ? sources.list() : sources.add(chosen.filePaths);
  });
  handle("drop-light-files", ({ sources }, paths) => sources.add(paths));
  handle("remove-light-file", ({ sources }, id) => sources.remove(id));
  handle("clear-light-files", ({ sources }) => sources.clear());
  handle("choose-light-destination", async ({ window, sources }) => {
    const chosen = await dialog.showOpenDialog(window, {
      properties: ["openDirectory", "createDirectory"],
      title: t("选择工作副本的保存位置"),
    });
    if (!chosen.canceled && chosen.filePaths[0]) sources.destination = chosen.filePaths[0];
    return sources.destination;
  });
  handle("start-light", async (context, value) => {
    if (context.preparing) throw new Error(t("正在准备工作副本…"));
    const request = lightRequest.parse(value);
    context.controller.checkLight(request.primary, request.team);
    context.controller.checkToolFiles(request, context.sources.list());
    const wasWelcome = !context.controller.location;
    const abort = (context.preparing = new AbortController());
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(120000)]);
    try {
      const path = await context.sources.create(request.files, request.kind, signal);
      const target = await openProject(path, context);
      signal.throwIfAborted();
      if (!target || target.window.isDestroyed()) throw new Error(t("当前工作区已切换。"));
      const id = await target.controller.startLight(request);
      context.sources.clear();
      navigate(target, id, wasWelcome);
    } finally {
      delete context.preparing;
    }
  });
  handle("approve-trial", ({ controller }, id) => controller.approveTrial(id));
  handle("navigate", async (context, value) => {
    const input = z
      .strictObject({ root: z.string(), chat: z.uuid().optional(), task: z.boolean().optional() })
      .parse(value);
    const wasWelcome = !context.controller.location;
    const project = snapshot(context).projects.find((entry) => entry.root === input.root);
    if (
      !project ||
      (input.chat && !project.runs.some((run) => run.conversationId === input.chat))
    ) {
      throw new Error(t("未找到该项目或会话，请刷新后再试。"));
    }
    const target = await openProject(project.cwd, context, project.root);
    if (!target || target.window.isDestroyed()) return;
    navigate(target, input.chat ?? null, wasWelcome, input.task);
  });
  handle("quotas", ({ controller }, input) =>
    controller.withAccountScope(input, () => controller.quotas()),
  );
  handle("change-account", ({ controller, window }, input) =>
    controller.withAccountScope(input, (action) =>
      controller.changeAccount(action, loginCodeSender(window)),
    ),
  );
  handle("login-agent", ({ controller, window }, input) =>
    controller.withAccountScope(input, (agent) =>
      controller.loginAgent(agent, loginCodeSender(window)),
    ),
  );
  handle("cancel-agent-login", ({ controller }, agent) =>
    controller.cancelAgentLogin(agentId.parse(agent)),
  );
  handle("delivery-window", ({ controller }, input) => controller.deliveryWindow(input));
  handle("export-delivery", async ({ controller, window }, input) => {
    const picked = await dialog.showOpenDialog(window, {
      properties: ["openDirectory", "createDirectory"],
      title: t("选择保存位置，将新建独立文件夹"),
    });
    if (picked.canceled || !picked.filePaths[0]) return;
    const folder = await controller.exportDelivery(input, picked.filePaths[0]);
    shell.showItemInFolder(folder);
    return folder;
  });
  handle("protection-settings", ({ controller }, input) => controller.protectionSettings(input));
  handle("update-protection", ({ controller }, input) => controller.updateProtection(input));
  handle("agent-profiles", ({ controller }, input) => controller.agentProfiles(input));
  handle("result-feedback", ({ controller }, input) => controller.resultFeedback(input));
  handle("tool-suggestion", ({ controller }, input) => controller.toolSuggestion(input));
  handle("edit-personal-tool", ({ controller }, input) => controller.editPersonalTool(input));
  handle("personal-tools", ({ controller }, input) => controller.personalTools(input));
  handle("tool-location", ({ controller }, input) => controller.toolLocation(input));
  handle("undo-choices", ({ controller }, input) => controller.undoChoices(input));
  handle("preview-undo", ({ controller }, input) => controller.previewUndo(input));
  handle("accept-undo", ({ controller }, input) => controller.acceptUndo(input));
  handle("data-stamp", ({ controller }, input) => controller.dataStamp(input));
  handle("linked-data", ({ controller }, input) => controller.linkedData(input));
  handle("result-files", ({ controller }, input) => controller.resultFiles(input));
  handle("cruise-brief", ({ controller }, input) => controller.cruiseBrief(input));
  handle("cruise-artifact", ({ controller }, input) => controller.cruiseArtifact(input));
  handle("cruise-evidence", ({ controller }, input) => controller.cruiseEvidence(input));
  handle("relay-preview", ({ controller }, input) => controller.relayPreview(input));
  handle("steer-task", ({ controller }, input) => controller.steerTask(input));
  handle("intervene-cruise", ({ controller }, input) => controller.interveneCruise(input));
  handle("change-cruise-note", ({ controller }, input) => controller.changeCruiseNote(input));
  handle("team-catalog", ({ controller }, input) => controller.teamCatalog(input));
  handle("edit-team", ({ controller }, input) => controller.editTeam(input));
  handle("prepare-team", ({ controller }) => controller.prepareTeam());
  handle("list-teams", ({ controller }) => controller.listTeams());
  handle("prepare-cruise", ({ controller }, selection) => controller.prepareCruise(selection));
  handle("cruise-catalog", ({ controller }, input) => controller.cruiseCatalog(input));
  handle("start-cruise", ({ controller }, input) => controller.startCruise(input));
  handle("resume-cruise", ({ controller }, input) => controller.resumeCruise(input));
  handle("cruises", ({ controller }, input) => controller.cruises(input));
  handle("cruise-history", ({ controller }, input) => controller.cruiseHistory(input));
  handle("model-defaults", ({ controller }, input) => controller.saveModelDefaults(input));
  handle("find-messages", ({ controller }, input) => controller.findMessages(input));
  handle("earlier-turns", ({ controller }, input) => controller.earlierTurns(input));
  handle("fork-chat", ({ controller }, input) => controller.forkChat(input));
  handle("change-chat", ({ controller }, input) => controller.changeChat(input));
  handle("review-changes", ({ controller }, id) => controller.reviewChanges(id));
  handle("session-patch", ({ controller }, input) => controller.sessionPatch(input));
  handle("integrate", ({ controller }, input) =>
    controller.integrate(input, (root) =>
      [...windows.values()].some(
        (other) =>
          other.terminal.uses(root) ||
          (other.controller.location?.root &&
            workspaceKey(other.controller.location.root) === workspaceKey(root)),
      ),
    ),
  );
  handle("task", ({ controller }, id) => controller.detail(id));
  handle("start", ({ controller }, input) => controller.start(input));
  handle("cancel", ({ controller }, id) => controller.cancel(id));
  handle("decide-command", ({ controller }, input) => controller.decideCommand(input));
  handle("resume", ({ controller }, id) => controller.resume(id));
  handle("acknowledge", ({ controller }, id) => controller.acknowledge(id));
  const targetRoot = z.string().max(4096).optional();
  const fileTarget = z.strictObject({ path: z.string(), root: targetRoot });
  const previewTarget = z.strictObject({
    path: z.string(),
    root: targetRoot,
    maxBytes: z.number().int().min(0).max(imagePreviewLimit).optional(),
  });
  handle("files", ({ controller }, value) => {
    const { path, root } = fileTarget.parse(value);
    return controller.files(path, root);
  });
  handle("file-index", ({ controller }, root) => controller.fileIndex(root));
  handle("preview", ({ controller }, value) => {
    const { path, root, maxBytes } = previewTarget.parse(value);
    return controller.preview(path, root, maxBytes);
  });
  handle("capture-clip", ({ controller, window }, input) =>
    controller.captureClip(input, async (bounds) => {
      const page = window.webContents;
      const rect = captureBounds(bounds, page.getZoomFactor(), window.getContentBounds());
      let crop = await page.capturePage(rect, { stayHidden: true });
      const size = crop.getSize();
      const scale = Math.min(1, 1440 / Math.max(size.width, size.height));
      if (scale < 1) crop = crop.resize({ width: Math.max(1, Math.round(size.width * scale)) });
      return crop.toPNG();
    }),
  );
  handle("save-file", ({ controller }, input) => controller.saveFile(input));
  handle("explorer-menu", ({ window }, input) => showExplorerMenu(window, input));
  handle("explorer-compare", ({ controller }, input) => controller.compareExplorer(input));
  handle("explorer-path", ({ controller }, input) => controller.explorerLocation(input));
  handle("explorer-reveal", async ({ controller }, input) => {
    shell.showItemInFolder(await controller.explorerLocation(input));
  });
  handle("explorer-edit", ({ controller, window }, input) =>
    controller.editExplorer(input, {
      confirm(path, directory, signal) {
        const destination = mac ? t("废纸篓") : t("回收站");
        return requestDecision(
          window,
          {
            title: directory
              ? t("将文件夹移到{0}？", destination)
              : t("将文件移到{0}？", destination),
            description: directory
              ? t("包括这个文件夹里的所有文件和子文件夹。")
              : t("可以从系统{0}恢复。", destination),
            path,
            directory,
            close: t("关闭"),
            cancel: t("取消"),
            action: t("移到{0}", destination),
            danger: true,
          },
          signal,
        );
      },
      trash: (path) => shell.trashItem(path),
    }),
  );
  handle("git", ({ controller }, input) => {
    const { root, options } = z
      .strictObject({ root: targetRoot, options: z.unknown().optional() })
      .parse(input);
    return controller.git(root, options);
  });
  handle("git-files", ({ controller }, input) => {
    const { root, range } = z.strictObject({ root: z.string(), range: z.unknown() }).parse(input);
    return controller.gitFiles(root, range);
  });
  handle("git-patch", ({ controller }, input) => {
    const { root, query } = z.strictObject({ root: z.string(), query: z.unknown() }).parse(input);
    return controller.gitPatch(root, query);
  });
  handle("switch-branch", ({ controller }, input) => controller.switchBranch(input));
  handle("commit", ({ controller }, value) => {
    const { id, root } = z.strictObject({ id: z.string(), root: targetRoot }).parse(value);
    return controller.commit(id, root);
  });
  handle("diff", ({ controller }, value) => {
    const { path, root } = fileTarget.parse(value);
    return controller.diff(path, root);
  });
  handle("stage", ({ controller }, input) => controller.setStaged(input));
  handle("create-commit", ({ controller }, input) => controller.createCommit(input));
  handle("terminal-start", async ({ controller, terminal }, value) => {
    const { size, root, directory } = z
      .strictObject({ size: z.unknown(), root: targetRoot, directory: z.string().optional() })
      .parse(value);
    const cwd =
      directory === undefined
        ? controller.terminalDirectory(root)
        : await controller.explorerLocation({ root, path: directory }, true);
    return terminal.start(cwd, size);
  });
  handle("terminal-stop", ({ terminal }, id) => terminal.stop(z.uuid().parse(id)));
  listen("terminal-input", ({ terminal }, input) => terminal.write(input));
  listen("terminal-resize", ({ terminal }, input) => terminal.resize(input));
  listen("terminal-ack", ({ terminal }, input) => terminal.acknowledge(input));
  handle("copy", (_context, text) =>
    clipboard.writeText(z.string().max(clipboardLimit).parse(text)),
  );

  if (mac) {
    Menu.setApplicationMenu(
      Menu.buildFromTemplate([
        { role: "appMenu" },
        {
          label: t("文件"),
          submenu: [
            {
              label: t("新建窗口"),
              accelerator: "Command+Shift+N",
              click: () => createProjectWindow(null),
            },
            { role: "close" },
          ],
        },
        { role: "editMenu" },
        { role: "windowMenu" },
      ]),
    );
  } else Menu.setApplicationMenu(null);
  app.on("window-all-closed", () => {
    if (!mac && !quitRequested) app.quit();
  });
  app.on("will-quit", (event) => {
    if (!closing.size) return;
    event.preventDefault();
    if (quitting) return;
    quitting = true;
    void Promise.allSettled(closing).then(() => app.quit());
  });
  app.on("second-instance", (_event, _command, _cwd, data: unknown) => {
    if (quitting) return;
    const input = z.object({ workspace: z.string().optional() }).safeParse(data);
    const workspace = input.success ? input.data.workspace : undefined;
    if (workspace) {
      void openProject(workspace).catch(async (error: unknown) => {
        if (quitting || quitRequested) return;
        const title = t("无法打开项目");
        const description = report(error);
        const project = [...windows.values()].at(-1);
        if (!project || project.window.isDestroyed()) return showStartupError(title, description);
        focus(project);
        await requestDecision(project.window, { title, description, close: t("关闭") });
      });
    } else {
      const project = [...windows.values()].at(-1);
      if (project) focus(project);
    }
  });

  // Only reopen visible projects. A stale path from an older installation
  // must never bring back an archived or removed project.
  const recent = initial.reopen && !requestedWorkspace ? library.savedProjects()[0] : undefined;
  const workspace = requestedWorkspace ?? recent?.cwd;
  if (workspace) {
    await openProject(workspace, undefined, recent?.root).catch(() => {});
  }
  if (!windows.size) createProjectWindow(null);
  void trackScenario(scenarios.auto(), true).catch((error) => console.error(report(error)));
  if (mac)
    app.on("activate", () => {
      if (!quitting && !quitRequested && !windows.size) createProjectWindow(null);
    });
}
