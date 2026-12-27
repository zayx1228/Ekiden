/// <reference lib="dom" />
import { t } from "../i18n.js";
import type { DesktopApi } from "./contracts.js";
import { dataLiterals } from "../data-literals.js";
import type { DataView } from "../data-references.js";
import { showSources, sourceNotice, type SourceHost } from "./link-view.js";
import { actionButton } from "./elements.js";
import { errorMessage } from "./ui-text.js";

function undecorate(container: HTMLElement) {
  const changed = new Set<Node>();
  for (const match of container.querySelectorAll(".source-fact")) {
    if (match.parentNode) changed.add(match.parentNode);
    match.replaceWith(match.textContent ?? "");
  }
  for (const parent of changed) parent.normalize();
}

function decorate(container: HTMLElement, view: DataView, open: (id: string) => void) {
  const { target } = view;
  if (!target) return;
  const slide = container.querySelector<HTMLElement>(".slide-stage .slide-paper");
  const text = slide ?? container.querySelector<HTMLElement>(".document");
  if (!text) return;
  const page = slide ? Number(slide.dataset.slide) : undefined;
  const facts = target.facts.filter((f) => !page || f.page === page);
  const links = view.rows.filter(
    (r) => r.target === target.path && r.revision === target.revision && (!page || r.page === page),
  );
  if (!links.length) return;
  const walker = document.createTreeWalker(text, NodeFilter.SHOW_TEXT);
  type Point = { el: Text; start: number };
  const candidates = new Map<string, Point[]>();
  const counts = new Map<string, number>();
  for (const link of links) candidates.set(link.value, []);
  for (const fact of facts) counts.set(fact.value, (counts.get(fact.value) ?? 0) + 1);
  // Tokenize each text node once regardless of the number of source links.
  let scanned = 0;
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (n.parentElement?.closest("code,pre,a,button")) continue;
    const el = n as Text;
    for (const { value, start } of dataLiterals(el.data)) {
      if (++scanned > 8000) return;
      candidates.get(value)?.push({ el, start });
    }
  }
  const anchors = new Map<Text, { start: number; id: string; value: string }[]>();
  for (const link of links) {
    const f = target.facts[link.index];
    if (!f || f.value !== link.value) continue;
    const locations = candidates.get(f.value)!;
    const matches =
      counts.get(f.value) === 1
        ? locations
        : locations.filter(({ el, start }) => {
            if (!f.left && !f.right) return false;
            return (
              el.data.endsWith(f.left, start) && el.data.startsWith(f.right, start + f.value.length)
            );
          });
    if (matches.length !== 1) continue;
    const { el, start } = matches[0]!;
    const group = anchors.get(el) ?? [];
    group.push({ start, id: link.id, value: f.value });
    anchors.set(el, group);
  }
  for (const [el, marks] of anchors) {
    const fragment = document.createDocumentFragment();
    let last = 0;
    for (const mark of marks.sort((a, b) => a.start - b.start)) {
      if (mark.start < last) continue;
      const button = actionButton(mark.value, () => open(mark.id), "source-fact");
      button.title = t("查看数据来源");
      fragment.append(el.data.slice(last, mark.start), button);
      last = mark.start + mark.value.length;
    }
    fragment.append(el.data.slice(last));
    el.replaceWith(fragment);
  }
}

export function mountSources(api: DesktopApi, preview: HTMLElement, host: SourceHost) {
  const action = document.getElementById("file-sources") as HTMLButtonElement | null;
  const notice = document.getElementById("source-notice") as HTMLButtonElement | null;
  if (!action || !notice || !api.dataStamp || api.inScenario) return;
  let root: string | undefined;
  let active: { path: string; revision: string } | undefined;
  let observer: MutationObserver | undefined;
  let generation = 0;
  let stamp: string | undefined;
  let progress = false;
  let trailing = false;
  let current: DataView | undefined;
  function update() {
    if (!root) return;
    const cwd = root;
    notice!.textContent = current ? sourceNotice(current.rows) : "";
    notice!.hidden = !notice!.textContent;
    notice!.onclick = () => showSources(api, cwd, local);
    action!.hidden = !active;
    if (!active) return;
    const { path, revision } = active;
    const open = (id?: string) => showSources(api, cwd, local, path, id);
    action!.onclick = () => open();
    const dirty = current?.rows.some((r) => r.target === path && (r.error || r.value !== r.next));
    action!.dataset.changed = String(!!dirty);
    observer?.disconnect();
    undecorate(preview);
    const data = current;
    if (!data || data.target?.revision !== revision || data.target.path !== path) return;
    const paint = () => decorate(preview, data, open);
    paint();
    const stage = preview.querySelector(".slide-stage");
    if (stage) {
      observer = new MutationObserver(paint);
      observer.observe(stage, { childList: true });
    }
  }
  const local: SourceHost = {
    valid: host.valid,
    updated(cwd, files) {
      host.updated(cwd, files);
      if (root === cwd) refresh();
    },
  };
  async function poll() {
    if (!root) return;
    if (progress) {
      trailing = true;
      return;
    }
    progress = true;
    const cwd = root;
    const ticket = generation;
    try {
      const next = await api.dataStamp(cwd);
      if (ticket !== generation || stamp === next) return;
      const target = active?.path;
      const data = next
        ? await api.linkedData({
            action: "inspect",
            root: cwd,
            onlyLinked: true,
            ...(target && { target }),
          })
        : undefined;
      if (ticket !== generation) return;
      stamp = next;
      current = data;
      update();
    } catch (error) {
      if (ticket !== generation) return;
      notice!.textContent = errorMessage(error);
      notice!.hidden = false;
    } finally {
      progress = false;
      if (trailing) {
        trailing = false;
        void poll();
      }
    }
  }
  function refresh() {
    stamp = undefined;
    generation++;
    void poll();
  }
  function reset() {
    observer?.disconnect();
    observer = undefined;
    active = undefined;
    action!.hidden = true;
    generation++;
  }
  window.setInterval(() => {
    if (!document.hidden) void poll();
  }, 12_000);
  window.addEventListener("focus", () => void poll());
  return {
    reset,
    refresh,
    update,
    project(next?: string) {
      reset();
      root = next;
      current = undefined;
      notice!.hidden = true;
      refresh();
    },
    bind(path: string, revision: string) {
      if (!/\.(?:md|markdown|pptx)$/i.test(path) || /^Inputs\//i.test(path)) return;
      active = { path, revision };
      update();
      refresh();
    },
  };
}
