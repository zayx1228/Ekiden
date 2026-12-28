# Choose agents, models and teams

[User guide](../DESKTOP.md) · [简体中文](./agents.zh-CN.md)

For a single reply, choose a primary below the composer. To keep the same planner, implementer and reviewer across projects, save a team. You can start with one agent in all three roles.

## Set a model or choose a routing policy

| Goal | What to select |
| --- | --- |
| Choose who handles each task | Select **Auto** under the composer. Open **Routing and collaboration → As needed**, then choose a preferred agent for Planning, Implementation and Review. Changes apply to this chat immediately. |
| Work with one agent | Select **Solo**. With **Auto**, Ekiden picks one agent per message. Pick a name under **Primary agent** to keep the same agent. Solo disables delegation and failover to other agents. |
| Return to automatic selection | Set **Primary agent** to **Auto**. In **As needed**, your three role preferences reappear. Choosing a primary manually still allows delegation in **As needed**. |
| Use a specific model | Open **Model and reasoning** in the routing menu. When you pick a primary agent, **Model settings** also appears under the composer. Choose the model and reasoning level, then **Apply to chat**. |
| Reuse your preferences | In the model dialog, check **Set project defaults** before applying. New chats and new cruises inherit local preferences. Earlier replies, `ekiden.json` and global agent settings stay intact. |

One primary agent replies to each message. With **Auto → As needed**, the request guides that choice.

- Your **implementer** gets first choice for “Build a sign-in page”, “Run the tests” and `git status`. If it needs command approval, the current turn must support it.
- Requests for a **plan or review** go to the corresponding role. A short follow-up such as “continue” can reuse the previous agent's session.
- For **complex changes or explicit collaboration**, Ekiden looks for a coordinator that can [delegate work](./chats.md#work-together-in-one-reply). In a team the planner leads. If no eligible worker can take the task, the primary works within its own capabilities.

To edit roles while using a team, change the team or switch back to **Project defaults**. [Autopilot](./autopilot.md) schedules planning, implementation and review as separate stages.

### Check who ran a turn

1. In automatic mode, request a plan, then implementation, a read-only review and tests in separate turns.
2. Compare the preference displayed before sending with the actual agent recorded after each turn. The selected agent's own model settings apply.

Unspecified roles use registered capabilities. A missing configured agent appears as `<id> · Not installed` and can be replaced in automatic mode. Project [routing settings](../cli/configuration.md) can override roles for individual task types.

### Find an unavailable model

ACP agents can expose models and reasoning settings through session options. OpenCode variants depend on the model. Batch ZCode uses local reasoning settings. Codex uses the current sign-in's defaults and includes a model configured in `~/.codex/config.toml` even if the service omits it. If an option disappears, refresh the catalog and apply a listed option or the default. Hover over shortened names to see the full label.

## Save and use a team

1. Open a project and choose **Settings → Team → New team**. Give the team a name. To reuse a cruise configuration, you can also start in **Autopilot → New cruise**. Under **Roles and models**, pick the planner, executor and reviewer. Use **Add fallback** to put backups in the order you want to try them.
2. Under **Skills and acceptance**, keep **Use existing skill bindings** or select skills for this team. Add a short preference such as “Keep the original spreadsheet and list the source cells.” Choose whether to enable Mad Run for cruises.
3. Select **Save team**. If you started from a cruise, enter the team name here and confirm. Pick it under **Routing and collaboration → Team for this chat**, in Quick task or when creating a cruise. A conversation selects a suitable member for each message. A cruise schedules separate stages.
4. Return to **Settings → Team** to edit roles, rename or delete a team. Reselect an edited team and check any changed skills, models and unavailable members before starting. Teams are saved locally across projects. Account credentials stay with the agents.

## Agent recommendations

1. After a delivery choose **Rate this result**. Mark it accepted, declined or a recurring problem. You can clear your feedback.
2. In **Settings → Team → Performance**, filter by role or task type. Compare the model, difficulty, outcomes and sample size. A role needs at least three usable observations for a recommendation. An interruption alone gives no result to score. Usage and timing reflect recorded observations only.
3. Draft a task, open **Routing and collaboration → Suggest agent** and choose **Use as primary agent** if the suggestion fits. In a cruise select **Suggest roles**, leave just the roles you want to change checked, then choose **Apply suggestions**. Recheck the lineup before sending. Availability, approvals and quota still apply.

[Manage account failover](./accounts.md) · [Use a team in Autopilot](./autopilot.md) · [Configure the CLI](../cli/configuration.md)
