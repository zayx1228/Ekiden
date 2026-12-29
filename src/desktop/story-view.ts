/// <reference lib="dom" />
import { t } from "../i18n.js";
import { cruiseTitle } from "./cruise-records.js";
import type { CruiseBrief, DesktopApi, FilePreview, GitFileStat } from "./contracts.js";
import { renderDiff } from "./diff-navigation.js";
import { sheet } from "./sheet.js";
import { actionButton, icon, iconButton, node } from "./elements.js";
import { errorMessage } from "./ui-text.js";
import { stepName, issueText } from "./scenario-steps.js";
import {
  highlights,
  partOfFrame,
  presentable,
  shortStory,
  storyboard,
  type Scene,
} from "./storyboard.js";
import { revisionContent } from "./revision-view.js";

type Plan = (task: string, runId?: string) => void;

// Read only committed artifacts and stored evidence. A working-tree preview
// could silently show changes that happened after this cruise.
export function playResults(
  report: CruiseBrief,
  api: DesktopApi,
  root: string,
  plan?: Plan,
  runId?: string,
) {
  const { dialog, body, footer, status } = sheet(t("成果演示"));
  dialog.classList.add("story");
  const heading = node("div");
  heading.className = "story-heading";
  const title = node("strong");
  const detail = node("small");
  const length = node("select");
  length.hidden = true;
  length.className = "story-length";
  length.ariaLabel = t("播放范围");
  const file = node("select");
  file.ariaLabel = t("查看此轮的其他文件");
  file.hidden = true;
  const text = node("div");
  text.append(title, detail);
  heading.append(text, length, file);
  const frame = node("div");
  frame.className = "story-frame";
  const screen = node("div");
  screen.className = "revision-columns";
  frame.append(screen);
  body.append(heading, frame);
  let scenes: Scene[] = [];
  let index = 0;
  let generation = 0;
  let timeout: number | undefined;
  let playing = !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  let loading = true;
  let subject = "";
  let markers: (() => string)[] = [];
  const releases: (() => void)[] = [];
  function reset() {
    generation++;
    window.clearTimeout(timeout);
    releases.splice(0).forEach((dispose) => dispose());
    screen.replaceChildren();
    markers = [];
    status.textContent = "";
  }
  const back = iconButton(t("上一步"), "ChevronLeft", () => seek(index - 1));
  const next = iconButton(t("下一步"), "ChevronRight", () => seek(index + 1));
  const toggle = iconButton(t("暂停回放"), "Pause", () => {
    if (!playing && index === scenes.length - 1) {
      playing = true;
      void draw(0);
    } else pause(playing);
  });
  const range = node("input");
  range.type = "range";
  range.min = "0";
  range.value = "0";
  range.ariaLabel = t("演示进度");
  let scrub: number | undefined;
  range.oninput = () => {
    pause();
    window.clearTimeout(scrub);
    comment.disabled = true;
    count.textContent = range.valueAsNumber + 1 + " / " + scenes.length;
    scrub = window.setTimeout(() => void draw(range.valueAsNumber), 100);
  };
  const count = node("small");
  const comment = actionButton(t("圈出要改的地方"), edit, "button", "Scan");
  footer.append(back, toggle, next, range, count);
  if (plan) footer.append(comment);
  const controls = Array.from(footer.children);
  function pause(stop = true) {
    playing = !stop;
    window.clearTimeout(timeout);
    toggle.ariaLabel = toggle.title = playing
      ? t("暂停回放")
      : index === scenes.length - 1
        ? t("重新播放")
        : t("继续回放");
    toggle.replaceChildren(icon(playing ? "Pause" : "Play"));
    if (!playing || loading) return;
    timeout = window.setTimeout(
      () => {
        if (!dialog.open) return;
        if (index === scenes.length - 1) pause();
        else void draw(index + 1);
      },
      Math.max(2500, Math.min(8500, 60_000 / scenes.length)),
    );
  }
  const visibility = () => {
    if (document.hidden) pause();
  };
  document.addEventListener("visibilitychange", visibility);
  dialog.addEventListener(
    "close",
    () => {
      reset();
      window.clearTimeout(scrub);
      document.removeEventListener("visibilitychange", visibility);
    },
    { once: true },
  );
  screen.addEventListener("pointerdown", () => pause());
  screen.addEventListener("wheel", () => pause(), { passive: true });
  screen.addEventListener("focusin", () => pause());
  file.onchange = () => {
    pause();
    void draw(index, file.value);
  };
  function seek(to: number) {
    pause();
    void draw(to);
  }
  function column(label: string) {
    const pane = node("section");
    const caption = node("div", label);
    caption.className = "revision-label";
    const host = node("div");
    host.className = "revision-body";
    pane.append(caption, host);
    screen.append(pane);
    return host;
  }
  function render(path: string, label: string, content: FilePreview, prior?: FilePreview) {
    const host = column(label);
    const where = { index: 0, column: 0, row: 0 };
    const dispose = revisionContent(host, path, content, where, prior);
    if (dispose) releases.push(dispose);
    markers.push(() =>
      [
        label,
        (content.kind === "pdf" || (content.kind === "office" && content.format === "pptx")) &&
          t("第 {0} 页", where.index + 1),
        ((content.kind === "office" && content.format === "xlsx") || /\.csv$/i.test(path)) &&
          t("第 {0} 张表", where.index + 1),
        host.scrollTop > 0 && t("向下滚动 {0} 像素", Math.round(host.scrollTop)),
      ]
        .filter(Boolean)
        .join(" · "),
    );
  }

  let recording: Awaited<ReturnType<DesktopApi["scenario"]>> | undefined;
  let cached: { commit: string; files: GitFileStat[] } | undefined;
  async function draw(to: number, choice?: string) {
    const scene = scenes[to];
    if (!scene || !dialog.open) return;
    window.clearTimeout(scrub);
    reset();
    const ticket = generation;
    const current = () => ticket === generation && dialog.open;
    index = to;
    const { item, capture } = scene;
    const commit = item.commit!;
    range.value = String(to);
    count.textContent = to + 1 + " / " + scenes.length;
    title.title = item.objective || t("第 {0} 轮", item.round);
    title.textContent = cruiseTitle(title.title);
    detail.textContent = [
      t("第 {0} 轮", item.round),
      commit.slice(0, 9),
      item.verdict === "PASS" && t("审查通过"),
      item.verdict === "BLOCK" && t("审查未通过"),
      item.verification === "passed" && t("检查通过"),
      item.verification === "agent" && t("自主检查"),
    ]
      .filter(Boolean)
      .join(" · ");
    file.hidden = true;
    back.disabled = !to;
    next.disabled = to === scenes.length - 1;
    loading = comment.disabled = true;
    file.replaceChildren();
    subject = "";
    status.textContent = t("正在读取交付记录…");
    try {
      if (capture) {
        const row = recording?.id === capture.id ? recording : await api.scenario(capture.id);
        if (!current()) return;
        if (row.latest?.revision !== commit || row.latest.at !== capture.at)
          throw new Error(t("对应版本的验收画面已不可用。"));
        recording = row;
        subject =
          capture.name +
          " · " +
          t("第 {0} 步", capture.index + 1) +
          " · " +
          stepName(capture.step.action);
        const baseline = row.baseline.pictures[capture.index],
          latest = row.latest.pictures[capture.index];
        if (!latest) throw new Error(t("没有可用的截图。"));
        for (const [label, picture] of [
          [t("录制时"), baseline],
          [subject, latest],
        ] as const) {
          if (!picture) continue;
          const shot = node("img");
          shot.className = "story-capture";
          shot.alt = label;
          shot.src = picture;
          column(label).append(shot);
        }
        const failed = row.latest.failed;
        status.textContent = failed
          ? t("第 {0} 步", failed.step) + " · " + issueText(failed.issue)
          : t("操作验收通过");
        return;
      }
      const files =
        cached?.commit === commit
          ? cached.files
          : highlights(await api.gitFiles(root, { to: commit }));
      if (!current()) return;
      cached = { commit, files };
      const path = choice ?? files[0]?.path;
      if (!path) throw new Error(t("未找到对应提交里的文件。"));
      file.replaceChildren(...files.slice(0, 200).map((row) => new Option(row.path, row.path)));
      file.value = file.title = path;
      file.hidden = false;
      subject = path;
      if (presentable(path)) {
        const { before, after } = await api.cruiseArtifact({ id: item.runId, path });
        if (!current()) return;
        if ((before && before.kind !== "unavailable") || (after && after.kind !== "unavailable")) {
          if (before) render(path, t("修改前"), before);
          if (after) render(path, before ? t("修改后") : t("新增文件"), after, before);
          status.textContent = !after ? t("文件已删除") : "";
          return;
        }
      }
      const diff = await api.gitPatch(root, { kind: "history", to: commit, path });
      if (!current()) return;
      const patch = diff ? renderDiff(diff).pre : node("p", t("未找到对应提交里的文件。"));
      column(t("提交差异")).append(patch);
      status.textContent = "";
    } catch (error) {
      if (!current()) return;
      const record = await api.cruiseEvidence(item.runId).catch(() => undefined);
      if (!current()) return;
      screen.replaceChildren();
      subject = t("检查记录");
      column(subject).append(
        node("p", [record?.summary, record?.checks, record?.review].filter(Boolean).join("\n\n")),
      );
      status.textContent = errorMessage(error);
    } finally {
      if (current()) {
        comment.disabled = loading = false;
        pause(!playing);
      }
    }
  }

  function edit() {
    pause();
    const scene = scenes[index]!;
    const overlay = node("div");
    overlay.className = "story-mark";
    const rectangle = node("span");
    rectangle.hidden = true;
    overlay.append(rectangle);
    frame.append(overlay);
    screen.inert = true;
    length.disabled = file.disabled = true;
    status.textContent = t("在画面上拖出范围，或直接描述整段的修改。仅将说明和位置带到草稿。");
    const note = node("textarea");
    note.rows = 2;
    note.maxLength = 1200;
    note.ariaLabel = note.placeholder = t("希望这里怎么改？");
    const restore = dialog.oncancel;
    dialog.oncancel = (event) => {
      event.preventDefault();
      cancel.click();
    };
    const cancel = actionButton(t("取消"), () => {
      dialog.oncancel = restore;
      overlay.remove();
      screen.inert = false;
      length.disabled = file.disabled = false;
      status.textContent = "";
      footer.replaceChildren(...controls);
      comment.focus();
    });
    const add = actionButton(
      t("带入下次巡航"),
      () => {
        if (!note.value.trim() || !plan) return;
        const draft = [
          t("请根据巡航成果调整以下内容"),
          t("第 {0} 轮", scene.item.round) + " · " + scene.item.commit,
          title.textContent,
          subject,
          markers.map((read) => read()).join(" / "),
          region,
          note.value.trim(),
        ]
          .filter(Boolean)
          .join("\n");
        dialog.close();
        plan(draft, scene.item.runId);
      },
      "primary",
    );
    note.oninput = () => {
      add.disabled = !note.value.trim();
    };
    add.disabled = true;
    footer.replaceChildren(note, cancel, add);
    note.focus();
    let from: number[] | undefined;
    let region = "";
    const point = (event: PointerEvent) => {
      const r = overlay.getBoundingClientRect();
      return [(event.clientX - r.left) / r.width, (event.clientY - r.top) / r.height] as const;
    };
    overlay.onpointerdown = (e) => {
      if (!e.isPrimary || e.button !== 0) return;
      overlay.setPointerCapture(e.pointerId);
      from = [...point(e)];
      region = "";
      rectangle.hidden = true;
    };
    overlay.onpointermove = (e) => {
      if (!from || !e.isPrimary) return;
      const box = partOfFrame(from[0]!, from[1]!, ...point(e));
      rectangle.hidden = box.width < 0.01 || box.height < 0.01;
      const pct = (n: number) => Math.round(n * 100) + "%";
      for (const [name, value] of Object.entries(box))
        rectangle.style.setProperty(name, pct(value));
      region = rectangle.hidden
        ? ""
        : t(
            "圈选范围（相对画面）：左 {0}，上 {1}，宽 {2}，高 {3}",
            pct(box.left),
            pct(box.top),
            pct(box.width),
            pct(box.height),
          );
      overlay.title = region;
    };
    overlay.onlostpointercapture = () => {
      from = undefined;
      note.focus();
    };
  }
  footer.inert = true;
  status.textContent = t("正在读取交付记录…");
  void api
    .scenarios()
    .catch(() => [])
    .then((rows) => {
      if (!dialog.open) return;
      const all = storyboard(report.results, rows).filter(
        (scene) => !runId || scene.item.runId === runId,
      );
      const brief = shortStory(all);
      scenes = brief;
      if (all.length > brief.length) {
        length.hidden = false;
        length.append(
          new Option(t("精华 · {0} 段", brief.length), "brief"),
          new Option(t("全部 · {0} 段", all.length), "all"),
        );
        length.onchange = () => {
          const current = scenes[index]!;
          scenes = length.value === "all" ? all : brief;
          range.max = String(scenes.length - 1);
          const at = all.indexOf(current);
          const nearest =
            scenes === all ? at : scenes.findIndex((scene) => all.indexOf(scene) >= at);
          void draw(nearest < 0 ? scenes.length - 1 : nearest);
        };
      }
      if (!scenes.length) {
        status.textContent = t("没有可播放的提交。");
        return;
      }
      range.max = String(scenes.length - 1);
      range.disabled = scenes.length === 1;
      footer.inert = false;
      void draw(0);
    });
}
