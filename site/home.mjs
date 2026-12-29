import { readFileSync } from "node:fs";
import {
  ArrowRight,
  ArrowUpRight,
  ArrowUp,
  GitBranch,
  Check,
  Download,
  Flag,
  ListChecks,
  Plus,
  Pause,
  Settings2,
  RotateCcw,
  Search,
  ArrowDown,
  Play,
  Monitor,
  Terminal,
  Laptop,
  MessagesSquare,
  CircleAlert,
  Clock3,
} from "lucide";
import { filmLink, filmName, player, scenes } from "./film.mjs";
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
  return `<a class="agents wrap" href="${file("docs/COMPATIBILITY")}">
      <span>${t("Bring your agents", "接入已有的 Agent")}</span>
      ${tools.map(([id, name]) => `<span>${mark(id)}${name}</span>`).join("")}
      <span>${t("All agents", "全部 Agent")}${icon(ArrowRight, 16)}</span>
    </a>`;
}

// Only reviewed exports go to the offline guide. Source captures and masters stay out.
export const homeMedia = [
  ...["zh-CN", "en"].flatMap((lang) => [
    filmName(lang),
    filmName(lang, true),
    ...Object.keys(scenes).flatMap((stage) => [
      `${stage}-${lang}.webp`,
      `motion-${stage}-${lang}.webp`,
    ]),
  ]),
];

function hero(locale) {
  const { t } = locale;
  return `<section class="hero" aria-labelledby="hero-h">
    <div class="wrap">
      <h1 id="hero-h">${t("Coding agents on autopilot.", "让 Agent 接力写代码")}</h1>
      <div class="intro">
        <p>${t(
          "Give Ekiden a goal and a time limit. Local agents take turns writing, testing and reviewing code. Ekiden commits approved changes locally.",
          "设好目标和时限，Ekiden 自主巡航。<br><span>Codex 和 OpenCode 分工开发和测试，</span><span>审查通过后提交到本地。</span>",
        )}</p>
        <div class="btn-row">
          ${filmLink(locale)}
          <a class="inline" href="#relay">${t("See steps", "接力过程")}${icon(ArrowDown, 17)}</a>
        </div>
      </div>
    </div>
    <div class="landscape"><img src="docs/assets/ekiden-relay.webp" width="1942" height="809" fetchpriority="high" alt="${t("Beneath Mount Fuji, two ekiden runners pass a red sash by the lake.", "富士山下，两名驿传选手沿湖交接红色绶带。")}"></div>
  </section>
  <section id="relay" class="handoff wrap" aria-labelledby="relay-title">
    <h2 id="relay-title">${t("One bug, four agents", "四个 Agent 修一个 Bug")}</h2>
    ${example(locale)}
  </section>`;
}

// Each photo is a crop from the same desktop run. Radio controls work without JS.
function example({ t, lang }) {
  const steps = [
    [
      "plan",
      t("Plan", "规划"),
      "Pacer",
      t(
        "Pacer plans to fix stale results without breaking keyboard navigation.",
        "Pacer 确认了两个要求。清空搜索后旧结果不能再出现，方向键仍要可用。",
      ),
      t("Pacer is checking the goal and recent commits.", "Pacer 正在核对目标和最近的提交。"),
    ],
    [
      "build",
      t("Edit", "执行"),
      "Builder",
      t(
        "Builder adds a request ID. The existing test for a normal search passes.",
        "Builder 给请求加上序号。原有的普通搜索测试通过了。",
      ),
      t("Builder is editing the search code.", "Builder 正在修改搜索代码。"),
    ],
    [
      "review",
      t("Review", "退回"),
      "Scout",
      t(
        "Scout sends it back. No test covers a response arriving after you clear the search.",
        "Scout 要求补测。清空搜索框后，如果旧结果才返回，列表会怎样？",
      ),
      t("Scout is reviewing the first patch.", "Scout 正在审查第一版改动。"),
    ],
    [
      "relay",
      t("Relay", "接力"),
      "Builder → Relief",
      t(
        "Builder hits a rate limit. Its backup, Relief, takes the patch and adds the missing search test.",
        "Builder 遇到限流，候补 Relief 接过改动，按审查意见补测迟到的搜索结果。",
      ),
      t(
        "Relief takes over from Builder to fix the search bug.",
        "巡航执行者从 Builder 换成 Relief，继续修复搜索问题。",
      ),
    ],
    [
      "approve",
      t("Commit", "提交"),
      "Scout → Pacer",
      t(
        "Both tests pass. Scout approves the fix. Ekiden commits locally and Pacer ends the run.",
        "两项测试和复审都通过了。Ekiden 提交到本地，Pacer 在下一轮结束巡航。",
      ),
      t("Scout is reviewing the change again.", "Scout 正在复审。"),
    ],
  ];
  return `<fieldset class="race" data-ui="cruise-example">
    <legend class="sr-only">${t("Trace a handoff. Fix stale results after clearing search.", "逐步查看多 Agent 接力。修复清空搜索后旧结果重新出现的问题。")}</legend>
    <div class="race-legs">${steps
      .map(([stage, label, who, copy, alt], i) => {
        const name = stage + "-" + lang + ".webp";
        return `<input class="sr-only" type="radio" name="leg" id="leg-${i}" data-at="${scenes[stage]}" aria-describedby="detail-${i}"${stage === "relay" ? " checked" : ""}>
      <label for="leg-${i}">${label}</label>
      <div class="race-leg">
        <div class="race-art"><span>${who.replace(/^(\w+) → /, "<small>$1 → </small>")}</span>
        <img src="media/${name}" data-motion="media/motion-${name}" width="1548" height="${name === "plan-en.webp" ? 450 : 418}" ${stage === "relay" ? 'fetchpriority="high"' : 'loading="lazy"'} alt="${alt}"></div>
        <p id="detail-${i}">${copy}</p>
      </div>`;
      })
      .join("")}
      <div class="race-tools">
        <button type="button" class="toggle-motion" hidden>${icon(Pause, 19)}${icon(Play, 19)}</button>
      </div>
    </div>
    <div class="race-note">
      <p>${t("Desktop recording with simulated agents and limits.", "桌面端实录，模拟了 Agent 和限流。")}</p>
      <div class="btn-row">
        <button type="button" class="inline" data-clip hidden>${icon(Play, 16)}${t("Play this scene", "播放这一步")}</button>
        <a href="#panel-autopilot" class="inline">${t("See the report", "查看巡航报告")}${icon(ArrowRight, 16)}</a>
      </div>
    </div>
  </fieldset>`;
}

function reproduce({ t, file }) {
  const idle = t("Search cleared", "搜索已清空");
  return `<section class="section reproduce wrap" id="reproduce" aria-labelledby="reproduce-h">
    <div class="story">
      <h2 id="reproduce-h">${t("Did the fix hold?", "旧结果<span>还会回来吗？</span>")}</h2>
      <p>${t(
        "Relief added one test. Search for “old”, clear the field, then let the response arrive. Run both versions here in your browser.",
        "搜索 old，立刻清空输入框，再让旧请求返回。在浏览器里跑一次 Relief 补上的测试。",
      )}</p>
      <details class="local">
        <summary>${icon(Terminal, 19)}${t("Run the cruise locally", "在本机复现整趟巡航")}${icon(Plus, 18)}</summary>
        <p>${t("Use Git, Node.js 24 and pnpm in the ", "准备 Git、Node.js 24 和 pnpm，进入")}<a href="${file("README")}#${t("installation", "安装")}">${t("source directory", "源码目录")}</a>${t(". Four scripted agents run real checks in a temporary Git repo. No API key required. See ", "。四个模拟 Agent 在临时仓库跑测试、做提交，无需 API 密钥。详见")}<a href="${file("examples/README")}">${t("example output", "示例结果")}</a>${t(".", "。")}</p>
        <div class="prose"><pre><code>pnpm install --frozen-lockfile
pnpm build
pnpm example:cruise</code></pre></div>
      </details>
    </div>
    <div class="experiment" data-ui="regression">
      <div class="query" aria-hidden="true">${icon(Search, 22)}<span>${idle}</span></div>
      <div class="comparison">
        <div><h3>${t("Before", "修复前")}</h3><output>old</output></div>
        <div><h3>${t("After", "修复后")}</h3><output>${t("No results", "列表为空")}</output></div>
      </div>
      <div class="trial-actions">
        <span role="status">${t("The new code ignores the late reply.", "新代码忽略了迟到的结果。")}</span>
        <button class="btn" type="button" hidden>${icon(RotateCcw, 17)}${t("Replay test", "重放测试")}</button>
      </div>
    </div>
  </section>`;
}
function tour({ t, zh, file }) {
  const pages = [
    {
      key: "autopilot",
      title: t("Cruise report", "巡航报告"),
      glyph: Flag,
      copy: t(
        "One local commit. Both tests pass. Arrow keys still need a manual check.",
        "巡航留下一个本地提交。两项测试通过了，方向键操作还得手动确认。",
      ),
      image: "cruise-report-" + (zh ? "zh-CN" : "en") + ".png",
      alt: t(
        "Simulated agents complete a cruise in two rounds with one handoff and one local commit.",
        "模拟 Agent 跑完两轮巡航，换棒一次，留下一个本地提交。",
      ),
      action: t("Set up a cruise", "设置巡航"),
    },
    {
      key: "chats",
      title: t("Chat", "单会话"),
      glyph: MessagesSquare,
      copy: t(
        "Ask a question for a read-only answer. Ask for a change and the executor takes the plan. New instructions send it back for review.",
        "问问题时只读代码。要改代码时，执行者接过计划。中途补充要求，会先停下复核。",
      ),
      image: "chat-planning-" + (zh ? "zh-CN" : "en") + ".png",
      recording: "handoff.gif",
      alt: t(
        "A simulated agent follows a plan with two files, two checks and a reason to replan. The user is adding a keyboard constraint.",
        "模拟 Agent 按计划执行，展开可见两个文件、两条验证命令和重规划条件。用户在输入框补充键盘操作要求。",
      ),
      action: t("See how chat works", "了解对话与交接"),
    },
    {
      key: "teamwork",
      title: t("Feature map", "功能清单"),
      glyph: ListChecks,
      copy: t(
        "Each task has its own checks. Verify Escape first, then tackle delayed results. Run the final review across both.",
        "先验收 Esc 清空搜索，再处理旧请求。每项单独测试，最后一起复核。",
      ),
      image: "feature-map-" + (zh ? "zh-CN" : "en") + ".png",
      alt: t(
        "The feature map in a simulated cruise shows one verified local commit and the dependent task in progress.",
        "模拟巡航的功能清单显示第一项已验收并提交，依赖它的第二项正在执行。",
      ),
      action: t("Follow a feature map", "跟进功能清单"),
      guide: file("docs/guide/autopilot") + t("#follow-a-feature-map", "#跟进功能清单"),
    },
    {
      key: "git",
      title: t("Review changes", "审查改动"),
      glyph: GitBranch,
      copy: t(
        "Inspect the change line by line. The request ID keeps outdated results out of the list.",
        "逐行核对补丁。这里用请求序号识别迟到的结果。",
      ),
      image: t("review-light-en.png", "review-light.png"),
      dark: t("review-dark-en.png", "review-dark.png"),
      alt: t("A Git diff that discards stale search results.", "忽略迟到搜索结果的 Git 差异。"),
      action: t("Check a patch", "核对补丁"),
    },
    {
      key: "setup",
      title: t("Cruise setup", "创建巡航"),
      glyph: Settings2,
      copy: t(
        "Set a goal and a deadline. Check the roles and project tests before you start.",
        "设定目标和时限，核对项目检查命令，选好谁来规划、执行和审查。",
      ),
      image: "cruise-setup-" + (zh ? "zh-CN" : "en") + ".png",
      alt: t(
        "Review the isolated worktree, acceptance criteria, roles and deadline before starting.",
        "启动前核对独立工作树、验收条件、角色和时限。",
      ),
      action: t("Set up a cruise", "设置巡航"),
      guide: file("docs/guide/autopilot"),
    },
  ];
  return `<section class="section tour" id="tour" aria-labelledby="tour-h">
    <div class="wrap">
      <div class="tour-index">
        <h2 id="tour-h">${t("Inside Ekiden", "打开 Ekiden")}</h2>
        <div class="tour-links" role="tablist" aria-orientation="vertical" aria-labelledby="tour-h" hidden>${pages
          .map(
            ({ key, title, glyph }, i) =>
              `<button type="button" role="tab" id="tab-${key}" aria-controls="panel-${key}" aria-selected="${i === 0}" tabindex="${i === 0 ? 0 : -1}">${icon(glyph, 20)}${title}${icon(ArrowRight, 18)}</button>`,
          )
          .join("")}</div>
      </div>
      <div class="tour-views">
        ${pages
          .map(({ key, title, copy, image, dark, alt, action, recording, guide }) => {
            const original = "docs/assets/" + image;
            const { width, height } = screenshots.get(original);
            const sizes = "(max-width: 799px) 90vw, min(59vw, 864px)";
            return `<div class="tour-panel" role="tabpanel" tabindex="0" id="panel-${key}" aria-labelledby="tab-${key}">
            <noscript><h3>${title}</h3></noscript>
            <a class="app-frame" href="${original}" aria-label="${t("Open full screenshot", "查看大图") + " · " + title}">
              <picture>${dark ? `<source media="(prefers-color-scheme: dark)" data-original="docs/assets/${dark}" srcset="${srcset("docs/assets/" + dark)}" sizes="${sizes}">` : ""}
              <img width="${width}" height="${height}" src="${original}" srcset="${srcset(original)}" sizes="${sizes}" loading="lazy" alt="${alt}"></picture>
            </a>
            <div class="tour-copy">
              <p>${copy}</p>
              <a class="inline" href="${guide ?? file("docs/guide/" + key)}">${action}${icon(ArrowRight, 16)}</a>
              ${recording ? playback(t, recording, title, t("Watch a manual handoff", "观看手动交接")) : ""}
            </div>
          </div>`;
          })
          .join("")}
      </div>
    </div>
  </section>`;
}

function playback(t, file, label, action = t("Watch demo", "观看演示")) {
  return `<a class="inline" href="docs/assets/${file}" data-demo="docs/assets/${file}" data-title="${label}">${icon(Play, 16)}${action}</a>`;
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
  return `<details name="questions" class="relay" id="accounts">
    <summary id="relay-h">${t("Who takes over at a rate limit?", "限流后，谁来接手？")}${icon(Plus, 20)}</summary>
    <p>${t(
      "Once the limit is confirmed and a retry is safe, Ekiden tries your other accounts for the same agent, then the next agent you chose.",
      "确认额度耗尽且能安全重试后，先换同一 Agent 的其他账号，再按你设置的顺序交给候补。",
    )}</p>
    <div class="account-demo" data-ui="account-queue" role="group" aria-labelledby="relay-h" hidden>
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
    <div class="btn-row">
      <a class="inline" href="${file("docs/guide/accounts")}">${t("Set the order", "设置接力顺序")}${icon(ArrowRight)}</a>
      ${playback(t, "failover.gif", t("Account failover", "多账号接力"))}
    </div>
  </details>`;
}

function faq(locale) {
  const { t, file } = locale;
  const questions = [
    [
      t("Can I step away during a cruise?", "巡航时可以离开电脑吗？"),
      t(
        "Check the project commands and leave extra command requests off. Ekiden pauses for decisions or when it can’t confirm that a previous attempt has stopped.",
        "先核对项目命令，保持「接收额外命令申请」关闭。遇到关键决策，或无法确认上次执行已停止，巡航会暂停。",
      ),
      "docs/guide/autopilot",
      t("Set limits", "设置巡航边界"),
    ],
    [
      t("Can I start with one agent?", "只有一个 Agent 能用吗？"),
      t(
        "Yes. One compatible agent can fill multiple roles. The default chat planner needs a version of Codex or OpenCode with read-only access.",
        "可以。兼容的 Agent 能分阶段承担多个角色。默认对话需要支持只读规划的 Codex 或 OpenCode 版本。",
      ),
      "docs/COMPATIBILITY",
      t("Check compatibility", "查看兼容性"),
    ],
    [
      t("What happens to my uncommitted edits?", "还没提交的改动怎么办？"),
      t(
        "Choose a separate Git worktree. It starts from your current commit and leaves your edits in place. Merging is up to you.",
        "选独立 Git 工作树，从当前提交开始。未提交的改动留在原目录，巡航结果由你决定是否合并。",
      ),
      "docs/guide/worktrees",
      t("Use a worktree", "使用工作树"),
    ],
    [
      t("What happens when time runs out?", "到了时限会立刻停止吗？"),
      t(
        "No new rounds start. The current round keeps its own timeout. Automatic recovery can use extra quota.",
        "到点后不再开新轮，当前轮次按自己的时限收尾。自动恢复可能增加用量。",
      ),
      "docs/guide/autopilot",
      t("Set a deadline", "设置时限"),
    ],
    [
      t("What leaves my computer?", "哪些数据会离开我的电脑？"),
      t(
        "History stays local. Your agents may send prompts, files, handoff notes and tool output to their providers.",
        "历史保存在本机。Agent 可能把请求、文件、交接摘录和工具输出发送给服务商。",
      ),
      "PRIVACY",
      t("Data and permissions", "数据与权限"),
    ],
  ];
  return `<section class="section faq wrap" id="questions" aria-labelledby="faq-h">
    <h2 id="faq-h">${t("Cruise questions", "开始巡航之前")}</h2>
    <div class="answers">
      ${accounts(locale)}
      ${questions
        .map(
          ([q, answer, path, action]) =>
            `<details name="questions"><summary>${q}${icon(Plus, 20)}</summary>
          <p>${answer}</p><a class="inline" href="${file(path)}">${action}${icon(ArrowRight, 15)}</a>
        </details>`,
        )
        .join("")}
    </div>
  </section>`;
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
    <p class="platforms-intro"><a href="${file("CHANGELOG")}">${t("What’s new in", "更新日志")} v${escape(version)}</a> · ${t("Check each download against SHA256SUMS from the same release.", "请用同一正式版的 SHA256SUMS 核对下载文件。")} <a href="${file("docs/guide/quickstart")}#${t("installation", "安装与登录")}">${t("Installation guide", "安装指南")} ${icon(ArrowRight, 15)}</a></p>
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
      <p class="independence">${t("Ekiden is independent. Our letter badges indicate compatibility, with no endorsement implied.", "Ekiden 独立开发。自制字母图标仅表示兼容性，不代表厂商背书。")}</p>
      <div class="wordmark" aria-hidden="true">Ekiden</div>
      <div class="credits"><a href="NOTICE.txt">© 2026 Ekiden contributors</a>
        <a href="${file("docs/guide/licenses")}">${t("Credits and licenses", "致谢与许可")}</a><a href="#main">${t("Back to top", "回到顶部")}${icon(ArrowUp, 16)}</a>
      </div></footer>`;
}

export function home(zh, { version }) {
  const locale = language(zh);
  const { t } = locale;
  return documentPage(locale, {
    title:
      "Ekiden · " +
      t("Autopilot and handoffs for coding agents", "编程 Agent 的自主巡航与多 Agent 接力"),
    description: t(
      "Coordinate local coding agents on one goal. See a real cruise hand over a patch, run tests and produce a reviewed Git commit.",
      "给本机的编程 Agent 设好目标和时限。看一次自主巡航如何在限流后接力改代码、跑测试、通过审查并提交到本地。",
    ),
    peer: language(!zh).file("index"),
    home: true,
    body: `<main id="main">
      ${marks}
      ${hero(locale)}
      ${reproduce(locale)}
      ${tour(locale)}
      ${agents(locale)}
      ${faq(locale)}
      ${downloads(locale, version)}
    </main>
    ${player(locale)}`,
  });
}
