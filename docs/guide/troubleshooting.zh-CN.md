# 常见问题

[使用手册](../DESKTOP.zh-CN.md) · [English](./troubleshooting.md)

先按现象排查。重试可能改文件的任务前，核对项目、工作树和任务状态。如果界面显示「停止未确认」，请先确认上次进程已经退出。

## 下载和安装

| 现象 | 先这样做 |
| --- | --- |
| 发布页返回 404，或克隆时找不到仓库 | 核对仓库名称和[最新正式版](https://github.com/zayx1228/Ekiden/releases/latest)。新仓库可能还没有发布客户端。 |
| Windows 找不到快捷方式 | 安装版从「开始」菜单启动。便携版要先解压整个 ZIP，再运行目录内的 `Ekiden.exe`。 |
| 校验值对不上 | 不要运行。确认客户端与 `SHA256SUMS` 来自同一构建、文件名相同，重新下载并[核对](./quickstart.zh-CN.md#安装与登录)。仍不一致时[私下报告](../../SECURITY.zh-CN.md)。 |
| Windows 显示未知发布者，或 Mac 阻止打开 | 查看[签名状态](../../SECURITY.zh-CN.md#代码签名政策)。不确定来源时停止安装。受管理的电脑请联系管理员，保留系统安全设置。也可在允许的环境[从源码启动](../../README.zh-CN.md#安装)。 |

## 从源码启动

- **找不到命令。** 在新终端检查 `git --version`、`node --version`、`pnpm --version`。安装版不会提供全局 `ekiden` 命令。源码方式请在 Ekiden 目录运行 `pnpm build`，再执行 `pnpm start doctor`。桌面用户直接查看顶栏「账号与额度」。
- **依赖或 Electron 下载失败。** 确认使用 Node.js 24 LTS 和[指定的 pnpm](../../README.zh-CN.md#安装)。检查是否允许访问 npm 仓库和 GitHub Releases。按网络策略恢复访问后，在源码根目录重试 `pnpm install --frozen-lockfile`。若只缺 Electron 二进制文件，运行 `pnpm exec install-electron`，然后 `pnpm desktop`。
- **无法打开 `dist/cli.js`。** 在含 `package.json` 的 Ekiden 目录运行 `pnpm build`。用 `--cwd` 指定目标项目。包含空格的路径要加引号。

## Agent 与模型

| 现象 | 优先检查 |
| --- | --- |
| 找不到 Agent | 在终端运行它自己的 CLI，确认已登录。安装后重启客户端，查看「账号与额度」、[ACP 接入](../cli/configuration.zh-CN.md#acp-agent-接入)或 [Mac 查找路径](#macos)。 |
| 找不到模型或提示不可用 | 先检查所选账号和工作区，再刷新模型目录。必要时更新 CLI 或选择列表里的模型。额度和模型目录可能先后返回。 |
| 不显示额度百分比 | 在服务商自己的工具里核对订阅。部分工具只在达到限额时报告，详见[订阅额度与登录](./accounts.zh-CN.md)。 |

## 对话与文件

| 现象 | 优先检查 |
| --- | --- |
| 找不到「从此处分支」 | 将鼠标移到成功完成的 Agent 回复上，或按 `Tab` 定位按钮。较早的回复可从顶部「加载更早的对话」中查找。[分支指南](./branching.zh-CN.md) |
| 分支里能看到后来修改的文件 | 先核对输入框上方的分支和路径。会话分支使用当前文件，要隔离改动请选[独立工作树](./worktrees.zh-CN.md)。 |
| Agent 好像忘了前面的要求 | 展开调度记录，检查长对话是否精简过，或是否做过[选择性交接](./chats.zh-CN.md#只交接选中的内容)。 |
| 草稿存不下或无法切换分支 | 先保留草稿，核对磁盘文件，关闭受影响的文件，再检查未完成的 Git 操作和其他工作树。 |
| 找不到会话或成品 | 检查项目、分支、工作树、筛选、归档列表和状态目录。轻任务看 `Results/`，巡航展开对应轮次查看实际目录。 |

## 自主巡航

| 现象 | 优先检查 |
| --- | --- |
| 巡航启动不了 | 确认正在本地分支且至少有一个提交。自行提交或妥善保存已有改动。核对分工和已变更的验收命令，再点「重新检查」。 |
| 时间到了还在运行 | 看当前轮是否正在收尾。要取消请点「停止巡航」。暂停动画或关闭客户端都会保留后台任务。 |
| 巡航停止或一直在等待 | 查看[巡航报告](./autopilot.zh-CN.md#验收巡航成果)中的最近事件、等待原因和工作树路径，再查[恢复命令](../cli/recovery.zh-CN.md)。 |

## 安全地请求帮助

打开「设置 → 隐私与安全 → 预览诊断摘要」。在已构建的源码目录执行 `pnpm start status --diagnostics` 查看环境，或用 `pnpm start status RUN_ID --diagnostics` 加上某轮的摘要。把 `RUN_ID` 换成运行 ID。摘要本身就是 JSON，附加 `--json` 仍然只返回摘要。

检查摘要并删掉不便分享的内容，再在[问答区](https://github.com/zayx1228/Ekiden/discussions/categories/q-a)描述复现步骤、期望和实际结果。保留 `status RUN_ID --json` 原始记录、完整日志与账号目录在本机。请勿公开令牌、项目内容或截图中的私密信息。参阅[隐私说明](../../PRIVACY.zh-CN.md)。发现安全问题请[私下报告](../../SECURITY.zh-CN.md)。

## macOS

**发现 Agent**　先在准备使用的 Agent 中完成登录。也可在项目中[声明自定义 ACP 命令](../cli/configuration.zh-CN.md#acp-agent-接入)。桌面端会补充 Homebrew、`~/.local/bin`、`~/.opencode/bin` 等常用目录，再查 `/Applications` 和 `~/Applications` 中已知的 CLI。若安装了多个版本，从终端直接运行应用的 `Contents/MacOS/Ekiden` 可传入 `EKIDEN_CODEX_BIN` 或 `EKIDEN_OPENCODE_BIN` 指定绝对路径。升级或安装 CLI 后重启应用。

**本地数据**　默认与 CLI 共用 `~/.local/state/ekiden`，可用 `EKIDEN_STATE_DIR` 指定其他[状态目录](../cli/configuration.zh-CN.md)。应用使用 ad hoc 签名，未进行 Developer ID 签名和公证。

[快捷键](./shortcuts.zh-CN.md) · [本地数据](./projects.zh-CN.md#本地数据放在哪里) · [命令行排查](../CLI.zh-CN.md)
