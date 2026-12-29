# 接入一个新 Agent

[English](./ADAPTER_GUIDE.md) · [参与开发](../CONTRIBUTING.zh-CN.md) · [兼容性](./COMPATIBILITY.zh-CN.md)

先看[内置目录](../src/agents/acp-catalog.ts)。如果本地程序支持通过标准输入和输出通信的 Agent Client Protocol（ACP），直接在项目中声明即可。协议不同的程序才需要开发原生适配器。

## 1. 声明一条本机命令

[示例文件](../examples/agent.json)给内置 Cursor 命令另取了一个 ID，并自动拒绝 ACP 权限请求。你可以按这个格式接入自己的命令。日常使用 Cursor 时，直接选内置条目即可。

```json
{
  "$schema": "../schemas/ekiden.schema.json",
  "agents": {
    "local-cursor": {
      "label": "Local Cursor",
      "command": ["cursor-agent", "acp"],
      "permission": "deny"
    }
  }
}
```

ID 以小写字母开头，只用小写字母、数字和短横线。避开已有 ID、`auto` 和 `constructor`。每个参数单独写，带空格的路径仍是一个参数。程序以你的身份运行，先检查命令。拒绝协议层请求无法限制进程自身的权限。省略 `permission` 后，符合条件的请求会进入 Ekiden 的审批流程。不要把凭据放入项目。

## 2. 在源码目录检查配置

按[贡献指南](../CONTRIBUTING.zh-CN.md)安装依赖，在仓库根目录执行 `pnpm build`。下面的命令只检查配置，不启动 Cursor。

```sh
pnpm start doctor --config-only --config examples/agent.json
```

如果提示未知 ID，核对 `agents` 和分工设置的拼写。应用到其他项目时，将 `agents` 条目合并到该项目的 `ekiden.json`。删除示例的相对 `$schema`，或改为指向本地的 [Schema](../schemas/ekiden.schema.json)。编辑器可以提示字段格式，命令行还会校验引用和设置冲突。

## 3. 验证接入

先运行[本地协议测试](../tests/acp.test.ts)，覆盖权限审批、会话恢复、模型切换与取消。Agent 声明支持 `sessionCapabilities.resume` 且未启用 `loadSession` 时，Ekiden 使用 `session/resume`。同时支持两种方式或未提供能力声明时，沿用 `session/load`。会话忙时不会改用另一种方式重试。

```sh
pnpm exec vitest run tests/agents.test.ts tests/acp.test.ts tests/developer-contracts.test.ts
```

**可选的真实测试**需要提前安装并登录获准使用的 CLI，会发送项目上下文并可能消耗额度。将 `../my-project` 换成临时仓库。请单独执行。

```sh
pnpm start run --config examples/agent.json --cwd ../my-project --agent local-cursor --solo "Describe the entry point without changing files."
```

指定 `--agent` 并加上 `--solo`，可限定单个 Agent 执行，关闭委派与接力。测试接力时新建普通对话，切换 Agent，核对目标和约束是否保留。服务商的会话 ID 只属于原服务商。从早先回合分支时，确认分支点之后的消息没有传入。启用重试前还要测试拒绝和断线，确认原执行者已停止。

项目对话的规划者必须在首次请求模型前落实 `readOnlyPlanning`。只有实现了工具隔离的原生适配器才能声明这项能力，ACP 配置不能授予。启动进程前调用 `assertPlanningRequest`，探测和正式回合都要隔离，发送输入前核验实际工具范围。禁止复用原生会话、附带审批通道、委派或扩展工具。CLI 无法确认隔离时立即停止。仅指定规划角色不起保护作用。

只在隔离的项目检查成功且与当前请求匹配时发送 `{ type: "progress", text: "…", inspection: true }`。不要附带文件内容或路径。失败、取消、不相干或重复的回执都不能算成功。参见[适配器测试](../tests/planning-adapters.test.ts)。

原生握手和额度检查后，若存在提交前回调，请调用 `assertSubmission(request.beforeSubmit, signal)`。用户改口或工作区发生变化时，宿主可以在发送前撤回这次调用。区分原生追加消息和取消操作。自动编排会停止当前尝试，确认退出后才重新规划。

原生适配器能够提供调用方传入的工具时，才声明 `delegate`。能够把追加消息送入指定回合且不会另起任务时，才声明 `steer`。核对回合 ID 后再调用 `request.channel?.connect`，确认送达后返回，退出时解除连接。用 `post` 发送明确的汇报或提问，日志、工具输出和命令授权单独处理。没有实时通道的适配器仍可正常返回最终结果。参见[消息测试](../tests/delegation.test.ts)和[审批测试](../tests/delegated-approval.test.ts)。

## 4. 判断是否需要改动仓库

| 需求 | 修改位置 | 验收依据 |
| --- | --- | --- |
| 单个项目或私有 CLI | 保留项目声明，只填写已验证的 `capabilities` | 配置检查、本地命令及支持的功能 |
| 通用 ACP 程序 | 在[内置目录](../src/agents/acp-catalog.ts)新增一项。涉及下载的命令标记 `runner: true`，由用户主动启用 | 装与未装时的发现结果、审批、未登录及正常退出 |
| 不同协议 | 实现 [AgentAdapter](../src/adapters/types.ts)，登记[能力](../src/agents/registry.ts)，并在[运行时](../src/runtime.ts)注册构造函数 | 用本地样本验证进度、停止、失败分类、未知额度与会话恢复。决策沿用公共路由 |

修改目录后运行 `pnpm docs:compat`，修改配置定义后运行 `pnpm docs:schema`。检查生成的差异。区分协议模拟和实机观察，记录操作系统与 Agent 版本，不附真实对话。
