import { randomUUID } from "node:crypto";
import type { BrowserWindow } from "electron";

import type { Decision } from "./decision.js";
import { desktopUrl } from "./window.js";

const pending = new WeakSet<BrowserWindow>();

/** Scoped to the requesting window, top frame, and a single operation.
 * A lost renderer or expired file lease must never imply consent. */
export function requestDecision(
  window: BrowserWindow,
  request: Decision | "close",
  signal?: AbortSignal,
): Promise<boolean> {
  if (window.isDestroyed() || signal?.aborted || pending.has(window)) return Promise.resolve(false);
  const page = window.webContents;
  if (page.isDestroyed() || page.getURL() !== desktopUrl || page.isCrashed())
    return Promise.resolve(false);
  const token = randomUUID();
  const ipc = page.ipc;
  pending.add(window);
  return new Promise<boolean>((resolve) => {
    function finish(accepted: boolean) {
      ipc.off("desktop:decision-result", reply);
      page.off("destroyed", cancel);
      page.off("render-process-gone", cancel);
      page.off("did-start-navigation", navigating);
      signal?.removeEventListener("abort", abort);
      pending.delete(window);
      resolve(accepted);
    }
    function reply(event: Electron.IpcMainEvent, id: unknown, accepted: unknown) {
      if (
        id !== token ||
        event.senderFrame !== page.mainFrame ||
        event.senderFrame.url !== desktopUrl
      )
        return;
      finish(accepted === true && !signal?.aborted);
    }
    function cancel() {
      finish(false);
    }
    function navigating(
      details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>,
    ) {
      if (details.isMainFrame && !details.isSameDocument) cancel();
    }
    function abort() {
      cancel();
      if (!page.isDestroyed() && !page.isCrashed()) page.send("desktop:cancel-decision", token);
    }
    ipc.on("desktop:decision-result", reply);
    page.once("destroyed", cancel);
    page.once("render-process-gone", cancel);
    page.on("did-start-navigation", navigating);
    signal?.addEventListener("abort", abort, { once: true });
    try {
      page.send("desktop:decision", token, request);
    } catch {
      cancel();
    }
  });
}
