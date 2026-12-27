/** Run after updating the public screenshots: pnpm exec electron scripts/refresh-site-previews.mjs
 * Only maintainers refreshing captures need Chromium. Normal builds copy the
 * checked-in WebP sizes and keep the source PNGs available at full resolution. */
import { app, BrowserWindow } from "electron";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { screenshots } from "../site/screenshots.mjs";

async function encode(png, width) {
  const image = new globalThis.Image();
  image.src = "data:image/png;base64," + png;
  await image.decode();
  const canvas = globalThis.document.createElement("canvas");
  canvas.width = width;
  canvas.height = Math.round((width * image.height) / image.width);
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(image, 0, 0, width, canvas.height);
  const url = canvas.toDataURL("image/webp", 0.92);
  if (!url.startsWith("data:image/webp;base64,")) throw Error("WebP encoding failed");
  return url.split(",")[1];
}

app.whenReady().then(async () => {
  const window = new BrowserWindow({
    show: false,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  try {
    await window.loadURL("about:blank");
    const root = new URL("../", import.meta.url);
    mkdirSync(new URL("site/previews/", root), { recursive: true });
    for (const [file, { previews }] of screenshots) {
      const png = readFileSync(new URL(file, root)).toString("base64");
      for (const { width, path } of previews) {
        const bytes = await window.webContents.executeJavaScript(
          "(" + encode + ")(" + JSON.stringify(png) + "," + width + ")",
        );
        writeFileSync(new URL("site/" + path, root), bytes, "base64");
      }
    }
  } catch (err) {
    console.error(err);
    process.exitCode = 1;
  } finally {
    window.destroy();
    app.exit(process.exitCode ?? 0);
  }
});
