# 客户端构建、发布与归属说明

[English](./MAINTAINERS.md) · [贡献指南](../CONTRIBUTING.md) · [架构](./ARCHITECTURE.md) · [使用手册](./DESKTOP.zh-CN.md)

想直接下载使用，请看[安装与登录](./guide/quickstart.zh-CN.md#安装与登录)。本页供构建、验证和发布客户端的维护者使用。

## 本地打包

**Windows x64**　运行 `pnpm desktop:installer`，生成仅为当前用户安装的未签名 NSIS 包 `build/windows/Ekiden-windows-x64-setup.exe`。它使用独立目录，不轮换 `release/`。从仓库根目录运行 `pnpm desktop:pack`，然后打开 `release/win-unpacked/Ekiden.exe`。请保留解包目录内的运行文件。开发时在两个平台都可使用 `pnpm desktop`。

**本地版本保留**　使用 `pnpm desktop:pack` 或 `pnpm desktop:pack:mac` 成功打包后，`release/` 中两个平台合计保留最近三份完整客户端。新包沿用对应平台的标准启动路径，旧包按 `app.asar` 的生成时间排序。超出上限的构建及随包文件会自动删除。想长期保留某份客户端，请先将其完整目录复制到 `release/` 之外。直接调用 `electron-builder` 不会触发轮换。

### macOS

已有本机打包的应用时，双击 `Ekiden.app` 即可打开。应用内置 Electron 运行时，项目测试用的 Git、Node、包管理器及各 Agent 仍使用本机工具。从源码构建 Apple Silicon 版本可在仓库根目录运行以下命令。

```sh
pnpm install --frozen-lockfile
pnpm desktop:pack:mac
open "release/mac-arm64/Ekiden.app"
```

### 验证 Windows 解包版

在包含 `Ekiden.exe` 的目录打开 PowerShell。下面的命令用包内运行时检查 Node.js 和 SQLite，结束后恢复原来的环境变量。正常打开桌面客户端时不要设置此变量。

```powershell
$previous = $env:ELECTRON_RUN_AS_NODE
try {
  $env:ELECTRON_RUN_AS_NODE = '1'
  & .\Ekiden.exe .\resources\app.asar\dist\cli.js doctor --runtime-only --json | Out-Host
  if ($LASTEXITCODE -ne 0) { throw "CLI 检查失败" }
} finally {
  $env:ELECTRON_RUN_AS_NODE = $previous
}
```

## 离线产品站

在源码目录运行 `pnpm site:build`，打开 `build/site/index.zh-CN.html` 或 `build/site/index.html`。两者均可直接从磁盘浏览。分发时请保留完整目录。桌面客户端的 `resources/guide` 包含同一套文件。如需下载离线站点，请在 `main` 上[单独手动运行 Check](#桌面发布)。只有这种运行方式会上传 `ekiden-guide` 制品，保留 7 天。

推送到公开仓库的 `main` 分支时，只有改动了[官网相关文件](../.github/workflows/pages.yml)，[Publish website](https://github.com/zayx1228/Ekiden/actions/workflows/pages.yml) 才会自动更新[官网](https://zayx1228.github.io/Ekiden/index.zh-CN.html)。这些文件包括已发布的手册、素材，以及 `package.json` 和 `pnpm-lock.yaml` 等共享构建文件。向[手册清单](../site/manual.mjs)添加内容时，请同步检查触发路径。工作流只将 `build/site` 部署到 GitHub Pages。如需重新部署同一版本，可在 `main` 上手动运行该工作流。发布后请检查两种语言的页面及下载链接。

直接修改仓库里的[产品站源码](../site/home.mjs)、操作手册和[案例库](../examples/README.zh-CN.md)。将成对的新页面和已获授权的资源加入 [manual.mjs](../site/manual.mjs) 清单。修改 Agent 注册表后运行 `pnpm docs:compat`。构建时会检查本地链接、锚点、标签、资源文件和外部资源引用。

更换首页截图时，先检查原始 PNG 是否包含隐私信息。运行 `pnpm exec electron scripts/refresh-site-previews.mjs`，移除 `site/previews` 中该截图的旧版预览，将新 WebP 和原图一并提交。运行 `pnpm site:build` 核对原图哈希与图片链接。在深浅两种主题下分别点击预览，检查打开的原图是否与预览一致。

首页按 `pnpm example:cruise` 的流程演示。录制时使用独立的临时桌面配置，在演示旁明确标注模拟 Agent 和限流。更换录像前，分别在修复前后运行回归测试，复核审查结论和本地提交。

将网页用的文件放在 `site/media`，加入 [home.mjs](../site/home.mjs) 的 `homeMedia` 清单。每种语言分别导出 1440 × 810 横版和 720 × 1280 竖版，均为 40 秒，采用 H.264 视频和 AAC 音频，保持[章节时间](../site/film.mjs)一致。原始素材和母版留在包外。运行 `pnpm test:desktop` 检查离线播放、章节跳转和回归演示。

### 发布目标

Ekiden 匿名查询官方仓库 `zayx1228/Ekiden` 的正式版。请确保 `package.json` 的 `repository` 与[允许的发布目标](../src/repository.ts)一致。保留 npm 的 `private` 标志，避免误发到软件包注册表。更新链接或接入 Agent 时，运行 `pnpm docs:links`、`pnpm docs:compat` 和 `pnpm site:build`。

合并下载页面的改动前，请核对正式版、校验清单和链接。客户端迁移见[更新指南](./guide/projects.zh-CN.md)。

## 版本约定

`package.json` 采用「主版本.次版本.修订号」。兼容修复递增修订号，功能版本递增次版本。0.x 期间如有不兼容变化，在下一个次版本的升级说明里标出。1.0 之后，不兼容变化递增主版本。同步更新[英文](../CHANGELOG.md)和[中文](../CHANGELOG.zh-CN.md)日志，最新版本各写 1 至 8 条纯文本要点，说明必要的迁移和备份步骤。客户端和发布页共用这些说明。

一次发行由产品版本、工作流编号和完整 Git 提交共同确定。同一个产品版本可有多个构建。标签沿用 `desktop-N-SHA12`，兼容现有启动器。本地开发版没有工作流编号。有编号的包必须从工作流指定提交的干净检出构建。

## 桌面发布

推送到 `main`、`codex/**`、`release/**` 或向 `main` 提交 PR 时，GitHub 会运行 [Linux 检查](../.github/workflows/check.yml)。同一分支或 PR 上的新提交会取消上一次检查。向 `main` 推送前请先提交，在干净的工作区运行 `pnpm verify:main`。[本地钩子](../CONTRIBUTING.zh-CN.md#维护主分支)会核对要推送的提交。

如果 PR 只改动根目录、`docs/` 或 `examples/` 下的 Markdown 文件，Linux 会运行 `pnpm test:docs`，同时保留敏感信息扫描、链接检查、构建和示例验证。找不到比较基线时运行全套检查。

每天北京时间 03:00（UTC 19:00），**Desktop** 会比较最近一次完整发布的桌面版与当前 `main`。如果只改了官网、文档、示例或测试，计划步骤会输出 `no-desktop-changes`，跳过打包和发布。[官网](https://zayx1228.github.io/Ekiden/index.zh-CN.html)独立更新，离线手册随下一次桌面版发布。

仅调整自动检查、定时计划、旧版本保留策略或发布流程也会跳过每日打包。工作流会核对两个桌面工作流中的打包配置和 Windows 签名设置。发布脚本有改动时，使用当前解析逻辑读取上一版的版本号和更新日志，与已发布的版本说明核对。整个过程不会执行旧版本的代码。

只要客户端、依赖、内置版本信息、签名、打包命令或交付文件有待发布的改动，即使最后一次提交只改了文档，工作流也会执行全平台检查，打包 Windows x64 和 macOS arm64 客户端，全部通过后发布 GitHub Release。失败或取消的运行不会改变比较基准。如果将打包逻辑迁入其他工作流，请同步修改[发布判断](../scripts/publish-desktop.ts)和[测试](../tests/publish-desktop.test.ts)。

- 只做全平台检查时，选择 **Actions → Check → Run workflow** 或执行 `gh workflow run check.yml --ref main`。
- 要打包并发布，在 **Actions → [Desktop](https://github.com/zayx1228/Ekiden/actions/workflows/desktop.yml) → Run workflow** 选择 `main`，或执行 `gh workflow run desktop.yml --ref main`。手动运行也可单独发布离线手册更新。如果最近一次验证通过的正式版已使用该提交，工作流会跳过打包。需要重新打包时，勾选 **Rebuild** 或加上 `-f rebuild=true`。
- 多个发布请求依次执行。发布前和清理旧版本前，工作流都会确认该提交仍是远程 `main` 的最新提交。

**仅在已审查的历史改写后使用。** 常规发布和重新打包都会拒绝分叉。先备份已发布文件，核对提交映射并审查新 main 的内容。仅允许替换同一产品版本的构建。在本机运行 `node -p "require('node:crypto').hash('sha256', 'OLD:NEW')"`，将 `OLD` 换成最新已验证正式版的完整提交号，`NEW` 换成已审查的 main 完整提交号，使用小写且不留空格。再将结果填入 `gh workflow run desktop.yml --ref main -f rebuild=true -f migration=DIGEST`。计划和发布两个任务都会核对这对提交、版本、旧标签及校验清单。任一提交变化都要重新审查，回退仍会被拒绝。

即使单独运行的 Check 已通过，每次桌面打包仍会在 Linux、macOS 和 Windows 上重新运行全套测试。Windows 把测试分到两台机器。在本地运行 `pnpm test --project=cruise-core` 可复现巡航核心、恢复与真实 CLI 进程测试，运行 `pnpm test --project=remaining` 可复现其余测试。新增文件默认归入第二组，具体分工见 [vitest.config.ts](../vitest.config.ts)。运行 `pnpm test` 可一次验证两组。正式发布前两个 Windows 任务均须通过。

Windows 签名关闭时，Windows 和 macOS 的打包任务各自用解压后的内置 CLI 检查两份示例配置，再用隔离配置验收 Electron，上传前执行 `pnpm example:relay` 检查离线接力。独立检查或签名前检查会自行构建并验收桌面端。全程不需要模型密钥。

CI 的守护进程测试使用同一任务刚编译的 CLI。Node 编译缓存只保存在运行器的临时目录中。要复现编译版测试，先运行 `pnpm build`，然后仅为测试命令设置 `EKIDEN_TEST_BUILT_CLI=1`。

[两个平台的打包任务](../.github/workflows/build-desktop.yml)和全平台测试并行执行，使用同一个提交。只有测试和两个平台的打包都通过后，发布任务才能写入正式版。干净的 Windows 托管环境先将 NSIS 安装到默认目录 `%LOCALAPPDATA%/Programs/Ekiden Desktop`，检查开始菜单和内置 CLI，对照便携版比对主程序和应用归档，然后卸载并确认独立的 ZIP 启动器目录 `Programs/Ekiden` 和用户资料都未受影响。两个 ZIP 解压后都要能运行内置 CLI，Mac 版还需通过临时签名检查。上传并核对 SHA-256 后，两个平台会出现在[同一个 Release](https://github.com/zayx1228/Ekiden/releases/latest) 中。

分支不存在、历史回退或与上次成功发布的历史分叉时，发布检查会拒绝构建。只有工作流的完整 SHA 仍是远程 main 顶端时，重跑才能发布。发布成功后删除中转文件，失败时保留一天。如果中转文件已过期，请重新运行所有作业。

Desktop 工作流按运行编号从新到旧选取**三个不同的产品版本**，每个版本只保留最新一次成功构建。例如 0.5.1 已连续构建 21、22、23 三次，第一次发布 0.6.0 后仍可下载 0.5.1 的第 23 次构建。再次发布 0.6.0 时只替换上一个 0.6.0。晚完成的旧构建不会顶替同版本的新构建。在该工作流之外创建的版本、预览版、草稿、上传不完整的版本、缺少产品版本号的历史包和带有其他附件的版本不参与自动清理。已经删除的历史下载不会自动恢复。

发布程序核对草稿和正式版的附件摘要，并确认实际标签指向完整提交。重跑时用已发布版本的 `SHA256SUMS` 核对原有文件，保留原件。清理前验证保留版本的下载及所有待删除标签。验证失败时，先检查发布记录、标签和校验文件，切勿强行移动标签。GitHub 会逐条执行删除。如果中途失败，请先核对剩余版本再重试。

### 数据升级与故障恢复演练

升级前退出桌面端、CLI 和后台巡航，确认没有写入进程。私下备份**整个状态目录**，包括 SQLite 附属文件、日志和已保存的技能。首次以可写方式打开未编号的数据库时，[迁移程序](../src/store-schema.ts) 会在同一事务中完成升级，所有步骤成功后才更新 `PRAGMA user_version`。将新步骤追加到列表末尾，保持已发布步骤的顺序。只读历史查询不会触发迁移。遇到过新的版本，客户端会拒绝可写打开。较早的客户端可能缺少该保护。

1. 在临时配置中保留一份草稿、一段已完成的对话和一次已取消的巡航。停止所有进程，复制两份状态目录。每次通过 `EKIDEN_STATE_DIR` 选择副本，连续打开两次，核对草稿和取消状态。运行 `pnpm exec vitest run tests/store-schema.test.ts tests/publish-desktop.test.ts` 离线验证失败和重试路径。
2. 发现问题版本后，暂停分发并告知用户，记录产品版本、构建编号和 SHA。核对保留版的下载校验值。需要回退时，用旧客户端打开未改动的**升级前副本**，另行保留升级后的历史。切勿调低 `user_version`、让旧版直接使用已升级的数据库或重启停止状态不明的任务。
3. 通过新提交修复或撤销问题改动，发布新的修订版本，在双语更新说明中写明恢复步骤。确认新标签和下载文件，分别用空白配置和受影响配置的副本验证，再建议用户更新。

### 发布隐私与许可证

Linux 检查使用固定校验值的 Gitleaks 扫描当前受 Git 管理的快照。更改仓库可见性前，另行核查所有分支、标签、PR 引用、提交者信息、工作流日志、附件与发布说明。当前快照的检查不覆盖旧对象和 GitHub 元数据。真实凭据和本机账号文件请放在仓库之外。发现凭据泄漏应优先撤销凭据。

构建时根据 esbuild 实际输入和已安装的生产依赖，在客户端资源目录生成 `THIRD-PARTY-NOTICES.txt`。新增依赖、原生组件、字体或第三方图片前请复查授权并保留原文。解包后用 `node scripts/check-package.mjs <目录>` 检查归档根目录、依赖声明、Electron 与 Chromium 许可、CLI 和终端组件。只在共享白名单配置打包范围，平台专用的纯排除规则可能误将整个工作目录打入包内。

发布页还提供 `Windows-installer-source.tar.gz`，其中包含 [Windows 安装器插件源码](../third_party/README.md)。升级 electron-builder 时，先比对安装器内的插件与上游发布文件，核对许可，再同步更新对应源码包和校验值。便携版 ZIP 无需运行安装器。

发布任务生成 `FFmpeg-source.tar.gz`，含 Chromium 对应的 FFmpeg 源码、Electron 补丁和说明。升级 Electron 时核对 [Electron DEPS](https://github.com/electron/electron/blob/v44.9.1/DEPS)、[Chromium DEPS](https://chromium.googlesource.com/chromium/src/+/refs/tags/152.0.7977.167/DEPS) 和 [Electron 补丁清单](https://github.com/electron/electron/tree/v44.9.1/patches/ffmpeg)，更新并复核 `scripts/runtime-source.mjs`，验证归档与补丁可应用。保留 LGPL 文本、动态库与上游声明。第三方标识仅用于识别对应服务，不能暗示背书。核对各品牌当前使用要求。

### Windows 代码签名

签名配置完成前，发布工作流把 `WINDOWS_SIGNING` 固定为 `unsigned`，不会向签名服务发送文件。将来公开后，先核对[基金会条款](https://signpath.org/terms)，准备已发布的安装版、项目及隐私链接、多因素认证、审批人员及实际使用证据，再[提交申请](https://signpath.org/apply)。是否通过由基金会决定。

1. 获批后，按[官方说明](https://docs.signpath.io/trusted-build-systems/github)只为当前仓库接入 GitHub。限制签名来源为经过审查的 main 分支 Desktop 工作流，并启用人工审批。更新[代码签名政策](../SECURITY.zh-CN.md#代码签名政策)及项目首页的基金会署名。
2. 将 `.github/signpath/windows-inner.xml` 和 `.github/signpath/windows-installer.xml` 导入 SignPath，配置标识使用去掉扩展名的文件名。两份配置按文件名、Ekiden 产品名及四段版本号严格匹配。不要代签第三方组件。
3. 把提交者的 `SIGNPATH_API_TOKEN` 放在仓库 Actions Secret 中，配置变量 `SIGNPATH_ORGANIZATION_ID`、`SIGNPATH_PROJECT_SLUG`、`SIGNPATH_SIGNING_POLICY_SLUG`。审批人的凭据独立保存。在同一份经过审查的提交中，给 `.github/workflows/build-desktop.yml` 的 `package` 任务恢复 `needs: check`，把 `check` 的 `smoke_in_package` 设为 `false`，并将 `desktop.yml` 中的 `WINDOWS_SIGNING` 切换为 `signpath`。签名前会确认所依赖的检查任务已通过。
4. 先共同审批主程序和卸载程序，再审批重新打包的安装程序。参考 [Orca](https://github.com/stablyai/orca/blob/32c74c490d6ff2422a58ea2925d092b34466a588/.github/workflows/release-cut.yml) 的做法，Ekiden 在 NSIS 嵌入卸载程序前将它提取出来。每次审批最多等待一小时。超时、缺少凭据、发布者不符、签名无效或缺少时间戳都会阻止发布。重跑前先核实已有请求，避免重复审批。

## 上游复用

- Inter、Noto Sans SC 和 JetBrains Mono 从客户端本地加载。字体许可位于 `dist/desktop/fonts`。数据联动通过 @xmldom/xmldom 处理 XML，通过 fflate 写入 PPTX。
- Office 预览使用 yauzl 读取选定的压缩包条目。PDF.js 使用本地工作线程、字符映射、系统字体及两套随附的后备字体（FoxitSymbol 与 FoxitDingbats）。相关许可位于 `dist/desktop/pdf-licenses`。
- 侧栏、导航和输入框使用随应用打包的 Lucide 图标。 [Lucide 许可](../desktop/LICENSE-LUCIDE.txt)
- 巡航小马和山路是本地矢量绘图，鞍布、模型选择器和官网使用同一套 [Ekiden 字母徽章](../desktop/LICENSE-AGENT-MARKS.txt)。
- OpenCode Desktop 使用 Electron。移植了 Windows/macOS 原生窗口控制、本地 renderer 协议和[隔离的 preload 设计](https://github.com/anomalyco/opencode/blob/da5e8f154c3dd382ac84016bd6efefdeb9ca3f47/packages/desktop/src/preload/index.ts)，改为固定资源白名单和本项目的 IPC 方法。Windows 打包沿用相同的 `electron-builder`。源提交为 `da5e8f154c3dd382ac84016bd6efefdeb9ca3f47`，上游许可随程序打包。 [OpenCode 窗口实现](https://github.com/anomalyco/opencode/tree/da5e8f154c3dd382ac84016bd6efefdeb9ca3f47/packages/desktop/src/main/windows) · [MIT 许可](../desktop/LICENSE-OPENCODE.txt)
- 文件审查参考 [Codex 的改动审查](https://learn.chatgpt.com/docs/code-review)，提交浏览和分支比较参考 [VS Code 的历史视图](https://code.visualstudio.com/docs/sourcecontrol/history)。
- 文件浏览器适配 OpenCode 的惰性目录加载、折叠缓存和过期请求处理。消息与文件内容复用 Markdown-it 和 Highlight.js，Git 图谱从 `git log --topo-order` 的父提交列表生成 SVG 连线。 [OpenCode 文件树](https://github.com/anomalyco/opencode/blob/da5e8f154c3dd382ac84016bd6efefdeb9ca3f47/packages/app/src/workspaces/files/tree-store.ts) · [目录状态机](https://github.com/anomalyco/opencode/blob/da5e8f154c3dd382ac84016bd6efefdeb9ca3f47/packages/app/src/workspaces/files/tree-machine.ts) · [Markdown-it](https://github.com/markdown-it/markdown-it) · [Highlight.js](https://github.com/highlightjs/highlight.js) · [Git log](https://git-scm.com/docs/git-log)
- 文本编辑使用 CodeMirror 6。内置终端沿用 OpenCode 的 PTY 接口设计，复用 xterm.js 与 Microsoft node-pty 的 Windows ConPTY。 [CodeMirror](https://codemirror.net/) · [OpenCode PTY](https://github.com/anomalyco/opencode/blob/da5e8f154c3dd382ac84016bd6efefdeb9ca3f47/packages/core/src/pty/pty.node.ts) · [node-pty Electron 示例](https://github.com/microsoft/node-pty/tree/main/examples/electron)
- T3 Code 的客户端使用它自己的 RPC 合约连接工作区后端。Orca 的工作区和 Agent 会话由它自己的桌面运行时管理。两者适合参考工作区和任务导航。 [T3 Code 架构](https://github.com/pingdotgg/t3code/blob/c577f01949761a1c1d3b49a9544f58fede185c61/docs/internals/01_architecture.md) · [Orca 工作区](https://github.com/stablyai/orca)

## 运行限制

Agent、权限、额度和任务状态由现有 TypeScript 编排器管理。各项目窗口共享本机 SQLite 状态库，关闭窗口会关闭该窗口的终端和执行上下文。桌面 renderer 通过沙箱 preload 调用限定的本地接口。可编辑文本文件上限为 256 KB，单张图片预览上限为 8 MiB，Markdown 文档图片最多 20 张、累计也为 8 MiB。文件保存、暂存和提交与同一工作树的编排任务互斥。会话默认显示最近 30 轮，可按需加载更早的对话。完整任务记录保存在状态库中。
