import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { expect, it, vi } from "vitest";

import {
  ChatStreams,
  STREAM_LIMIT,
  activityOutput,
  liveOutputText,
  type ActivityEntry,
} from "../src/desktop/chat-stream.js";
import {
  ChatReadingTracker,
  contentSignature,
  jumpButtonVisible,
  readingKey,
  type ScrollMetrics,
} from "../src/desktop/chat-reading.js";
import { DesktopController } from "../src/desktop/controller.js";
import { createGitProject } from "../src/desktop/project.js";
import type { RunEvent } from "../src/desktop/contracts.js";
import { Store } from "../src/store.js";
import { registered, type Unregistered } from "./helpers/agents.js";

function metrics(scrollHeight: number, scrollTop: number, clientHeight = 400): ScrollMetrics {
  return { scrollTop, scrollHeight, clientHeight };
}

it("keeps a long stream continuous when scrolling up, switching projects and receiving the next delta", () => {
  const streams = new ChatStreams();
  const reading = new ChatReadingTracker();
  const projectRoot = "C:/work/alpha";
  const conversationId = "chat-long";
  const runId = "run-1";
  const key = readingKey(projectRoot, conversationId);
  streams.snapshot(runId, { text: "", seq: 0 });
  let seq = 0;
  const emit = (message: string) => streams.append(runId, message, ++seq)!;

  const first = "第一段长回答。".repeat(80);
  const second = "第二段长回答。".repeat(80);
  emit(first);
  const full = emit(second);
  expect(full).toBe(first + second);
  const state = reading.openFresh(key, contentSignature([], "running", full));
  // The reader follows to the bottom, then scrolls up to read earlier content.
  reading.recordScroll(key, metrics(3600, 3200));
  expect(state.follow).toBe(true);
  reading.recordScroll(key, metrics(3600, 300));
  expect(state.follow).toBe(false);
  expect(state.scrollTop).toBe(300);
  expect(jumpButtonVisible(state, metrics(3600, 300))).toBe(false);

  // Switching projects must not clear the stream for the running turn.
  const awayDelta = "切到另一个项目期间产生的增量。";
  emit(awayDelta);
  expect(streams.text(runId)).toBe(full + awayDelta);
  expect(reading.contentArrived(key)).toBe(false);
  expect(state.hasNew).toBe(true);

  // Returning restores the full displayed text before any new increment arrives.
  const returning = streams.snapshot(runId, { text: full + awayDelta, seq });
  expect(returning).toBe(full + awayDelta);
  expect(returning.length).toBeGreaterThan(full.length);
  const returnedMetrics = metrics(4400, 300);
  const observed = reading.observeContent(key, contentSignature([], "running", returning));
  expect(observed.changed).toBe(true);
  if (observed.changed) reading.contentArrived(key);
  expect(state.scrollTop).toBe(300);
  expect(state.hasNew).toBe(true);
  expect(jumpButtonVisible(state, returnedMetrics)).toBe(true);

  // The next live increment appends to the retained stream instead of starting empty.
  const nextDelta = "\n下一次增量继续追加。";
  emit(nextDelta);
  const displayed = streams.snapshot(runId, { text: full + awayDelta + nextDelta, seq });
  expect(displayed).toBe(full + awayDelta + nextDelta);
  expect(displayed.startsWith(first)).toBe(true);
  expect(displayed).not.toContain(second + second);
  expect(displayed.length).toBe(full.length + awayDelta.length + nextDelta.length);
  const nextObserved = reading.observeContent(key, contentSignature([], "running", displayed));
  expect(nextObserved.changed).toBe(true);
  if (nextObserved.changed) reading.contentArrived(key);
  const nextMetrics = metrics(4600, 300);
  expect(state.follow).toBe(false);
  expect(state.scrollTop).toBe(300);
  expect(state.hasNew).toBe(true);
  expect(jumpButtonVisible(state, nextMetrics)).toBe(true);
});

it("accepts deltas and snapshots only by sequence, preserving repeated text", () => {
  const streams = new ChatStreams();
  expect(streams.snapshot("run-1", { text: "", seq: 0 })).toBe("");
  expect(streams.seq("run-1")).toBe(0);
  expect(streams.append("run-1", "重复", 1)).toBe("重复");
  expect(streams.append("run-1", "重复", 2)).toBe("重复重复");
  expect(streams.append("run-1", "重复", 3)).toBe("重复重复重复");

  // A duplicate sequence is ignored without collapsing real repeated output.
  expect(streams.append("run-1", "重复", 3)).toBeUndefined();
  expect(streams.text("run-1")).toBe("重复重复重复");

  // A late snapshot older than already applied events cannot roll text back.
  expect(streams.snapshot("run-1", { text: "重复", seq: 1 })).toBe("重复重复重复");
  expect(streams.seq("run-1")).toBe(3);

  // An equal snapshot is idempotent; a newer canonical snapshot replaces stale text.
  expect(streams.snapshot("run-1", { text: "重复重复重复", seq: 3 })).toBe("重复重复重复");
  expect(streams.snapshot("run-1", { text: "重复重复重复！", seq: 4 })).toBe("重复重复重复！");
  expect(streams.seq("run-1")).toBe(4);

  const other = new ChatStreams();
  // Without a snapshot, only the first delta can seed a run; gaps wait for a snapshot.
  expect(other.append("run-2", "late", 2)).toBeUndefined();
  expect(other.text("run-2")).toBeUndefined();
  expect(other.append("run-2", "first", 1)).toBe("first");
  expect(other.append("run-2", "third", 3)).toBeUndefined();
  expect(other.text("run-2")).toBe("first");
  expect(other.snapshot("run-2", { text: "firstsecondthird", seq: 3 })).toBe("firstsecondthird");
  expect(other.append("run-2", "!", 4)).toBe("firstsecondthird!");

  // A non-empty event can arrive before a late zero-event detail snapshot.
  const early = new ChatStreams();
  expect(early.append("run-3", "先到", 1)).toBe("先到");
  expect(early.snapshot("run-3", { text: "", seq: 0 })).toBe("先到");
});

it("uses this window's live state while leaving other-process runs on persisted activity", () => {
  const streams = new ChatStreams();
  const activity: ActivityEntry[] = [
    { event: "route", message: "ignored" },
    { event: "output", message: "历史输出" },
  ];
  expect(activityOutput(activity)).toBe("历史输出");

  // A run without this window's snapshot or events keeps the original activity view.
  const foreign = { id: "foreign", status: "running", activity };
  expect(liveOutputText(foreign, streams)).toBe("历史输出");
  expect(streams.size).toBe(0);

  // A zero-event run owned by this window has an empty snapshot and never mixes activity.
  const owned = { id: "owned", status: "running", activity, output: { text: "", seq: 0 } };
  expect(liveOutputText(owned, streams)).toBe("");
  expect(streams.size).toBe(1);

  expect(streams.append("owned", "新输出", 1)).toBe("新输出");
  expect(liveOutputText({ ...owned, output: { text: "", seq: 0 } }, streams)).toBe("新输出");
  expect(liveOutputText({ ...owned, output: { text: "新输出新输出", seq: 2 } }, streams)).toBe(
    "新输出新输出",
  );
  expect(liveOutputText({ ...owned, status: "succeeded" }, streams)).toBe("");
  streams.release("owned");
  expect(streams.size).toBe(0);
});

it("isolates streams by run id, caps growth and releases finished runs", () => {
  const streams = new ChatStreams();
  streams.snapshot("run-a", { text: "alpha", seq: 1 });
  streams.snapshot("run-b", { text: "beta", seq: 1 });
  expect(streams.text("run-a")).toBe("alpha");
  expect(streams.text("run-b")).toBe("beta");
  expect(streams.text("run-c")).toBeUndefined();
  expect(streams.size).toBe(2);

  streams.release("run-a");
  expect(streams.text("run-a")).toBeUndefined();
  expect(streams.text("run-b")).toBe("beta");

  const bounded = new ChatStreams(8);
  bounded.snapshot("run", { text: "", seq: 0 });
  expect(bounded.append("run", "1234", 1)).toBe("1234");
  expect(bounded.append("run", "5678", 2)).toBe("12345678");
  expect(bounded.append("run", "9", 3)).toBe("23456789");
  for (let index = 0; index < 500; index += 1) bounded.append("run", "x", 4 + index);
  expect(bounded.text("run")).toBe("xxxxxxxx");
  expect(bounded.size).toBe(1);

  const large = new ChatStreams();
  expect(large.append("run", "a".repeat(STREAM_LIMIT), 1)?.length).toBe(STREAM_LIMIT);
  expect(large.append("run", "tail", 2)?.endsWith("tail")).toBe(true);
  expect(large.text("run")?.length).toBe(STREAM_LIMIT);
  expect(large.snapshot("run", { text: "b".repeat(STREAM_LIMIT + 100), seq: 3 }).length).toBe(
    STREAM_LIMIT,
  );
});

it("publishes sequenced cleaned output and a running snapshot, then clears it on result", async () => {
  const base = realpathSync(tmpdir());
  const fixture = mkdtempSync(join(base, "ekiden-stream-"));
  const beforeOutput = Promise.withResolvers<void>();
  const afterOutput = Promise.withResolvers<void>();
  const worker: Unregistered = {
    probe: async () => {
      throw new Error("Unexpected probe");
    },
    run: async (_request, emit) => {
      emit({ type: "session", id: "stream-session" });
      await beforeOutput.promise;
      emit({ type: "output", text: "重复" });
      emit({ type: "output", text: "重复" });
      emit({ type: "output", text: "\u001b[31m清理\u001b[0m" });
      await afterOutput.promise;
      return "完成";
    },
  };
  const events: RunEvent[] = [];
  const controller = new DesktopController(
    new Store(join(fixture, "state")),
    registered({ codex: worker, opencode: worker, zcode: worker }),
    null,
    (event) => events.push(event),
  );
  try {
    const cwd = await createGitProject(fixture, "project", AbortSignal.timeout(15_000));
    await controller.select(cwd);
    const id = await controller.start({
      task: "流式输出",
      primary: "codex",
      collaboration: "solo",
    });
    await vi.waitFor(() => expect(controller.detail(id).status).toBe("running"));
    expect(controller.detail(id).output).toEqual({ text: "", seq: 0 });
    expect(events.filter((event) => event.event === "output")).toHaveLength(0);

    beforeOutput.resolve();
    await vi.waitFor(() =>
      expect(events.filter((event) => event.event === "output")).toHaveLength(3),
    );
    expect(
      events.filter((event) => event.event === "output").map((event) => [event.seq, event.message]),
    ).toEqual([
      [1, "重复"],
      [2, "重复"],
      [3, "清理"],
    ]);
    expect(controller.detail(id).output).toEqual({ text: "重复重复清理", seq: 3 });

    afterOutput.resolve();
    await vi.waitFor(() => expect(controller.detail(id).status).toBe("succeeded"));
    expect(controller.detail(id).output).toBeUndefined();
    const result = events.find((event) => event.event === "result");
    expect(result?.seq).toBeUndefined();
  } finally {
    beforeOutput.resolve();
    afterOutput.resolve();
    await controller.close();
    if (dirname(fixture) === base && basename(fixture).startsWith("ekiden-stream-")) {
      rmSync(fixture, { recursive: true, force: true });
    }
  }
}, 20_000);
