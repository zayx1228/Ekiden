# 安装 Ekiden 并开始第一次巡航

[使用手册](../DESKTOP.zh-CN.md) · [English](./quickstart.md)

想先看看 Agent 怎么接力，可以跑[本地示例](../../examples/README.zh-CN.md#离线运行示例)，不需要模型账号。实际使用需要 Git 和至少一个已登录的 Agent。

## 安装与登录

1. 安装 [Git](https://git-scm.com/install/)，新开终端确认 `git --version` 可用。再选择一个 Agent。按 [Codex CLI 指南](https://developers.openai.com/codex/cli/) 安装并运行 `codex login`，或按 [OpenCode 指南](https://opencode.ai/docs/) 安装并在 OpenCode 内输入 `/connect` 连接服务商。确认 `codex --version` 或 `opencode --version` 能显示版本。也可以[接入其他 ACP 工具](../cli/configuration.zh-CN.md#acp-agent-接入)。
2. 打开[最新正式版](https://github.com/zayx1228/Ekiden/releases/latest)。展开 **Assets**，下载与你的电脑匹配的一个客户端和同一版本的 `SHA256SUMS`。桌面版自带运行环境，无需为 Ekiden 另外安装 Node.js。
3. 在下载目录中核对文件，再按下表安装。公开版下载无需登录 GitHub。Agent 使用自己的账号，实际请求可能收费。启动后点击顶栏表盘查看「账号与额度」。如果没有检测到 Agent，先在新终端中确认命令可用，再看[常见问题](./troubleshooting.zh-CN.md)。

| 下载文件 | 用法 |
| --- | --- |
| `Ekiden-windows-x64-setup.exe` | 仅安装到当前 Windows 账户。从开始菜单启动，不创建桌面快捷方式。 |
| `Ekiden-windows-x64.zip` | 解压整个目录并运行 `Ekiden.exe`。 |
| `Ekiden-macos-arm64.zip` | 解压后将 `Ekiden.app` 移入「应用程序」。此版本尚未公证。 |

在下载目录运行与你的文件对应的一条命令，将结果与 `SHA256SUMS` 中同名文件的整段哈希值比对。大小写可以不同。若不匹配，停止安装，重新核对发布来源和构建编号。

| 平台 | 计算 SHA-256 |
| --- | --- |
| Windows 安装版（PowerShell） | `Get-FileHash -Algorithm SHA256 .\Ekiden-windows-x64-setup.exe` |
| Windows 便携版（PowerShell） | `Get-FileHash -Algorithm SHA256 .\Ekiden-windows-x64.zip` |
| Mac（终端） | `shasum -a 256 Ekiden-macos-arm64.zip` |

Windows 版当前未签名，系统可能提示「未知发布者」。Mac 版使用临时签名，尚未公证。校验值可以核对文件内容，不能证明发布者身份。若系统阻止打开，参阅[安装排障](./troubleshooting.zh-CN.md#下载和安装)和[签名政策](../../SECURITY.zh-CN.md#代码签名政策)。

升级请按[当前安装方式更新](./projects.zh-CN.md#检查版本和更新)。Windows 安装版可从系统「设置 → 应用 → 已安装的应用」卸载，项目、偏好和历史记录保留。

从源码运行请按[首页安装命令](../../README.zh-CN.md#安装)准备 Node.js 24 LTS 和 pnpm。只用命令行时，将最后的 `pnpm desktop` 换成 `pnpm build`，再按[命令行手册](../CLI.zh-CN.md)操作。

> **第一次发送前**
>
> Ekiden 在本机保存记录。选中的 Agent 可能把消息、文件和指令发送给模型服务，并消耗账号额度。先核对接收者、权限和所选技能。初次尝试可以用示例项目或文件副本。

## 选择第一项任务

| 手上的材料 | 从哪里开始 |
| --- | --- |
| 已有 Git 仓库 | 点「打开项目」，选择仓库目录。 |
| 想从零开始 | 点「新建项目」，由 Ekiden 建目录并初始化 Git。 |
| 几份文档、表格或演示稿 | 打开[轻任务](./quick-tasks.zh-CN.md)，选择文件。Ekiden 会准备工作区。 |

## 第一次巡航

1. 打开已有提交的 Git 项目。在首页写「修复清空搜索框后旧结果重新出现的问题」，点 **设置巡航**。已有会话或草稿时，点 **自主巡航 → 新建巡航**。
2. 分两行填写验收条件，第一行「清空后迟到的响应不能覆盖空状态，补上回归测试」，第二行「保留方向键选择」。核对分工、工作树和命令，第一次可把轮数上限设为 1。
3. 点 **开始巡航**，需要时确认项目命令。完成后打开[巡航报告](./autopilot.zh-CN.md#验收巡航成果)，核对接力顺序、检查方式、审查结果和本地提交。如果规划者或审查者有问题，在报告中写下决定。原时限和工作区仍有效时，点 **答复并继续**。

新建的空仓库可以先选 **改用对话** 规划首个任务，在有初始提交后启动巡航。

## 第一次对话

以下使用 Windows 快捷键。使用 Mac 时可以对照[快捷键表](./shortcuts.zh-CN.md)。

1. 点「新建项目」，输入名称后选择上级目录。客户端会创建新文件夹并初始化 Git 仓库。打开已有 Git 项目用「打开项目」或 `Ctrl+O`，欢迎页也能直接打开最近项目。每个项目使用独立窗口，保留各自的文件标签和终端。
2. 点项目旁的「＋」或按 `Ctrl+N` 新建会话。还没打开项目时会先让你选择目录。「了解项目」「定位问题」「审查改动」会把示例填进空草稿，修改后再发送。
3. 保持「自动选人」或选择已安装的 Agent。输入 `@` 或点输入框旁的「＋」插入项目路径。已有代码时，试问「找出程序入口，说明配置怎么加载，列出读过的文件，先保持文件不变」。空项目可以问「我想写一个个人笔记应用。请先问我两个问题，暂时不要创建文件」。
4. 默认按 `Enter` 发送，`Shift+Enter` 换行。从「项目文件」打开回复里提到的文件核对，展开「工具与运行记录」查看命令和输出。准备改代码时，先到「源代码管理 → 改动」看看工作区现状。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="../assets/workspace-dark.png" />
  <img src="../assets/workspace-light.png" width="100%" alt="示例会话中 Codex 解释按下 Escape 后旧搜索结果再次出现的原因" />
</picture>

### 试着完成一个改动

在已有提交的 Git 项目里选 **先聊聊**，问「为什么旧的搜索结果偶尔会覆盖新结果？」点 **按方案实施**，展开引用，补充「保留方向键选择，给响应乱序的情况加个测试」。发送前核对分工和允许执行的命令。

[只做这一件](./chats.zh-CN.md#验收单项任务)会在独立审查后停下。追问后，仍可点 **待验收** 核对原来的改动。需要多轮推进并在审查通过后自动提交到本地时，选[自主巡航](./autopilot.zh-CN.md)。

## 认识工作区

侧栏可以新建会话、搜索、开始轻任务或查看巡航。「项目」右侧的两个图标分别打开和新建项目。顶栏提供文件、Git、终端和额度入口。收起侧栏、有巡航运行或有新报告时，顶栏也会显示巡航旗标。打开文件或 Git 后，点标签栏的「对话」即可返回。鼠标悬停在右上角的工作台图标上，或按 `Tab` 将焦点移到按钮，即可查看名称、用途和可用的快捷键。按 `Esc` 收起提示。界面语言和外观默认跟随系统，也会响应增强对比度和减弱动态效果设置。

**接下来** · [切换 Agent 或管理会话](./chats.zh-CN.md) · [从回复创建分支](./branching.zh-CN.md) · [排查安装问题](./troubleshooting.zh-CN.md)
