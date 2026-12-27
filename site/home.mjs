import { readFileSync } from "node:fs";
import {
  ArrowRight,
  ArrowUpRight,
  ArrowUp,
  GitBranch,
  Check,
  Download,
  Flag,
  BookOpen,
  Plus,
  Play,
  Monitor,
  Terminal,
  Laptop,
  X,
  MessagesSquare,
  CircleAlert,
  Clock3,
} from "lucide";
import { screenshots, srcset } from "./screenshots.mjs";
import { documentPage, download, escape, icon, language, repository } from "./shared.mjs";

// Embed the desktop symbols once so the same links work from disk and Pages.
const marks = readFileSync("desktop/agent-marks.svg", "utf8").replace(
  "<svg ",
  '<svg aria-hidden="true" width="0" height="0" class="symbols" ',
);
function mark(id) {
  return `<svg aria-hidden="true" width="26" height="26"><use href="#${id}"/></svg>`;
}
function agents({ t, file }) {
  const tools = [
    ["codex", "Codex"],
    ["opencode", "OpenCode"],
    ["claude", "Claude"],
    ["gemini", "Gemini CLI"],
    ["cursor", "Cursor"],
  ];
  return `<a class="agents" href="${file("docs/COMPATIBILITY")}">
      ${tools.map(([id, name]) => `<span>${mark(id)}${name}</span>`).join("")}
      <span>${t("All agents", "全部 Agent")}${icon(ArrowRight, 16)}</span>
    </a>`;
}

function tour({ t, zh, file }) {
  const pages = [
    {
      key: "autopilot",
      title: t("Autopilot", "自主巡航"),
      glyph: Flag,
      copy: t(
        "Choose a goal, a time window and a model for each role. Every local commit needs a passing review. The last round can finish after the deadline.",
        "定好目标和时长，为每个角色选好模型。每轮改动通过审查后才提交到本地。即使到了截止时间，也会等当前这一轮做完。",
      ),
      image: "workspace-light.png",
      dark: "workspace-dark.png",
      recording: "autopilot.gif",
      alt: t("A project in the Ekiden desktop workspace.", "桌面工作台中的项目。"),
      action: t("Plan a cruise", "设置巡航"),
    },
    {
      key: "chats",
      title: t("Switch agents", "切换 Agent"),
      glyph: MessagesSquare,
      copy: t(
        "Ask Codex to trace a slow search. Give OpenCode the diagnosis and the files it needs. Return to Codex for review in the same chat.",
        "让 Codex 排查搜索变慢的原因，把结论和相关文件交给 OpenCode 修改，再在同一段对话里切回 Codex 审查。",
      ),
      image: "branch-" + (zh ? "zh-CN" : "en") + ".png",
      recording: "handoff.gif",
      alt: t(
        "Switch from OpenCode to Codex and review the handoff.",
        "从 OpenCode 切回 Codex 并检查交接内容。",
      ),
      action: t("Choose what to share", "选择交接内容"),
    },
    {
      key: "git",
      title: t("Review changes", "审查改动"),
      glyph: GitBranch,
      copy: t(
        "Open a file in the project and compare the changes line by line. Here the agent adds a fallback link for a missing heading.",
        "打开项目文件，逐行比较修改前后的差异。这里 Agent 为缺少标题的章节补上了跳转位置。",
      ),
      image: "review-light.png",
      dark: "review-dark.png",
      alt: t("A Git diff for Markdown heading links.", "Markdown 标题链接的 Git 差异。"),
      action: t("Check a patch", "核对补丁"),
    },
    {
      key: "skills",
      title: t("Share skills", "技能管理"),
      glyph: BookOpen,
      copy: t(
        "Attach a skill to a conversation or project. When you switch agents, the instructions you approved go with the task.",
        "把技能挂到会话或项目上。切换 Agent 时，接手的 Agent 会收到你已授权的技能说明。",
      ),
      image: "skills-" + (zh ? "zh-CN" : "en") + ".png",
      alt: t("Skills assigned to this chat and project.", "会话与项目已挂载的技能。"),
      action: t("Attach a skill", "挂载技能"),
    },
  ];
  return `<section class="section tour" id="tour" aria-labelledby="tour-h">
    <div class="wrap">
      <h2 id="tour-h">${t("Inside the workspace", "工作台一览")}</h2>
      <div class="tour-links" role="tablist" aria-label="${t("Inside the workspace", "工作台一览")}">${pages
        .map(
          ({ key, title, glyph }, i) =>
            `<button type="button" role="tab" id="tab-${key}" aria-controls="panel-${key}" aria-selected="${i === 0}" tabindex="${i === 0 ? 0 : -1}">${icon(glyph, 17)}${title}</button>`,
        )
        .join("")}</div>
      ${pages
        .map(({ key, title, copy, image, dark, alt, action, recording }, i) => {
          const original = "docs/assets/" + image;
          const { width, height } = screenshots.get(original);
          const sizes = "min(90vw, 900px)";
          return `<div class="tour-panel" role="tabpanel" tabindex="0" id="panel-${key}" aria-labelledby="tab-${key}"${i ? " hidden" : ""}>
          <div class="tour-copy">
            <p>${copy}</p>
            <a class="inline" href="${file("docs/guide/" + key)}">${action}${icon(ArrowRight, 16)}</a>
            ${recording ? playback(t, recording, title) : ""}
          </div>
          <a class="app-frame" href="${original}" aria-label="${t("Open full screenshot", "查看大图") + " · " + title}">
            <picture>${dark ? `<source media="(prefers-color-scheme: dark)" data-original="docs/assets/${dark}" srcset="${srcset("docs/assets/" + dark)}" sizes="${sizes}">` : ""}
            <img width="${width}" height="${height}" src="${original}" srcset="${srcset(original)}" sizes="${sizes}" loading="lazy" alt="${alt}"></picture>
          </a>
        </div>`;
        })
        .join("")}
    </div>
  </section>`;
}

function playback(t, file, label, action = t("Watch demo", "观看演示")) {
  return `<a class="btn secondary" href="docs/assets/${file}" data-demo="docs/assets/${file}" data-title="${label}">${icon(Play, 16)}${action}</a>`;
}

function player({ t }) {
  return `<dialog class="player" aria-labelledby="player-h" aria-describedby="player-info">
    <div class="player-top"><div><h2 id="player-h"></h2><p id="player-info">${t("Desktop demo using simulated agents", "使用模拟 Agent 的桌面演示")}</p></div>
    <button type="button" aria-label="${t("Close demo", "关闭演示")}" autofocus>${icon(X, 22)}</button></div>
    <img alt="">
  </dialog>`;
}

function accounts({ t, file }) {
  const choices = [
    [t("Both available", "均可用"), t("Codex A reviews the change.", "Codex A 负责本次审查。")],
    [
      t("A at limit", "A 已用完"),
      t("Codex B takes over with the same review model.", "Codex B 沿用原来的模型，接手审查。"),
    ],
    [
      t("Both at limit", "均已用完"),
      t("ZCode takes the review with its own model settings.", "ZCode 按自己的模型设置接手审查。"),
    ],
  ];
  return `<section class="section relay" id="accounts" aria-labelledby="relay-h"><div class="wrap">
    <div class="relay-info">
      <h2 id="relay-h">${t("Who takes the next turn?", "下一棒交给谁？")}</h2>
      <p>${t(
        "At a confirmed limit, Ekiden tries your other accounts if it’s safe to retry. When all run out, the next agent takes over.",
        "确认额度耗尽且能安全重试后，Ekiden 先换用同一 Agent 的其他账号，用完再交给候补 Agent。",
      )}</p>
      <p>${t(
        "Try changing the limits on the two Codex accounts to see who reviews the code.",
        "试着切换两个 Codex 账号的额度状态，看看谁会接手这次代码审查。",
      )}</p>
      <a class="inline" href="${file("docs/guide/accounts")}">${t("Set the account order", "设置接力顺序")}${icon(ArrowRight)}</a>
      ${playback(t, "failover.gif", t("Account failover", "多账号接力"))}
    </div>
    <div class="account-demo" data-ui="account-queue" role="group" aria-labelledby="relay-h">
      <fieldset><legend>${t("Account availability", "账号可用情况")}</legend>
        ${choices.map(([choice, result], i) => `<label><input type="radio" name="limits" value="${i}" data-result="${result}"${i === 1 ? " checked" : ""}><span>${choice}</span></label>`).join("")}
      </fieldset>
      <ol class="queue">
        ${["Codex A", "Codex B", "ZCode"]
          .map(
            (name, i) => `<li data-state="${["limited", "current", "next"][i]}">
          <span class="sequence">${mark(i === 2 ? "zcode" : "codex")}</span><strong>${name}</strong>
          <span class="limited">${icon(CircleAlert, 15)}${t("At limit", "额度用完")}</span><span class="current">${icon(Check, 16)}${t("Reviewing", "审查中")}</span><span class="next">${icon(Clock3, 15)}${t("Backup", "候补")}</span>
        </li>`,
          )
          .join("")}
      </ol>
      <output aria-live="polite">${choices[1][1]}</output>
    </div>
  </div></section>`;
}

function evidence({ t, file }) {
  const results = [
    ["Cruise list", "巡航列表"],
    ["Result limit", "返回条数"],
    ["Page offset", "分页偏移"],
    ["Draft recovery", "草稿恢复"],
    ["Unsent messages", "新会话草稿"],
    ["Desktop history", "桌面历史列表"],
  ];
  const facts = [
    [7, "Rounds", "轮巡航"],
    [6, "Local commits", "个本地提交"],
    [1, "Blocked review", "次审查拦截"],
  ];
  return `<section id="case" class="section evidence" aria-labelledby="case-h">
    <div class="wrap">
      <div class="case-copy">
        <h2 id="case-h">${t("Built with Ekiden", "用 Ekiden 开发 Ekiden")}</h2>
        <p>${t(
          "In one cruise, Ekiden added a history view and restored missing drafts in its own codebase. Round seven passed the tests after a fix. The reviewer blocked the commit.",
          "一次巡航加上了历史列表，还修好了草稿丢失的问题。第七轮修复后复测通过，审查依然拦下了这次改动，代码没有提交。",
        )}</p>
      </div>
      <div class="run-summary" data-ui="cruise-history">
      <dl class="run-totals">${facts.map(([n, en, cn]) => `<div><dt>${t(en, cn)}</dt><dd>${n}</dd></div>`).join("")}</dl>
      <svg class="round-path" viewBox="0 0 700 36" role="img" aria-label="${t("Rounds one to six committed. Round seven blocked.", "前六轮已提交，第七轮被拦下。")}">
        <path d="M20 18H570" stroke="#6cbfed" stroke-width="2" fill="none"/>
        <path d="M570 18H680" stroke="#ffbd88" stroke-width="2" stroke-dasharray="4 4" fill="none"/>
        ${results
          .map(
            (
              [en, cn],
              index,
            ) => `<g transform="translate(${20 + 110 * index},18)"><title>${index + 1} · ${t(en, cn)}</title>
          <circle r="12" fill="#0e2e4c" stroke="#7ad8ff" stroke-width="2"/>
          <path d="M-5 0l3.5 3.5 6.5-7" stroke="#7ad8ff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
        </g>`,
          )
          .join("")}
        <g transform="translate(680,18)"><title>7 · ${t("Review blocked", "审查未通过")}</title>
          <circle r="12" fill="#392c2e" stroke="#ffbd88" stroke-width="2"/>
          <path d="M-5 0H5" stroke="#ffbd88" stroke-width="2.2" stroke-linecap="round"/>
        </g>
      </svg>
      <div class="rounds" role="list" aria-label="${t("Changes by round", "每轮提交")}">${results.map(([en, cn], i) => `<div role="listitem"><span>${t("Round " + (i + 1), "第 " + (i + 1) + " 轮")}</span>${t(en, cn)}</div>`).join("")}</div>
      </div>
      <a href="${file("examples/self-development")}" class="inline">${t("Review each round", "逐轮查看结果")}${icon(ArrowRight)}</a>
    </div>
  </section>`;
}

function faq({ t, file }) {
  const questions = [
    [
      "How many agents do I need?",
      "需要几个 Agent？",
      "Start with Git and one signed-in agent. Add other tools through the Agent Client Protocol (ACP).",
      "装好 Git，登录一个 Agent 就能开始。还可以通过 Agent Client Protocol（ACP）接入其他工具。",
      "docs/COMPATIBILITY",
      "Check compatibility",
      "查看兼容性",
    ],
    [
      "Can I work without code?",
      "不写代码也能用吗？",
      "Try one slide or ten spreadsheet rows first.",
      "可以。先试做一页幻灯片或十行表格，核对后再继续。",
      "examples/README",
      "Try a report",
      "试做一份销售周报",
    ],
    [
      "What happens at the deadline?",
      "巡航时间到了会怎样？",
      "No new rounds start. The current round keeps its timeout.",
      "到点后不再开启新一轮，当前轮次仍按自身的超时限制运行。",
      "docs/guide/autopilot",
      "Read about Autopilot",
      "了解自主巡航",
    ],
    [
      "What leaves my computer?",
      "哪些数据会离开我的电脑？",
      "History stays local. Agents may share prompts, files, handoffs and output with providers.",
      "历史保存在本机。Agent 可能把请求、文件、交接摘录和工具输出发送给服务商。",
      "PRIVACY",
      "Review permissions",
      "查看数据与权限",
    ],
    [
      "How do I update?",
      "桌面客户端怎么更新？",
      "Settings → About Ekiden → Check for updates.",
      "打开「设置 → 关于 Ekiden → 检查更新」。",
      "CHANGELOG",
      "View changes",
      "查看更新日志",
    ],
  ];
  return `<section class="section faq" id="questions" aria-labelledby="faq-h"><div class="wrap">
    <div><h2 id="faq-h">${t("Common questions", "常见问题")}</h2>
    <a class="inline" href="${file("docs/guide/troubleshooting")}">${t("Open troubleshooting guide", "打开排障指南")}${icon(ArrowRight, 16)}</a></div>
    <div class="answers">${questions
      .map(
        ([q, cn, answer, translation, path, action, cnAction], i) =>
          `<details name="questions"${!i ? " open" : ""}><summary>${t(q, cn)}${icon(Plus, 20)}</summary>
        <p>${t(answer, translation)}</p><a class="inline" href="${file(path)}">${t(action, cnAction)}${icon(ArrowRight, 15)}</a>
      </details>`,
      )
      .join("")}</div>
  </div></section>`;
}

function downloads({ t, file }, version) {
  const options = [
    [
      "win",
      Monitor,
      "Windows",
      "x64",
      [
        ["Ekiden-windows-x64-setup.exe", t("Installer", "安装版")],
        ["Ekiden-windows-x64.zip", t("Portable ZIP", "便携版 ZIP")],
      ],
      t(
        "Unsigned. Install for your Windows account or extract the entire ZIP.",
        "暂未签名。可安装到当前账号，或将 ZIP 完整解压后运行。",
      ),
    ],
    [
      "mac",
      Laptop,
      "macOS",
      "Apple silicon",
      [["Ekiden-macos-arm64.zip", t("Download ZIP", "下载 ZIP")]],
      t(
        "Ad hoc signed, not notarized. Move the extracted app to Applications.",
        "临时签名，未经公证。解压后移入「应用程序」。",
      ),
    ],
    [
      "source",
      Terminal,
      t("Source", "源码"),
      "Linux · Windows · macOS",
      [[null, t("Read build steps", "查看构建步骤")]],
      t(
        "Build with Git, Node.js 24 LTS and pnpm. Linux users can start here.",
        "使用 Git、Node.js 24 LTS 和 pnpm 构建。Linux 请从这里开始。",
      ),
    ],
  ];
  return `<section id="download" class="closing" aria-labelledby="download-h"><div class="wrap">
    <div class="packages"><div class="close-type"><h2 id="download-h">${t("Get Ekiden", "下载 Ekiden")}</h2>
    <a class="btn primary" href="${download}">${t("Latest release", "最新发布")} ${icon(ArrowUpRight, 16)}</a></div>
    <p class="platforms-intro">${t("Guide for", "适用于")} v${escape(version)} · ${t("Check each download against SHA256SUMS from the same release.", "请用同一正式版的 SHA256SUMS 核对下载文件。")} <a href="${file("docs/guide/quickstart")}#${t("installation", "安装与登录")}">${t("Installation guide", "安装指南")} ${icon(ArrowRight, 15)}</a></p>
    <div class="platforms" data-ui="install-options" role="group" aria-label="${t("Choose your platform", "选择安装平台")}">${options
      .map(
        ([os, glyph, title, arch, links, note]) => `
      <div data-platform="${os}">
        <div class="platform-title"><h3>${icon(glyph, 23)}${title}</h3><small hidden>${t("Your OS", "当前系统")}</small></div>
        <p>${arch}</p><p>${note}</p>
        <div>${links.map(([filename, action]) => `<a href="${filename ? download + "/download/" + filename : file("README") + "#" + t("installation", "安装")}">${action} ${icon(filename ? Download : ArrowRight, 15)}</a>`).join("")}</div>
      </div>`,
      )
      .join("")}</div>
    <p class="ffmpeg">${t("Electron includes FFmpeg (LGPL 2.1+). Get its source and patches from", "Electron 包含 FFmpeg（LGPL 2.1+）。源码与补丁见发布页的")} <a href="${download}">FFmpeg-source.tar.gz</a>${t(".", "。")}</p></div>
    ${footer({ t, file })}
    </div></section>`;
}

function footer({ file, t }) {
  const footerLink = (path, en, cn) => `<a href="${file(path)}">${t(en, cn)}</a>`;
  return `<footer class="footer-columns"><nav aria-label="${t("Resources", "资料")}">
        <div><b>${t("Learn", "了解产品")}</b>${footerLink("docs/guide/branching", "Branch a chat", "会话分支")}${footerLink("examples/README", "Examples", "案例库")}${footerLink("docs/CLI", "CLI reference", "命令行手册")}</div>
        <div><b>${t("Project", "项目")}</b><a href="${repository}/discussions/categories/q-a">${t("Ask a question", "社区问答")}${icon(ArrowUpRight, 15)}</a>${footerLink("docs/COMPATIBILITY", "Compatibility", "兼容性")}${footerLink("CHANGELOG", "Changelog", "更新日志")}<a href="${repository}">GitHub ${icon(ArrowUpRight, 15)}</a></div>
        <div><b>${t("Trust", "隐私与安全")}</b>${footerLink("PRIVACY", "Privacy", "隐私说明")}${footerLink("SECURITY", "Report an issue privately", "私下报告安全问题")}<a href="LICENSE.txt">Apache 2.0</a></div>
      </nav>
      <p class="independence">${t("Ekiden is an independent project. Product names indicate compatibility only. Ekiden designed the letter badges. No endorsement is implied.", "Ekiden 是独立项目，产品名称仅用于说明兼容性。字母徽章由 Ekiden 自行设计，不代表厂商背书。")}</p>
      <div class="credits"><a href="NOTICE.txt">© 2026 Ekiden contributors</a>
        <a href="${file("docs/guide/licenses")}">${t("Credits and licenses", "致谢与许可")}</a><a href="#main">${t("Back to top", "回到顶部")}${icon(ArrowUp, 16)}</a>
      </div></footer>`;
}

export function home(zh, { version }) {
  const locale = language(zh);
  const { t } = locale;
  const heading = t("One conversation for your coding agents", "让编程 Agent 在同一段对话里接力");
  const lead = t(
    "Plan with one agent, build with another and switch back for review. Ekiden keeps it all in one open-source desktop app.",
    "Ekiden 是编程 Agent 的开源桌面工作台。<br>让一个规划，另一个写代码，再切回来审查。",
  );
  const body = `<main id="main">
    ${marks}
    <section class="hero" aria-labelledby="hero-h">
      <img class="landscape" src="docs/assets/ekiden-relay.webp" width="1942" height="809" fetchpriority="high" alt="${t("Two runners pass a red sash beside a lake in a Japanese ekiden relay.", "湖边的驿传接力赛，两位跑者正交接红色绶带。")}">
      <div class="wrap">
        <h1 id="hero-h">${t("Your coding agents,<br>one conversation.", "换个 Agent，<br>接着上次的对话。")}</h1>
        <p class="hero__lead">${lead}</p>
        <div class="btn-row">
          <a class="btn primary" href="#download">${icon(Download, 17)}${t("Download Ekiden", "下载 Ekiden")}</a>
          ${playback(t, "handoff.gif", t("Switch agents", "切换 Agent"), t("Watch a handoff", "观看交接演示"))}
        </div>
      </div>
    </section>
    ${agents(locale)}
    ${tour(locale)}
    ${accounts(locale)}
    ${evidence(locale)}
    ${faq(locale)}
    ${downloads(locale, version)}
  </main>
  ${player(locale)}`;
  return documentPage(locale, {
    title: "Ekiden · " + heading,
    description: lead.replace("<br>", ""),
    peer: language(!zh).file("index"),
    home: true,
    body,
  });
}
