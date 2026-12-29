import { Download, Play, X } from "lucide";
import { icon } from "./shared.mjs";

export const filmName = (lang, portrait = false) =>
  `ekiden-${portrait ? "mobile-" : ""}${lang}.mp4`;

// The same timestamps drive chapter navigation and stage links in both cuts.
export const scenes = { plan: 10, build: 11.5, review: 15.5, relay: 21, approve: 30.5 };

// The anchor also plays directly from disk, even when scripts are disabled.
export function filmLink({ t, lang }, base = "") {
  const film = base + "media/" + filmName(lang);
  const portrait = base + "media/" + filmName(lang, true);
  return `<a class="${base ? "inline" : "btn primary"}" data-demo="${film}" data-film data-portrait="${portrait}" data-title="${t("One fix, four agents", "四个 Agent 接力修一个 Bug")}" href="${film}">${icon(Play, 18)}${t("Watch the film · 40s", "看 40 秒演示")}</a>`;
}

export function player({ t, lang }, base = "") {
  const chapters = [
    [0, t("Goal", "巡航目标")],
    [scenes.review, t("Review", "审查退回")],
    [scenes.relay, t("Handoff", "限流接力")],
    [32.5, t("Report", "验收报告")],
  ];
  return `<dialog class="player" aria-labelledby="player-h" aria-describedby="player-info">
    <div class="player-top"><div><h2 id="player-h"></h2><p id="player-info">${t("Simulated agents", "桌面端实录，使用模拟 Agent")}</p></div>
    <button type="button" aria-label="${t("Close demo", "关闭演示")}" autofocus>${icon(X, 22)}</button></div>
    <img alt="" hidden>
    <div class="film" hidden>
      <video controls playsinline preload="none" aria-labelledby="player-h" aria-describedby="film-outline" width="1440" height="810"></video>
      <p class="film-error" role="status" hidden>${t("Playback failed. Download the film to watch it locally.", "无法播放，请下载后观看。")}</p>
      <div class="chapters" role="group" aria-label="${t("Jump to chapter", "跳转章节")}">
        ${chapters.map(([time, name]) => `<button type="button" data-time="${time}">${name}</button>`).join("")}
        <a href="${base}media/${filmName(lang)}" download aria-label="${t("Download video", "下载视频")}">${icon(Download, 18)}</a>
      </div>
      <p class="sr-only" id="film-outline">${t(
        "With a one-hour time limit, Pacer plans a fix for stale search results. Builder writes the fix. Scout requests another test. At a simulated rate limit, Relief takes over. The new test fails before the fix and passes after it. The report shows one local commit and a keyboard check left to do. Music only.",
        "巡航限时一小时。Pacer 规划，Builder 修复搜索残留，Scout 要求补测。模拟限流后，Relief 接手。新增测试在旧版失败，修复后通过。报告中有一个本地提交，方向键仍需手动确认。影片仅有配乐和音效。",
      )}</p>
    </div>
  </dialog>`;
}
