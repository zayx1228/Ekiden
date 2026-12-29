/// <reference lib="dom" />
import { locale, t } from "../i18n.js";
import type { MessageMatch } from "../message-search.js";
import { messageWindow, matchLimit } from "../text-limits.js";
import type { DesktopApi, DesktopSnapshot, ProjectChats } from "./contracts.js";
import { element, icon, node } from "./elements.js";
import { mountSearch } from "./search.js";
import { taskReminder } from "./task-actions.js";
import { chatTitle, folderName, errorMessage } from "./ui-text.js";

type Mark = Parameters<typeof icon>[0];
interface SearchAction {
  label: string;
  mark: Mark;
  aliases: string;
  run(): void;
  project?: boolean;
}
interface Host {
  snapshot(): DesktopSnapshot;
  selected(): string;
  find: DesktopApi["findMessages"];
  openTask(project: ProjectChats, run: ProjectChats["runs"][number]): void;
  openMessage(match: MessageMatch): void;
  settings(section?: string): void;
  capture(): () => void;
  history(): void;
  renderSidebar(): void;
  composer: HTMLElement;
}

/** An old failure is history. Only live work and decisions still requiring a
 * person belong in the switcher. Never duplicate a fork's inherited status. */
export function currentTasks(projects: ProjectChats[]) {
  return projects
    .flatMap((project) =>
      project.runs
        .filter(
          (run) =>
            !run.archived &&
            !run.removed &&
            !run.pendingFork &&
            (run.awaitingApproval ||
              run.locked ||
              run.awaitingAcceptance ||
              run.status === "running"),
        )
        .map((run) => {
          const [priority, label] = taskReminder(run);
          return { project, run, priority, label, attention: priority < 3 };
        }),
    )
    .sort(
      (a, b) =>
        a.priority - b.priority ||
        (a.run.approvalExpiresAt ?? Number.MAX_SAFE_INTEGER) -
          (b.run.approvalExpiresAt ?? Number.MAX_SAFE_INTEGER) ||
        b.run.order - a.run.order,
    );
}

export function approvalTime(expiresAt?: number, now = Date.now()) {
  if (!expiresAt || expiresAt <= now) return "";
  const seconds = Math.ceil((expiresAt - now) / 1000);
  return " " + Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
}

/** Route through the same controls, so disabled actions and their safeguards
 * stay authoritative. Never turn an already-open panel off. */
function commands(host: Host) {
  const actions: SearchAction[] = [];
  function control(id: string, label: string, mark: Mark, aliases: string, project = false) {
    const button = element<HTMLButtonElement>(id);
    if (button.disabled || button.hidden) return;
    actions.push({
      label,
      mark,
      aliases,
      project,
      run() {
        if (
          button.getAttribute("aria-pressed") === "true" ||
          button.getAttribute("aria-expanded") === "true"
        )
          button.focus();
        else button.click();
      },
    });
  }
  control("new-task", t("新建会话"), "SquarePen", "new chat 新建");
  const projectOpen = !!host.snapshot().workspace;
  control(
    projectOpen ? "workspace" : "pick-workspace",
    t("打开项目"),
    "FolderOpen",
    "open project 打开文件夹",
  );
  control(
    projectOpen ? "new-project" : "new-project-welcome",
    t("新建项目"),
    "FolderPlus",
    "new project 创建项目",
  );
  control(
    projectOpen ? "light-project" : "light-welcome",
    t("轻任务"),
    "FilePlus2",
    "quick task 轻任务",
  );
  control("view-cruises", t("自主巡航"), "Flag", "cruise autopilot 巡航");
  control("nav-files", t("项目文件"), "Files", "files explorer 文件", true);
  control("view-git", t("源代码管理"), "GitBranch", "git diff branch 提交 分支", true);
  control("toggle-terminal", t("终端"), "SquareTerminal", "terminal 终端", true);
  control("routing-models", t("模型设置"), "SlidersHorizontal", "models 模型", true);
  control("toggle-quota", t("账号与订阅额度"), "Gauge", "account login quota 账号 额度 登录");
  function settings(section: string, label: string, mark: Mark, aliases: string) {
    actions.push({ label, mark, aliases, run: () => host.settings(section) });
  }
  settings("general", t("设置"), "Settings", "settings language 语言 设置");
  settings("teams", t("团队"), "Workflow", "teams 团队");
  settings("skills", t("技能"), "BookOpen", "Ekiden Skills 技能");
  settings("mcp", "MCP", "Cable", "mcp 服务");
  settings("acceptance", t("验收"), "ShieldCheck", "acceptance protections 规则");
  settings("projects", t("项目"), "FolderClosed", "projects archives 归档项目");
  settings("privacy", t("隐私与安全"), "LockKeyhole", "privacy security diagnostics 隐私 诊断");
  settings("about", t("关于 Ekiden"), "Info", "about updates 更新");
  return actions;
}

type Scope = "chats" | "messages" | "tasks" | "actions";
function messageTitles(project: ProjectChats) {
  return new Map(
    project.runs
      .filter((run) => !run.archived && !run.removed && !run.pendingFork)
      .map((run) => [run.conversationId, chatTitle(run.conversationTitle)]),
  );
}

export function mountSearchHub(host: Host) {
  const filter = element<HTMLInputElement>("chat-filter");
  const toggle = element<HTMLButtonElement>("search-toggle");
  const badge = element("search-attention");
  const activity = element<HTMLButtonElement>("workspace-activity");
  const tabs = element("search-scopes");
  const history = element("history-panel").querySelector<HTMLElement>(".history-scroll")!;
  const results = element("search-results");
  const modes: Scope[] = ["chats", "messages", "tasks", "actions"];
  const buttons = Array.from(tabs.querySelectorAll("button"));
  let mode: Scope = "chats";
  let rendered = "";
  let displayed:
    { root: string; query: string; language: typeof locale; chats: Set<string> } | undefined;
  let revision = 0;
  let timer: number | undefined;
  let composing = false;

  function row(id: string, mark: Mark, title: string, run: () => void, sub?: string) {
    const item = node("button");
    item.type = "button";
    item.dataset.result = id;
    const label = node("span");
    label.append(node("span", title));
    if (sub) {
      const note = node("small");
      const query = filter.value.trim();
      const at = query ? sub.toLowerCase().indexOf(query.toLowerCase()) : -1;
      if (at < 0) note.textContent = sub;
      else
        note.append(
          sub.slice(0, at),
          node("mark", sub.slice(at, at + query.length)),
          sub.slice(at + query.length),
        );
      label.append(note);
    }
    item.append(icon(mark), label);
    item.title = sub ? title + "\n" + sub : title;
    item.onclick = () => {
      search.close(false);
      run();
    };
    results.append(item);
    return item;
  }
  function hint(text: string) {
    const status = node("p", text);
    status.setAttribute("role", "status");
    results.append(status);
  }
  function messages(project: ProjectChats | undefined, query: string, ticket: number) {
    if (!project) return hint(t("先打开项目，再搜索消息"));
    const summary = t(
      "搜索当前项目最近 {0} 轮的提问和回复，最多显示 {1} 条结果。",
      messageWindow,
      matchLimit,
    );
    if (!query || composing) return hint(summary);
    if (query.length > 128) return hint(t("消息关键词最多 128 个字符。"));
    if (!displayed) hint(t("正在查找消息…"));
    timer = window.setTimeout(async () => {
      try {
        const hits = await host.find({ root: project.root, query });
        const current = host.snapshot().projects.find((item) => item.current);
        if (ticket !== revision || current?.root !== project.root) return;
        results.replaceChildren();
        const titles = messageTitles(current);
        const chats = new Set<string>();
        for (const hit of hits) {
          const title = titles.get(hit.chat);
          if (!title) continue;
          chats.add(hit.chat);
          const item = row(
            "turn:" + hit.turn,
            hit.field !== "question" ? "MessagesSquare" : "SquarePen",
            title,
            () => {
              if (host.snapshot().projects.some((p) => p.current && p.root === project.root))
                host.openMessage(hit);
            },
            hit.excerpt,
          );
          item.title =
            (hit.field !== "question" ? t("本轮回复") : t("本轮提问")) + " · " + item.title;
        }
        displayed = chats.size ? { root: project.root, query, language: locale, chats } : undefined;
        if (!results.childElementCount) hint(t("未找到匹配的消息"));
        hint(summary);
        search.sync();
      } catch (reason) {
        if (ticket !== revision) return;
        displayed = undefined;
        results.replaceChildren();
        hint(errorMessage(reason));
        search.sync();
      }
    }, 180);
  }
  function render() {
    const snapshot = host.snapshot();
    const active = snapshot.projects.find((p) => p.current);
    const tasks = currentTasks(snapshot.projects);
    const count = tasks.filter((item) => item.attention).length;
    const first = tasks[0];
    activity.hidden =
      !first ||
      (count === 1 &&
        !!first.run.awaitingAcceptance &&
        first.project.current &&
        host.selected() === first.run.conversationId);
    if (first && !activity.hidden) {
      const urgent = first.run.awaitingApproval;
      const direct = count === 1 || (urgent && !tasks[1]?.run.awaitingApproval);
      const label = urgent
        ? t("待授权") + approvalTime(first.run.approvalExpiresAt)
        : count
          ? count === 1
            ? first.label
            : t("待处理") + " · " + count
          : t("进行中") + " · " + tasks.length;
      if (activity.textContent !== label) activity.textContent = label;
      activity.dataset.state = urgent ? "approval" : count ? "pending" : "active";
      activity.title = direct
        ? [first.label, folderName(first.project.cwd), chatTitle(first.run.conversationTitle)].join(
            " · ",
          )
        : t("查看所有项目的任务");
      activity.onclick = () => {
        if (direct) {
          search.close(false);
          host.openTask(first.project, first.run);
        } else {
          search.open(activity);
          filter.value = "";
          choose("tasks");
        }
      };
    }
    const pending = count ? t("搜索，{0} 项待确认", count) : t("搜索");
    toggle.setAttribute("aria-label", pending);
    badge.hidden = !count;
    badge.title = pending;
    badge.textContent = count ? String(count) : "";
    const open = search.isOpen();
    if (!open && tabs.hidden && results.hidden) return;
    if (!open) {
      mode = "chats";
      composing = false;
    }
    tabs.hidden = !open;
    history.hidden = mode !== "chats";
    results.hidden = !history.hidden;
    buttons.forEach((button, i) => {
      button.setAttribute("aria-pressed", String(modes[i] === mode));
      if (modes[i] === "tasks") {
        const label = t("任务") + (count ? " · " + count : "");
        if (button.textContent !== label) button.textContent = label;
      }
    });
    filter.placeholder = {
      chats: t("搜索项目和会话"),
      messages: t("搜索当前项目的消息"),
      tasks: t("按项目或会话筛选"),
      actions: t("搜索操作"),
    }[mode];
    filter.setAttribute("aria-label", filter.placeholder);
    const query = filter.value.trim();
    // A polling refresh must not move the selection or start a fresh search.
    const actions = mode === "actions" ? commands(host) : [];
    const key = JSON.stringify([
      actions.map((item) => item.aliases),
      mode,
      query,
      locale,
      active?.root,
      composing,
      mode === "tasks"
        ? tasks.map(({ project, run, label }) => [
            project.root,
            run.id,
            run.conversationTitle,
            label,
          ])
        : mode === "messages"
          ? active?.runs.map((run) => [
              run.id,
              run.conversationId,
              run.status,
              run.conversationTitle,
              run.archived,
              run.removed,
              run.pendingFork,
            ])
          : null,
    ]);
    if (rendered === key) return;
    rendered = key;
    revision++;
    window.clearTimeout(timer);
    // A poll may change a run while someone is navigating the current hits.
    // Keep those buttons until the replacement is ready so sync() can match
    // the selected turn by ID. Never retain a different or now-hidden chat.
    if (
      displayed &&
      mode === "messages" &&
      !composing &&
      active?.root === displayed.root &&
      displayed.query === query &&
      displayed.language === locale
    ) {
      const visible = messageTitles(active);
      if ([...displayed.chats].every((chat) => visible.has(chat))) {
        return messages(active, query, revision);
      }
    }
    displayed = undefined;
    results.replaceChildren();
    if (mode === "chats") return;
    if (mode === "messages") return messages(active, query, revision);
    const matches = (text: string) => text.toLowerCase().includes(query.toLowerCase());
    if (mode === "tasks") {
      for (const { project, run, attention, label: state } of tasks) {
        const title = chatTitle(run.conversationTitle);
        if (!matches([title, project.cwd, state].join(" "))) continue;
        const item = row(
          "task:" + run.id,
          attention ? "ShieldCheck" : run.cruising ? "Flag" : "Activity",
          title,
          () => host.openTask(project, run),
          state + " · " + folderName(project.cwd),
        );
        item.title += "\n" + project.cwd;
        if (attention) item.dataset.attention = "";
      }
      if (!results.childElementCount)
        hint(query ? t("没有匹配的任务") : t("暂无待确认或运行中的任务"));
      return;
    }
    for (const action of actions) {
      if (action.project && !active) continue;
      if (matches(action.label + " " + action.aliases))
        row("action:" + action.aliases, action.mark, action.label, action.run);
    }
    if (!results.childElementCount) hint(t("没有匹配的操作"));
  }

  const search = mountSearch({
    filter,
    toggle,
    projects: element("projects"),
    archives: element("archives"),
    scoped: results,
    announce: element("search-announcement"),
    beforeOpen: host.capture,
    onOpen() {
      host.history();
      render();
    },
    onQueryChange() {
      render();
      if (mode === "chats") host.renderSidebar();
    },
    fallbackFocus: () => host.composer,
  });
  function choose(scope: Scope) {
    mode = scope;
    if (mode === "chats") host.renderSidebar();
    render();
    search.sync();
    filter.focus();
    filter.select();
  }
  buttons.forEach((button, index) => {
    button.onclick = () => choose(modes[index]!);
  });
  filter.addEventListener("compositionstart", () => {
    composing = true;
  });
  filter.addEventListener("compositionend", () => {
    composing = false;
    render();
    search.sync();
  });
  return {
    ...search,
    sync() {
      render();
      search.sync();
    },
    actions() {
      search.open();
      filter.value = "";
      choose("actions");
    },
  };
}
