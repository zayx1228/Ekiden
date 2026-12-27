/// <reference lib="dom" />
import { t } from "../i18n.js";
import type { CruiseInbox, CruiseNote, NoteChange } from "../cruise-inbox.js";
import { selectableSuggestions } from "../suggestion-filter.js";
import type { DesktopApi, DesktopCruise } from "./contracts.js";
import { actionButton, element, iconButton, node } from "./elements.js";
import { suggestionOrigin } from "./cruise-records.js";
import { errorMessage } from "./ui-text.js";

export function noteLabel(kind: CruiseNote["kind"]) {
  return { task: t("优先处理"), constraint: t("遵守约束"), skip: t("跳过事项") }[kind];
}

export function mountCruiseInbox(
  api: DesktopApi,
  refresh: () => void,
  plan: (task: string, runId: string) => void,
) {
  const box = element<HTMLDetailsElement>("cruise-inbox");
  const title = element("note-summary");
  const list = element("note-list");
  const form = element<HTMLFormElement>("note-form");
  const input = element<HTMLInputElement>("note-text");
  const kind = element<HTMLSelectElement>("note-kind");
  const error = element("note-error");
  const submit = element<HTMLButtonElement>("note-add");
  let id: string | undefined;
  let latest: DesktopCruise | undefined;
  let state: CruiseInbox | undefined;
  let accepting = false;
  let busy = false;
  let generation = 0;

  function clear() {
    generation++;
    accepting = busy = false;
    id = state = latest = undefined;
    box.hidden = error.hidden = true;
    box.open = false;
    list.replaceChildren();
    kind.value = "task";
    input.value = "";
  }
  function lock() {
    submit.disabled = busy || !input.value.trim() || !accepting;
    input.disabled = kind.disabled = busy || !accepting;
    list.inert = busy;
  }
  function copyButton(value: string) {
    const request = generation;
    return iconButton(
      t("复制"),
      "Copy",
      () =>
        void api.copy(value).catch((reason) => {
          if (request !== generation) return;
          error.hidden = false;
          error.textContent = errorMessage(reason);
        }),
    );
  }
  async function change(value: NoteChange) {
    if (busy || !accepting) return;
    const request = generation;
    const focused = document.activeElement;
    const refocus =
      focused instanceof HTMLButtonElement && list.contains(focused)
        ? focused.dataset.control
        : undefined;
    busy = true;
    error.hidden = true;
    lock();
    try {
      const next = await api.changeCruiseNote(value);
      if (request !== generation) return;
      if (value.action === "add") input.value = "";
      if (!state || state.version <= next.version) state = next;
      render();
    } catch (reason) {
      if (request === generation) {
        error.hidden = false;
        error.textContent = errorMessage(reason);
        refresh();
      }
    } finally {
      if (request === generation) {
        busy = false;
        lock();
        if (value.action === "add" && !input.disabled) input.focus();
        else if (refocus && document.activeElement === document.body && box.open && !box.hidden) {
          const button = [...list.querySelectorAll("button")].find(
            (item) => item.dataset.control === refocus,
          );
          (button ?? title).focus({ preventScroll: true });
        }
      }
    }
  }
  function render() {
    if (!id || !state || !latest) return;
    const { items, version, suggestions = [] } = state;
    const first = accepting
      ? selectableSuggestions({ instructions: items, candidates: suggestions })[0]
      : undefined;
    const pending = items.filter((item) => !item.held && !item.round);
    const cruiseId = id;
    box.hidden = !accepting && !items.length && !suggestions.length && !input.value;
    form.hidden = !accepting;
    title.textContent = accepting
      ? items.length
        ? t("下一轮待办 · {0}", items.length)
        : t("给下一轮留言")
      : pending.length
        ? t("还有 {0} 条未进入下一轮", pending.length)
        : t("巡航中的补充要求");
    if (suggestions.length) {
      title.textContent = t("待办和建议 · {0}", items.length + suggestions.length);
      if (first) {
        const preview = node("span", t("待评估 · {0}", first.objective));
        preview.className = "next-preview";
        preview.title = suggestionOrigin(first) + " · " + first.evidence;
        title.append(preview);
      }
    }
    element("note-hint").textContent = suggestions.length
      ? accepting
        ? t("下一轮会先看你的要求，再评估建议。建议最多保留三轮。")
        : t("本趟不再接收待办。建议仅供参考，可以复制到新任务。")
      : accepting
        ? t("每轮按顺序交给 Agent 一项任务。约束和排除项持续生效。")
        : t("本趟不再接收待办。可以复制未完成的内容。");
    const shown = items.map(({ id, kind, text, held, round }, i) => {
      const row = node("li");
      const status = node(
        "small",
        noteLabel(kind) +
          " · " +
          (held
            ? t("已暂跳")
            : round
              ? t("第 {0} 轮纳入", round)
              : accepting
                ? t("待纳入")
                : t("未纳入")),
      );
      const body = node("div");
      body.append(status, node("span", text));
      row.classList.toggle("on-hold", held);
      row.append(body);
      const run = (action: "up" | "down" | "hold" | "restore" | "remove") => () =>
        void change({ action, cruiseId, version, id });
      if (accepting) {
        const up = iconButton(t("提高优先级"), "ArrowUp", run("up"));
        const down = iconButton(t("降低优先级"), "ArrowDown", run("down"));
        const delivered = kind === "task" && !!round;
        up.disabled = i === 0 || delivered;
        down.disabled = i === items.length - 1 || delivered;
        row.append(
          up,
          down,
          iconButton(
            held || delivered ? t("重新排队") : t("暂时跳过"),
            held || delivered ? "Play" : "Pause",
            run(held || delivered ? "restore" : "hold"),
          ),
          iconButton(round ? t("从下一轮移除") : t("撤回待办"), "X", run("remove")),
        );
      } else row.append(copyButton(text));
      return row;
    });
    for (const item of suggestions) {
      const row = node("li");
      const body = node("div");
      const status = item.held ? t("已暂跳") : item.pinned ? t("优先考虑") : t("建议");
      body.append(
        node("small", status + " · " + suggestionOrigin(item)),
        node("span", item.objective),
        node("small", item.evidence),
      );
      body.title = [...item.acceptanceCriteria, ...item.files, item.commit.slice(0, 8)].join("\n");
      row.classList.toggle("on-hold", !!item.held);
      row.append(body);
      if (accepting) {
        const edit = (action: "prioritize" | "defer" | "reconsider") => () =>
          void change({ action, cruiseId, version, id: item.id });
        if (!item.held) {
          const pin = iconButton(
            item.pinned ? t("取消优先") : t("优先考虑"),
            "Pin",
            edit(item.pinned ? "reconsider" : "prioritize"),
          );
          pin.dataset.control = "pin-" + item.id;
          pin.setAttribute("aria-pressed", String(!!item.pinned));
          row.append(pin);
        }
        const toggle = iconButton(
          item.held ? t("重新排队") : t("暂时跳过"),
          item.held ? "Play" : "Pause",
          edit(item.held ? "reconsider" : "defer"),
        );
        toggle.dataset.control = "hold-" + item.id;
        row.append(toggle);
      } else {
        row.append(
          copyButton(
            [item.objective, item.evidence, ...item.acceptanceCriteria, ...item.files].join("\n"),
          ),
        );
      }
      shown.push(row);
    }
    if (!accepting && input.value.trim()) {
      const unsent = node("li");
      const body = node("div");
      body.append(node("small", t("未发送")), node("span", input.value));
      unsent.append(body);
      shown.push(unsent);
    }
    if (
      !accepting &&
      pending.length &&
      latest &&
      latest.status !== "running" &&
      !latest.stage?.waiting &&
      !latest.locked
    ) {
      const run = latest.runId;
      const add = node("li");
      add.append(
        actionButton(
          t("把未纳入的要求带到下一趟"),
          () =>
            plan(pending.map((item) => noteLabel(item.kind) + " · " + item.text).join("\n"), run),
          "button mini",
          "Flag",
        ),
      );
      shown.push(add);
    }
    list.replaceChildren(...shown);
    lock();
  }
  input.oninput = lock;
  form.onsubmit = (event) => {
    event.preventDefault();
    if (!id || !state || submit.disabled) return;
    void change({
      action: "add",
      version: state.version,
      cruiseId: id,
      kind: kind.value as CruiseNote["kind"],
      text: input.value.trim(),
    });
  };
  function update(current?: DesktopCruise, browsing?: string) {
    // Filtered pages have no live checkpoint. Hide controls until the first
    // page returns, but retain this cruise's unsent text, kind and open state.
    if (!current && id && browsing === id) {
      latest = undefined;
      accepting = false;
      box.hidden = true;
      lock();
      return;
    }
    if (!current || current.cruiseId !== id) clear();
    if (!current) return;
    const changed =
      latest?.locked !== current.locked ||
      latest?.runId !== current.runId ||
      latest?.status !== current.status ||
      latest?.stage?.waiting !== current.stage?.waiting;
    latest = current;
    const next = current.inbox;
    if (!next && !id) return;
    id = current.cruiseId;
    if (!changed && state && next && state.version >= next.version && accepting === next.accepting)
      return;
    if (next && (!state || next.version >= state.version)) state = next;
    if (!next && state) state = { version: state.version, items: [] };
    accepting = !!next?.accepting;
    render();
  }
  return { update, clear, languageChanged: render };
}
