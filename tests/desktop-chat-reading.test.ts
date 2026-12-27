import { readFileSync } from "node:fs";

import { expect, it } from "vitest";

import {
  ChatReadingTracker,
  DetailLoadGuard,
  canScroll,
  contentSignature,
  isNearBottom,
  jumpButtonVisible,
  readingKey,
  type ScrollMetrics,
} from "../src/desktop/chat-reading.js";

function metrics(scrollHeight: number, scrollTop: number, clientHeight = 400): ScrollMetrics {
  return { scrollTop, scrollHeight, clientHeight };
}

it("follows continuous streaming increments and the final reply while at the bottom", () => {
  const tracker = new ChatReadingTracker();
  const key = readingKey("C:/work/project", "chat-one");
  const initial = contentSignature([{ id: "turn-1", request: "解释这段代码" }], "running", "");
  const opened = tracker.openFresh(key, initial);
  let viewport = metrics(1400, 1000);
  expect(opened.follow).toBe(true);
  expect(opened.hasNew).toBe(false);
  expect(isNearBottom(viewport)).toBe(true);
  expect(jumpButtonVisible(opened, viewport)).toBe(false);

  for (let index = 1; index <= 8; index += 1) {
    viewport = metrics(1400 + index * 120, 1000 + index * 120);
    const signature = contentSignature(
      [{ id: "turn-1", request: "解释这段代码" }],
      "running",
      "流式输出".repeat(index),
    );
    expect(tracker.observeContent(key, signature).changed).toBe(true);
    expect(tracker.contentArrived(key)).toBe(true);
    tracker.followToBottom(key, viewport);
    expect(opened.follow).toBe(true);
    expect(opened.hasNew).toBe(false);
    expect(jumpButtonVisible(opened, viewport)).toBe(false);
  }

  const finalSignature = contentSignature(
    [{ id: "turn-1", request: "解释这段代码", answer: "最终回复" }],
    "succeeded",
  );
  expect(tracker.observeContent(key, finalSignature).changed).toBe(true);
  expect(tracker.contentArrived(key)).toBe(true);
  tracker.followToBottom(key, metrics(2600, 2200));
  expect(opened.follow).toBe(true);
  expect(opened.hasNew).toBe(false);
});

it("pauses following after scrolling up and preserves the position through updates", () => {
  const tracker = new ChatReadingTracker();
  const key = readingKey("C:/work/project", "chat-long");
  tracker.openFresh(key, contentSignature([], "running", ""));
  tracker.recordScroll(key, metrics(1800, 1400));

  const paused = metrics(1800, 260);
  const pausedState = tracker.recordScroll(key, paused);
  expect(pausedState?.follow).toBe(false);
  expect(pausedState?.hasNew).toBe(false);
  expect(pausedState?.scrollTop).toBe(260);
  expect(jumpButtonVisible(pausedState, paused)).toBe(false);

  expect(tracker.observeContent(key, contentSignature([], "running", "第一段增量")).changed).toBe(
    true,
  );
  expect(tracker.contentArrived(key)).toBe(false);
  expect(pausedState?.scrollTop).toBe(260);
  expect(pausedState?.hasNew).toBe(true);
  expect(jumpButtonVisible(pausedState, paused)).toBe(true);

  // Later increments, a message re-render and the final turn result keep the position.
  const rerender = metrics(2100, 260);
  expect(
    tracker.observeContent(key, contentSignature([], "running", "第一段增量\n第二段增量")).changed,
  ).toBe(true);
  expect(tracker.contentArrived(key)).toBe(false);
  expect(pausedState?.scrollTop).toBe(260);
  expect(jumpButtonVisible(pausedState, rerender)).toBe(true);

  const final = contentSignature([{ id: "turn-1", answer: "完成" }], "succeeded");
  expect(tracker.observeContent(key, final).changed).toBe(true);
  expect(tracker.contentArrived(key)).toBe(false);
  expect(pausedState?.follow).toBe(false);
  expect(pausedState?.scrollTop).toBe(260);
  expect(pausedState?.hasNew).toBe(true);
});

it("restores following immediately by clicking the button or scrolling back to the bottom", () => {
  const tracker = new ChatReadingTracker();
  const key = readingKey("C:/work/project", "chat-button");
  tracker.openFresh(key, contentSignature([], "running", ""));
  tracker.recordScroll(key, metrics(1900, 1500));
  tracker.recordScroll(key, metrics(1900, 180));
  tracker.contentArrived(key);
  const state = tracker.get(key)!;
  expect(jumpButtonVisible(state, metrics(1900, 180))).toBe(true);

  const bottom = metrics(1900, 1500);
  tracker.followToBottom(key, bottom);
  expect(state.follow).toBe(true);
  expect(state.hasNew).toBe(false);
  expect(state.scrollTop).toBe(1500);
  expect(jumpButtonVisible(state, bottom)).toBe(false);

  // The next increment automatically follows again.
  expect(tracker.contentArrived(key)).toBe(true);
  expect(state.hasNew).toBe(false);

  // Manually scrolling back to the bottom also clears the hint and resumes follow.
  tracker.recordScroll(key, metrics(2000, 280));
  tracker.contentArrived(key);
  expect(state.follow).toBe(false);
  expect(state.hasNew).toBe(true);
  expect(jumpButtonVisible(state, metrics(2000, 280))).toBe(true);

  const nearBottom = metrics(2000, 1600 - 1);
  tracker.recordScroll(key, nearBottom);
  expect(state.follow).toBe(true);
  expect(state.hasNew).toBe(false);
  expect(state.scrollTop).toBe(1599);
  expect(jumpButtonVisible(state, nearBottom)).toBe(false);
  expect(tracker.contentArrived(key)).toBe(true);
});

it("pauses following after even a small upward scroll instead of snapping back", () => {
  const tracker = new ChatReadingTracker();
  const key = readingKey("C:/work/project", "chat-small-scroll");
  tracker.openFresh(key, contentSignature([], "running", ""));
  tracker.recordScroll(key, metrics(1800, 1400));
  const state = tracker.get(key)!;
  expect(state.follow).toBe(true);

  const scrolledUp = metrics(1800, 1400 - 60);
  tracker.recordScroll(key, scrolledUp);
  expect(state.follow).toBe(false);
  expect(state.hasNew).toBe(false);
  expect(state.scrollTop).toBe(1340);
  expect(jumpButtonVisible(state, scrolledUp)).toBe(false);

  expect(tracker.observeContent(key, contentSignature([], "running", "下一段增量")).changed).toBe(
    true,
  );
  expect(tracker.contentArrived(key)).toBe(false);
  expect(state.follow).toBe(false);
  expect(state.scrollTop).toBe(1340);
  expect(state.hasNew).toBe(true);
  expect(jumpButtonVisible(state, scrolledUp)).toBe(true);
});

it("isolates follow state, reading position and hints by project and conversation", () => {
  const tracker = new ChatReadingTracker();
  const alpha = readingKey("C:/work/alpha", "chat-one");
  const alphaSecond = readingKey("C:/work/alpha", "chat-two");
  const betaSameId = readingKey("C:/work/beta", "chat-one");

  tracker.openFresh(alpha, contentSignature([], "running", ""));
  tracker.openFresh(alphaSecond, contentSignature([], "running", ""));
  tracker.openFresh(betaSameId, contentSignature([], "running", ""));

  tracker.recordScroll(alpha, metrics(2000, 1600));
  tracker.recordScroll(alphaSecond, metrics(2000, 320));
  tracker.contentArrived(alphaSecond);
  expect(tracker.get(alpha)?.follow).toBe(true);
  expect(tracker.get(alpha)?.hasNew).toBe(false);
  expect(tracker.get(alphaSecond)?.follow).toBe(false);
  expect(tracker.get(alphaSecond)?.scrollTop).toBe(320);
  expect(tracker.get(alphaSecond)?.hasNew).toBe(true);
  expect(tracker.get(betaSameId)?.follow).toBe(true);
  expect(tracker.get(betaSameId)?.hasNew).toBe(false);

  // A background event updates only that conversation's hint and position.
  tracker.contentArrived(alpha);
  expect(tracker.get(alpha)?.hasNew).toBe(false);
  expect(tracker.get(alphaSecond)?.hasNew).toBe(true);

  // Pausing in the other project stays separate even though the conversation id matches.
  tracker.recordScroll(betaSameId, metrics(2000, 240));
  tracker.contentArrived(betaSameId);
  expect(tracker.get(betaSameId)?.hasNew).toBe(true);
  expect(tracker.get(betaSameId)?.scrollTop).toBe(240);
  expect(tracker.get(alpha)?.hasNew).toBe(false);
  expect(tracker.get(alphaSecond)?.scrollTop).toBe(320);
  expect(tracker.keys()).toHaveLength(3);
});

it("does not invent new content on first history loads, repeated refreshes or late events", () => {
  const tracker = new ChatReadingTracker();
  const key = readingKey("C:/work/project", "chat-history");
  const history = contentSignature([{ id: "turn-1", answer: "较早的回复" }], "succeeded");

  // Events for a conversation that has never been displayed are ignored.
  expect(tracker.contentArrived(key)).toBe(false);
  expect(tracker.observeContent(key, history).changed).toBe(false);
  expect(tracker.get(key)).toBeUndefined();

  const state = tracker.openFresh(key, history);
  expect(state.follow).toBe(true);
  expect(state.hasNew).toBe(false);

  for (let refresh = 0; refresh < 4; refresh += 1) {
    const result = tracker.observeContent(key, history);
    expect(result.changed).toBe(false);
    expect(result.state?.follow).toBe(true);
    expect(result.state?.hasNew).toBe(false);
    expect(jumpButtonVisible(result.state, metrics(2400, 2000))).toBe(false);
  }

  tracker.clear(key);
  // A late response for a cleared or switched-away conversation cannot recreate a hint.
  expect(tracker.observeContent(key, history).changed).toBe(false);
  expect(tracker.contentArrived(key)).toBe(false);
  expect(tracker.get(key)).toBeUndefined();
  expect(jumpButtonVisible(undefined, metrics(2400, 2000))).toBe(false);
});

it("ignores a late response when a newer load for the same conversation is in flight", async () => {
  const loads = new DetailLoadGuard();
  const applied: string[] = [];
  async function read(task: Promise<string>) {
    const load = loads.begin();
    const view = await task;
    if (!loads.isCurrent(load)) return;
    applied.push(view);
  }

  const older = Promise.withResolvers<string>();
  const newer = Promise.withResolvers<string>();
  const first = read(older.promise);
  const second = read(newer.promise);
  newer.resolve("最新回复");
  await second;
  older.resolve("迟到回复");
  await first;
  expect(applied).toEqual(["最新回复"]);

  // A response that resolves before any newer request is still applied.
  const accepted = Promise.withResolvers<string>();
  const current = read(accepted.promise);
  accepted.resolve("当前回复");
  await current;
  expect(applied).toEqual(["最新回复", "当前回复"]);
});

it("hides the hint after clearing, for short content and when resizing changes the viewport", () => {
  const tracker = new ChatReadingTracker();
  const key = readingKey("C:/work/project", "chat-short");
  tracker.openFresh(key, contentSignature([], "running", ""));
  tracker.recordScroll(key, metrics(1300, 100));
  tracker.contentArrived(key);
  const state = tracker.get(key);
  expect(state?.hasNew).toBe(true);
  expect(jumpButtonVisible(state, metrics(1300, 100))).toBe(true);

  // Content shorter than one screen has no visible jump target.
  const short = metrics(360, 0);
  expect(canScroll(short)).toBe(false);
  expect(isNearBottom(short)).toBe(true);
  expect(jumpButtonVisible(state, short)).toBe(false);

  // Resizing only re-evaluates visibility; it never creates a new-content hint.
  const resized = { ...state! };
  expect(jumpButtonVisible(state, metrics(1500, 100))).toBe(true);
  expect(state).toEqual(resized);
  expect(state?.hasNew).toBe(true);

  const unread = readingKey("C:/work/project", "chat-unread");
  tracker.openFresh(unread, contentSignature([], "running", ""));
  tracker.recordScroll(unread, metrics(1300, 100));
  // Still no new content after a viewport change, so the button stays hidden.
  expect(jumpButtonVisible(tracker.get(unread), metrics(500, 100))).toBe(false);

  tracker.clear(key);
  expect(tracker.get(key)).toBeUndefined();
  expect(jumpButtonVisible(tracker.get(key), metrics(1300, 100))).toBe(false);
  tracker.clearAll();
  expect(tracker.keys()).toEqual([]);
});

it("keeps the jump button accessible outside the message list", () => {
  const html = readFileSync(new URL("../desktop/index.html", import.meta.url), "utf8");
  const css = readFileSync(new URL("../desktop/styles.css", import.meta.url), "utf8");

  expect(html.match(/id="chat-scroll"/g)).toHaveLength(1);
  expect(html.match(/id="transcript"/g)).toHaveLength(1);
  expect(html.match(/id="jump-end"/g)).toHaveLength(1);
  const chatScroll = html.indexOf('id="chat-scroll"');
  const detail = html.indexOf('id="detail"');
  const transcript = html.indexOf('id="transcript"');
  const dock = html.indexOf('class="compose-dock"');
  const form = html.indexOf('id="task-form"');
  const jump = html.indexOf('id="jump-end"');
  expect(chatScroll).toBeGreaterThan(-1);
  expect(detail).toBeGreaterThan(chatScroll);
  expect(transcript).toBeGreaterThan(detail);
  expect(dock).toBeGreaterThan(transcript);
  expect(jump).toBeGreaterThan(dock);
  expect(jump).toBeLessThan(form);

  const jumpTag = html.slice(
    html.lastIndexOf("<button", jump),
    html.indexOf("</button>", jump) + 9,
  );
  expect(jumpTag).toContain('type="button"');
  expect(jumpTag).toContain('title="回到底部"');
  expect(jumpTag).toContain("<span>回到底部</span>");
  expect(jumpTag).toMatch(/\shidden(?:\s|>)/);
  expect(html).toContain('data-icon="ArrowDown"');
  expect(html.indexOf("</form>", form)).toBeGreaterThan(jump);

  expect(css).toMatch(/\[hidden\]\s*\{\s*display:\s*none\s*!important;?\s*\}/);
  const jumpCss = css.match(/^#jump-end\s*\{([^}]*)\}/m)?.[1] ?? "";
  expect(jumpCss).toContain("position: absolute");
  expect(jumpCss).toContain("bottom: calc(100% + 8px)");
  expect(jumpCss).toContain("left: 50%");
  expect(jumpCss).toContain("transform: translateX(-50%)");
  expect(jumpCss).toContain("max-width: calc(100% - 16px)");
  expect(css).toMatch(/\.compose-dock\s*\{[^}]*position:\s*relative;/);
  expect(css).not.toMatch(/#editor-area\.split[^{]*#jump-end[^{]*\{[^}]*display:\s*none/);
  expect(css).not.toMatch(/@container[^{]*\{[^}]*#jump-end[^{]*display:\s*none/);
  expect(css).toContain('#chat-panel[data-layout="start"] #jump-end');
});
