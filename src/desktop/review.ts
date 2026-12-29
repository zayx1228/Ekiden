/// <reference lib="dom" />
import { t } from "../i18n.js";
import { confirmAction } from "./sheet.js";
import { EditorView } from "codemirror";
import type {
  ChangeReview,
  DesktopApi,
  DesktopSnapshot,
  Resolution,
  SessionPatch,
} from "./contracts.js";
import { DiffNavigationController, renderDiff } from "./diff-navigation.js";
import { createSourceState } from "./editor.js";
import { element, node } from "./elements.js";
import { chatTitle, errorMessage } from "./ui-text.js";
import type { mountWorkbench } from "./workbench.js";

const states = {
  get local() {
    return t("共享目录");
  },
  get empty() {
    return t("暂无改动");
  },
  get pending() {
    return t("待提交");
  },
  get ready() {
    return t("待合并");
  },
  get merged() {
    return t("已合并");
  },
  get removed() {
    return t("已清理");
  },
};
const decisions = {
  get ours() {
    return t("主分支");
  },
  get theirs() {
    return t("会话");
  },
  get manual() {
    return t("已编辑");
  },
};

export function mountReviews(
  api: DesktopApi,
  workbench: ReturnType<typeof mountWorkbench>,
  showSnapshot: (data: DesktopSnapshot) => void,
  selectChat: (id: string) => void,
) {
  const dialog = element<HTMLDialogElement>("changes-dialog");
  const session = element<HTMLSelectElement>("review-session");
  const refresh = element<HTMLButtonElement>("review-refresh");
  const close = element<HTMLButtonElement>("review-close");
  const apply = element<HTMLButtonElement>("review-apply");
  const cancel = element<HTMLButtonElement>("review-cancel");
  const git = element<HTMLButtonElement>("review-git");
  const message = element<HTMLInputElement>("review-message");
  const status = element("review-status");
  const files = element("review-files");
  const patch = element("review-patch-content");
  const filter = element<HTMLInputElement>("review-filter");
  const split = element<HTMLButtonElement>("review-split");
  let paired = false;
  const diffToolbar = element("review-diff-nav");
  const diffNav = new DiffNavigationController({
    toolbar: diffToolbar,
    previous: element<HTMLButtonElement>("review-diff-prev"),
    next: element<HTMLButtonElement>("review-diff-next"),
    position: element("review-diff-position"),
  });
  const choices = new Map<string, Resolution>();
  const drafts = new Map<string, string>();
  let data: DesktopSnapshot;
  let review: ChangeReview | undefined;
  let editor: EditorView | undefined;
  let path = "";
  let generation = 0;
  let writing = false;
  let currentSession = "";
  let confirming = false;
  let failure = "";

  function chat() {
    return data.runs.find((run) => run.id === session.value);
  }
  function update() {
    const head = chat();
    const view = review;
    const tree = head?.worktree?.root;
    const project = data.workspace?.root;
    const state = view?.state;
    const conflicts = view?.files.filter((item) => item.conflict).length ?? 0;
    const pending = view?.files.filter((item) => item.pending).length ?? 0;
    const remaining = conflicts - choices.size;
    const dirty =
      (tree && workbench.hasUnsaved(tree)) ||
      (project && state === "ready" && workbench.hasUnsaved(project));
    const blocker =
      view?.blocker ||
      (head?.status === "running"
        ? t("任务仍在执行，完成后请刷新。")
        : dirty
          ? t("有未保存的编辑，请先保存或放弃草稿。")
          : "");
    refresh.disabled = writing || (!view && !failure);
    close.disabled = session.disabled = git.disabled = message.disabled = writing;
    patch.inert = files.inert = diffToolbar.inert = writing;
    git.hidden = !view || state === "removed" || confirming;
    message.hidden = state !== "pending" || confirming;
    cancel.hidden = !confirming || writing;
    apply.hidden = !view || state === "removed" || state === "local" || state === "empty";
    apply.disabled =
      writing || !!blocker || remaining > 0 || (state === "pending" && !message.value.trim());
    apply.textContent = writing
      ? t("正在处理…")
      : state === "pending"
        ? confirming
          ? t("确认提交")
          : t("暂存并提交全部 · ") + pending
        : state === "ready"
          ? confirming
            ? t("确认合并")
            : t("合并到 ") + view?.target
          : confirming
            ? t("确认清理")
            : t("清理工作树");
    const tips = {
      local: view?.files.length ? t("未提交的改动由本机会话共享。") : "",
      empty: "",
      pending: confirming
        ? t("将所有待提交文件写入会话分支，包含未跟踪文件。")
        : t("先提交会话改动，再检查合并冲突。也可在 Git 图谱中逐个暂存。"),
      ready:
        remaining > 0
          ? t("已解决 ") +
            choices.size +
            " / " +
            conflicts +
            t(" 个冲突。请选择完整文件版本或编辑结果。")
          : confirming
            ? t("将更新本地 ") + view?.target + t(" 分支，不会推送到远程。")
            : t("已通过合并预检") +
              (conflicts ? t("，已解决 ") + t("{0} 个冲突", conflicts) : t("，没有冲突")) +
              t("。"),
      merged: confirming
        ? t("将移除工作树目录，保留分支和会话记录。此会话将变为只读。")
        : t("改动已合入本地分支。可以保留工作树继续开发，或清理目录。"),
      removed: t("工作树已清理。分支和会话记录已保留。"),
    };
    status.classList.toggle("error", !!(failure || blocker));
    status.textContent = writing
      ? t("正在执行 Git 操作，请稍候…")
      : failure || blocker || (state ? tips[state] : t("正在读取会话改动…"));
    for (const button of files.querySelectorAll<HTMLButtonElement>("button")) {
      const key = button.dataset.reviewFile!;
      const chosen = choices.get(key);
      button.setAttribute("aria-pressed", String(key === path));
      if (button.dataset.conflict === "true") {
        button.lastElementChild!.textContent = chosen ? decisions[chosen.use] : t("冲突");
        button.dataset.resolved = String(!!chosen);
      }
    }
    for (const button of patch.querySelectorAll<HTMLButtonElement>("[data-use]")) {
      button.setAttribute("aria-pressed", String(button.dataset.use === choices.get(path)?.use));
    }
  }

  function choose(value: Resolution) {
    choices.set(value.path, value);
    confirming = false;
    failure = "";
    update();
  }
  function resolveConflict(conflict: NonNullable<SessionPatch["conflict"]>) {
    const sides = node("div");
    sides.className = "review-sides";
    for (const use of ["ours", "theirs"] as const) {
      const version = conflict[use];
      const section = node("section");
      const bar = node("div");
      const name = use === "ours" ? t("主分支") : t("会话");
      const pick = node("button", version.exists ? t("采用{0}", name) : t("采用删除"));
      pick.className = "button";
      pick.dataset.use = use;
      pick.onclick = () => choose({ path, use });
      bar.append(node("strong", name), pick);
      section.append(
        bar,
        node(
          "pre",
          !version.exists
            ? t("此版本已删除该文件")
            : (version.text ?? t("二进制或大文件，只能采用完整版本。")),
        ),
      );
      sides.append(section);
    }
    patch.append(sides);
    if (conflict.result !== undefined) {
      const bar = node("div");
      bar.className = "review-edit-bar";
      const save = node("button", t("确认编辑结果"));
      save.id = "resolve-manual";
      save.dataset.use = "manual";
      save.className = "button";
      bar.append(node("strong", t("手动合并")), save);
      const surface = node("div");
      surface.className = "editor-surface";
      patch.append(bar, surface);
      editor = new EditorView({
        parent: surface,
        state: createSourceState(path, drafts.get(path) ?? conflict.result, false, (event) => {
          if (!event.docChanged) return;
          drafts.set(path, event.state.sliceDoc());
          choices.delete(path);
          failure = "";
          confirming = false;
          update();
        }),
      });
      save.onclick = () => {
        const text = editor!.state.sliceDoc();
        if (/^(?:<{7,}|>{7,}|\|{7,})(?: |$)|^={7,}\r?$/m.test(text)) {
          failure = t("请先在编辑器中移除冲突标记。");
          update();
          return;
        }
        choose({ path, use: "manual", text });
      };
    }
    update();
  }

  function clearPatch() {
    editor?.destroy();
    editor = undefined;
    diffNav.clear();
    patch.replaceChildren();
  }
  function showDiff(text: string, before: HTMLElement[]) {
    const rendered = renderDiff(text, paired);
    if (split)
      split.onclick = () => {
        const index = diffNav.index;
        paired = !paired;
        split.setAttribute("aria-pressed", String(paired));
        showDiff(text, before);
        if (index >= 0) diffNav.go(index);
      };
    patch.replaceChildren(...before, rendered.pre);
    diffNav.reset(rendered.blocks);
  }
  async function selectFile(key: string) {
    if (!review || writing) return;
    const current = ++generation;
    clearPatch();
    path = key;
    failure = "";
    confirming = false;
    const label = node("div");
    label.append(node("span", key));
    label.className = "review-path";
    label.title = key;
    const loading = node("p", t("正在读取文件…"));
    patch.append(label, loading);
    update();
    try {
      const result = await api.sessionPatch({
        id: review.id,
        revision: review.revision,
        path: key,
      });
      if (current !== generation) return;
      loading.remove();
      if (result.conflict) resolveConflict(result.conflict);
      else if (result.integratedDiff !== undefined) {
        const before = node("button", t("会话原稿"));
        const after = node("button", t("合并结果"));
        const show = (original: boolean) => {
          before.setAttribute("aria-pressed", String(original));
          after.setAttribute("aria-pressed", String(!original));
          const text = original ? result.diff : result.integratedDiff;
          showDiff(text || t("此文件与合并前的主分支一致。"), [label]);
        };
        before.onclick = () => show(true);
        after.onclick = () => show(false);
        label.append(before, after);
        show(false);
      } else showDiff(result.diff || t("没有可显示的文本差异。"), [label]);
    } catch (error) {
      if (current === generation) loading.textContent = errorMessage(error);
    }
  }

  function filterFiles() {
    if (!filter || !review) return;
    const query = filter.value.trim().toLowerCase();
    let count = 0;
    for (const button of files.querySelectorAll<HTMLButtonElement>("button")) {
      button.hidden = !button.dataset.reviewFile!.toLowerCase().includes(query);
      if (!button.hidden) count++;
    }
    element("review-count").textContent =
      t("改动文件 · ") + (query ? count + " / " : "") + review.files.length;
  }
  if (filter) {
    filter.oninput = filterFiles;
    filter.onkeydown = (e) => {
      if (e.key === "Enter")
        files.querySelector<HTMLButtonElement>("button:not([hidden])")?.click();
    };
  }
  function display(view?: ChangeReview) {
    ++generation;
    review = view;
    failure = "";
    confirming = false;
    choices.clear();
    drafts.clear();
    clearPatch();
    files.replaceChildren();
    message.value = chatTitle(chat()?.conversationTitle ?? "");
    dialog.dataset.state = view?.state ?? "loading";
    dialog.dataset.empty = String(view?.files.length === 0);
    if (filter) {
      if (view && !view.files.length) filter.value = "";
      filter.hidden = !view || (view.files.length < 2 && !filter.value);
    }
    const branches = element("review-branches");
    branches.textContent = view
      ? view.source + (view.state === "local" ? "" : "  →  " + view.target)
      : t("正在读取分支…");
    branches.title = branches.textContent;
    element("review-state").textContent =
      view && view.state !== "local" && view.state !== "empty"
        ? states[view.state] + (view.commit ? " · " + view.commit.slice(0, 8) : "")
        : "";
    element("review-count").textContent = t("改动文件") + (view ? " · " + view.files.length : "");
    if (view) {
      for (const item of view.files) {
        const button = node("button");
        button.dataset.reviewFile = item.path;
        button.dataset.conflict = String(item.conflict);
        const code = item.status.trim();
        const mark = node("b", item.conflict ? "!" : code === "??" ? "A" : code);
        mark.className = mark.textContent === "A" ? "added" : code === "D" ? "deleted" : "";
        button.title = item.path;
        button.append(
          mark,
          node("span", item.path),
          node("small", item.pending && view.state !== "local" ? t("待提交") : ""),
        );
        button.onclick = () => void selectFile(item.path);
        files.append(button);
      }

      filterFiles();
      const visible = view.files.filter((item) =>
        item.path.toLowerCase().includes(filter?.value.trim().toLowerCase() ?? ""),
      );
      const first = visible.find((item) => item.path === path) ?? visible[0] ?? view.files[0];
      if (first) void selectFile(first.path);
      else
        patch.append(
          node("p", view.state === "local" ? t("主目录没有未提交的改动") : t("没有文件改动")),
        );
    }
    update();
  }
  async function load(keep = false) {
    const draft = keep ? message.value : undefined;
    if (!keep && filter) filter.value = "";
    const selected = chat()?.conversationId;
    display();
    if (draft !== undefined) message.value = draft;
    const current = generation;
    try {
      const snapshot = await api.snapshot();
      if (current !== generation) return;
      const head = snapshot.runs.find((run) => run.conversationId === selected);
      if (!head) throw new Error(t("会话已变化，请重新打开会话改动。"));
      data = snapshot;
      options(head.id);
      const view = await api.reviewChanges(session.value);
      if (current === generation) {
        const text = message.value;
        display(view);
        if (keep) {
          message.value = text;
          update();
        }
      }
    } catch (error) {
      if (current !== generation) return;
      failure = errorMessage(error);
      element("review-branches").textContent = t("无法读取改动");
      update();
    }
  }
  function options(id: string) {
    const local =
      data.runs.find((run) => !run.worktree && run.id === id) ??
      data.runs.find((run) => !run.worktree);
    const runs = data.runs.filter((run) => run.worktree || run === local);
    session.replaceChildren(
      ...runs.map((run) => {
        const label = run.removed ? t("已清理") : run.worktree ? t("工作树") : t("主目录");
        return new Option(
          label + " · " + (run.worktree ? chatTitle(run.conversationTitle) : t("共享改动")),
          run.id,
        );
      }),
    );
    session.value = currentSession = id;
  }
  async function submit() {
    if (!review || writing || apply.disabled) return;
    if (!confirming) {
      confirming = true;
      failure = "";
      update();
      return;
    }
    const { state, id, revision } = review;
    const root = chat()?.worktree?.root;
    writing = true;
    update();
    try {
      const view = await api.integrate(
        state === "pending"
          ? { id, revision, action: "commit", message: message.value }
          : state === "ready"
            ? { id, revision, action: "merge", choices: [...choices.values()] }
            : { id, revision, action: "cleanup" },
      );
      data = await api.snapshot();
      showSnapshot(data);
      if (root && view.state !== "removed") workbench.refreshAfterRun(root);
      if (state === "ready") workbench.refreshAfterRun(data.workspace?.root);
      options(id);
      writing = false;
      path = "";
      if (filter) filter.value = "";
      display(view);
    } catch (error) {
      failure = errorMessage(error);
      writing = false;
      confirming = false;
      update();
    }
  }
  const hasEdits = () => drafts.size > 0 || choices.size > 0;
  async function leave(next: () => void) {
    if (writing || !dialog.open) return;
    if (hasEdits()) {
      const ticket = generation;
      if (
        !(await confirmAction(
          t("放弃尚未合并的编辑？"),
          t("本次预览中的手动编辑和冲突选择会丢失。工作区文件不会改变。"),
          t("放弃改动"),
          { danger: true, cancel: t("继续编辑") },
        ))
      )
        return;
      if (ticket !== generation || writing || !dialog.open) return;
    }
    next();
  }
  session.onchange = () => {
    const next = session.value;
    session.value = currentSession;
    void leave(() => {
      session.value = next;
      path = "";
      void load();
    });
  };
  message.oninput = () => update();
  refresh.onclick = () => void leave(() => void load(true));
  apply.onclick = () => void submit();
  cancel.onclick = () => {
    confirming = false;
    update();
  };
  const requestClose = () => void leave(() => dialog.close());
  close.onclick = requestClose;
  dialog.oncancel = (event) => {
    // A cancel event is synchronous. Keep the review open until the user decides.
    event.preventDefault();
    requestClose();
  };
  dialog.onclose = () => {
    ++generation;
    clearPatch();
    choices.clear();
    drafts.clear();
  };
  git.onclick = () => {
    const head = chat();
    if (!head) return;
    void leave(() => {
      dialog.close();
      selectChat(head.conversationId);
      workbench.openGraph();
    });
  };
  const open = (snapshot: DesktopSnapshot, selected: string) => {
    data = snapshot;
    const head =
      data.runs.find((run) => run.conversationId === selected) ??
      data.runs.find((run) => run.worktree && !run.removed) ??
      data.runs[0];
    if (!head) return;
    options(head.id);
    path = "";
    dialog.showModal();
    void load();
  };
  open.hasEdits = () => dialog.open && hasEdits();
  open.isWriting = () => writing;
  return open;
}
