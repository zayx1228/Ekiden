import { t } from "../i18n.js";
import type { DesktopApi, DesktopSnapshot } from "./contracts.js";
import type { LightSetup } from "../light-task.js";
import { errorMessage, folderName } from "./ui-text.js";

export interface WelcomeProjectRecord {
  root: string;
  cwd: string;
}

/** Discovery is local. Never present an installed executable as signed in. */
export function setupSummary({ git, agents }: Pick<LightSetup, "agents" | "git">) {
  if (!git || !agents.length)
    return {
      missing: true,
      title: !git
        ? agents.length
          ? t("未找到 Git")
          : t("请先安装 Git 和一个 Agent")
        : t("请先连接一个 Agent"),
      detail: !git
        ? t("Git 用于保存项目历史和轻任务副本。安装后请重新检测。")
        : t("安装并登录一个本地 Agent，或打开已配置 Agent 的项目。"),
    };
  const names = agents.map(({ label }) => label);
  return {
    missing: false,
    title:
      names.length === 1
        ? t("已检测到 Git 和 {0}", names[0])
        : t("已检测到 Git 和 {0} 个 Agent", names.length),
    detail: t("检查登录和额度时会连接 Agent 服务。"),
  };
}

export interface RecentProject {
  root: string;
  cwd: string;
  name: string;
  path: string;
}

/** Real local project records from the snapshot, newest first, without
 * inventing entries for invalid or duplicate roots. */
export function recentProjects(projects: readonly WelcomeProjectRecord[]): RecentProject[] {
  const seen = new Set<string>();
  const result: RecentProject[] = [];
  for (const project of projects) {
    if (
      !project ||
      typeof project.root !== "string" ||
      !project.root ||
      typeof project.cwd !== "string" ||
      !project.cwd ||
      seen.has(project.root)
    )
      continue;
    seen.add(project.root);
    result.push({
      root: project.root,
      cwd: project.cwd,
      name: folderName(project.cwd),
      path: project.cwd,
    });
  }
  return result;
}

/** Turn filesystem, Git and IPC failures into a clear Chinese reason. */
export function welcomeErrorMessage(error: unknown, fallback: string) {
  const text = errorMessage(error).trim();
  const code =
    error && typeof error === "object" && "code" in error
      ? String((error as { code?: unknown }).code ?? "")
      : "";
  const name = error instanceof Error ? error.name : "";
  if (/Executable not found: git\b|spawn git ENOENT/i.test(text))
    return t("未找到 Git，请安装后重启 Ekiden。");
  if (code === "ENOENT" || /ENOENT|no such file or directory/i.test(text))
    return t("项目路径不存在或无法访问。");
  if (code === "EACCES" || code === "EPERM" || /EACCES|EPERM|permission denied/i.test(text))
    return t("没有权限访问该项目目录。");
  if (code === "ENOTDIR" || /ENOTDIR|not a directory/i.test(text)) return t("所选路径不是文件夹。");
  if (name === "AbortError" || name === "TimeoutError" || /aborted|timed out|timeout/i.test(text))
    return t("操作超时，请稍后再试。");
  if (/not a git repository/i.test(text)) return t("所选目录不是 Git 项目。");
  if (text && /[\u3400-\u9fff]/.test(text)) return text;
  return text ? `${fallback}：${text}` : fallback;
}

export interface NavigationIntent {
  chat: string | null;
  newChat: boolean;
}

/** A project navigation received while the window is still on the welcome
 * screen lands on the snapshot's restored draft or new chat; an already open
 * project window keeps its existing "start a new chat" navigation behavior. */
export function navigationIntent(chat: string | null, wasWelcome: boolean): NavigationIntent {
  if (chat) return { chat, newChat: false };
  return { chat: null, newChat: !wasWelcome };
}

export interface WelcomeFailure {
  kind: "choose" | "recent";
  root?: string;
  cwd?: string;
}

export interface WelcomeViewState {
  busy: boolean;
  error: string | undefined;
  failed: WelcomeFailure | undefined;
}

export type WelcomeResult =
  | { status: "success"; snapshot: DesktopSnapshot }
  | { status: "opened" }
  | { status: "cancelled" }
  | { status: "failed"; message: string }
  | { status: "busy" }
  | { status: "idle" };

export type WelcomeApi = Pick<DesktopApi, "chooseWorkspace" | "createProject" | "navigate">;

export interface WelcomeControllerOptions {
  current(): DesktopSnapshot | undefined;
  apply(snapshot: DesktopSnapshot): void;
  onChange?(): void;
}

/** Headless controller for the no-project welcome actions. It reuses the
 * existing desktop IPC flows, treats an unchanged snapshot as cancellation,
 * blocks overlapping triggers, and remembers the last failure for retry. */
export class WelcomeController {
  private busyState = false;
  private errorState: string | undefined;
  private failedState: WelcomeFailure | undefined;

  constructor(
    private readonly api: WelcomeApi,
    private readonly options: WelcomeControllerOptions,
  ) {}

  view(): WelcomeViewState {
    return { busy: this.busyState, error: this.errorState, failed: this.failedState };
  }

  clearError() {
    if (this.errorState === undefined && this.failedState === undefined) return;
    this.errorState = undefined;
    this.failedState = undefined;
    this.notify();
  }

  chooseWorkspace(): Promise<WelcomeResult> {
    return this.openWorkspace(() => this.api.chooseWorkspace(), t("无法打开项目"), {
      kind: "choose",
    });
  }

  async createProject(name: string): Promise<WelcomeResult> {
    if (this.busyState) return { status: "busy" };
    if (!name.trim()) {
      const message = t("请输入项目名称。");
      this.errorState = message;
      this.failedState = undefined;
      this.notify();
      return { status: "failed", message };
    }
    return this.openWorkspace(() => this.api.createProject(name), t("无法创建项目"));
  }

  private async openWorkspace(
    request: () => Promise<DesktopSnapshot>,
    fallback: string,
    failure?: WelcomeFailure,
  ): Promise<WelcomeResult> {
    if (this.busyState) return { status: "busy" };
    const before = this.workspaceKey(this.options.current());
    this.begin();
    try {
      const next = await request();
      if (this.workspaceKey(next) === before) return { status: "cancelled" };
      this.options.apply(next);
      return { status: "success", snapshot: next };
    } catch (error) {
      const message = welcomeErrorMessage(error, fallback);
      this.errorState = message;
      this.failedState = failure;
      return { status: "failed", message };
    } finally {
      this.busyState = false;
      this.notify();
    }
  }

  async openRecent(root: string): Promise<WelcomeResult> {
    if (this.busyState) return { status: "busy" };
    const project = this.options.current()?.projects.find((item) => item.root === root);
    if (!project) {
      const message = t("未找到该项目记录，请刷新后重试。");
      this.errorState = message;
      this.failedState = { kind: "recent", root, cwd: root };
      this.notify();
      return { status: "failed", message };
    }
    this.begin();
    try {
      await this.api.navigate({ root: project.root });
      return { status: "opened" };
    } catch (error) {
      const message = welcomeErrorMessage(error, t("无法打开该项目"));
      this.errorState = message;
      this.failedState = { kind: "recent", root: project.root, cwd: project.cwd };
      return { status: "failed", message };
    } finally {
      this.busyState = false;
      this.notify();
    }
  }

  async retry(): Promise<WelcomeResult> {
    if (this.busyState) return { status: "busy" };
    const failed = this.failedState;
    if (!failed) return { status: "idle" };
    if (failed.kind === "choose") return this.chooseWorkspace();
    return this.openRecent(failed.root ?? "");
  }

  private begin() {
    this.busyState = true;
    this.errorState = undefined;
    this.failedState = undefined;
    this.notify();
  }

  private notify() {
    this.options.onChange?.();
  }

  private workspaceKey(snapshot: DesktopSnapshot | undefined) {
    const workspace = snapshot?.workspace;
    return workspace ? (workspace.root ?? workspace.cwd) : undefined;
  }
}
