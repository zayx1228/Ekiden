# Choose agents, models and teams

[User guide](../DESKTOP.md) · [简体中文](./agents.zh-CN.md)

Choose a preferred agent below the composer or let Ekiden route each stage. To keep the same planner, implementer and reviewer across projects, save a team. You can start with one agent in all three roles.

## Set a model or choose a routing policy

| Goal | What to select |
| --- | --- |
| Choose a planner and executor | Choose **Auto-select**, then open **Plan first** to set role preferences. The review role is used in staged workflows and cruises. |
| Work directly with one agent | **Solo** skips automatic planning, delegation and cross-provider fallback. Pick a name under **Primary agent** to keep that agent. |
| Restore managed chat | Choose **Auto-select** under **Primary agent**. Open **Solo** and choose **Plan first**. |
| Use a specific model | Open **Plan first → Model settings**. When you pick a primary agent, **Model settings** also appears under the composer. Choose the model and reasoning level, then **Apply to chat**. |
| Reuse your preferences | In the model dialog, check **Set project defaults**, then choose **Save and apply**. New chats and new cruises inherit local preferences. Earlier replies, `ekiden.json` and global agent settings stay intact. |

Each message in **Plan first** starts with a planner whose tools can be restricted. A question, design or code review can end there. A change goes to the preferred executor, subject to project routes, command capabilities and available approvals. The planner can return after a correction, a failed check or a progress checkpoint. [See what gets handed over](./chats.md#work-together-in-one-reply).

A named primary is preferred for both stages. If it lacks isolated tools, only a configured backup can plan. For a saved team, Ekiden checks only the planner and backups in that team. If none supports read-only planning, change the team or select **Project defaults** before sending. Switch to **Solo** for a direct native session when appropriate.

To edit roles while using a team, change the team or switch back to **Project defaults**. [Autopilot](./autopilot.md) schedules planning, implementation and review as separate stages.

### Check who ran a turn

1. Ask for an explanation, then request a change. While it runs, use **Send and replan** to add a constraint.
2. Compare the preference displayed before sending with the actual agent recorded after each turn. The selected agent's own model settings apply.

Unspecified roles use registered capabilities. A missing configured agent appears as `<id> · Not installed`. Check the selected role and its backups. Project [routing settings](../cli/configuration.md) can override roles for individual task types.

### Find an unavailable model

ACP agents can expose models and reasoning settings through session options. OpenCode variants depend on the model. Batch ZCode uses local reasoning settings. Codex uses the current sign-in's defaults and includes a model configured in `~/.codex/config.toml` even if the service omits it. If an option disappears, refresh the catalog and apply a listed option or the default. Hover over shortened names to see the full label.

## Save and use a team

1. Open a project and choose **Settings → Team → New team**. Give the team a name. To reuse a cruise configuration, you can also start in **Autopilot → New cruise**. Under **Roles and models**, pick the planner, executor and reviewer. Use **Add fallback** to put backups in the order you want to try them.
2. Under **Skills**, keep **Use existing skill bindings** or select skills for this team. Add a short preference such as “Keep the original spreadsheet and list the source cells.” Choose whether to enable Auto-recovery for cruises.
3. Select **Save team**. If you started from a cruise, enter the team name here and confirm. Pick it under **Plan first → Team for this chat**, in Quick task or when creating a cruise. Orchestrated chat selects a planner and, when needed, an executor. Cruise schedules separate planning, implementation and review stages.
4. Return to **Settings → Team** to edit roles, rename or delete a team. Reselect an edited team and check any changed skills, models and unavailable members before starting. Teams are saved locally across projects. Account credentials stay with the agents.

## Agent recommendations

1. After a delivery choose **Rate this result**. Mark it accepted, declined or a recurring problem. You can clear your feedback.
2. In **Settings → Team → Performance**, filter by role or task type. Compare the model, difficulty, outcomes and sample size. A role needs at least three usable observations for a recommendation. An interruption alone gives no result to score. Usage and timing reflect recorded observations only.
3. Draft a task, open **Plan first → Suggest roles** and choose **Use as primary agent** if the suggestion fits. In a cruise select **Suggest roles**, leave just the roles you want to change checked, then choose **Apply suggestions**. Recheck the lineup before sending. Availability, approvals and quota still apply.

[Manage account failover](./accounts.md) · [Use a team in Autopilot](./autopilot.md) · [Configure the CLI](../cli/configuration.md)
