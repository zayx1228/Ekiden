<p align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="./docs/assets/ekiden.svg#still">
    <img src="./docs/assets/ekiden.svg" width="100%" alt="Ekiden 驿传，一匹系着蓝色绶带的小马沿湖奔跑。马鞍上的铅笔、代码和对勾代表规划、实施与审查。" />
  </picture>
</p>

<h1 align="center">给一个目标，让 Agent 接力。</h1>

<p align="center">Ekiden 驿传让你本机的编程 Agent 分工接力。对话里先只读规划，长任务按功能逐项验证、审查和本地提交。</p>

<p align="center">
  <a href="https://github.com/zayx1228/Ekiden/releases/latest"><strong>下载</strong></a> &nbsp;·&nbsp;
  <a href="https://zayx1228.github.io/Ekiden/media/ekiden-zh-CN.mp4">40 秒演示</a> &nbsp;·&nbsp;
  <a href="#本地试跑">本地试跑</a> &nbsp;·&nbsp;
  <a href="https://zayx1228.github.io/Ekiden/index.zh-CN.html">官网</a> &nbsp;·&nbsp;
  <a href="./docs/DESKTOP.zh-CN.md">手册</a> &nbsp;·&nbsp;
  <a href="./README.md">English</a>
</p>

<!-- guide -->

## 自主巡航

> 修复清空搜索框后旧结果重新出现的问题。保留键盘操作，补上回归测试。

在项目首页输入目标，点 **设置巡航**。写下验收条件，核对分工、项目检查和时限。遇到多项交付，规划者可以生成有依赖关系的功能清单。每轮只让一位执行者写入，项目检查和独立审查通过后才在本地提交，解锁下一项。

**回来先看三个地方**。功能清单显示哪些需求已验收，巡航历程记录谁接了谁的工作，报告列出提交、跳过的任务和还需人工确认的条件。不会自动推送或合并。

![模拟 Agent 的真实巡航报告。先退回补测，再由 Relief 接手，复审后本地提交一次。](./docs/assets/cruise-report-zh-CN.png)

## 本地试跑

在[安装依赖](#安装)后的源码仓库运行以下命令。本地脚本模拟四个 Agent 和一次限流，无需模型账号。临时 Git 仓库、独立工作树、调度、检查和提交都实际运行。

```sh
pnpm build
pnpm example:cruise
```

1. **Pacer** 把目标拆成一项改动。**Builder** 修复问题，现有测试通过。
2. **Scout** 发现测试遗漏了「清空后才收到响应」的情况，退回补测。此时没有提交。
3. **Builder** 遇到模拟限流。**Relief** 拿到审查意见，沿用已有改动，补上回归测试。
4. 回归测试通过，**Scout** 复审通过，标出方向键操作仍需手动核对。**Pacer** 在下一轮看到本地提交后收尾。

预期结果是两轮、一次接力、一次本地提交。脚本还会把新测试放回旧版本，确认修复前失败、修复后通过，再清理临时仓库。[查看示例](./examples/README.zh-CN.md) · [查看实现](./scripts/example-cruise.mjs)

要看更长的协作过程，运行 `pnpm example:teamwork`。两项功能依次解锁，审查者中途断线，接手的执行者补上遗漏测试。完成后重开数据库，脚本会确认没有重复派发或提交。

## 放手之前

- **决定如何验收。** 配置项目检查后，桌面端默认要求每轮通过，修复后也会重跑。没有检查命令时，报告会区分 Agent 自查和实际运行的测试。只读审查仍须通过。
- **限制时长和轮数。** 没有可执行的下一步时，巡航会提前结束。到点后不再开新轮，当前轮仍可收尾。开启自动恢复可能增加用量。遇到限额时先试可用账号，再考虑你允许的候补。
- **离开电脑前**，在「实时协作」中保持「接收额外命令申请」关闭。命令行可用 `--collaborate --unattended`。项目检查照常执行。需要你决定或无法确认上次调用已停止时，巡航会暂停。回来先看本地提交、跳过的任务和待核对条件。
- **保护手上的工作。** 目录中有改动时，可选从当前提交新建[独立工作树](./docs/guide/worktrees.zh-CN.md)。旧改动留在原地。项目检查在本机执行，请先核对配置和命令。

[巡航设置与报告](./docs/guide/autopilot.zh-CN.md) · [实时协作](./docs/guide/autopilot.zh-CN.md#实时协作) · [账号与候补](./docs/guide/accounts.zh-CN.md) · [命令行巡航](./docs/cli/autopilot.zh-CN.md)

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

## 同一对话切换 Agent

点 **改用对话** 或 **新建会话**。在默认的「对话」模式中，规划者只读查看代码，问题直接回答。小改动给出一两句话就交给执行者。复杂改动先列出步骤、文件、验证命令和重新规划的条件。执行中直接发补充要求，Ekiden 会等原调用确认停止，再带上进度重新规划。

普通对话会标明执行者自报的检查。需要项目命令和独立审查时，选 **单项任务**，由你决定是否提交。[查看对话流程](./docs/guide/chats.zh-CN.md) · `pnpm example:chat` 可离线验证执行中改口、只读问答和小改动。

[编辑交接内容](./docs/guide/chats.zh-CN.md#只交接选中的内容) · [分支对话](./docs/guide/branching.zh-CN.md) · [接入自己的 Agent](./docs/ADAPTER_GUIDE.zh-CN.md) · [轻任务](./docs/guide/quick-tasks.zh-CN.md) · [排障](./docs/guide/troubleshooting.zh-CN.md)

## 参与项目

[参与开发](./CONTRIBUTING.zh-CN.md) · [接入 Agent](./docs/ADAPTER_GUIDE.zh-CN.md) · [路线图](./docs/DEVELOPMENT_ROADMAP.zh-CN.md) · [问答区](https://github.com/zayx1228/Ekiden/discussions/categories/q-a) · [更新日志](./CHANGELOG.zh-CN.md)

[隐私说明](./PRIVACY.zh-CN.md) · [安全与签名](./SECURITY.zh-CN.md) · [Apache 2.0](./LICENSE) · [致谢与许可](./docs/guide/licenses.zh-CN.md) · [版权声明](./NOTICE)

Electron 包含 FFmpeg（LGPL 2.1 或更高版本）。对应源码与 Electron 补丁见[发布页](https://github.com/zayx1228/Ekiden/releases/latest)中的 `FFmpeg-source.tar.gz`。
