import { EventEmitter } from "node:events";
import type { BrowserWindow } from "electron";
import { describe, expect, it, vi } from "vitest";
import { requestDecision } from "../src/desktop/window-decisions.js";

vi.mock("../src/desktop/window.js", () => ({ desktopUrl: "ekiden://desktop/index.html" }));

const question = {
  title: "Move to Trash?",
  description: "demo.txt",
  action: "Move",
  close: "Close",
};

function fixture() {
  const mainFrame = { url: "ekiden://desktop/index.html" };
  const ipc = new EventEmitter();
  const send = vi.fn();
  const page = Object.assign(new EventEmitter(), {
    ipc,
    mainFrame,
    send,
    getURL: () => mainFrame.url,
    isDestroyed: () => false,
    isCrashed: () => false,
  });
  const window = { webContents: page, isDestroyed: () => false } as unknown as BrowserWindow;
  const id = () => send.mock.lastCall![1] as string;
  const reply = (value: unknown, token = id(), senderFrame = mainFrame) =>
    ipc.emit("desktop:decision-result", { senderFrame }, token, value);
  const settled = () => {
    expect(page.eventNames()).toEqual([]);
    expect(ipc.eventNames()).toEqual([]);
  };
  return { window, page, reply, send, settled, id };
}

describe("main-process confirmations", () => {
  it("only accepts the matching top frame, window, one-use token and literal boolean", async () => {
    const a = fixture();
    const b = fixture();
    const one = requestDecision(a.window, question);
    const two = requestDecision(b.window, "close");
    const token = a.id();
    expect(a.send).toHaveBeenCalledWith("desktop:decision", token, question);
    expect(a.id()).not.toBe(b.id());
    await expect(requestDecision(a.window, "close")).resolves.toBe(false);
    a.reply(true, b.id());
    a.reply(true, token, { ...a.page.mainFrame });
    b.reply(true, token);
    a.reply("true");
    b.reply(false);
    await expect(one).resolves.toBe(false);
    await expect(two).resolves.toBe(false);
    const next = requestDecision(a.window, question);
    a.reply(false, token);
    a.reply(true);
    await expect(next).resolves.toBe(true);
    a.settled();
    b.settled();
  });

  it("releases the writer and dismisses the request if the file lease expires", async () => {
    const f = fixture();
    const lease = new AbortController();
    const result = requestDecision(f.window, question, lease.signal);
    const token = f.id();
    lease.abort();
    expect(f.send).toHaveBeenLastCalledWith("desktop:cancel-decision", token);
    f.reply(true, token);
    await expect(result).resolves.toBe(false);
    await expect(requestDecision(f.window, question, lease.signal)).resolves.toBe(false);
    expect(f.send).toHaveBeenCalledTimes(2);
    f.settled();
  });

  it.each(["render-process-gone", "destroyed", "did-start-navigation"])(
    "denies on %s without leaving listeners",
    async (event) => {
      const f = fixture();
      const result = requestDecision(f.window, question);
      f.page.emit("did-start-navigation", { isMainFrame: false, isSameDocument: false });
      f.page.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true });
      expect(f.page.ipc.listenerCount("desktop:decision-result")).toBe(1);
      f.page.emit(event, { isMainFrame: true, isSameDocument: false });
      f.reply(true);
      await expect(result).resolves.toBe(false);
      f.settled();
    },
  );

  it("fails closed if the local page is unavailable or a send races with shutdown", async () => {
    const f = fixture();
    f.send.mockImplementationOnce(() => {
      throw new Error("Window closed");
    });
    await expect(requestDecision(f.window, question)).resolves.toBe(false);
    f.page.mainFrame.url = "about:blank";
    await expect(requestDecision(f.window, question)).resolves.toBe(false);
    expect(f.send).toHaveBeenCalledOnce();
    f.settled();
  });
});
