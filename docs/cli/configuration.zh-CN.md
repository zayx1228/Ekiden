# 项目配置

[命令行手册](../CLI.zh-CN.md) · [English](./configuration.md)

Ekiden 默认读取目标项目根目录的 `ekiden.json`。使用 `--config` 时只读取指定文件。可用 `EKIDEN_<ID>_BIN` 指定 Agent 的可执行文件，例如 `EKIDEN_CODEX_BIN`。

任务、草稿和日志默认保存在 Windows 的 `%LOCALAPPDATA%\ekiden` 或 macOS 和 Linux 的 `~/.local/state/ekiden`。设置了 `XDG_STATE_HOME` 时，macOS 和 Linux 使用其下的 `ekiden` 目录。桌面与 CLI 共用 `EKIDEN_STATE_DIR`，命令行的 `--state-dir` 优先级更高。

## 创建并核对项目配置

用 `pnpm start init --cwd ../my-project` 创建配置。已有文件时需要 `--force`。它会根据新探测结果重新选择 `roles`、`coordinator` 和 `fallback`，保留其余有效的显式设置，包括 ACP 声明、模型与推理偏好、任务路由、账号、巡航范围和各类验证命令。未填写的字段仍由运行时决定默认值。初始化会探测已注册 Agent，不会运行测试或工作树安装命令。

命令数组和修复次数等字段独立校验，错误值会被舍弃，显式给出的无效超时回到 900 秒。配置损坏时应先检查原文件。相互冲突的 Agent 配置不会用于启动声明的命令。可先运行 `doctor --config-only` 检查。

```json
{
  "models": { "opencode": "opencode-go/deepseek-v4.1-flash" },
  "routes": { "debugging": "codex" },
  "fallback": ["codex", "opencode"],
  "standbyReviewer": "zcode",
  "autopilotFallbacks": {
    "plan": ["zcode", "antigravity"],
    "implement": ["codex"],
    "review": ["antigravity", "claude"]
  },
  "agents": { "gemini": { "command": ["npx", "@google/gemini-cli", "--acp"] } },
  "timeoutSeconds": 900,
  "testCommands": [["git", "diff", "--check"]]
}
```

启动任务前，可以先在本机校验配置。此命令只读取配置，不会调用 Agent。

```sh
pnpm start doctor --config-only --cwd ../my-project
```

## 模型与多 Agent 分工

要在同一个任务中使用三个 Agent，可以将以下角色配置写入 `ekiden.json`。

```json
{
  "roles": { "plan": "codex", "implement": "opencode", "review": "zcode" },
  "models": {
    "opencode": "opencode-go/deepseek-v4.1-flash",
    "zcode": "deepseek-v4.1-flash"
  }
}
```

运行 `pnpm start run --mode workflow --review always "任务描述"`。编排器把规划和验收标准交给 OpenCode，再把实施摘要、工作区改动和独立测试结果交给 ZCode。也可以把 ZCode 配置为实施者或加入 `fallback`。

同一 Go 账户在 OpenCode 与 ZCode 之间共享额度。`doctor` 显示的百分比是已用比例，切换客户端不增加额度。任务运行中，任一 Go 客户端报告额度耗尽或被限流后，本次任务不会再探测或派发给另一个 Go 客户端。ZCode 用原生 CLI 执行批处理回合，结束时报告输出和 Token，支持进程树取消。临时配置只保留当前 Go provider，回合结束时删除。[OpenCode Go 用量接口](https://opencode.ai/docs/console/go/#usage)

CLI 在 `ekiden.json` 中按 Agent ID 配置 `models` 与 `efforts`。例如 `{"efforts":{"my-agent":"high"}}` 适用于支持该推理档位的 ACP 会话。OpenCode 的变体需要同时指定模型。未指定模型时，OpenCode 在已启用的 Go 目录中优先选择默认项，ZCode 优先选择当前 Go 提供方的有效本地默认项，缺少默认项时均使用各自列表首项。明确指定的无效模型会报错。新配置请用 `efforts.codex` 和 `efforts.opencode`。仅当对应条目缺失时，Ekiden 才会读取 `codexEffort` 或 `opencodeVariant`。明确填写的无效配置仍会报错。

## ACP Agent 接入

原生集成包括 Codex App Server、OpenCode v2 私有服务和 ZCode 批处理 CLI。启动时优先使用 `EKIDEN_<ID>_BIN` 指定的路径，然后查询 PATH。macOS 还会查找部分应用包中的 CLI。仅发现图形应用时，`doctor` 会报告发现结果，调度列表只注册 CLI。可在[适配器列表](../../src/agents/registry.ts)和 [ACP 启动目录](../../src/agents/acp-catalog.ts)查看具体支持的工具。

`ekiden.json` 的 `agents` 字段声明任意 ACP Agent，无需改代码：

```json
{
  "agents": {
    "my-agent": {
      "label": "My Agent",
      "command": ["my-agent-acp", "--stdio"]
    }
  }
}
```

- `command` 是 Agent 的 ACP 启动命令（stdio JSON-RPC）。`label`、`env` 可选。
- `capabilities` 可选。没有终端时设 `"shell": false`，批处理工具设 `"streaming": false`，切换模型必须新建会话时设 `"resumeSameModel": true`。默认值依次为 `true`、`true`、`false`。这些字段只影响调度和会话复用，不授予系统权限。
- 如果终端命令需要逐条确认，在 `capabilities` 中加上 `"shellRequiresApproval": true`。自动路由只会在可写且能审批的桌面对话中将终端任务交给它。即使设置了 `"permission": "allow"`，未经确认的 ACP 执行请求也会被拒绝。这个声明无法限制程序在 ACP 协议外自行执行的操作。
- 权限请求默认拒绝。桌面主回合可以审批当前 ACP 会话中带明确命令和 `allow_once` 选项的执行请求。设置 `"permission": "deny"` 后始终拒绝。仅在信任工具和项目时使用 `"permission": "allow"`，它允许非交互执行。规划和审查阶段始终拒绝权限请求。
- 声明后即可在 `--agent my-agent`、`roles`、`fallback`、`routes` 中使用该 id；`doctor` 会探测其版本、登录状态和模型目录。
- 内置目录中的直装 CLI（Cursor、Kiro、Antigravity `agy acp`、Goose 等）在本机 PATH 可见时自动接入；`npx` 类命令首次运行会下载包，因此仅在显式声明后启用。
- 模型与推理档位来自 Agent 在 `session/new` 时声明的 config options（`model` / `thought_level` 分类），在桌面模型设置对话框中选择，`efforts` 配置字段保存。

例如 `--task-type debugging` 使用对应路由。省略 `testCommands` 时不会自动从 `package.json` 推断命令。运行状态和日志默认写入当前用户的本地状态目录，可用 CLI 全局参数 `--state-dir` 覆盖。

[配置账号接力](./recovery.zh-CN.md#按角色和账号接力) · [选择巡航检查](./autopilot.zh-CN.md#选择检查和验收工作)
