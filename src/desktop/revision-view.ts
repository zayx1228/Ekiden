import { t } from "../i18n.js";
import type { FilePreview } from "./contracts.js";
import { iconButton, node } from "./elements.js";
import { selectedArtifact } from "./annotation-view.js";
import type { RevisionMark } from "./revision-history.js";
import { renderArtifact, plainDocument } from "./artifact-view.js";
import type { ArtifactPosition } from "./artifact-navigation.js";
import { htmlPreview } from "./html-preview.js";
import { markdownDocumentBody } from "./markup.js";
import { sourceLanguage } from "./editor.js";
import { regionOnPage } from "./selection-region.js";

export function revisionContent(
  host: HTMLElement,
  path: string,
  file: FilePreview,
  state: ArtifactPosition,
  previous?: FilePreview,
) {
  if (file.kind === "unavailable") {
    host.append(node("p", file.reason));
  } else if (file.kind === "image") {
    const img = node("img");
    img.className = "project-image";
    img.alt = path;
    img.src = file.src;
    host.append(img);
  } else if (file.kind === "text" && !/\.(?:csv|tsv)$/i.test(path)) {
    const language = sourceLanguage(path)?.label;
    if (language === "Markdown") {
      const { article, images } = markdownDocumentBody(file.text);
      for (const el of article.querySelectorAll<HTMLElement>("[data-document-image]")) {
        el.textContent = images[Number(el.dataset.documentImage)]?.alt || t("图片");
      }
      host.append(article);
    } else if (language === "HTML") {
      const result = htmlPreview(file.text);
      host.append(result.ok ? result.element : node("pre", file.text));
    } else if (/\.txt$/i.test(path)) host.append(plainDocument(file.text));
    else host.append(node("pre", file.text));
  } else {
    return renderArtifact(host, path, file, state, previous);
  }
  return;
}

export function compareRevisions(
  path: string,
  before: FilePreview | undefined,
  after: FilePreview | undefined,
  location: ArtifactPosition,
  marks?: readonly RevisionMark[],
  commit?: string,
) {
  let mark = marks?.at(-1);
  if (!before && !after) throw new Error(t("未找到对应提交里的文件。"));
  const dialog = node("dialog");
  dialog.className = "revision-dialog";
  const header = node("header");
  const title = node("h2", mark?.label ?? path);
  title.title = path;
  header.append(title);
  if (marks && marks.length > 1) {
    const choice = node("select");
    choice.ariaLabel = t("选择圈改区域");
    choice.replaceChildren(
      ...marks.map(
        (m, i) => new Option(i + 1 + " · " + m.label + " · " + m.comment.slice(0, 60), String(i)),
      ),
    );
    choice.value = String(marks.length - 1);
    choice.onchange = () => {
      mark = marks[Number(choice.value)];
      if (!mark) return;
      location = mark.position;
      draw();
    };
    header.append(choice);
  }
  header.append(iconButton(t("关闭"), "X", () => dialog.close()));
  const columns = node("div");
  columns.className = "revision-columns";
  const releases: (() => void)[] = [];
  let scope = new AbortController();
  const comment = node("p");
  comment.className = "revision-request";
  function mount(file: FilePreview, label: string, mark?: RevisionMark) {
    const column = node("section");
    const name = node("div");
    name.className = "revision-label";
    name.append(
      node("strong", label),
      node("code", file.kind !== "unavailable" ? file.revision?.slice(0, 10) : ""),
    );
    const host = node("div");
    host.className = "revision-body";
    column.append(name, host);
    columns.append(column);
    const state = { ...location };
    const dispose = revisionContent(host, path, file, state, file === after ? before : undefined);
    if (dispose) releases.push(dispose);
    if (!mark) return;
    const highlight = node("div");
    highlight.className = "revision-region";
    highlight.hidden = true;
    let target: HTMLElement | undefined,
      scrolled = false;
    const place = () => {
      if (!dialog.open || !column.isConnected) return;
      const current = selectedArtifact(host);
      if (
        !current ||
        !current.offsetWidth ||
        state.index !== mark.position.index ||
        state.row !== mark.position.row ||
        state.column !== mark.position.column
      ) {
        highlight.hidden = true;
        return;
      }
      if (current !== target) {
        if (target) observer.unobserve(target);
        target = current;
        observer.observe(target);
      }
      const box = regionOnPage(mark.region, current.getBoundingClientRect());
      const frame = column.getBoundingClientRect();
      if (box.width <= 0 || box.height <= 0) return;
      if (!scrolled) {
        const parent = current.closest<HTMLElement>(".sheet-viewport,.pdf-scroll") ?? host;
        const viewport = parent.getBoundingClientRect();
        scrolled = true;
        parent.scrollBy(
          box.x + box.width / 2 - viewport.left - viewport.width / 2,
          box.y + box.height / 2 - viewport.top - viewport.height / 2,
        );
        requestAnimationFrame(place);
        return;
      }
      const clip = current.closest<HTMLElement>(".sheet-viewport,.pdf-scroll,.slide-stage") ?? host;
      const visible = clip.getBoundingClientRect();
      highlight.hidden = false;
      Object.assign(highlight.style, {
        left: box.x - frame.left + "px",
        top: box.y - frame.top + "px",
        width: box.width + "px",
        height: box.height + "px",
        clipPath:
          "inset(" +
          [
            visible.top - box.y,
            box.x + box.width - visible.right,
            box.y + box.height - visible.bottom,
            visible.left - box.x,
          ]
            .map((n) => Math.max(-2, n) + "px")
            .join(" ") +
          ")",
      });
    };
    column.append(highlight);
    const observer = new ResizeObserver(place);
    observer.observe(host);
    const changes = new MutationObserver(place);
    changes.observe(host, { childList: true, subtree: true });
    host.addEventListener("scroll", place, { capture: true, signal: scope.signal });
    releases.push(() => {
      changes.disconnect();
      observer.disconnect();
    });
  }
  function release() {
    scope.abort();
    for (const dispose of releases.splice(0)) dispose();
  }
  function draw() {
    release();
    scope = new AbortController();
    title.textContent = mark?.label ?? path;
    dialog.ariaLabel = title.textContent;
    comment.textContent = mark?.comment ?? "";
    columns.replaceChildren();
    if (before) mount(before, after ? t("修改前") : t("删除前"), mark);
    if (after) mount(after, commit ? t("本次提交 · {0}", commit.slice(0, 8)) : t("当前版本"), mark);
    if (columns.childElementCount === 1) dialog.classList.add("single");
  }
  dialog.append(header);
  if (mark) dialog.append(comment);
  dialog.append(columns);
  if (mark)
    dialog.append(node("small", t("标记对应原选区的相对位置。内容重新排版后，请以实际效果为准。")));
  draw();
  dialog.onclose = () => {
    release();
    dialog.remove();
  };
  document.body.append(dialog);
  dialog.showModal();
}
