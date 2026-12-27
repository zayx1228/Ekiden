import { EventEmitter } from "node:events";
import type { WebContents } from "electron";
import { afterEach, expect, it, vi } from "vitest";

import { scenarioFrame } from "../src/desktop/scenario-frame.js";

afterEach(() => {
  vi.useRealTimers();
});

const image = { isEmpty: () => false };
function fixture(offscreen: boolean) {
  vi.useFakeTimers();
  const events = Object.assign(new EventEmitter(), {
    isOffscreen: () => offscreen,
    isDestroyed: () => false,
    invalidate: vi.fn(),
    capturePage: vi.fn<() => Promise<typeof image>>().mockResolvedValue(image),
  });
  const capture = () => scenarioFrame(events as unknown as WebContents);
  const clean = () => {
    expect(events.eventNames()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  };
  return { events, capture, clean };
}

it("subscribes before invalidating a replay and ignores an empty first frame", async () => {
  const { events, capture, clean } = fixture(true);
  events.invalidate
    .mockImplementationOnce(() => events.emit("paint", {}, {}, { isEmpty: () => true }))
    .mockImplementationOnce(() => events.emit("paint", {}, {}, image));
  const frame = capture();
  await vi.advanceTimersByTimeAsync(100);
  await expect(frame).resolves.toBe(image);
  expect(events.invalidate).toHaveBeenCalledTimes(2);
  expect(events.capturePage).not.toHaveBeenCalled();
  clean();
});

it("captures a normal recording without showing the window and retries only a settled failure", async () => {
  const { events, capture, clean } = fixture(false);
  events.capturePage.mockRejectedValueOnce(new Error("no frame yet"));
  const frame = capture();
  await vi.advanceTimersByTimeAsync(100);
  await expect(frame).resolves.toBe(image);
  expect(events.capturePage).toHaveBeenCalledTimes(2);
  expect(events.capturePage).toHaveBeenCalledWith(undefined, { stayHidden: true, stayAwake: true });
  expect(events.invalidate).not.toHaveBeenCalled();
  clean();
});

it.each([true, false])(
  "bounds a stalled capture (offscreen %s) without launching competing captures",
  async (offscreen) => {
    const { events, capture, clean } = fixture(offscreen);
    events.capturePage.mockImplementation(() => new Promise(() => {}));
    const frame = capture();
    await vi.runAllTimersAsync();
    await expect(frame).resolves.toBeUndefined();
    expect(events.capturePage).toHaveBeenCalledTimes(offscreen ? 0 : 1);
    expect(events.invalidate).toHaveBeenCalledTimes(offscreen ? 1 : 0);
    clean();
  },
);

it.each([true, false])(
  "drops a late frame and cancels retries on close (offscreen %s)",
  async (offscreen) => {
    const { events, capture, clean } = fixture(offscreen);
    events.capturePage.mockRejectedValueOnce(new Error("closed"));
    const frame = capture();
    events.emit("destroyed");
    events.emit("paint", {}, {}, image);
    await expect(frame).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(500);
    expect(events.capturePage).toHaveBeenCalledTimes(offscreen ? 0 : 1);
    clean();
  },
);
