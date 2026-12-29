/// <reference lib="dom" />
import { t } from "../i18n.js";
import {
  hasStaged,
  isUnmerged,
  type BranchAction,
  type DesktopApi,
  type GitBranch,
  type GitCommit,
  type GitPatch,
  type GitRange,
  type ProjectGit,
} from "./contracts.js";
import { element, node } from "./elements.js";
import { DiffNavigationController, renderDiff } from "./diff-navigation.js";
import { layoutHistory, drawGraph } from "./git-graph.js";
import { errorMessage } from "./ui-text.js";

type Page = "work" | "history" | "branches";
type ReviewFile = { path: string; status: string; group: string; query: GitPatch; stat?: string };
type Comparison = { range: GitRange; label: string; refs?: [string, string] };
interface Host {
  root(): string | undefined;
  dirty(path?: string): boolean;
  changed(): void;
  openFile(path: string): void;
}

function button(label: string, action: () => void, style = "button mini") {
  const b = node("button", label);
  b.type = "button";
  b.className = style;
  b.onclick = action;
  return b;
}
function note(text: string) {
  const p = node("p", text);
  p.className = "repo-note";
  return p;
}
function badge(label: string, style = "ref-badge") {
  const tag = node("span", label);
  tag.className = style;
  tag.title = label;
  return tag;
}
function titled(text: string) {
  const span = node("strong", text);
  span.title = text;
  return span;
}
function changeCode(status: string) {
  return (
    (
      {
        A: t("新增"),
        M: t("修改"),
        D: t("删除"),
        T: t("类型变化"),
        U: t("冲突"),
        "?": t("新增"),
      } as Record<string, string>
    )[status] ?? status
  );
}

export function reviewGroups(changes: ProjectGit["changes"]) {
  const work: ReviewFile[] = [],
    index: ReviewFile[] = [],
    conflicts: ReviewFile[] = [];
  for (const { path, status } of changes) {
    if (isUnmerged(status)) {
      conflicts.push({ path, status: "U", group: t("冲突"), query: { path, kind: "unstaged" } });
      continue;
    }
    if (hasStaged(status))
      index.push({ path, status: status[0]!, group: t("已暂存"), query: { path, kind: "staged" } });
    if (status[1] !== " ")
      work.push({
        path,
        status: status[1]!,
        group: t("未暂存"),
        query: { path, kind: status === "??" ? "untracked" : "unstaged" },
      });
  }
  return [...conflicts, ...work, ...index];
}

export function mountRepository(api: DesktopApi, host: Host) {
  const panel = element("git-panel"),
    graph = element("git-graph"),
    branchList = element("branch-list");
  const form = element<HTMLFormElement>("git-commit-form");
  const message = element<HTMLTextAreaElement>("git-commit-message");
  const btn = (id: string) => element<HTMLButtonElement>(id);
  const field = (id: string) => element<HTMLInputElement>(id);
  const fileList = element("git-changes"),
    patch = element("git-patch");
  const historyRef = element<HTMLSelectElement>("history-ref");
  const compareFrom = element<HTMLSelectElement>("compare-from"),
    compareTo = element<HTMLSelectElement>("compare-to");
  const reviewed = new Set<string>();
  const find = field("history-find"),
    fileFind = field("git-file-find"),
    branchFind = field("branch-find");
  const dialog = element<HTMLDialogElement>("branch-dialog");
  const nav = new DiffNavigationController({
    toolbar: element("git-diff-nav"),
    previous: btn("git-prev"),
    next: btn("git-next"),
    position: element("git-position"),
  });
  let page: Page | undefined, model: ProjectGit | undefined, detail: Comparison | undefined;
  let loading = 0,
    reading = 0,
    writing = false,
    limit = 120,
    filter = "",
    split = false;
  let items: ReviewFile[] = [],
    visible: ReviewFile[] = [],
    selected: ReviewFile | undefined;
  let currentText = "",
    pending: BranchAction | undefined;
  let match = -1,
    matches: HTMLButtonElement[] = [];
  let focusRow: HTMLButtonElement | undefined;
  const idOf = (item: ReviewFile) => item.query.kind + ":" + item.path;
  function feedback(text = "", error = false) {
    const el = element("git-action-status");
    el.hidden = !text;
    el.textContent = text;
    el.dataset.error = String(error);
  }
  function showPage() {
    element("git-review").hidden = !detail && page !== "work";
    element("git-detail-bar").hidden = !detail;
    element("git-history").hidden = !!detail || page !== "history";
    element("git-branches").hidden = !!detail || page !== "branches";
    element("git-reviewed").hidden = !detail;
    form.hidden = !!detail || page !== "work" || !model;
    element("git-inspector").dataset.empty = String(
      !detail && model?.total === 0 && !message.value && !model.conflicts && !model.detached,
    );
    for (const tab of ["work", "history", "branches"])
      btn("git-" + tab + "-tab").setAttribute("aria-pressed", String(tab === page));
  }
  function open(pageId: Page) {
    if (!model || writing) return;
    if (detail || page !== pageId) {
      fileFind.value = "";
      selected = undefined;
    }
    reading++;
    detail = undefined;
    page = pageId;
    feedback();
    showPage();
    if (page === "work") reviewWorking();
    if (page === "history" && match >= 0) matches[match]?.scrollIntoView({ block: "nearest" });
  }
  function closeDetail() {
    if (!detail) return;
    reading++;
    detail = undefined;
    fileFind.disabled = false;
    feedback();
    showPage();
    focusRow?.focus({ preventScroll: true });
  }
  function reset() {
    loading++;
    reading++;
    model = undefined;
    page = undefined;
    detail = undefined;
    selected = undefined;
    items = [];
    visible = [];
    currentText = "";
    limit = 120;
    filter = "";
    focusRow = undefined;
    pending = undefined;
    matches = [];
    reviewed.clear();
    fileFind.value = branchFind.value = find.value = "";
    if (dialog.open) dialog.close();
    graph.replaceChildren();
    fileList.replaceChildren();
    patch.replaceChildren();
    branchList.replaceChildren();
    element("git-current").textContent =
      element("change-count").textContent =
      element("branch-count").textContent =
        "";
    nav.clear();
    setBusy(false);
    feedback();
    showPage();
  }
  function updateCommit() {
    const count = model?.stagedCount ?? 0;
    const reason = model?.detached
      ? t("分离 HEAD，请先切换分支")
      : model?.conflicts
        ? t("请先解决冲突")
        : model && model.stagedCount > model.changes.filter((c) => hasStaged(c.status)).length
          ? t("暂存文件过多，请用终端核对")
          : "";
    element("git-staged-count").textContent = reason || t("已暂存 ") + t("{0} 个文件", count);
    const commit = btn("git-commit-button");
    commit.disabled = writing || !!reason || !count || !message.value.trim();
    commit.title =
      reason ||
      (!count
        ? t("先暂存要提交的文件")
        : !message.value.trim()
          ? t("请填写提交说明")
          : t("仅提交暂存区"));
  }
  function setBusy(busy: boolean) {
    for (const id of ["git-review", "git-history", "git-branches"]) element(id).inert = busy;
    btn("refresh-git").disabled = busy;
  }
  async function refresh(preferred?: Page, notice = "") {
    if (writing) return;
    const root = host.root(),
      request = ++loading;
    reading++;
    if (!root) {
      reset();
      feedback(t("请先打开 Git 项目。"));
      return;
    }
    setBusy(true);
    feedback(t("正在读取仓库…"));
    try {
      const next = await api.git(root, { ref: filter, limit });
      if (request !== loading || root !== host.root()) return;
      const prev = detail;
      model = next;
      page =
        preferred ??
        page ??
        (next.changes.some((f) => !f.path.endsWith("/")) || !next.head ? "work" : "history");
      const branch = next.current || t("分离 HEAD");
      const sync = (next.ahead ? " ↑" + next.ahead : "") + (next.behind ? " ↓" + next.behind : "");
      element("git-current").textContent = branch + sync;
      element("git-branch").title =
        branch + (next.upstream ? " → " + next.upstream : "") + " · " + root;
      element("change-count").textContent = String(next.total);
      element("branch-count").textContent = String(next.branches.length);
      drawHistory(next);
      drawBranches(next);
      feedback(notice);
      if (preferred || !prev) {
        detail = undefined;
        if (prev) {
          fileFind.value = "";
          selected = undefined;
        }
      }
      showPage();
      if (detail?.refs) compareRefs(...detail.refs);
      else if (detail) void showDetail(detail);
      else if (page === "work") reviewWorking();
      updateCommit();
    } catch (error) {
      if (request !== loading) return;
      reset();
      feedback(errorMessage(error) + t(" 点击刷新重试。"), true);
    } finally {
      if (request === loading || !model) setBusy(false);
    }
  }
  async function mutate(action: (root: string) => Promise<string>) {
    const root = host.root();
    if (!root || writing || !model) return;
    writing = true;
    setBusy(true);
    updateCommit();
    feedback(t("正在执行 Git 操作…"));
    let result = "",
      failure = "";
    try {
      result = await action(root);
    } catch (error) {
      failure = errorMessage(error);
    } finally {
      writing = false;
      setBusy(false);
    }
    if (host.root() === root) {
      await refresh(undefined, result);
      if (failure && host.root() === root) feedback(failure, true);
    } else if (!panel.hidden) await refresh();
  }

  function drawHistory(data: ProjectGit) {
    const top = graph.scrollTop;
    historyRef.replaceChildren(
      new Option(t("全部分支"), ""),
      ...data.branches.map((b) => new Option((b.remote ? t("远程 · ") : "") + b.name, b.ref)),
    );
    historyRef.value = filter;
    const { rows, width } = layoutHistory(data.graph);
    graph.style.setProperty("--graph-width", width * 15 + 10 + "px");
    const fragment = document.createDocumentFragment();
    for (const row of rows) {
      const c = row.commit;
      const head = c.id === data.head;
      const pick = button("", () => inspect(c, pick), "commit-row");
      pick.dataset.commit = c.id;
      pick.dataset.head = String(head);
      if (detail && !detail.refs && detail.range.to === c.id) {
        pick.setAttribute("aria-current", "true");
        focusRow = pick;
      }
      pick.title =
        c.subject + "\n" + c.author + " · " + c.date + "\n" + c.id + "\n" + c.refs.join(" · ");
      const cell = node("span");
      cell.className = "history-subject";
      if (head) cell.append(badge(data.current || "HEAD", "ref-badge head-ref"));
      const refs = c.refs.filter((tag) => !tag.startsWith("HEAD -> "));
      if (refs.length) cell.append(badge(refs[0]!));
      if (refs.length > 1) cell.append(badge("+" + (refs.length - 1), "extra-refs"));
      cell.append(titled(c.subject || t("无提交说明")));
      pick.append(
        drawGraph(row, width, head),
        cell,
        badge(c.author, "history-author"),
        badge(c.date, "history-date"),
        badge(c.short, "short-id"),
      );
      fragment.append(pick);
    }
    graph.replaceChildren(fragment);
    if (!rows.length) graph.append(note(t("还没有提交。先在改动页暂存文件并提交。")));
    graph.scrollTop = top;
    element("history-count").textContent =
      t("已显示 ") + t("{0} 条提交", rows.length) + (data.more ? t(" · 还有更早的记录") : "");
    btn("history-more").hidden = !data.more || limit >= 1000;
    if (data.more && limit >= 1000)
      element("history-count").textContent += t(" · 已达上限，请按分支查看");
    searchHistory();
  }
  function inspect(c: GitCommit, trigger: HTMLButtonElement) {
    focusRow = trigger;
    graph.querySelector("[aria-current]")?.removeAttribute("aria-current");
    trigger.setAttribute("aria-current", "true");
    void showDetail({
      label:
        c.subject +
        " · " +
        c.author +
        " · " +
        c.date +
        (c.parents.length > 1 ? t(" · 相对第一父提交") : ""),
      range: { to: c.id },
    });
  }
  function searchHistory() {
    const query = find.value.trim().toLowerCase();
    matches = [];
    match = -1;
    for (const row of graph.querySelectorAll<HTMLButtonElement>("button[data-commit]")) {
      const hit = !!query && row.title.toLowerCase().includes(query);
      row.classList.toggle("match", hit);
      row.classList.remove("match-focus");
      if (hit) matches.push(row);
    }
    btn("history-prev").disabled = btn("history-next").disabled = matches.length === 0;
    element("history-match").textContent = query ? t("无匹配") : "";
    if (matches.length) moveMatch(1);
  }
  function moveMatch(delta: number) {
    if (!matches.length) return;
    matches[match]?.classList.remove("match-focus");
    match = (match + delta + matches.length) % matches.length;
    const row = matches[match]!;
    row.classList.add("match-focus");
    row.scrollIntoView({ block: "nearest" });
    element("history-match").textContent = match + 1 + "/" + matches.length;
  }

  function switchBlock(data: ProjectGit) {
    if (!data.canSwitch) return t("请在项目根目录切换分支");
    if (!data.head) return t("请先创建首次提交");
    if (host.dirty()) return t("请先保存编辑器中的改动");
    if (data.changes.some((file) => file.status !== "??"))
      return t("已跟踪文件有改动，请先提交或另行保存");
    return "";
  }
  function drawBranches(data: ProjectGit) {
    const q = branchFind.value.trim().toLowerCase();
    const filtered = data.branches.filter((b) => b.name.toLowerCase().includes(q));
    const fragment = document.createDocumentFragment();
    const reason = switchBlock(data);
    btn("branch-create").disabled = !!reason;
    btn("branch-create").title = reason || t("从当前提交新建分支");
    const here = data.current || "HEAD";
    for (const remote of [false, true]) {
      const entries = filtered.filter((b) => b.remote === remote);
      if (!entries.length) continue;
      if (!remote)
        entries.sort((a, b) => Number(b.name === data.current) - Number(a.name === data.current));
      fragment.append(
        node("h3", (remote ? t("远程分支") : t("本地分支")) + " · " + entries.length),
      );
      for (const b of entries) {
        const active = !remote && b.name === data.current;
        const row = node("div");
        row.className = "branch-row";
        const info = node("div");
        info.className = "branch-info";
        const headline = node("div");
        headline.append(titled(b.name));
        if (active) headline.append(badge(t("当前"), "ref-badge head-ref"));
        else if (b.occupied) headline.append(badge(t("工作树占用")));
        const tracking = b.upstream ? " → " + b.upstream : "";
        const sub =
          b.tip.slice(0, 8) + tracking + (!active && b.occupied ? " · " + b.occupied : "");
        info.append(headline, badge(sub, "branch-sub"));
        const history = button(t("历史"), () => {
          filter = b.ref;
          limit = 120;
          graph.scrollTop = 0;
          find.value = "";
          void refresh("history");
        });
        row.append(info, history);
        if (!active) {
          const compare = button(t("比较"), () => {
            focusRow = compare;
            compareRefs(b.ref, data.current ? "refs/heads/" + data.current : "HEAD");
          });
          compare.disabled = !data.head;
          compare.title = t("查看从 ") + b.name + t(" 到 ") + here + t(" 的文件变化");
          row.append(compare);
          if (!remote) {
            const pick = button(t("切换"), () => askBranch(b));
            pick.disabled = !!(b.occupied || reason);
            pick.title = b.occupied || reason || t("切换到 ") + b.name;
            row.append(pick);
          }
        }
        fragment.append(row);
      }
    }
    branchList.replaceChildren(fragment);
    if (!filtered.length) branchList.append(note(q ? t("没有匹配的分支") : t("还没有分支记录。")));
    element("branch-summary").textContent = reason || t("基于本地引用 · 比较不会切换分支");
  }
  function askBranch(target?: GitBranch) {
    const root = host.root();
    if (!model || !root || writing) return;
    const reason = switchBlock(model);
    if (reason) {
      feedback(reason, true);
      return;
    }
    pending = {
      root,
      branch: model.current,
      head: model.head,
      name: target?.name ?? "",
      create: !target,
      ...(target && { tip: target.tip }),
    };
    element("branch-title").textContent = target
      ? t("切换到 ") + target.name + t("？")
      : t("新建并切换分支");
    element("branch-origin").textContent =
      t("当前位置 · ") + (model.current || "HEAD") + "  " + model.head.slice(0, 8);
    btn("branch-accept").textContent = target ? t("确认切换") : t("新建并切换");
    const input = field("branch-name");
    input.hidden = !!target;
    input.required = !target;
    input.value = "";
    dialog.showModal();
    if (!target) input.focus();
  }
  btn("branch-cancel").onclick = () => dialog.close();
  element<HTMLFormElement>("branch-form").onsubmit = (e) => {
    e.preventDefault();
    if (!pending || pending.root !== host.root() || !model) return;
    const action = pending;
    pending = undefined;
    if (action.create) action.name = field("branch-name").value.trim();
    dialog.close();
    const reason = switchBlock(model);
    if (reason) {
      feedback(reason, true);
      return;
    }
    void mutate(async (root) => {
      await api.switchBranch(action);
      if (host.root() === root) {
        filter = "";
        branchFind.value = "";
        host.changed();
      }
      return t("已切换到 ") + action.name;
    });
  };
  function reviewWorking() {
    if (!model) return;
    fileFind.disabled = false;
    items = reviewGroups(model.changes);
    drawFiles();
  }

  function compareRefs(from: string, to: string) {
    if (!model) return;
    const branches = model.branches.map((b) => ({
      ref: b.ref,
      name: b.name,
      tip: b.tip,
      remote: b.remote,
    }));
    if (model.detached && model.head)
      branches.unshift({ ref: "HEAD", name: "HEAD", tip: model.head, remote: false });
    const first = branches.find((b) => b.ref === from),
      last = branches.find((b) => b.ref === to);
    if (!first || !last) {
      closeDetail();
      feedback(t("比较分支已变化，请重新选择。"), true);
      return;
    }
    for (const [select, item] of [
      [compareFrom, first],
      [compareTo, last],
    ] as const) {
      select.replaceChildren(
        ...branches.map((b) => new Option((b.remote ? t("远程 · ") : "") + b.name, b.ref)),
      );
      select.value = item.ref;
      select.title = item.name + " · " + item.tip;
    }
    void showDetail({
      refs: [from, to],
      label: first.name + " → " + last.name,
      range: { from: first.tip, to: last.tip },
    });
  }
  function updateReviewed() {
    element("git-reviewed").textContent = items.length
      ? t("已审查 ") + reviewed.size + " / " + items.length
      : "";
  }
  async function showDetail(next: Comparison) {
    const root = host.root();
    if (!root) return;
    const request = ++reading;
    if (detail?.range.to !== next.range.to || detail.range.from !== next.range.from)
      reviewed.clear();
    if (!detail || detail.refs?.[0] !== next.refs?.[0] || detail.refs?.[1] !== next.refs?.[1]) {
      fileFind.value = "";
      selected = undefined;
    }
    detail = next;
    showPage();
    feedback();
    if (!element("git-detail-bar").contains(document.activeElement))
      btn("git-back").focus({ preventScroll: true });
    const title = element("git-selection");
    title.textContent = title.title = next.label;
    const copy = btn("copy-sha");
    copy.hidden = title.hidden = !!next.refs;
    element("compare-refs").hidden = !next.refs;
    copy.textContent = next.range.to.slice(0, 8);
    copy.title = t("复制提交哈希 ") + next.range.to;
    btn("compare-flip").hidden = !next.refs;
    items = [];
    visible = [];
    updateReviewed();
    fileFind.disabled = true;
    fileList.replaceChildren();
    clearViewer(t("正在读取文件列表…"));
    try {
      const files = await api.gitFiles(root, next.range);
      if (request !== reading) return;
      fileFind.disabled = false;
      items = files.map(({ path, status, added, deleted }) => ({
        path,
        status,
        group: t("改动文件"),
        query: { kind: "history", path, ...next.range },
        stat: added === null ? t("二进制") : "+" + added + " −" + deleted,
      }));
      drawFiles();
    } catch (error) {
      if (request === reading) clearViewer(errorMessage(error));
    }
  }
  function clearViewer(text: string) {
    nav.clear();
    currentText = "";
    element("git-file-bar").hidden = element("git-patch-tools").hidden = true;
    patch.replaceChildren(note(text));
  }
  function drawFiles() {
    updateReviewed();
    const q = fileFind.value.trim().toLowerCase();
    visible = items.filter((item) => item.path.toLowerCase().includes(q));
    const fragment = document.createDocumentFragment();
    const groups = new Map<string, ReviewFile[]>();
    for (const item of visible) {
      const group = groups.get(item.group) ?? [];
      group.push(item);
      groups.set(item.group, group);
    }
    for (const [name, group] of groups) {
      fragment.append(node("h3", name + " · " + group.length));
      for (const item of group) {
        const { path, status, stat, query } = item;
        const row = node("div");
        row.className = "change-row";
        row.dataset.status = status;
        const pick = button("", () => select(item), "change-file");
        pick.dataset.key = idOf(item);
        pick.title = name + " · " + changeCode(status) + " · " + path;
        const cut = path.lastIndexOf("/");
        const parts = node("span");
        parts.append(titled(path.slice(cut + 1) || path));
        if (cut > 0 && !path.endsWith("/")) parts.append(badge(path.slice(0, cut), "change-dir"));
        pick.append(badge(status, "change-code"), parts);
        if (stat) pick.append(badge(stat, "change-stat"));
        row.append(pick);
        if (query.kind === "history") {
          const check = node("input");
          check.type = "checkbox";
          check.title = t("标记已审查 · ") + path;
          check.setAttribute("aria-label", check.title);
          check.checked = reviewed.has(path);
          check.onchange = () => {
            if (check.checked) reviewed.add(path);
            else reviewed.delete(path);
            updateReviewed();
          };
          row.append(check);
        } else if (status !== "U" && !path.endsWith("/")) {
          const stage = query.kind !== "staged";
          const action = button(
            stage ? "+" : "−",
            () => {
              if (host.dirty(path)) {
                feedback(t("请先保存 ") + path + t(" 的编辑。"), true);
                return;
              }
              selected = item;
              void mutate(async (root) => {
                await api.setStaged({ root, path, staged: stage });
                return (stage ? t("已暂存 ") : t("已取消暂存 ")) + path;
              });
            },
            "icon stage-action",
          );
          action.title = (stage ? t("暂存文件 ") : t("取消暂存 ")) + path;
          action.setAttribute("aria-label", action.title);
          row.append(action);
        }
        fragment.append(row);
      }
    }
    if (!detail && model?.changesTruncated)
      fragment.append(
        note(t("仅显示前 ") + model.changes.length + t(" 个文件，共 ") + model.total + t(" 个。")),
      );
    fileList.replaceChildren(fragment);
    const pick =
      visible.find((f) => selected && idOf(f) === idOf(selected)) ??
      visible.find((f) => f.path === selected?.path) ??
      visible.find((f) => !f.path.endsWith("/")) ??
      visible[0];
    if (pick) select(pick);
    else {
      reading++;
      selected = undefined;
      const text = q
        ? t("没有匹配的文件")
        : detail
          ? t("没有文件差异")
          : model?.head
            ? t("没有未提交的改动")
            : t("还没有提交。创建文件后可在这里暂存并提交。");
      clearViewer(text);
    }
  }
  function showPatch(preserve = false) {
    const index = nav.index;
    const { pre, blocks, parsed } = renderDiff(currentText, split);
    patch.replaceChildren(pre);
    nav.reset(blocks);
    if (preserve && index >= 0) nav.go(index);
    btn("git-split").disabled = !blocks.length;
    const stats = element("git-stats");
    if (blocks.length)
      stats.replaceChildren(
        badge("+" + parsed.lines.filter((l) => l.kind === "added").length, "plus"),
        badge("−" + parsed.lines.filter((l) => l.kind === "deleted").length, "minus"),
      );
  }
  function select(item: ReviewFile) {
    const root = host.root();
    if (!root) return;
    selected = item;
    const index = visible.indexOf(item);
    for (const row of fileList.querySelectorAll<HTMLElement>("[data-key]")) {
      const active = row.dataset.key === idOf(item);
      row.setAttribute("aria-current", String(active));
      if (active) row.scrollIntoView({ block: "nearest" });
    }
    btn("file-prev").hidden =
      btn("file-next").hidden =
      element("file-number").hidden =
        visible.length < 2;
    btn("file-prev").disabled = index <= 0;
    btn("file-next").disabled = index >= visible.length - 1;
    element("file-number").textContent = index + 1 + " / " + visible.length;
    const name = element("git-file-name");
    name.title = name.textContent = item.group + " · " + item.path;
    element("git-stats").textContent = item.stat ?? "";
    btn("git-open-file").hidden = !!detail || item.status === "D" || item.path.endsWith("/");
    element("git-file-bar").hidden = element("git-patch-tools").hidden = false;
    nav.clear();
    currentText = "";
    btn("git-split").disabled = true;
    const request = ++reading;
    if (item.path.endsWith("/")) {
      patch.replaceChildren(note(t("嵌套仓库，请在其自己的项目中审查和提交。")));
      return;
    }
    patch.replaceChildren(note(t("正在读取差异…")));
    void api
      .gitPatch(root, item.query)
      .then((text) => {
        if (request !== reading) return;
        currentText = text;
        if (text) showPatch();
        else patch.replaceChildren(note(t("没有文本差异，文件状态可能已改变。")));
      })
      .catch((error) => {
        if (request === reading) patch.replaceChildren(note(errorMessage(error)));
      });
  }
  function step(by: number) {
    const file = selected && visible[visible.indexOf(selected) + by];
    if (file) select(file);
  }

  for (const tab of ["work", "history", "branches"] as const)
    btn("git-" + tab + "-tab").onclick = () => open(tab);
  btn("refresh-git").onclick = () => void refresh();
  historyRef.onchange = () => {
    filter = historyRef.value;
    limit = 120;
    graph.scrollTop = 0;
    void refresh("history");
  };
  find.oninput = searchHistory;
  find.onkeydown = (e) => {
    if (e.key === "Enter") moveMatch(e.shiftKey ? -1 : 1);
  };
  btn("history-prev").onclick = () => moveMatch(-1);
  btn("history-next").onclick = () => moveMatch(1);
  btn("history-more").onclick = () => {
    limit = Math.min(1000, limit + 120);
    void refresh("history");
  };
  branchFind.oninput = () => {
    if (model) drawBranches(model);
  };
  btn("branch-create").onclick = () => askBranch();
  btn("git-back").onclick = closeDetail;
  panel.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && detail && !fileFind.value) closeDetail();
  });
  btn("copy-sha").onclick = () => {
    if (detail)
      void api
        .copy(detail.range.to)
        .then(() => feedback(t("已复制提交哈希")))
        .catch((error) => feedback(errorMessage(error), true));
  };
  compareFrom.onchange = compareTo.onchange = () => compareRefs(compareFrom.value, compareTo.value);
  btn("compare-flip").onclick = () => compareRefs(compareTo.value, compareFrom.value);
  fileFind.oninput = drawFiles;
  btn("file-prev").onclick = () => step(-1);
  btn("file-next").onclick = () => step(1);
  btn("git-open-file").onclick = () => {
    if (selected) host.openFile(selected.path);
  };
  btn("git-split").onclick = () => {
    split = !split;
    btn("git-split").setAttribute("aria-pressed", String(split));
    showPatch(true);
  };
  message.oninput = updateCommit;
  form.onsubmit = (e) => {
    e.preventDefault();
    if (!model || btn("git-commit-button").disabled) return;
    const text = message.value,
      revision = model.stagedRevision;
    void mutate(async (root) => {
      const id = await api.createCommit({ root, message: text, revision });
      if (host.root() === root && message.value === text) message.value = "";
      return t("已提交 ") + id;
    });
  };
  return {
    refresh,
    reset,
    get busy() {
      return writing;
    },
  };
}
