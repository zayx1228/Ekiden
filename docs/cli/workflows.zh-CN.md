# 显式工作流

[命令行手册](../CLI.zh-CN.md) · [English](./workflows.md)

有明确的改动目标，希望依次完成规划、实施和审查时，可以使用工作流。要来回讨论同一个问题，用[普通对话](../CLI.zh-CN.md#第一次对话)。要逐轮处理多个目标，用[自主巡航](./autopilot.zh-CN.md)。

## 运行一项需要审查的任务

[工作流示例](../../examples/ekiden.json)按本机已注册的 Agent 自动分工。示例中的 `git diff --check HEAD` 只检查已跟踪文件的空白字符等问题，使用前请按项目需要替换。如果项目用 `agents` 声明了自定义工具，请将示例的 `testCommands` 合并到项目配置，并去掉下方的 `--config`。任务可以改写目标项目，测试命令会在该项目中运行。

```sh
node dist/cli.js run --cwd ../my-project --config examples/ekiden.json --mode workflow --review always "为空标题的链接生成添加回归测试并修复实现"
```

显式传入的配置文件会替代目标项目的默认配置。希望沿用项目策略时，请先检查并合并需要的字段，再去掉 `--config`。正常情况下由配置中的角色依次接力，账号可用性与额度检查见[账号接力](../guide/accounts.zh-CN.md)。

需要规划的任务会由 Planner 返回最多 12 个串行子任务。编排器校验 id 与依赖后，按顺序逐项实施，并在每个子任务后运行 `testCommands`：失败先在同一会话修复一次，仍失败则该子任务标记 `failed`，依赖它的后续子任务标记 `blocked`；恢复时跳过已验收的子任务。对于有依赖方的子任务，还必须由实施阶段产生实际工作区变化且验证不为 `unverified`；测试命令自己生成的文件不算交付，依赖任务不会释放。审查结束后若检测到工作区变化，旧测试结论失效并自动重跑测试。逐项测试会增加运行时间和 Agent 调用，建议配置较快的测试命令。

## 选择阶段和审查者

- `--mode direct` 或 `--mode auto --difficulty simple` 可直接实施。旧工作流中 `--agent` 可固定实施者并跳过规划。
- `--review always` 启用只读审查。默认对 `--difficulty complex` 执行审查。
- `--reviewer <id>` 只覆盖本轮的审查者，不修改 `ekiden.json`，未指定时仍使用 `roles.review`。开跑前会检查该 Agent 是否已安装或已在项目中声明。普通 `run` 中手动指定的审查者不会被 `fallback` 自动替换（`autopilot` 的额度接力由 `autopilotFallbacks` 和 `--standby-reviewer` 单独配置）。该参数只适用于 `--mode auto`、`workflow` 或 `direct`，是否审查仍由 `--review` 与难度决定。

## 停止、恢复和判读结果

- `Ctrl+C` 请求取消。也可以在另一个终端使用同一状态库执行 `pnpm start cancel <id>`。`pnpm start status [id]` 查看任务（默认人类可读，`--json` 输出原始 JSON），`pnpm start logs <id>` 读取日志。这两条查询只读，不创建状态目录，也不会升级旧数据库。
- 任务确认停止后，用 `pnpm start resume <id>` 从检查点继续。恢复会保留已完成的阶段，并优先沿用已有的 Agent 会话。会话已确认缺失且允许切换时，备用 Agent 会收到已有计划和当前工作区摘要。
- 审查需要在首行给出独立的 `PASS` 或 `BLOCK`。缺少判定时，用 `pnpm start resume <id>` 重试审查。若工作区仍与已验收的检查点一致，规划、实施和测试结果会保留。明确的 `BLOCK` 会结束本次验收。
- 中断结果不明时，先检查残留进程及工作区，再按提示决定是否用 `resume --acknowledge-unknown <id>`。`status` 对这类任务显示 `Stop unconfirmed`，在确认停止前不能归档会话或继续提问。已经结束的 `blocked` 任务（例如审查 `BLOCK`）不受此限制。如果 Git HEAD 已改变，需要在当前提交上开始新任务。无验证命令时结果为 `unverified`，退出码为 2。

[配置 Agent 与命令](./configuration.zh-CN.md) · [调度规则](../guide/agents.zh-CN.md)
