import { t } from "../i18n.js";
import type { ClipBounds, DesktopApi, DraftClip, PreviewClip, FilePreview } from "./contracts.js";
import { actionButton, element, iconButton, node } from "./elements.js";
import { errorMessage } from "./ui-text.js";
import { overlap, pixelBounds, relativeRegion, selectedRegion } from "./selection-region.js";
import { RevisionHistory } from "./revision-history.js";
import type { ArtifactPosition } from "./artifact-navigation.js";

export interface Markup {
  key: string;
  attach: (clip: DraftClip, text: string) => void;
}
export function selectedArtifact(host: HTMLElement) {
  return host.querySelector<HTMLElement>("[data-artifact],.project-image,.document,.html-preview");
}

function visibleArea(target: HTMLElement) {
  let region = overlap(target.getBoundingClientRect(), {
    x: 0,
    y: 0,
    width: innerWidth,
    height: innerHeight,
  });
  for (let el = target.parentElement; el && region; el = el.parentElement) {
    const css = getComputedStyle(el);
    if (css.overflowX === "visible" && css.overflowY === "visible") continue;
    const rect = el.getBoundingClientRect();
    region = overlap(region, {
      x: rect.left + el.clientLeft,
      y: rect.top + el.clientTop,
      width: el.clientWidth,
      height: el.clientHeight,
    });
  }
  // Exclude the sticky toolbar when the document scrolls beneath it.
  const header = target.closest("#file-panel")?.querySelector<HTMLElement>(":scope > .panel-bar");
  if (region && header && getComputedStyle(header).position === "sticky") {
    const top = header.getBoundingClientRect().bottom;
    region = overlap(region, { x: 0, y: top, width: innerWidth, height: innerHeight - top });
  }
  return region && pixelBounds(region);
}

function clipCaption(target: HTMLElement, bounds: ClipBounds) {
  const selected = Array.from(
    target.querySelectorAll<HTMLElement>("[data-cell],[data-paragraph]"),
  ).filter((item) => overlap(item.getBoundingClientRect(), bounds));
  const part = (item?: HTMLElement) =>
    item?.dataset.cell ?? (item?.dataset.paragraph ? "¶" + item.dataset.paragraph : "");
  const from = part(selected[0]),
    to = part(selected.at(-1));
  const address = from && (from === to ? from : from + "–" + to);
  const page = [target.dataset.artifact, address].filter(Boolean).join(" · ");
  return page.replace(/\p{Cc}/gu, " ").slice(0, 160);
}

function position(el: HTMLElement, rect: ClipBounds) {
  el.style.left = rect.x + "px";
  el.style.top = rect.y + "px";
  el.style.width = rect.width + "px";
  el.style.height = rect.height + "px";
}

function cropImage(src: string, label: string) {
  const img = node("img");
  img.alt = label;
  img.src = src;
  img.className = "crop-image";
  return img;
}
function clipDialog(title: string) {
  const dialog = node("dialog");
  dialog.className = "clip-dialog";
  const header = node("header");
  const close = iconButton(t("关闭"), "X", () => dialog.close());
  const name = node("h2", title);
  name.title = title;
  header.append(name, close);
  dialog.append(header);
  dialog.onclose = () => dialog.remove();
  document.body.append(dialog);
  return dialog;
}

export function draftClips(
  clips: DraftClip[] | undefined,
  busy: boolean,
  remove: (id: string) => void,
) {
  const host = element("draft-clips");
  const list = clips ?? [];
  const key = JSON.stringify([t("圈改"), busy, list.map((clip) => [clip.id, clip.share])]);
  if (host.dataset.key === key) return;
  host.dataset.key = key;
  host.hidden = !list.length;
  host.replaceChildren();
  for (const clip of list) {
    const group = node("div");
    const button = actionButton(
      "",
      () => {
        const dialog = clipDialog(clip.label);
        dialog.append(
          cropImage(clip.src, clip.label),
          node(
            "p",
            clip.share
              ? t("将附上这张选区截图，仅供本轮 Agent 读取。")
              : t("仅发送位置和文件版本，不附截图。"),
          ),
        );
        dialog.showModal();
      },
      "clip-link",
    );
    button.append(cropImage(clip.src, clip.label), node("span", clip.label));
    button.title = clip.share ? t("附截图") : t("仅位置");
    const forget = iconButton(t("移除选区"), "X", () => remove(clip.id));
    forget.disabled = busy;
    group.append(button, forget);
    host.append(group);
  }
}

function compose(clip: DraftClip, accept: (text: string, share: boolean) => void) {
  const dialog = clipDialog(clip.label);
  const comment = node("textarea");
  comment.rows = 3;
  comment.maxLength = 2000;
  comment.placeholder = t("希望怎样改？也可以直接问这个区域的问题。");
  comment.ariaLabel = t("圈改要求");
  const option = node("label");
  const share = node("input");
  share.type = "checkbox";
  option.append(share, t("附上选区截图，供本轮 Agent 读取"));
  const footer = node("footer");
  const issue = node("p");
  issue.hidden = true;
  issue.setAttribute("role", "alert");
  const submit = actionButton(
    t("加入对话草稿"),
    () => {
      if (!comment.value.trim()) return;
      try {
        accept(comment.value.trim(), share.checked);
        dialog.close();
      } catch (error) {
        issue.hidden = false;
        issue.textContent = errorMessage(error);
      }
    },
    "primary",
  );
  submit.disabled = true;
  comment.oninput = () => {
    submit.disabled = !comment.value.trim();
  };
  comment.onkeydown = (event) => {
    if (event.key === "Enter" && !event.isComposing && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      submit.click();
    }
  };
  footer.append(
    actionButton(t("取消"), () => dialog.close()),
    submit,
  );
  dialog.append(
    cropImage(clip.src, clip.label),
    comment,
    option,
    node("small", t("会附带文件名、版本和选区位置。发送前可以移除，关闭窗口会清空选区。")),
    issue,
    footer,
  );
  dialog.showModal();
  comment.focus();
}

export function annotations(
  api: DesktopApi,
  host: HTMLElement,
  context: () => Markup,
  notice: (message: string, error?: boolean) => void,
  added: () => void,
) {
  const trigger = element<HTMLButtonElement>("mark-region");
  const recent = new RevisionHistory();
  let cancel: (() => void) | undefined;
  let stamp = 0;
  function reset() {
    ++stamp;
    cancel?.();
    trigger.hidden = true;
    trigger.disabled = false;
    trigger.onclick = null;
  }
  function bind(
    root: string,
    path: string,
    file: Exclude<FilePreview, { kind: "unavailable" }>,
    positionValue: ArtifactPosition,
  ) {
    reset();
    const revision = file.revision;
    if (!revision) return;
    const current = stamp;
    trigger.hidden = false;
    trigger.onclick = () => {
      if (cancel) {
        cancel();
        return;
      }
      const target = selectedArtifact(host);
      const viewport = target && visibleArea(target);
      if (!target || !viewport || viewport.width < 6 || viewport.height < 6) {
        notice(t("预览尚未就绪。请在内容显示后重试。"), true);
        return;
      }
      const frame = target.getBoundingClientRect();
      const key = context().key;
      const origin = { ...positionValue };
      const mask = node("div");
      mask.className = "mark-mask";
      mask.tabIndex = 0;
      mask.ariaLabel = t("拖动或单击框选，按回车选中可见区域，Esc 取消。");
      position(mask, viewport);
      const tip = node("span", t("拖动或单击框选 · Esc 取消"));
      const box = node("div");
      box.hidden = true;
      mask.append(tip, box);
      document.body.append(mask);
      trigger.setAttribute("aria-pressed", "true");
      const scope = new AbortController();
      const stop = () => {
        // Removing the focused overlay also fires blur synchronously.
        mask.onblur = null;
        mask.remove();
        trigger.setAttribute("aria-pressed", "false");
        scope.abort();
        cancel = undefined;
      };
      cancel = stop;
      const finish = async (bounds: ClipBounds) => {
        stop();
        trigger.disabled = true;
        try {
          // Wait for the overlay to leave the compositor before taking the crop.
          await new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          );
          if (current !== stamp || !target.isConnected || context().key !== key) return;
          const now = target.getBoundingClientRect();
          if (
            (["x", "y", "width", "height"] as const).some(
              (field) => Math.abs(now[field] - frame[field]) > 0.5,
            )
          )
            throw new Error(t("选区已移出视图，请重新框选。"));
          for (const x of [
            bounds.x + 1,
            bounds.x + bounds.width / 2,
            bounds.x + bounds.width - 1,
          ]) {
            for (const y of [
              bounds.y + 1,
              bounds.y + bounds.height / 2,
              bounds.y + bounds.height - 1,
            ]) {
              if (!target.contains(document.elementFromPoint(x, y)))
                throw new Error(t("选区被遮挡，请重新框选。"));
            }
          }
          const page = clipCaption(target, bounds);
          const input: PreviewClip = {
            root,
            path,
            revision,
            bounds,
            region: relativeRegion(bounds, frame),
            page,
          };
          const { id, src } = await api.captureClip(input);
          if (current !== stamp || context().key !== key) return;
          const label = [path.split("/").at(-1), page].filter(Boolean).join(" · ");
          compose({ id, src, label, share: false }, (comment, share) => {
            const destination = context();
            if (current !== stamp || destination.key !== key)
              throw new Error(t("当前会话已切换，请重新框选。"));
            destination.attach({ id, src, label, share }, comment);
            recent.add(path, file, { id, position: origin, label, comment, region: input.region });
            added();
          });
        } catch (error) {
          if (current === stamp) notice(errorMessage(error), true);
        } finally {
          if (current === stamp) trigger.disabled = false;
        }
      };
      mask.onkeydown = (event) => {
        if (event.key === "Enter" || event.key === "Escape" || event.key === "Tab") {
          event.preventDefault();
          if (event.key === "Enter") void finish(viewport);
          else {
            stop();
            trigger.focus();
          }
        }
      };
      mask.onblur = stop;
      window.addEventListener("resize", stop, { signal: scope.signal });
      window.addEventListener("scroll", stop, { capture: true, signal: scope.signal });
      let start: { x: number; y: number } | undefined;
      const selected = (event: PointerEvent) =>
        start && selectedRegion(viewport, start, { x: event.clientX, y: event.clientY });
      mask.onpointerdown = (event) => {
        if (!event.isPrimary || event.button !== 0) {
          stop();
          return;
        }
        event.preventDefault();
        mask.setPointerCapture(event.pointerId);
        tip.hidden = true;
        start = { x: event.clientX, y: event.clientY };
      };
      mask.onpointermove = (event) => {
        const rect = selected(event);
        box.hidden = !rect;
        if (rect) position(box, { ...rect, x: rect.x - viewport.x, y: rect.y - viewport.y });
      };
      mask.onpointercancel = stop;
      mask.onpointerup = (event) => {
        const rect = selected(event);
        if (rect) void finish(rect);
        else stop();
      };
      mask.focus({ preventScroll: true });
    };
  }
  return {
    bind,
    reset,
    clear: () => {
      reset();
      recent.clear();
    },
    recent,
    forget: (path: string) => recent.forget(path),
  };
}
