# Skills and MCP

[User guide](../DESKTOP.md) · [简体中文](./skills.zh-CN.md)

Attach a skill to share instructions with an agent. Use the MCP inventory to check which services an agent declares on this computer. Only the skill instructions can travel with your chat.

## Take a skill from one agent to another

1. Open **Settings → Ekiden Skills**. Select a **Source agent** such as Codex. Use **Rescan** after installing a skill. Use **Import** to select a trusted `SKILL.md` from another folder.
2. Expand an entry and choose **View instructions**. Check the original directory, account or plugin. A cached plugin or shared folder shows where instructions were found. It does not prove the provider enabled them.
3. To try it in one conversation, use the book beside the composer, choose **This chat** and switch the skill on. Send a message, then switch to OpenCode or another agent in this chat. The badge shows which skills will travel with your next request.
4. To reuse it elsewhere, choose **This project** or **All projects**, select a recipient under **Attach to** and turn the skill on. You can choose a source from another visible project. The source filter and the recipient are independent.

![Ekiden Skills with release-notes selected in this chat and design-review inherited from the project](../assets/skills-en.png)

## Choose a scope

| Where you attach it | Who receives it |
| --- | --- |
| This chat | The primary agent on each turn, including after switching agents, and workers assigned to this chat |
| This project | The selected agent or all agents in chats and Autopilot in the current project |
| All projects | The selected agent or all agents across projects using the same Ekiden profile |

Targets include known agents and agents declared by this project. A listed target can still require installation or sign-in. If a custom agent is removed from the configuration, you can switch off its existing assignment. Restore its declaration before attaching more skills to it.

## Inheritance, snapshots and archiving

- An agent-specific assignment follows a chat after that agent uses it. Switching accounts within the same agent keeps its assignments. A fresh chat starts from its own project and global defaults. Autopilot resolves assignments separately for each role.
- Switch an inherited skill off for one chat or use **Reset to inherited** to follow the defaults again. For matching names, chat choices take precedence over project choices, then global choices. Within a scope a direct agent assignment takes precedence over a carried assignment and then an all-agent assignment. Identically named skills cannot both be assigned to the same target at one level.
- **Save to library** pins a local snapshot of the instructions. The first attachment also saves it. **View update** and **Update snapshot** let you review and accept changes. **Archive** removes Ekiden assignments everywhere. Restore from the **Archived** filter and choose where to attach it again. **Remove from library** discards the archived snapshot. The original file can still appear on a rescan.

When you [branch from a reply](./branching.md), the branch can carry over chat permissions for skills used at that point. Ekiden checks the current version and assignments. A later chat-only addition stays in the original chat.

## What agents receive

Only attach instructions you trust. Switching agents can send a skill to another provider.

| Item | How Ekiden handles it |
| --- | --- |
| Instructions and paths | Sends the selected `SKILL.md` text and original resource directories. The recipient needs access to referenced resources. |
| Native tools | Leaves installations, scripts, tools, credentials and permissions in place. Agents may also discover skills on their own. |
| Changed permissions | Applies changes to future requests and avoids reusing incompatible sessions. Already delivered text stays with its recipient. |
| Manual-only skills | Choose explicitly for a chat or a single handoff. Select again in a new branch. Teams, saved tools and Autopilot cannot reuse these skills. Edit an older team and reselect eligible skills if its selection is no longer valid. |

Ekiden scans visible projects, managed account directories and known user configuration locations. Each manifest can be up to 128 KiB. A request can carry up to 256 KiB of instructions. Unsafe links are skipped. After installing a skill, select **Rescan** and check the warning below the list for skipped paths.

## MCP inventory

1. Open **Settings → MCP**. Search for a server or filter by source agent.
2. Check the server name, source and configured or disabled state. Select **Rescan** after editing your configuration.
3. Verify connectivity in the agent itself. Provider policies, custom paths and dynamically supplied tools can differ from local declarations.

Ekiden hides connection arguments, headers, tokens and environment values. Viewing this list does not start servers or grant access to another agent.

## Provider references

| Agent | Configuration guides |
| --- | --- |
| Codex | [Skills](https://developers.openai.com/codex/skills/) · [MCP](https://developers.openai.com/codex/mcp/) |
| OpenCode | [Skills](https://opencode.ai/docs/skills/) · [MCP](https://opencode.ai/docs/mcp-servers/) |
| Claude Code | [Skills](https://code.claude.com/docs/en/skills) · [MCP](https://code.claude.com/docs/en/mcp) |
| ZCode | [Skills](https://zcode.z.ai/en/docs/skill) · [MCP](https://zcode.z.ai/cn/docs/mcp-services) |
| GitHub Copilot | [Skills](https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-skills) |
| Gemini CLI | [Skills](https://geminicli.com/docs/cli/skills/) |
| Cursor | [Skills](https://cursor.com/docs/context/skills) |
| Qwen Code | [Skills](https://qwenlm.github.io/qwen-code-docs/en/users/features/skills/) |

[Edit a handoff](./chats.md#control-the-handoff) · [Attach skills to a team](./agents.md#save-and-use-a-team)
