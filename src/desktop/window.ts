// Adapted from OpenCode Desktop's Windows/macOS frame and renderer scheme (MIT).
// See desktop/LICENSE-OPENCODE.txt and docs/MAINTAINERS.md.
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  app,
  BrowserWindow,
  nativeTheme,
  net,
  protocol,
  type BrowserWindowConstructorOptions,
} from "electron";

import { BRAND } from "../brand.js";
import { locale, t } from "../i18n.js";

const scheme = BRAND.id;
export const desktopUrl = `${scheme}://desktop/index.html`;

export function registerDesktopScheme(): void {
  protocol.registerSchemesAsPrivileged([
    { scheme, privileges: { standard: true, secure: true, supportFetchAPI: true } },
  ]);
}

export function serveDesktop(assets: string, renderer: string): void {
  const files = new Map([
    ["/mark.svg", join(assets, "mark.svg")],
    ["/icon.png", join(assets, "icon.png")],
    ["/index.html", join(assets, "index.html")],
    ["/styles.css", join(assets, "styles.css")],
    ["/settings.css", join(assets, "settings.css")],
    ["/cruises.css", join(assets, "cruises.css")],
    ["/cruise-scene.css", join(assets, "cruise-scene.css")],
    ["/cruise-art.svg", join(assets, "cruise-art.svg")],
    ["/studio.css", join(assets, "studio.css")],
    ["/details.css", join(assets, "details.css")],
    ["/delivery.css", join(assets, "delivery.css")],
    ["/relay-landscape.svg", join(assets, "relay-landscape.svg")],
    ["/agent-marks.svg", join(assets, "agent-marks.svg")],
    ["/renderer.js", renderer],
    ["/pdf-render.js", join(dirname(renderer), "pdf-render.js")],
    ["/pdf.worker.js", join(dirname(renderer), "pdf.worker.js")],
    ["/pdf-resources.js", join(dirname(renderer), "pdf-resources.js")],
    ["/fonts.css", join(dirname(renderer), "fonts.css")],
    ["/renderer.css", join(dirname(renderer), "renderer.css")],
  ]);
  protocol.handle(scheme, (request) => {
    const url = new URL(request.url);
    if (request.method !== "GET" || url.host !== "desktop")
      return new Response(null, { status: 404 });
    const font = /^\/fonts\/((?:inter|noto-sans-sc|jetbrains-mono)-[a-z0-9-]+\.woff2)$/.exec(
      url.pathname,
    );
    const file = font ? join(dirname(renderer), "fonts", font[1]!) : files.get(url.pathname);
    return file ? net.fetch(pathToFileURL(file).href) : new Response(null, { status: 404 });
  });
}

function windowsOverlay() {
  const dark = nativeTheme.shouldUseDarkColors;
  return {
    color: dark ? "#1b1c1f" : "#ffffff",
    symbolColor: dark ? "#f3f4f6" : "#1b1c20",
    height: 54,
  };
}

function platformFrame(): BrowserWindowConstructorOptions {
  if (process.platform === "darwin")
    return {
      titleBarStyle: "hidden",
      trafficLightPosition: { x: 17, y: 20 },
      vibrancy: "sidebar",
      backgroundColor: "#00000000",
    };
  if (process.platform === "win32") {
    return {
      frame: false,
      titleBarStyle: "hidden",
      titleBarOverlay: windowsOverlay(),
    };
  }
  return {};
}

export function openWindow(
  assets: string,
  scenario?: { width: number; height: number; record: boolean },
): BrowserWindow {
  const win = new BrowserWindow({
    width: scenario?.width ?? 1380,
    height: scenario?.height ?? 900,
    ...(scenario && { show: scenario.record, resizable: false }),
    minWidth: 720,
    minHeight: 580,
    backgroundColor: nativeTheme.shouldUseDarkColors ? "#1b1c1f" : "#ffffff",
    title: BRAND.label,
    icon: join(assets, "icon.png"),
    autoHideMenuBar: true,
    ...platformFrame(),
    webPreferences: {
      preload: join(import.meta.dirname, "preload.cjs"),
      disableDialogs: true,
      ...(scenario && {
        additionalArguments: ["--ekiden-acceptance"],
        backgroundThrottling: false,
        offscreen: !scenario.record,
      }),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  if (process.platform === "win32") {
    const update = () => win.setTitleBarOverlay(windowsOverlay());
    nativeTheme.on("updated", update);
    win.once("closed", () => nativeTheme.off("updated", update));
  }
  win.webContents.on("will-navigate", (event) => event.preventDefault());
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.session.setPermissionRequestHandler((_contents, _permission, decide) =>
    decide(false),
  );
  win.webContents.session.setPermissionCheckHandler(() => false);
  return win;
}

// The project page, its preload or even the local asset scheme may have
// failed. This final error surface needs none of them and has no script or IPC.
export async function showStartupError(title: string, description: string) {
  console.error(title, description);
  if (!app.isReady()) return;
  const escape = (text: string) =>
    text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const html = `<!doctype html><html lang="${locale}"><head>
    <meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'">
    <title>${BRAND.label}</title>
    <style>
      :root { color-scheme:light dark; background:light-dark(#fff,#24272e); color:light-dark(#23252c,#eef0f5); font:14px/1.65 system-ui,"Microsoft YaHei UI",sans-serif }
      body { display:flex; box-sizing:border-box; margin:0; padding:24px; height:100vh; flex-direction:column }
      header { app-region:drag; user-select:none; font-weight:600; font-size:13px; color:light-dark(#335ccd,#96b3ff) }
      h1 { margin:12px 0 6px; font-size:19px; line-height:1.35 }
      p { margin:0 0 16px; overflow:auto; white-space:pre-wrap; overflow-wrap:anywhere; color:light-dark(#49505d,#c6cad3) }
      a { margin:auto 0 0 auto; text-decoration:none; border-radius:10px; padding:7px 18px; background:light-dark(#23252c,#eef0f5); color:light-dark(#fff,#1a1c21) }
      a:hover { opacity:.86 }
    </style></head>
    <body role="alertdialog" aria-labelledby="title" aria-describedby="details">
      <header>${BRAND.label}</header><h1 id="title">${escape(title)}</h1>
      <p id="details">${escape(description)}</p><a role="button" href="about:blank">${escape(t("关闭"))}</a>
    </body></html>`;
  let win: BrowserWindow | undefined;
  try {
    const error = new BrowserWindow({
      title: BRAND.label,
      width: 456,
      height: 264,
      show: false,
      frame: false,
      resizable: false,
      autoHideMenuBar: true,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        javascript: false,
        disableDialogs: true,
      },
    });
    win = error;
    const closed = new Promise<void>((resolve) => error.once("closed", () => resolve()));
    error.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    error.webContents.on("will-navigate", (event) => {
      event.preventDefault();
      if (event.url === "about:blank") error.close();
    });
    // about:blank is a local, script-free navigation. Chromium can complete
    // it without a will-navigate event.
    error.webContents.on("did-navigate", (_event, url) => {
      if (url === "about:blank") error.close();
    });
    error.webContents.on("before-input-event", (event, input) => {
      if (input.type === "keyDown" && (input.key === "Escape" || input.key === "Enter")) {
        event.preventDefault();
        error.close();
      }
    });
    await error.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(html));
    if (!error.isDestroyed()) error.show();
    await closed;
  } catch {
    if (win && !win.isDestroyed()) win.destroy();
  }
}
