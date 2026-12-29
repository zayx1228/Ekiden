import { readFileSync } from "node:fs";
import { ArrowUpRight, ChevronDown, Languages, Menu, X, Download } from "lucide";
import { repositoryUrl } from "../scripts/repository.mjs";

export const repository = repositoryUrl;
export const download = repository + "/releases/latest";

/** Reserve the intrinsic ratio before a local capture or recording is loaded.
 * Only read assets already selected for inclusion by the site generator. */
export function imageDimensions(file, bytes = readFileSync(file)) {
  if (
    bytes.toString("latin1", 0, 8) === "\x89PNG\r\n\x1a\n" &&
    bytes.toString("ascii", 12, 16) === "IHDR"
  )
    return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  if (/^GIF8[79]a$/.test(bytes.toString("ascii", 0, 6)))
    return { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
  throw Error("Invalid site screenshot or recording: " + file);
}

export function escape(text) {
  return String(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function icon(paths, size = 18) {
  return `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8">${paths
    .map(
      ([name, attrs]) =>
        `<${name} ${Object.entries(attrs)
          .map(([key, value]) => key + '="' + escape(value) + '"')
          .join(" ")}/>`,
    )
    .join("")}</svg>`;
}

export function language(zh) {
  return {
    zh,
    lang: zh ? "zh-CN" : "en",
    t: (en, cn) => (zh ? cn : en),
    file: (name) => name + (zh ? ".zh-CN" : "") + ".html",
  };
}

function navigation({ t, file, zh }, base, peer, isHome) {
  const link = (path, en, cn) => `<a href="${base + file(path)}">${t(en, cn)}</a>`;
  const guide = link("docs/DESKTOP", "User guide", "使用手册");
  const cases = link("examples/README", "Examples", "案例库");
  const index = isHome ? "" : base + file("index");
  const tour = `<a href="${index}#tour">${t("Product tour", "界面导览")}</a>`;
  const get = index + "#download";
  const areas = [
    ["docs/guide/quickstart", "Quick start", "快速上手"],
    ["docs/guide/autopilot", "Autopilot", "自主巡航"],
    ["docs/guide/chats", "Switch agents", "切换 Agent"],
    ["docs/guide/branching", "Branch a chat", "对话分支"],
    ["docs/guide/accounts", "Account failover", "多账号接力"],
    ["docs/guide/quick-tasks", "Quick tasks", "轻任务"],
    ["docs/guide/worktrees", "Parallel worktrees", "并行工作树"],
  ]
    .map(([page, en, cn]) => link(page, en, cn))
    .join("");
  const more =
    link("docs/COMPATIBILITY", "Compatibility", "兼容性") +
    link("docs/CLI", "CLI reference", "命令行手册") +
    link("PRIVACY", "Privacy", "隐私说明") +
    link("CHANGELOG", "What’s new", "更新日志") +
    `<a href="${index}#questions">${t("FAQ", "常见问题")}</a>`;
  return `<header class="nav">
    <a class="skip" href="#main">${t("Skip to content", "跳到正文")}</a>
    <nav aria-label="${t("Main", "主导航")}" class="nav__bar wrap">
      <a class="brand" aria-label="${t("Ekiden home", "Ekiden 首页")}" href="${base + file("index")}">Ekiden</a>
      <div class="nav__links">
        <details class="product-menu"><summary>${t("Product", "产品")}${icon(ChevronDown, 15)}</summary>
          <div class="menu-panel"><div>${areas}</div><div>${more}</div></div>
        </details>
        ${tour}${guide}${cases}
      </div>
      <div class="nav__end">
        <a class="github" href="${repository}">GitHub ${icon(ArrowUpRight, 15)}</a><a class="language" lang="${zh ? "en" : "zh-CN"}" hreflang="${zh ? "en" : "zh-CN"}" href="${peer}">${icon(Languages, 17)}${zh ? "English" : "中文"}</a>
        <a class="nav__cta" href="${get}">${icon(Download, 16)}${t("Download", "下载")}</a>
        <details class="mobile-menu"><summary>${icon(Menu, 20)}${icon(X, 20)}${t("Menu", "菜单")}</summary>
          <div class="menu-panel">${tour}${guide}${cases}${areas}${more}<a href="${repository}">GitHub ${icon(ArrowUpRight, 16)}</a><a href="${get}">${t("Download Ekiden", "下载 Ekiden")}${icon(ArrowUpRight, 16)}</a></div>
        </details>
      </div>
    </nav>
  </header>`;
}

export function documentPage(
  locale,
  { base = "", title, description, peer, body, home = false, film = home },
) {
  const { lang } = locale;
  const policy =
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; object-src 'none'; connect-src 'self'; base-uri 'none'; form-action 'none'" +
    (film ? "; media-src 'self'" : "");
  return `<!doctype html>
<html lang="${lang}" data-type="software" data-radius="soft" data-buttons="solid" data-ground="sky">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<meta name="referrer" content="no-referrer">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escape(title)}</title>
<meta name="description" content="${escape(description)}">
<meta property="og:title" content="${escape(title)}">
<meta property="og:description" content="${escape(description)}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Ekiden">
<meta property="og:locale" content="${lang === "en" ? "en_US" : "zh_CN"}">
<meta property="og:image" content="${repository}/raw/main/docs/assets/social${lang === "en" ? "" : "-zh-CN"}.png">
<meta property="og:image:alt" content="${lang === "en" ? "Ekiden. Two runners pass a red relay sash beneath Mount Fuji." : "Ekiden 驿传。富士山下，两名跑者沿湖交接红色绶带。"}">
<meta property="og:image:width" content="1280">
<meta property="og:image:height" content="640">
<meta name="twitter:card" content="summary_large_image">
<meta name="color-scheme" content="light dark">
<meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#0b111c" media="(prefers-color-scheme: dark)">
<meta name="page-type" content="software">
<meta name="site-kind" content="software">
<link rel="icon" href="${base}assets/mark.svg" type="image/svg+xml">
<link rel="stylesheet" href="${base}assets/site.css">
<script defer src="${base}assets/client.js"></script>
</head>
<body class="${home ? "home" : "manual"}">
${navigation(locale, base, peer, home)}
${body}
</body>
</html>`;
}
