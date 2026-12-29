/** Keep one source of truth for the adapter and account tables. */
import { writeFileSync } from "node:fs";
import { accountProvider } from "../src/accounts.js";
import type { AgentSpec } from "../src/adapters/types.js";
import { ACP_CATALOG } from "../src/agents/acp-catalog.js";
import { AGENTS, catalogSpec, requiresDeclaration } from "../src/agents/registry.js";

function table(headings: string[], rows: string[][]) {
  const line = (cells: string[]) =>
    "| " + cells.map((v) => v.replaceAll("|", "\\|")).join(" | ") + " |";
  return [line(headings), line(headings.map(() => "---")), ...rows.map(line)].join("\n");
}

export function compatibility(zh: boolean) {
  const t = (en: string, cn: string) => (zh ? cn : en);
  const flag = (yes?: boolean) => (yes ? t("Yes", "支持") : "—");
  const profile = (id: string) => flag(accountProvider.safeParse(id).success);
  const label = (id: string, spec: AgentSpec) => spec.label + " (`" + id + "`)";
  const models = {
    catalog: t("Catalog", "模型列表"),
    "required-catalog": t("Listed model required", "须选列表内模型"),
    configured: t("Local config", "本地配置"),
  } satisfies Record<AgentSpec["models"], string>;
  const native = table(
    zh
      ? ["Agent", "模型", "逐条命令审批", "可委派", "流式", "切换模型后复用", "账号池", "额度池"]
      : [
          "Agent",
          "Models",
          "Approve a command",
          "Delegate",
          "Stream",
          "Resume after model change",
          "Accounts",
          "Quota pool",
        ],
    Object.entries<AgentSpec>(AGENTS).map(([id, spec]) => {
      const c = spec.capabilities;
      return [
        label(id, spec),
        models[spec.models],
        flag(c.commandApproval),
        flag(c.delegate),
        flag(c.streaming),
        c.resumeSameModel ? t("New session", "新会话") : t("Conditional", "有条件"),
        profile(id),
        "`" + spec.billing.pool + "`" + (spec.billing.requiresKnownQuota ? "*" : ""),
      ];
    }),
  );
  const acp = table(
    zh
      ? ["Agent", "启动命令", "启用方式", "账号池"]
      : ["Agent", "Launch command", "Enable", "Accounts"],
    ACP_CATALOG.map((entry) => [
      label(entry.id, catalogSpec(entry)),
      "`" + entry.command.join(" ") + "`",
      requiresDeclaration(entry.id)
        ? t("Declare first", "先声明")
        : t("Install locally", "本机安装"),
      profile(entry.id),
    ]),
  );
  return (
    [
      "# " + t("Compatibility", "兼容性"),
      t(
        "[User guide](./DESKTOP.md) · [简体中文](./COMPATIBILITY.zh-CN.md)",
        "[使用手册](./DESKTOP.zh-CN.md) · [English](./COMPATIBILITY.md)",
      ),
      t(
        "Check **Accounts and quotas** in the desktop app. In a [source checkout](../README.md#installation), run `pnpm build` then `pnpm start doctor`. A detected app needs a launchable CLI. Sign in to each provider separately.",
        "桌面用户打开顶栏「账号与额度」。在[源码目录](../README.zh-CN.md#安装)中先运行 `pnpm build`，再运行 `pnpm start doctor`。即使检测到桌面应用，也需要能启动的 CLI。请分别登录各服务商。",
      ),
      t("## Operating systems", "## 操作系统"),
      table(
        zh ? ["平台", "桌面包", "自动检查"] : ["Platform", "Desktop download", "Automated checks"],
        [
          [
            "Windows x64",
            "`Ekiden-windows-x64-setup.exe` · `Ekiden-windows-x64.zip`",
            t(
              "Unit, CLI, Electron, install and uninstall checks",
              "单元测试、CLI、桌面、安装与卸载检查",
            ),
          ],
          [
            "macOS Apple silicon",
            "`Ekiden-macos-arm64.zip`",
            t("Unit, CLI and Electron smoke tests", "单元测试、CLI、桌面冒烟测试"),
          ],
          [
            "Linux x64",
            t("From source", "从源码运行"),
            t("Format, types, lint, tests and CLI build", "格式、类型、静态检查、测试及 CLI 构建"),
          ],
        ],
      ),
      t(
        "Use Node.js 24 LTS, pnpm and Git for source builds. The desktop downloads bundle Electron. Windows ARM and Intel Mac have no dedicated release. See [installation](./guide/quickstart.md) and the [check workflow](../.github/workflows/check.yml).",
        "源码构建使用 Node.js 24 LTS、pnpm 和 Git。桌面发行包已包含 Electron。目前没有单独的 Windows ARM 或 Intel Mac 发行包。参阅[安装说明](./guide/quickstart.zh-CN.md)和[检查流程](../.github/workflows/check.yml)。",
      ),
      t("## Read-only planning on macOS", "## macOS 只读规划实测"),
      t(
        "On 2026-12-29, local checks on macOS 26.5.1 arm64 with Node.js 24.24.0 exercised Codex CLI `0.180.0-alpha.5.1` and OpenCode `2.6.4` against scripted loopback providers. Both planner tool lists excluded writes and shell execution. A cross-provider chat and a two-item cruise used real file operations, project commands, review, repair and local Git commits. These checks cover protocol and tool behavior. They cannot establish model quality, live account availability or unattended endurance.",
        "2026-12-29 在 macOS 26.5.1 arm64、Node.js 24.24.0 上运行本机 Codex CLI `0.180.0-alpha.5.1` 和 OpenCode `2.6.4`，模型响应由本地回环服务按脚本提供。两个规划者的工具列表都排除了写入和命令执行。跨工具对话与两项巡航实际读写了文件，跑过项目检查、退回复修、再审和本地 Git 提交。验证范围限于协议和工具行为，不能据此判断线上模型质量、账号可用性或长时间无人值守的稳定性。",
      ),
      t(
        "In writable mode OpenCode also listed a worktree removal tool. The check never invoked it. Treat workspace edit access as significant and inspect the provider's own policy. For least privilege, use **Read-only** or an isolated checkout. A custom ACP command has no enforced planning capability in managed chat.",
        "OpenCode 在可写模式下还列出了移除工作树的工具，实测没有调用该工具。授予工作区写入前请核对原生策略。只需查看时选择「只读讨论」，要改文件时可用独立工作树隔离。自定义 ACP 命令不能担任自动编排对话的只读规划者。",
      ),
      t("## Tested versions and limits", "## 实测版本与限制"),
      t(
        "In a macOS arm64 desktop check on 2026-12-28, Codex CLI 0.180.0-alpha.5.1 handled planning and review while OpenCode 2.6.4 implemented changes. The check covered [one task](./guide/chats.md#review-one-task), one-time approvals and [resuming a cruise](./guide/autopilot.md#auto-recovery-and-interruptions). Other agents depend on the capabilities of their adapter.",
        "2026-12-28 在 Apple 芯片 Mac 上实测了 Codex CLI 0.180.0-alpha.5.1 和 OpenCode 2.6.4 的协作。前者规划和审查，后者实施，覆盖[单项验收](./guide/chats.zh-CN.md#验收单项任务)、单次命令授权和[巡航中断恢复](./guide/autopilot.zh-CN.md#自动恢复与中断)。其他 Agent 的可用功能取决于适配器。",
      ),
      t(
        "These versions were observed on Windows by 2026-12-23. They do not indicate the minimum or latest version supported by each provider.",
        "下表列出截至 2026-12-23 在 Windows 上记录的版本。各服务商支持的最低版本和最新版本请查阅各自的文档。",
      ),
      table(
        zh
          ? ["工具及 Windows 历史版本", "本地模拟覆盖"]
          : ["Tool and observed Windows versions", "Local fixture coverage"],
        [
          [
            "Codex CLI · `0.177.1`, `0.177.4`, `0.178.0-alpha.5`",
            t(
              "[Turn boundaries, account isolation](../tests/codex-turn-isolation.test.ts)",
              "[回合边界和账号隔离](../tests/codex-turn-isolation.test.ts)",
            ),
          ],
          [
            "OpenCode · `2.4.1`",
            t(
              "[Stream loss and recovery without replay](../tests/opencode-turn.test.ts)",
              "[断流恢复与防止重复提交](../tests/opencode-turn.test.ts)",
            ),
          ],
          [
            "ZCode · `0.18.3`",
            t(
              "[Batch turns, session resume and quota windows](../tests/zcode.test.ts)",
              "[批处理、会话恢复与额度窗口](../tests/zcode.test.ts)",
            ),
          ],
          [
            t("ACP servers · version varies", "ACP 服务端 · 版本随工具而异"),
            t(
              "[Model selection, permissions and session loading](../tests/acp.test.ts)",
              "[模型选择、权限和会话载入](../tests/acp.test.ts)",
            ),
          ],
        ],
      ),
      t(
        "A [Windows check](./HANDOFF.md#verification-and-limits) paired Codex CLI `0.172.0` with a simulated local Responses endpoint for `thread/sample`. It checked stale turns and tool-only replies. Live sampling availability depends on your CLI and account.",
        "[Windows 验证](./HANDOFF.md#verification-and-limits)使用 Codex CLI `0.172.0` 和本机模拟 Responses 接口检查 `thread/sample`，覆盖过期回合和仅返回工具调用的场景。真实采样能力取决于你的 CLI 与账号。",
      ),
      t("## Native adapters", "## 原生适配器"),
      native,
      t(
        "An asterisk marks a pool that normally needs a known quota. OpenCode and ZCode share Go. Switching between them may leave the same limit in place. A dash means Ekiden does not expose that feature for the adapter. Delegation means hosting the worker tool. A reply can still pass to another agent in the next turn.",
        "星号表示默认需要读取额度。OpenCode 和 ZCode 共用 Go，切换后仍可能受同一个额度限制。横线表示该适配器未向 Ekiden 提供此项能力。委派指主动调用协作者工具，下一轮对话切换 Agent 不受此列限制。",
      ),
      t(
        "Session reuse also depends on the last successful turn, account, workspace, permissions, team, skills and provider. [Branching](./guide/branching.md) always starts a fresh provider session.",
        "复用会话还取决于上一轮是否成功、账号、工作区、权限、团队、技能和服务端支持。[从回复分支](./guide/branching.zh-CN.md)时会新建服务端会话。",
      ),
      t(
        "Inline follow-ups depend on the agent following the optional output format. [Codex (extra usage)](./guide/chats.md#use-a-suggested-follow-up) needs a CLI that supports `thread/sample` and a known, available quota. It is off by default.",
        "随回复生成建议需要 Agent 遵循可选的输出格式。[Codex 采样（额外用量）](./guide/chats.zh-CN.md#使用下一句建议)需要 CLI 支持 `thread/sample`，且可确认有剩余额度。独立采样默认关闭。",
      ),
      t("## Agent Client Protocol", "## Agent Client Protocol 接入"),
      acp,
      t(
        "Package runners can download code. Review the command before declaring it. The server determines available model options, permission requests and session loading. Quota percentages can be unavailable. A custom ACP declaration can change the defaults.",
        "包运行器可能下载代码，声明前请核实命令。可选模型、权限请求和会话恢复取决于服务端。部分工具不提供额度百分比。自定义 ACP 声明可以覆盖默认值。",
      ),
      t(
        "Claude account switching requires the exact command above, no environment overrides and a local `claude` CLI with subscription sign-in. Account handoff requires a confirmed limit and a safe retry point.",
        "Claude 账号接力需要完全使用上表命令，不覆盖环境变量，并在本机安装 `claude` CLI、使用订阅登录。仅在确认触限且可安全重试时才接力。",
      ),
      t(
        "[Accounts](./guide/accounts.md) · [Configuration](./cli/configuration.md) · [Troubleshooting](./guide/troubleshooting.md)",
        "[账号接力](./guide/accounts.zh-CN.md) · [配置](./cli/configuration.zh-CN.md) · [排查问题](./guide/troubleshooting.zh-CN.md)",
      ),
      "<!-- Generated by pnpm docs:compat from scripts/compatibility.ts and the adapter registry. -->",
    ].join("\n\n") + "\n"
  );
}

if (import.meta.main) {
  for (const zh of [false, true])
    writeFileSync("docs/COMPATIBILITY" + (zh ? ".zh-CN" : "") + ".md", compatibility(zh));
}
