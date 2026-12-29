# Ekiden 命令行手册

[English](./CLI.md) · [使用手册](./DESKTOP.zh-CN.md) · [从源码安装](../README.zh-CN.md#安装)

在仓库根目录执行 `pnpm install --frozen-lockfile` 和 `pnpm build`。下文的 `pnpm start` 相当于 `node dist/cli.js`。可以在每条子命令后加 `--help` 查看可选参数。

先试试 `pnpm example:cruise`。四个本地模拟 Agent 在临时仓库里演示审查退回、候补接力和一次本地提交，无需账号。做自己的任务时，从[自主巡航](./cli/autopilot.zh-CN.md)设置目标、验收条件和时限。

| 目标 | 入口 |
| --- | --- |
| 在时限内逐轮推进 | [自主巡航](./cli/autopilot.zh-CN.md) · [查看进度](./cli/autopilot.zh-CN.md#查看巡航进度) · [选择检查](./cli/autopilot.zh-CN.md#选择检查和验收工作) |
| 处理额度用尽或中断 | [巡航恢复与接力](./cli/recovery.zh-CN.md) · [Windows 登录时恢复](./cli/recovery.zh-CN.md#windows-登录时恢复) |
| 实施并审查一项明确的改动 | [显式工作流](./cli/workflows.zh-CN.md) |
| 问个问题或换个思路 | [第一次对话](#第一次对话) · [从回复创建分支](#从回复创建分支) |
| 指定工具、模型和分工 | [项目配置](./cli/configuration.zh-CN.md) · [接入 ACP](./cli/configuration.zh-CN.md#acp-agent-接入) |
| 检查或停止本机任务 | [任务命令](#查看或停止任务) · [终端看板](#终端看板) |

## 第一次对话

在 Ekiden 源码目录运行下列命令，把 `../my-project` 换成目标 Git 仓库的路径。先在原生 CLI 完成登录。默认对话的规划、执行和复核会分别消耗相应账号的额度。

```powershell
pnpm start doctor --cwd ../my-project
```

默认对话需要支持工具隔离的只读规划者。先确认已安装并登录兼容版本的 Codex 或 OpenCode。

```sh
pnpm start run --cwd ../my-project "请只读说明这个项目从哪里启动。"
```

把 `RUN_ID` 换成上一步输出的回合 ID，再追问。

```sh
pnpm start run --cwd ../my-project --continue RUN_ID "这个入口如何加载配置？"
```

## 在同一轮补充要求

默认的 `run` 在每条消息开始时先做只读规划。问题和代码解释可直接结束。短计划会立即交给执行者，复杂计划还要列出文件、步骤、验证命令和重规划条件。命令文字不会自动获得授权。普通对话会标明执行者自报的验证结果。需要独立运行项目命令和审查时，请用[单项工作流](./cli/workflows.zh-CN.md)或[自主巡航](./cli/autopilot.zh-CN.md)。

任务仍在执行时，在另一个终端使用相同的状态目录。把 `RUN_ID` 和 `ATTEMPT_ID` 换成当前编号，后者取自状态输出的 `steer.attemptId`。

```sh
pnpm start status RUN_ID --json
pnpm start steer RUN_ID "保留原有键盘操作，补上清空后的回归测试。" --attempt ATTEMPT_ID --cwd ../my-project
```

有 `steer` 字段时才能发送。消息只发往指定项目的这次调用。过期编号会被拒绝，已排队的消息会触发停止和重新规划。Ekiden 确认旧调用停止后，才会带上现有改动、未通过的检查和新要求继续。再查 `run.orchestration` 可看到阶段、当前计划和历次复核。

## 从回复创建分支

把 `--fork` 后的 ID 换成当前项目里已成功完成的某一轮对话 ID。命令会创建独立会话并发送第一条新消息。原会话可以有更新的回复，这些后续消息不会带入。

```sh
pnpm start run --cwd ../my-project --fork RUN_ID "换一种思路讨论，先保持文件不变。"
```

把 `NEW_RUN_ID` 换成刚刚创建分支时输出的新回合 ID。

```sh
pnpm start run --cwd ../my-project --continue NEW_RUN_ID "比较两种方案的得失。"
```

`--fork` 和 `--continue` 仅适用于默认的 `agent` 模式，每次选一个。`--continue` 需要对应会话最新可用的回合 ID。加 `--agent <id>` 可以更换 Agent。分支首次发送会新开底层会话，磁盘上的文件保持原状。详见[继承范围](./guide/branching.zh-CN.md#哪些内容会带过去)。

## 核对环境与登录状态

| 想做什么 | 命令 |
| --- | --- |
| 检查 Node.js 与 SQLite | `pnpm env:check` |
| 离线校验配置 | `pnpm start doctor --config-only --config examples/ekiden.json` |
| 检查登录和额度 | `pnpm start doctor` |
| 为目标项目选择角色 | `pnpm start init --wizard --cwd ../my-project` |
| 查最近的执行记录 | `pnpm start status` |
| 在终端跟踪任务，不查询额度 | `pnpm start tui --cwd ../my-project --no-quota` |

离线检查项目配置可运行 `node dist/cli.js doctor --config-only --cwd ../my-project`。也可用 `--config <文件>` 指定路径，或加 `--json` 供脚本读取。此命令不启动 Agent，不查询网络。缺少配置、JSON 损坏、字段或 Agent 引用无效均返回非零退出码。无法解析的 JSON 只显示 `Invalid JSON`，避免回显配置片段。

`doctor` 只列出本机能启动的 Agent：显示其版本、登录、模型目录与可查询的额度，并列出 ACP 目录（已装 CLI 的自动接入，`npx` 类给出启动命令供 `agents` 配置启用）。ZCode 查询其已配置的 OpenCode Go Key 所对应的滚动、周、月窗口。`init` 探测本机所有能启动的 Agent（含已自动接入的 ACP 目录项），把规划、实施、审查角色分给其中已登录的，并写入 `coordinator` 与 `fallback`。`--wizard` 在交互终端中确认角色。`--force` 覆盖已有配置。

Codex 会读取本机 `~/.codex/config.toml` 的 `model` 与 `model_reasoning_effort`，即使该模型未出现在 App Server 的 `model/list` 中，也会加入可选目录并作为默认尝试；原生服务拒绝时会显示具体原因。若 Codex CLI 版本过旧，请更新 CLI，或用 `EKIDEN_CODEX_BIN` 指向新版本的可执行文件。

## 控制调度

自动模式使用项目规划和实施角色。任务路由可以优先选择回答者或执行者。团队模式仅在各角色指定的名单里选择。缺少支持只读规划的候选时，本轮停止。[查看分工规则](./guide/agents.zh-CN.md)。

- `--agent <id>` 指定本会话的首选 Agent，未安装会报错。首选不支持只读规划时，可以由已配置的 `fallback` 接手规划。实施阶段仍优先使用你选的 Agent。`--agent auto` 恢复自动分工。
- `--solo` 使用单人直连，跳过自动规划、委派和跨 Agent 候补。后续 `--continue` 沿用该模式。需要重新启用自动分工时，新建会话。
- `--task-type` 和 `--difficulty` 可以覆盖本轮的本地分类。用量统计包含适配器报告的缓存和委派用量，部分工具会延迟报告。
- 使用 `pnpm start status <id>` 查看执行者、选择依据和上下文模式。`--agent auto` 自动选择会话的主 Agent。`--mode auto` 用于[分阶段工作流](./cli/workflows.zh-CN.md)。

## 语言与技能

运行 `pnpm start --lang zh-CN --help` 或 `pnpm start --lang en doctor --runtime-only`。`--lang` 优先于环境变量 `EKIDEN_LANGUAGE` 和当前 `--state-dir` 对应的桌面通用设置。选择 `system` 可跟随系统语言。仅查看帮助不会新建数据库。命令名、参数、JSON 字段、用户输入和外部工具输出保留原文。

会话、显式工作流和自主巡航共用当前本机配置中的[技能挂载](./guide/skills.zh-CN.md)。在切换服务商前，可先检查项目和全局分配。

## 查看或停止任务

`RUN_ID` 指单个回合或工作流，`CRUISE_ID` 指整趟巡航。继续任务前，先确认上一次执行已经停止。

| 操作 | 命令 |
| --- | --- |
| 查看一轮任务 | `pnpm start status RUN_ID --json` |
| 读取事件 | `pnpm start logs RUN_ID` |
| 查看各轮记录 | `pnpm start status --cruise-history CRUISE_ID` |
| 请求停止 | `pnpm start cancel RUN_ID` 或 `pnpm start cancel CRUISE_ID` |
| 继续可恢复的任务 | `pnpm start resume RUN_ID` |
| 核对 Windows 登录恢复状态 | `pnpm start recovery status` |

### 分享诊断摘要

`pnpm start status --diagnostics` 只查看环境摘要。需要排查某一轮时，把 `RUN_ID` 换成回合 ID，运行 `pnpm start status RUN_ID --diagnostics`。先在本地预览，移除不想分享的内容，再向他人提供必要的部分。

`status RUN_ID --json` 输出本地原始记录，可能含有私密信息。切勿分享原始记录或完整日志。指定 `--diagnostics` 后只会输出摘要，即使同时提供 `--json`。参阅[隐私说明](../PRIVACY.zh-CN.md)。

## 终端看板

```powershell
pnpm build
pnpm start tui --cwd ../my-project
```

看板显示工作区路径、Git 分支、近期任务和当前回合的 Agent 与模型。测试阶段和已完成任务显示上一次回合记录的模型。没有任务时，详情区域显示项目配置的角色和模型。

- `↑` / `↓` 浏览任务，`A` 恢复跟随当前任务，`P` 暂停或恢复自动刷新，`R` 手动刷新，`Q` 退出。暂停期间若自动探测尚未完成，多次按 `R` 会合并为一次后续手动刷新。
- 任务状态每秒刷新。额度每分钟读取一次，显示各订阅窗口的 **剩余比例**。宽屏下显示进度条和重置倒计时。
- 可以加 `--once` 输出单次快照。离线或只需查看本地任务时可加 `--no-quota`，跳过所有 Agent 额度探测和刷新，看板会明确显示额度查询已关闭。有独立状态目录的任务在看板中使用同一个 `--state-dir`。例如 `pnpm start --state-dir ../local/state tui --cwd ../my-project --no-quota`。

界面参考了 Orca 的工作区概览和额度状态，以及 orcatui 的任务侧栏与键盘导航。 [Orca](https://github.com/stablyai/orca) · [orcatui](https://github.com/lhjnano/orcatui)
