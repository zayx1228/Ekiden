# 技能与 MCP

[使用手册](../DESKTOP.zh-CN.md) · [English](./skills.md)

挂载技能可以让不同 Agent 复用一份说明。MCP 清单用来核对这台电脑上各 Agent 声明的服务，切换 Agent 时不会替你复制服务配置。

## 把一个 Agent 的技能交给另一个

1. 打开「设置 → Ekiden Skills」。在「来源 Agent」里筛选 Codex 等来源。刚安装的技能可点「重新扫描」。其他目录的可信 `SKILL.md` 可用「导入」添加。
2. 展开条目，点「查看说明」，检查原目录、账号或插件来源。共享目录和插件缓存只表示在那里发现了技能。原生 Agent 是否启用仍取决于自身配置。
3. 先在一个对话里试用时，点输入框旁的书本，选「本次会话」并打开技能。发送消息后，在同一会话切到 OpenCode 或其他 Agent。书本旁的标记可核对下一条消息会带上哪些技能。
4. 想扩大范围，改选「当前项目」或「所有项目」，在「挂载到」选择接收者，再打开技能。来源也可选其他可见项目里的技能。来源筛选和接收者可以不同。

![当前会话选中 release-notes，并从项目继承 design-review](../assets/skills-zh-CN.png)

## 选择挂载范围

| 挂载范围 | 生效对象 |
| --- | --- |
| 本次会话 | 本次会话的主 Agent、接手的 Agent 和受委派的 Worker |
| 当前项目 | 当前项目中选定的 Agent 或所有 Agent，包含会话和巡航 |
| 所有项目 | 共用同一本机配置的所有项目中的选定 Agent 或所有 Agent |

可选对象来自已知 Agent 和当前项目的自定义声明。出现在列表里不代表已安装或已登录。移除自定义 Agent 的声明后，旧挂载仍可关闭。要重新挂载，先恢复相应声明。

## 继承、快照和归档

- 对某个 Agent 挂载后，该 Agent 用过的技能会跟随会话接力。同一个 Agent 切换账号时也会沿用。新会话按项目和全局默认值开始。自主巡航按每个角色实际选用的 Agent 分别加载。
- 在会话中关闭继承的技能只影响本次会话，点**恢复继承**可以撤销这一选择。同名技能按会话、项目、全局的顺序选用。同一范围优先直接分配给当前 Agent 的技能，再考虑接力带来的技能和所有 Agent 共有的技能。同一范围里的同一目标只能挂载一个同名版本。
- **收录**会在本机保存说明快照，首次挂载也会自动收录。原文件更新后，可先**查看新版**，再选择**更新快照**。**归档**会在所有项目和会话取消该技能的挂载。筛选**已归档**后可恢复并重新挂载，也可选择**从技能库移除**。移除快照后，原文件依然能被重新扫描到。

[从回复创建分支](./branching.zh-CN.md)时，Ekiden 会核对所选轮次使用过的技能版本与当前授权。原会话在这轮之后单独新增的挂载不会带过去。

## 数据与权限

只挂载你信任的技能。跨 Agent 接力可能把说明发给另一家服务商。

| 内容 | Ekiden 如何处理 |
| --- | --- |
| 说明与路径 | 发送选中的 `SKILL.md` 内容和原始资源目录。接收方仍需自行具备读取资源的权限。 |
| 原生工具 | 保留原有安装、脚本、工具、凭据和权限。Agent 仍可按自己的规则发现技能。 |
| 挂载变更 | 后续请求使用新设置，避开挂载不兼容的旧会话。已经送达的内容无法撤回。 |
| 仅供手动调用的技能 | 在本次会话或单次交接中明确选择。新分支需重选。团队、保存的工具和巡航不能复用这类技能。旧团队若提示失效，请编辑团队并重新选择可用技能。 |

扫描范围包括可见项目、托管账号目录和已知用户配置目录。单个说明文件上限为 128 KiB，一次请求附带的说明总量上限为 256 KiB。扫描会跳过不安全的链接。安装技能后点「重新扫描」，在列表底部查看被跳过的路径。

## MCP 清单

1. 打开「设置 → MCP」，搜索服务器或按来源 Agent 筛选。
2. 核对服务名、来源和启用状态。修改配置后点「重新扫描」。
3. 在 Agent 自己的工具里确认能否连接。服务商策略、特殊安装路径和动态下发的工具会影响实际可用性。

清单隐藏命令参数、请求头、令牌和环境变量值。查看清单不会启动服务器，也不会替其他 Agent 授权。

## 服务商文档

| Agent | 配置说明 |
| --- | --- |
| Codex | [技能文档](https://developers.openai.com/codex/skills/) · [MCP](https://developers.openai.com/codex/mcp/) |
| OpenCode | [技能文档](https://opencode.ai/docs/skills/) · [MCP](https://opencode.ai/docs/mcp-servers/) |
| Claude Code | [技能文档](https://code.claude.com/docs/en/skills) · [MCP](https://code.claude.com/docs/en/mcp) |
| ZCode | [技能文档](https://zcode.z.ai/en/docs/skill) · [MCP](https://zcode.z.ai/cn/docs/mcp-services) |
| GitHub Copilot | [技能文档](https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-skills) |
| Gemini CLI | [技能文档](https://geminicli.com/docs/cli/skills/) |
| Cursor | [技能文档](https://cursor.com/docs/context/skills) |
| Qwen Code | [技能文档](https://qwenlm.github.io/qwen-code-docs/en/users/features/skills/) |

[编辑交接内容](./chats.zh-CN.md#只交接选中的内容) · [给团队挂载技能](./agents.zh-CN.md#保存和使用团队)
