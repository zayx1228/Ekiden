import type { NativeImage, WebContents } from "electron";

/** Replay windows render offscreen. Ask the compositor for a fresh frame
 * after the action has settled. A native capture must not strand a session
 * when the desktop is unavailable or the window closes mid-capture. */
export function scenarioFrame(page: WebContents): Promise<NativeImage | undefined> {
  if (page.isDestroyed()) return Promise.resolve(undefined);
  const offscreen = page.isOffscreen();
  return new Promise((resolve) => {
    let settled = false;
    let attempts = 0;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const deadline = setTimeout(stop, 5000);

    function finish(image?: NativeImage) {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      clearTimeout(retry);
      page.off("destroyed", stop);
      if (offscreen) page.off("paint", painted);
      resolve(image);
    }
    function stop() {
      finish();
    }
    function received(image?: NativeImage) {
      if (settled) return;
      if (image && !image.isEmpty()) finish(image);
      else if (attempts < 4) retry = setTimeout(request, 100);
      else stop();
    }
    function painted(_event: unknown, _dirty: unknown, image: NativeImage) {
      received(image);
    }
    function request() {
      if (settled || page.isDestroyed()) return stop();
      attempts++;
      try {
        if (offscreen) {
          page.once("paint", painted);
          page.invalidate();
        } else {
          void page
            .capturePage(undefined, { stayHidden: true, stayAwake: true })
            .then(received, () => received());
        }
      } catch {
        stop();
      }
    }
    page.once("destroyed", stop);
    request();
  });
}
