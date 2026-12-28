/// <reference lib="dom" />
import { locale, t } from "../i18n.js";
import type { ChatChange, ChatHead } from "../store.js";
import type { DesktopSnapshot, ProjectChats } from "./contracts.js";
import { element, icon, node } from "./elements.js";
import { buildSidebarView, type SidebarChatRow } from "./navigation-model.js";
import { chatTitle, errorMessage } from "./ui-text.js";

/** Use a single top-layer hint so the workbench can't clip it. */
export function mountRailTooltips() {
  const tip = element("rail-tooltip");
  let active: HTMLButtonElement | undefined;
  let timer: number | undefined;

  function dismiss() {
    window.clearTimeout(timer);
    active?.removeAttribute("aria-describedby");
    active = undefined;
    if (tip.matches(":popover-open")) tip.hidePopover();
  }

  for (const button of document.querySelectorAll<HTMLButtonElement>(".rail button")) {
    // The renderer has already localized the shortcut for the current platform.
    function show() {
      if (active !== button || !button.getClientRects().length) return;
      const [name, shortcut] = (button.dataset.railTitle ?? button.title).split(" · ");
      const label = node("strong", name);
      label.setAttribute("aria-hidden", "true");
      const detail = button.disabled ? t("请先打开项目") : button.ariaDescription;
      tip.replaceChildren(label, node("p", detail ?? ""));
      if (shortcut) tip.append(node("kbd", shortcut));
      tip.showPopover();
      button.setAttribute("aria-describedby", tip.id);
      const rect = button.getBoundingClientRect();
      const center = rect.left + (rect.width - tip.offsetWidth) / 2;
      const left = Math.max(8, Math.min(center, window.innerWidth - tip.offsetWidth - 8));
      tip.style.left = left + "px";
      tip.style.top = rect.bottom + 7 + "px";
    }
    function leave() {
      if (active === button) dismiss();
    }
    button.addEventListener("pointerenter", (event) => {
      if (event.pointerType === "touch" || event.buttons) return;
      dismiss();
      active = button;
      timer = window.setTimeout(show, 280);
    });
    button.addEventListener("focus", () => {
      if (!button.matches(":focus-visible")) return;
      dismiss();
      active = button;
      show();
    });
    button.addEventListener("pointerleave", leave);
    button.addEventListener("blur", leave);
    button.addEventListener("pointerdown", dismiss);
    button.addEventListener("click", dismiss);
  }
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !active || event.isComposing) return;
    if (tip.matches(":popover-open")) event.preventDefault();
    dismiss();
  });
  window.addEventListener("blur", dismiss);
  window.addEventListener("resize", dismiss);
}

export function showSidebarMenu(menu: HTMLElement, anchor: HTMLElement) {
  const rect = anchor.getBoundingClientRect();
  menu.showPopover();
  menu.style.left =
    Math.max(8, Math.min(innerWidth - menu.offsetWidth - 8, rect.right - menu.offsetWidth)) + "px";
  menu.style.top =
    Math.max(
      8,
      rect.bottom + menu.offsetHeight + 12 > innerHeight
        ? rect.top - menu.offsetHeight - 4
        : rect.bottom + 4,
    ) + "px";
  menu.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
}

export function createChatMenu(
  change: (project: ProjectChats, chat: ChatHead, value: ChatChange) => Promise<void>,
  onError: (error: unknown) => void,
  preview: (project: ProjectChats, chat: ChatHead) => void,
) {
  const menu = element("chat-menu");
  const dialog = element<HTMLDialogElement>("rename-dialog");
  const title = element<HTMLInputElement>("chat-name");
  const error = element("rename-error");
  const save = element<HTMLButtonElement>("save-name");
  const copy = element<HTMLButtonElement>("copy-chat");
  const archive = element<HTMLButtonElement>("archive-chat");
  const pin = element<HTMLButtonElement>("pin-chat");
  element("cancel-rename").onclick = () => dialog.close();
  title.oninput = () => {
    save.disabled = !title.value.trim();
  };

  return (project: ProjectChats, chat: ChatHead, anchor: HTMLElement) => {
    element("pin-label").textContent = chat.pinned ? t("取消置顶") : t("置顶");
    element("archive-label").textContent = chat.archived ? t("恢复会话") : t("归档");
    copy.hidden = !project.current;
    copy.disabled = chat.status === "running";
    copy.title = copy.disabled ? t("等当前回复完成后再复制会话") : t("预览并复制 Markdown");
    copy.onclick = () => {
      menu.hidePopover();
      preview(project, chat);
    };
    pin.hidden = chat.archived;
    archive.disabled = !chat.archived && (chat.status === "running" || !!chat.locked);
    archive.title = archive.disabled ? t("停止任务或确认任务已停止后才能归档") : "";
    const apply = (value: ChatChange) => {
      menu.hidePopover();
      void change(project, chat, value).catch(onError);
    };
    pin.onclick = () => apply({ pinned: !chat.pinned });
    archive.onclick = () => apply({ archived: !chat.archived });
    element("rename-chat").onclick = () => {
      menu.hidePopover();
      title.value = chatTitle(chat.conversationTitle);
      save.disabled = false;
      error.hidden = true;
      dialog.showModal();
      title.select();
    };
    element<HTMLFormElement>("rename-form").onsubmit = async (event) => {
      event.preventDefault();
      if (!title.value.trim() || save.disabled) return;
      save.disabled = true;
      try {
        await change(project, chat, { title: title.value.trim() });
        dialog.close();
      } catch (reason) {
        error.textContent = errorMessage(reason);
        error.hidden = false;
      } finally {
        save.disabled = false;
      }
    };
    showSidebarMenu(menu, anchor);
  };
}

export function createSidebar(
  open: (project: ProjectChats, chat?: string, task?: boolean) => void,
  showMenu: ReturnType<typeof createChatMenu>,
  projectMenu: (project: ProjectChats, anchor: HTMLElement) => void,
  openCruise?: (id: string) => void,
) {
  const tree = element("projects");
  const pinnedSection = element("pinned-section");
  const pinned = element("pinned");
  const recent = element("runs");
  const archives = element("archives");
  const archiveList = element<HTMLDetailsElement>("archive-list");
  const filter = element<HTMLInputElement>("chat-filter");
  const collapsed = new Set<string>();
  const expanded = new Set<string>();
  const openedCruises = new Set<string>();
  let rendered = "";

  function render(
    snapshot: DesktopSnapshot,
    current: string,
    markers: ReadonlyMap<string, string>,
  ) {
    const query = filter.value.trim();
    const cache = JSON.stringify([
      locale,
      snapshot.projects,
      current,
      query,
      [...markers],
      [...collapsed],
      [...expanded],
    ]);
    if (cache === rendered) return;
    rendered = cache;
    const saved = element("history-panel").querySelector(".history-scroll")!;
    const scroll = saved.scrollTop;
    const view = buildSidebarView(snapshot, current, markers, query);
    function cruiseGroup(row: SidebarChatRow) {
      const { project, rounds, chat } = row;
      const id = chat!.cruiseId!;
      const key = JSON.stringify([project.root, id]);
      const group = node("div");
      group.className = "cruise-group";
      const header = node("div");
      header.className = "cruise-line";
      const expand = node("button");
      const title = node("button");
      const items = node("div");
      items.className = "cruise-children";
      expand.type = title.type = "button";
      expand.className = "icon";
      title.className = "chat-row";
      title.append(icon("Flag"), node("span", chatTitle(row.title)));
      if (row.draft) title.append(node("small", t("草稿")));
      const issue =
        rounds!.find((r) => r.chat?.awaitingApproval) ??
        rounds!.find((r) => r.chat?.status === "running" || r.chat?.locked) ??
        rounds!.find((r) => r.chat?.status === "blocked" || r.chat?.status === "failed");
      title.append(
        node(
          "small",
          issue?.chat?.awaitingApproval
            ? t("待授权")
            : rounds!.length === 1
              ? t("1 轮")
              : t("{0} 轮", rounds!.length),
        ),
      );
      if (issue?.chat) {
        const dot = node("i");
        dot.className = "dot";
        dot.dataset.state = issue.chat.awaitingApproval ? "approval" : issue.chat.status;
        dot.title = issue.chat.awaitingApproval
          ? t("等待确认命令")
          : issue.chat.status === "running"
            ? t("运行中")
            : t("待处理");
        title.append(dot);
      }
      const view = () =>
        openCruise && project.current ? openCruise(id) : open(project, row.key, true);
      title.onclick = view;
      title.title =
        (project.current ? (chat?.cruising ? t("查看巡航进展") : t("巡航报告")) : t("打开项目")) +
        " · " +
        row.title;
      const sync = () => {
        const visible = openedCruises.has(key);
        title.setAttribute("aria-current", String(row.selected && !visible));
        expand.ariaExpanded = String(visible);
        expand.title = expand.ariaLabel = visible ? t("收起每轮会话") : t("展开每轮会话");
        expand.replaceChildren(icon(visible ? "ChevronDown" : "ChevronRight"));
        items.hidden = !visible;
        if (visible && !items.childElementCount) items.append(...rounds!.map(chatRow));
      };
      expand.onclick = () => {
        if (openedCruises.has(key)) openedCruises.delete(key);
        else openedCruises.add(key);
        sync();
      };
      header.append(expand, title);
      group.append(header, items);
      sync();
      return group;
    }
    function chatRow(row: SidebarChatRow): HTMLElement {
      if (row.rounds?.length && row.scope === "project") return cruiseGroup(row);
      const { project, key, title, chat } = row;
      const button = node("button");
      button.type = "button";
      button.className = "chat-row";
      button.title =
        title + " · " + (chat?.removed ? t("已清理工作树") : (chat?.worktree?.root ?? project.cwd));
      const status = chat?.status;
      button.dataset.chat = key;
      button.dataset.projectRoot = project.root;
      button.setAttribute("aria-current", String(row.selected));
      button.dataset.root = project.root;
      const name = node("span", chatTitle(title));
      if (chat?.pinned && !chat.archived) button.append(icon("Pin"));
      if (chat?.cruiseId && row.scope !== "project") button.append(icon("Flag"));
      if (chat?.worktree) button.append(icon(chat.removed ? "GitMerge" : "GitFork"));
      button.append(name);
      if (row.draft || chat?.pendingFork) button.append(node("small", t("草稿")));
      else if (chat?.awaitingAcceptance) button.append(node("small", t("待验收")));
      if (status === "running" || status === "blocked" || status === "failed") {
        const dot = node("i");
        dot.className = "dot";
        dot.dataset.state = chat?.awaitingApproval ? "approval" : status;
        dot.title = chat?.awaitingApproval
          ? t("等待确认命令")
          : status === "running"
            ? t("运行中")
            : status === "blocked"
              ? t("待处理")
              : t("失败");
        button.append(dot);
      }
      button.onclick = () => {
        if (!chat?.cruiseId || !chat.awaitingApproval) return open(project, key);
        if (openCruise && project.current) openCruise(chat.cruiseId);
        else open(project, key, true);
      };
      if (!chat) return button;
      const wrap = node("div");
      wrap.className = "chat-item";
      const more = node("button");
      more.className = "icon chat-more";
      more.title = t("会话操作");
      more.setAttribute("aria-label", t("管理 ") + chatTitle(title));
      more.setAttribute("aria-haspopup", "true");
      more.append(icon("Ellipsis"));
      more.onclick = () => showMenu(project, chat, more);
      wrap.oncontextmenu = (event) => {
        event.preventDefault();
        showMenu(project, chat, more);
      };
      wrap.append(button, more);
      return wrap;
    }
    tree.replaceChildren();
    archives.replaceChildren();
    for (const group of view.projects) {
      const { project, name } = group;
      // Search shows matches in their project. In normal browsing each pin already has a row.
      const heads = query ? group.heads : group.heads.filter((head) => !head.chat?.pinned);
      const section = node("section");
      const row = node("div");
      row.className = "project-line";
      row.dataset.current = String(project.current);
      row.dataset.projectRoot = project.root;
      const isOpen = !!query || !collapsed.has(project.root);
      const expand = node("button");
      expand.type = "button";
      expand.className = "icon";
      expand.setAttribute("aria-label", (isOpen ? t("折叠 ") : t("展开 ")) + name);
      expand.setAttribute("aria-expanded", String(isOpen));
      expand.append(icon(isOpen ? "ChevronDown" : "ChevronRight"));
      expand.onclick = () => {
        if (isOpen) collapsed.add(project.root);
        else collapsed.delete(project.root);
        render(snapshot, current, markers);
      };
      const title = node("button");
      title.className = "project-title";
      title.dataset.root = project.root;
      title.title = project.cwd;
      title.dataset.projectRoot = project.root;
      title.append(icon(isOpen ? "FolderOpen" : "FolderClosed"), node("span", name));
      title.onclick = () => open(project, group.heads[0]?.key);
      const add = node("button");
      add.className = "icon";
      add.title = t("在 {0} 新建会话", name);
      add.setAttribute("aria-label", add.title);
      add.dataset.projectRoot = project.root;
      add.append(icon("Plus"));
      add.onclick = () => {
        collapsed.delete(project.root);
        open(project);
      };
      const more = node("button");
      more.className = "icon project-more";
      more.title = t("项目操作");
      more.setAttribute("aria-label", t("管理项目 ") + name);
      more.setAttribute("aria-haspopup", "true");
      more.append(icon("Ellipsis"));
      more.onclick = () => projectMenu(project, more);
      row.oncontextmenu = (event) => {
        event.preventDefault();
        projectMenu(project, more);
      };
      row.append(expand, title, more, add);
      expand.hidden = (!heads.length && !group.scratch.length) || !!query;
      section.append(row);
      if (isOpen && (heads.length || group.scratch.length)) {
        const children = node("div");
        children.className = "project-chats";
        for (const scratch of group.scratch) children.append(chatRow(scratch));
        const all = !!query || expanded.has(project.root);
        const limit = 4;
        const shown = all ? [...heads] : heads.slice(0, limit);
        const selected = heads.find((run) => run.selected);
        if (selected && !shown.includes(selected)) shown.push(selected);
        for (const head of shown) children.append(chatRow(head));
        if (!query && heads.length > (all ? limit : shown.length)) {
          const more = node("button", all ? t("收起会话") : t("全部会话 (") + heads.length + ")");
          more.className = "more-chats";
          more.onclick = () => {
            if (all) expanded.delete(project.root);
            else expanded.add(project.root);
            render(snapshot, current, markers);
          };
          children.append(more);
        }
        section.append(children);
      }
      tree.append(section);
    }
    pinned.replaceChildren(...view.pinned.map(chatRow));
    pinnedSection.hidden = !view.pinned.length || !!query;
    archives.replaceChildren(...view.archives.map(chatRow));
    archiveList.hidden = !view.archives.length;
    element("archive-count").textContent = String(view.archives.length);
    if (query && view.archives.length) archiveList.open = true;
    if (!view.projects.length && !view.archives.length) {
      const empty = node("p", query ? t("未找到匹配的项目或会话") : t("暂无项目"));
      empty.className = "empty";
      tree.append(empty);
    }
    const showRecent = !query && view.projects.length > 1 && view.recents.length > 0;
    element("recents").hidden = !showRecent;
    recent.replaceChildren(...view.recents.map(chatRow));
    saved.scrollTop = scroll;
  }
  return render;
}
