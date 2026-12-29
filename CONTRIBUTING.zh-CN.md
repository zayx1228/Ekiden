# 参与 Ekiden 开发

[English](./CONTRIBUTING.md) · [入门任务](./docs/DEVELOPMENT_ROADMAP.zh-CN.md#入门任务) · [使用求助](https://github.com/zayx1228/Ekiden/discussions/categories/q-a) · [讨论想法](https://github.com/zayx1228/Ekiden/discussions/categories/ideas)

先阅读[行为准则](./CODE_OF_CONDUCT.md)、[隐私说明](./PRIVACY.zh-CN.md)与 [Apache 2.0 许可证](./LICENSE)。安全问题请按[安全政策](./SECURITY.zh-CN.md)私下报告。

## 第一个 PR

准备 Git、Node.js 24 LTS 和 `package.json` 指定版本的 pnpm。在干净的源码目录先跑一个测试文件。

```sh
pnpm install --frozen-lockfile
pnpm env:check
pnpm exec vitest run tests/guide.test.ts
```

1. 从[路线图](./docs/DEVELOPMENT_ROADMAP.zh-CN.md)或[排障手册](./docs/guide/troubleshooting.zh-CN.md)找到可复现的问题。[报告故障](https://github.com/zayx1228/Ekiden/issues/new/choose)前先查重。可在「设置 → 隐私与安全」预览诊断摘要，自行检查后再分享。不要附原始日志或 `status --json`。
2. 先 Fork 仓库，将自己的副本克隆到本机。用 `git switch -c fix/guide-links` 开分支。例如修复手册失效的章节链接，先用上面的测试复现，同时改中英文，再跑同一条测试。
3. 检查 `git diff` 和 `git diff --check`，只提交本次相关文件。执行 `git push -u origin fix/guide-links`，从个人副本向上游 `main` 发起 PR。说明复现步骤、改动、验证结果和未覆盖的平台。

## 修改时快速验证

运行 `pnpm test:changed` 检查工作区改动，包括新文件。用 `pnpm test:changed origin/main` 包含尚未推送的提交。源码按 Vitest 导入关系选测，只查文档和发布链接用 `pnpm test:docs`。巡航和工作流改动会加测 CLI 守护进程。改到官网、桌面入口、静态资源或没有直接测试引用的桌面模块会同时构建客户端并运行桌面验收，Linux 无图形环境时只做构建和相关测试。遇到无法识别的输入会跑全套。只改一项行为时可直接把对应测试路径传给 `pnpm test`。

## 完整验证

`pnpm check` 并行检查格式、类型和代码规范。即使某项失败，也会收齐三项检查的结果，全部通过后才运行完整测试。单独运行巡航守护进程测试时，会把当前源码编译到临时目录，供 CLI 和各个工作进程复用。

```sh
pnpm check
pnpm build
pnpm test:examples
```

示例验证会解析项目配置并用本机测试进程执行接力。Windows 和 macOS 有图形环境时，用 `pnpm test:desktop` 替换上面的 `pnpm build`，它已包含构建。桌面验收使用临时配置和隐藏窗口，检查操作录制与回放、布局偏移检测、确认与取消、键盘焦点、隐私设置、对话分支和 Agent 切换。巡航场景在临时仓库运行模拟 ACP 团队，覆盖目标预览、工作树隔离、命令确认、同轮答复、候补接力、审查后的提交差异和下一趟草稿。

`pnpm desktop` 启动开发客户端。默认与 CLI 共享本地历史，调试时可将 `EKIDEN_STATE_DIR` 指向仓库外新目录。常规验证用本地样本，调用真实服务前确认授权、额度与项目范围。截图用虚构内容，标注平台、窗口宽度与主题，区分实机和模拟结果。

## 从哪里读起

| 方向 | 起点 |
| --- | --- |
| 命令和配置 | [CLI](./src/cli.ts) · [配置](./src/config.ts) · [JSON Schema](./schemas/ekiden.schema.json) |
| 接力与上下文 | [路由](./src/routing.ts) · [上下文](./src/context.ts) |
| 新 Agent | [接入教程](./docs/ADAPTER_GUIDE.zh-CN.md) · [接口](./src/adapters/types.ts) · [ACP 目录](./src/agents/acp-catalog.ts) |
| 桌面 | [窗口](./src/desktop/window.ts) · [渲染](./src/desktop/renderer.ts) · [界面](./desktop) |
| 工作流与巡航 | [逐轮决策](./src/autopilot.ts) · [工作流](./src/workflow.ts) · [审查与提交](./src/autopilot-round.ts) |
| 存储与恢复 | [数据库](./src/store.ts) · [架构](./docs/ARCHITECTURE.md) |

改动注册表后运行 `pnpm docs:compat`，配置结构变化后运行 `pnpm docs:schema`，检查生成的差异。IPC 改动同步维护[预加载桥](./desktop/preload.cjs)、[类型](./src/desktop/contracts.ts)和主进程注册，运行 `pnpm exec vitest run tests/developer-contracts.test.ts`。保留运行时来源和参数检查。

行为变化时更新对应手册。发布版本时检查[离线产品站](./docs/MAINTAINERS.zh-CN.md#离线产品站)及双语更新日志。重大里程碑更新[交接说明](./docs/HANDOFF.md)。

## 维护主分支

权限、数据库迁移、审批逻辑与发布流程优先走 PR 审查。推送到 `main`、`codex/**`、`release/**` 或向 `main` 提交 PR 时，GitHub 会运行 [Linux 检查](./.github/workflows/check.yml)。**Desktop** 每天检查 `main`。如果只改了官网、文档、示例、测试或不影响客户端的自动化流程，工作流会跳过打包和发布。如需单独验证全平台，可手动运行 **Check**。详见[备份与发布流程](./docs/MAINTAINERS.zh-CN.md#桌面发布)。

- 每份克隆可运行一次 `pnpm guard:install` 安装推送检查。已有自定义钩子会保留，请先审阅[脚本](./scripts/pre-push.sh)再手动集成。
- 直接推送前先提交，再在干净的工作区运行 `pnpm verify:main`。它依次检查环境、构建一次、执行桌面验收（Windows 和 macOS）、示例及全套检查。守护进程测试复用本次构建，单独跑 `pnpm test` 时仍从源码启动。再次验证会让旧结果失效。钩子拦截删除、非快进更新和未通过检查的提交，其他分支照常使用。
- 只有 @zayx1228 可以[直接推送或合并到 `main`](https://github.com/zayx1228/Ekiden/rules/30618938)。请提交 PR，由[仓库所有者](./docs/CODEOWNERS)审核。PR 的改动内容更新后，之前的批准会失效。[另一条保护规则](https://github.com/zayx1228/Ekiden/rules/30618199)禁止所有人强推或删除 `main`，仓库所有者也不例外。

## 归属与许可

参见[工程参考](./CONTRIBUTING.md#references-and-attribution)和[上游复用](./docs/MAINTAINERS.zh-CN.md#上游复用)。保留 [Lucide](./desktop/LICENSE-LUCIDE.txt)、[OpenCode](./desktop/LICENSE-OPENCODE.txt) 和[渲染组件](./desktop/LICENSE-RENDERER.txt)等依赖的许可与归属说明。

引入第三方代码、提示词或图稿前，请确认其许可允许随 Ekiden 分发，记录源文件和提交版本，并保留上游声明。例如，[Oh My OpenAgent 的许可](https://github.com/code-yeongyu/oh-my-openagent/blob/256be58a181d186bd09326c58fe701d8488188f0/LICENSE.md)限制了再分发。请勿将该项目的材料直接纳入 Apache-2.0 授权范围。
