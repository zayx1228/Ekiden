<p align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="./docs/assets/ekiden.svg#still">
    <img src="./docs/assets/ekiden.svg" width="100%" alt="Ekiden 驿传，一匹系着蓝色绶带的小马沿湖奔跑。马鞍上的铅笔、代码和对勾代表规划、实施与审查。" />
  </picture>
</p>

<h1 align="center">换个 Agent，接着写。</h1>

<p align="center">Ekiden 驿传 · 编程 Agent 的桌面工作台与 CLI</p>

<p align="center">
  <a href="https://github.com/zayx1228/Ekiden/releases/latest"><strong>下载</strong></a> &nbsp;·&nbsp;
  <a href="#本地试跑">本地试跑</a> &nbsp;·&nbsp;
  <a href="https://zayx1228.github.io/Ekiden/index.zh-CN.html">官网</a> &nbsp;·&nbsp;
  <a href="./docs/DESKTOP.zh-CN.md">手册</a> &nbsp;·&nbsp;
  <a href="./README.md">English</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/relay-zh-CN-dark.png">
    <img src="./docs/assets/relay-zh-CN.png" width="100%" alt="执行者发现旧搜索结果覆盖了新结果，协调者接手检查清空输入框的情况，你补充要求保留方向键选择。">
  </picture>
  <br><sub>自主巡航 · 使用模拟数据演示实时协作</sub>
</p>

<details>
<summary><strong>看接力动画</strong> &nbsp; 搜索框为什么卡顿？</summary>

![接力示意动画，Codex 找出搜索卡顿的原因，OpenCode 修改代码，Codex 复核](./docs/assets/handoff.gif)

</details>

<details>
<summary><strong>打开工作区</strong> &nbsp; 从方案到代码差异</summary>

先问一句「为什么标题为空时，点目录会跳回页顶？」

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/workspace-dark.png">
  <img src="./docs/assets/workspace-light.png" width="100%" alt="Ekiden 桌面端，左侧是项目与会话，右侧是对空标题问题的诊断">
</picture>

再打开差异视图，看看标题为空时用了哪个默认锚点。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/review-dark.png">
  <img src="./docs/assets/review-light.png" width="100%" alt="在文件改动中逐行核对生成目录锚点的代码">
</picture>

</details>

<details>
<summary><strong>换你审查</strong> &nbsp; 测试通过，能提交了吗？</summary>

**再试一次清空搜索框。** 假设你输入「北京」，马上删掉全部文字。请求稍后返回，空白页面却又冒出了「北京」的结果。

原来的测试只检查了连续输入。请执行者补上「清空后忽略旧结果」的测试，再把改动交给独立会话审查。巡航只有在检查和审查都通过后才会提交。

[查看如何验收一轮巡航](./docs/guide/autopilot.zh-CN.md#验收巡航成果)

</details>

<!-- guide -->

## 同一对话切换 Agent

小马传的是蓝色绶带，Agent 传的是一份你能亲手修改的任务说明。试着从一个小问题开始。

「搜索框每打一个字，页面就卡一下。先帮我找原因，别改代码。」

1. 选 **先聊聊**，让 Agent 只读排查，给出方案。
2. 点 **按方案实施**，展开引用核对目标和约束。只需补充新要求，执行者可以自动选择。
3. **只做这一件** 会运行已配置的检查，交给独立会话审查，然后停下来等你验收。何时提交由你决定。

一个 Agent 就能起步。想分工时，可以让 Codex 找原因，OpenCode 写补丁。也可以通过 ACP 接入 Claude Agent、Gemini CLI、Kimi Code 或自己的工具。[查看各 Agent 能力](./docs/COMPATIBILITY.zh-CN.md)。

[编辑交接内容](./docs/guide/chats.zh-CN.md#只交接选中的内容) · [从一句回复分出新对话](./docs/guide/branching.zh-CN.md) · [接入自己的 Agent](./docs/ADAPTER_GUIDE.zh-CN.md)

## 自主巡航

「切换项目时保留草稿，补上回归测试，别动已有快捷键。」

把这样的目标交给巡航，选好时长和团队。每轮只推进一个改动，经过独立审查才在本地提交。到点后，手上这一轮可以做完。巡航不会替你推送代码。

- **途中改主意。** 开启实时协作后，协调者可以边检查边回答执行者的问题。同一工作区同时只有一位执行者改文件。你也能随时补一句「新会话的草稿也要保留」。
- **需要终端授权。** 支持审批的执行者会在客户端展示命令和目录。你可以允许一次或拒绝，聊天消息不会授予权限。
- **中途停下来。** 确认执行已停止后，从检查点继续。临时授权会失效，仍需执行的命令要重新申请。

[看巡航演示](./docs/guide/autopilot.zh-CN.md#在客户端启动巡航) · [设置实时协作](./docs/guide/autopilot.zh-CN.md#实时协作) · [验收巡航成果](./docs/guide/autopilot.zh-CN.md#验收巡航成果)

### 多账号接力

账号触限后，Ekiden 会先判断能否安全重试，再按你的顺序尝试同一 Agent 的其他可用账号，最后才考虑备用 Agent。如果无法确认上次执行已停止，任务会暂停。

[设置账号顺序](./docs/guide/accounts.zh-CN.md#管理多个账号) · [看接力动画](./docs/assets/failover.gif)

## 安装

[下载最新正式版](https://github.com/zayx1228/Ekiden/releases/latest)，按[安装指南核对 SHA-256](./docs/guide/quickstart.zh-CN.md#安装与登录)。桌面版自带运行环境。请安装 Git，并登录至少一个[受支持的 Agent](./docs/COMPATIBILITY.zh-CN.md)。实际请求可能消耗账号额度。

| 平台 | 如何开始 |
| --- | --- |
| Windows x64 | 运行尚未签名的 `setup.exe`，或完整解压便携版并打开 `Ekiden.exe`。 |
| Apple 芯片 Mac | 解压 ARM64 版，将 `Ekiden.app` 拖入「应用程序」。目前使用临时签名，尚未公证。 |
| Linux | 使用 Node.js 24 LTS 和 pnpm 从源码运行。 |

### 从源码运行

```sh
npm install --global pnpm@12.26.0
git clone https://github.com/zayx1228/Ekiden.git ekiden
cd ekiden
pnpm install --frozen-lockfile
pnpm env:check
pnpm desktop
```

## 本地试跑

无需登录，也不消耗模型额度。在装好依赖的源码目录中另开一个终端，让两个模拟 Agent 在临时 Git 仓库里跑一场接力。

```sh
pnpm build
pnpm example:relay
```

六条消息里，原对话选了 Copper，分支试了 Indigo。切回最初的 Agent 后，脚本会核对两条对话有没有串线。想让两条路线各自改文件，可以使用[独立工作树](./docs/guide/worktrees.zh-CN.md)。

[第一次对话](./docs/guide/quickstart.zh-CN.md#第一次对话) · [轻任务](./docs/guide/quick-tasks.zh-CN.md) · [技能](./docs/guide/skills.zh-CN.md) · [命令行](./docs/CLI.zh-CN.md) · [常见问题](./docs/guide/troubleshooting.zh-CN.md)

## 参与项目

[参与开发](./CONTRIBUTING.zh-CN.md) · [接入 Agent](./docs/ADAPTER_GUIDE.zh-CN.md) · [路线图](./docs/DEVELOPMENT_ROADMAP.zh-CN.md) · [问答区](https://github.com/zayx1228/Ekiden/discussions/categories/q-a) · [更新日志](./CHANGELOG.zh-CN.md)

[隐私说明](./PRIVACY.zh-CN.md) · [安全与签名](./SECURITY.zh-CN.md) · [Apache 2.0](./LICENSE) · [致谢与许可](./docs/guide/licenses.zh-CN.md) · [版权声明](./NOTICE)

Electron 包含 FFmpeg（LGPL 2.1 或更高版本）。对应源码与 Electron 补丁见[发布页](https://github.com/zayx1228/Ekiden/releases/latest)中的 `FFmpeg-source.tar.gz`。
