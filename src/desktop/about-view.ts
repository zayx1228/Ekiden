/// <reference lib="dom" />
import { locale, t } from "../i18n.js";
import { element, node } from "./elements.js";
import type { DesktopApi, DesktopBuild, UpdateResult } from "./contracts.js";
import type { Diagnostics } from "../diagnostics.js";
import { statusLabels } from "./ui-text.js";

export function diagnosticText(data: Diagnostics) {
  const { run } = data;
  const lines = [
    "Ekiden " + (data.ekiden ?? "—") + (data.build ? " · #" + data.build : ""),
    [
      data.platform + " " + data.arch,
      "Node.js " + (data.node ?? "—"),
      ...(data.electron ? ["Electron " + data.electron] : []),
    ].join(" · "),
  ];
  if (run) {
    lines.push(
      t(
        run.autopilot ? "最近任务（自动巡航）· {0}" : "最近任务 · {0}",
        run.status ? statusLabels[run.status] : "—",
      ),
      t(
        "阶段 {0} · 验证 {1} · 尝试 {2} 次",
        run.phase ?? "—",
        run.verification ?? "—",
        run.attempts,
      ),
    );
    if (run.failure) lines.push(t("失败类型 · {0}", run.failure));
    if (run.uncertain) lines.push(t("有操作尚未确认停止"));
  } else lines.push(t("当前工作区暂无可用的任务记录。"));
  return lines.join("\n");
}

function mountDiagnostics(api: DesktopApi) {
  const panel = element<HTMLDetailsElement>("diagnostics");
  const preview = element("diagnostic-preview");
  const copy = element<HTMLButtonElement>("copy-diagnostics");
  const status = element("diagnostic-status");
  let text = "";
  let generation = 0;
  async function refresh() {
    const ticket = ++generation;
    text = "";
    copy.disabled = true;
    status.textContent = "";
    preview.textContent = panel.open ? t("正在生成摘要…") : "";
    if (!panel.open) return;
    try {
      const summary = await api.diagnostics();
      if (ticket !== generation || !panel.open) return;
      text = diagnosticText(summary);
      preview.textContent = text;
      copy.disabled = false;
    } catch {
      if (ticket === generation) preview.textContent = t("暂时无法生成摘要，请收起后重试。");
    }
  }
  copy.onclick = async () => {
    if (!text || !panel.open) return;
    const ticket = generation;
    try {
      await api.copy(text);
      if (ticket === generation) status.textContent = t("已复制");
    } catch {
      if (ticket === generation) status.textContent = t("未能复制，请手动选择上方内容。");
    }
  };
  panel.ontoggle = refresh;
  element("preferences-dialog").addEventListener("close", () => {
    panel.open = false;
  });
  return (section: string) => {
    if (section !== "privacy") panel.open = false;
    else if (panel.open) void refresh();
  };
}

export function buildLabel(build: DesktopBuild, includePlatform = true) {
  return [
    "v" + build.version,
    build.number ? "#" + build.number : t("本地构建"),
    build.revision?.slice(0, 12),
    includePlatform && build.platform,
  ]
    .filter(Boolean)
    .join(" · ");
}

export function updateText(result?: UpdateResult) {
  if (!result) return t("仅在你检查时连接 GitHub，无需登录。");
  if (!("number" in result))
    return {
      unavailable: t("暂时无法连接 GitHub。请检查网络或打开下载页。"),
      "rate-limited": t("GitHub 暂时限制了查询次数。请稍后再试或打开下载页。"),
      unpublished: t("未找到公开的正式版，请稍后再试。"),
      timeout: t("检查更新超时。请重试或打开下载页。"),
      invalid: t("无法确认完整安装包，请稍后重试。"),
    }[result.status];
  const label = "v" + result.version + " · #" + result.number;
  return {
    available: t("有新版本 {0}，可前往下载页获取。", label),
    current: t("已经是最新版本 {0}。", label),
    local: t("最新发布为 {0}，当前为本地构建。", label),
    ahead: t("当前构建比下载页的 {0} 更新。", label),
    "other-edition": t("下载页提供 {0}，与当前安装来源不同。", label),
  }[result.status];
}

export function mountAbout(api: DesktopApi, report: (error?: unknown) => void) {
  if (api.inScenario) {
    for (const section of ["about", "privacy"]) {
      const button = document.querySelector<HTMLButtonElement>(
        'button[data-section="' + section + '"]',
      );
      if (button) button.hidden = true;
    }
    return { show: (_section: string) => {} };
  }
  const check = element<HTMLButtonElement>("update-check");
  const checkLabel = element("update-label");
  const diagnostics = mountDiagnostics(api);
  const copy = element<HTMLButtonElement>("copy-version");
  const status = element("update-state");
  const release = document.querySelector<HTMLButtonElement>("[data-resource=releases]")!;
  let build: DesktopBuild | undefined;
  let update: UpdateResult | undefined;
  let checking = false;
  let generation = 0;
  let copyTimer: number | undefined;
  for (const button of document.querySelectorAll<HTMLButtonElement>(
    "#preferences-dialog [data-resource]",
  )) {
    button.onclick = () =>
      void api
        .openResource(button.dataset.resource as Parameters<DesktopApi["openResource"]>[0])
        .catch(report);
  }
  function displayUpdate() {
    check.disabled = checking || !build;
    check.setAttribute("aria-busy", String(checking));
    checkLabel.textContent = update && !checking ? t("重新检查") : t("检查更新");
    status.dataset.update = checking ? "checking" : (update?.status ?? "");
    release.classList.toggle("primary", !checking && update?.status === "available");
    status.textContent = checking ? t("正在检查更新…") : build ? updateText(update) : "";
  }
  check.onclick = async () => {
    if (check.disabled) return;
    checking = true;
    displayUpdate();
    try {
      update = await api.checkUpdate();
    } catch {
      update = { status: "unavailable" };
    } finally {
      checking = false;
      displayUpdate();
    }
  };
  copy.onclick = async () => {
    if (!build) return;
    try {
      await api.copy("Ekiden " + buildLabel(build));
      copy.textContent = t("已复制");
      window.clearTimeout(copyTimer);
      copyTimer = window.setTimeout(() => {
        copy.textContent = t("复制版本信息");
      }, 1600);
    } catch (error) {
      report(error);
    }
  };
  async function load(section: string) {
    const ticket = ++generation;
    diagnostics(section);
    if (section === "about") {
      build ??= await api.buildInfo();
      if (ticket !== generation) return;
      displayUpdate();
      const version = element("build-id");
      version.textContent = buildLabel(build, false);
      version.title = buildLabel(build);
      element("build-notes").replaceChildren(
        ...build.notes[locale].map((line) => node("li", line)),
      );
      copy.disabled = false;
    } else if (section === "privacy") {
      const data = await api.dataOverview();
      if (ticket !== generation) return;
      element("state-location").textContent = data.directory;
      const size = data.databaseBytes;
      const amount =
        size === null
          ? ""
          : new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(size / 1048576) +
            " MiB";
      element("database-size").textContent =
        size === null
          ? t("数据库大小暂时不可用。")
          : t("数据库与临时文件占用 {0}，不含日志、工作树和账号目录。", amount);
      const accounts = element("privacy-accounts");
      accounts.replaceChildren(
        ...data.accounts.map(({ provider, count, automatic }) =>
          node(
            "div",
            t(
              automatic ? "{0} · {1} 个账号 · 自动接力" : "{0} · {1} 个账号 · 仅首选",
              provider,
              count,
            ),
          ),
        ),
      );
      if (!data.accounts.length) accounts.textContent = t("未自定义账号顺序。原生工具负责登录。");
    }
  }
  return { show: (section: string) => void load(section).catch(report) };
}
