<p align="center">
  <img src="./desktop/mark.svg" width="66" height="66" alt="" />
</p>

<h1 align="center">Ekiden</h1>

<p align="center"><strong>换一个 Agent，接着上次的对话继续做。</strong></p>

<p align="center">
  <a href="https://zayx1228.github.io/Ekiden/index.zh-CN.html">官网</a> &nbsp; · &nbsp;
  <a href="https://github.com/zayx1228/Ekiden/releases/latest"><strong>下载 Windows 与 macOS 客户端</strong></a> &nbsp; · &nbsp;
  <a href="./docs/DESKTOP.zh-CN.md">使用手册</a> &nbsp; · &nbsp;
  <a href="#安装">从源码运行</a> &nbsp; · &nbsp;
  <a href="./README.md">English</a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/assets/workspace-dark.png">
  <img src="./docs/assets/workspace-light.png" width="100%" alt="在 Ekiden 的同一个窗口中打开项目、继续对话、审查文件改动">
</picture>

<!-- guide -->

Ekiden 把你已经在用的 Agent 集中到一个桌面应用和命令行工具。打开 Git 项目，或拖入一份文档。只需一个登录好的 Agent 就能开始，想换个思路或工具时再让另一个接手。

[自主巡航](#自主巡航) · [同一对话切换 Agent](#同一对话切换-agent) · [多账号接力](#多账号接力) · [安装](#安装)

## 自主巡航

定好目标、时长和分工。每轮挑出一个值得做的改进，实施后交给审查者只读检查，通过才在本地提交。时间到了，手上的这一轮可以做完。巡航不会替你推送代码。

[设置第一次巡航](./docs/guide/autopilot.zh-CN.md) · [看六次提交和第七轮停下来的原因](./examples/self-development.zh-CN.md)

![用本地模拟 Agent 演示如何配置两小时巡航，从选择模型到第一次本地提交](./docs/assets/autopilot.gif)

## 同一对话切换 Agent

让 Codex 排查搜索卡顿的原因，把诊断交给 OpenCode 修复，再切回 Codex 审查。交接前可以查看、编辑要带过去的内容。想试试另一条路，也可以从某次回复分出新对话。

[检查交接内容](./docs/guide/chats.zh-CN.md) · [从历史回复分支](./docs/guide/branching.zh-CN.md)

![接力示意动画，Codex 定位问题，OpenCode 修改代码，Codex 复核](./docs/assets/handoff.gif)

## 多账号接力

自己选择哪些账号可以接力，并排好顺序。确认触及额度上限后，Ekiden 会先判断重试是否安全，再尝试同一 Agent 的下一个可用账号，最后才轮到备用 Agent。执行状态不明时会暂停，避免重复操作。

[设置账号顺序](./docs/guide/accounts.zh-CN.md) · [查看 Agent 支持范围](./docs/COMPATIBILITY.zh-CN.md)

![接力示意动画，首个 Codex 账号触限，在安全重试点由第二个账号接手](./docs/assets/failover.gif)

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

[第一次对话](./docs/guide/quickstart.zh-CN.md#第一次对话) · [轻任务](./docs/guide/quick-tasks.zh-CN.md) · [技能管理](./docs/guide/skills.zh-CN.md) · [命令行](./docs/CLI.zh-CN.md) · [常见问题](./docs/guide/troubleshooting.zh-CN.md)

## 用 Ekiden 开发 Ekiden

我们用 Ekiden 维护这个仓库。[查看真实巡航记录](./examples/self-development.zh-CN.md)，了解审查者如何接力、检查失败后发生了什么，以及什么时候应该停下来。上面的动画使用了模拟任务和账号。

[参与开发](./CONTRIBUTING.zh-CN.md) · [接入 Agent](./docs/ADAPTER_GUIDE.zh-CN.md) · [路线图](./docs/DEVELOPMENT_ROADMAP.zh-CN.md) · [问答区](https://github.com/zayx1228/Ekiden/discussions/categories/q-a) · [更新日志](./CHANGELOG.zh-CN.md)

[隐私说明](./PRIVACY.zh-CN.md) · [安全与签名](./SECURITY.zh-CN.md) · [Apache 2.0](./LICENSE) · [致谢与许可](./docs/guide/licenses.zh-CN.md) · [版权声明](./NOTICE)

Electron 包含 FFmpeg（LGPL 2.1 或更高版本）。对应源码与 Electron 补丁见[发布页](https://github.com/zayx1228/Ekiden/releases/latest)中的 `FFmpeg-source.tar.gz`。
