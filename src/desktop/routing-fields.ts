/// <reference lib="dom" />

import type { PrimaryChoice } from "../adapters/types.js";
import { workflowRoles, type Role } from "../agents/roles.js";
import type { ModelSettings } from "../config.js";
import { locale } from "../i18n.js";
import { populateAgentPicker } from "./agent-option.js";
import type { DesktopAgent } from "./contracts.js";
import { element } from "./elements.js";

interface RoutingFieldsInput {
  agents: readonly DesktopAgent[];
  roles: ModelSettings["roles"];
  primary: PrimaryChoice;
  solo: boolean;
  team: boolean;
  disabled: boolean;
}

export function mountRoutingFields(actions: {
  onRole(role: Role, agent: string): void;
  onPrimary(primary: PrimaryChoice): void;
}) {
  const roles = element("routing-roles");
  const single = element("routing-single");
  let agents: readonly DesktopAgent[] = [];
  const registered = (id: string) => agents.some((agent) => agent.id === id);
  const fields = [...workflowRoles, "primary" as const].map((role) => {
    const select = element<HTMLSelectElement>("routing-" + role);
    const allowed = (id: string) => (role === "primary" && id === "auto") || registered(id);
    select.addEventListener("change", () => {
      if (select.disabled || !allowed(select.value)) return;
      if (role === "primary") actions.onPrimary(select.value);
      else actions.onRole(role, select.value);
    });
    return { role, select, allowed, key: "" };
  });

  return function update(input: RoutingFieldsInput) {
    agents = input.agents;
    const byRole = !input.solo && input.primary === "auto";
    roles.hidden = input.team || !byRole;
    single.hidden = input.team || byRole;
    const catalog = JSON.stringify([
      locale,
      agents.map(({ id, label, mark }) => [id, label, mark]),
    ]);
    for (const field of fields) {
      const { role, select, allowed } = field;
      const hidden = role === "primary" ? single.hidden : roles.hidden;
      select.disabled =
        hidden || input.disabled || !agents.length || (role !== "primary" && !input.roles);
      if (hidden) continue;
      const value = role === "primary" ? input.primary : (input.roles?.[role] ?? "");
      // Typing, scrolling and switching between registered agents must not
      // replace the native options (and dismiss an open picker).
      const missing = !allowed(value);
      const key = catalog + (missing ? ":" + value : "");
      if (field.key !== key) {
        field.key = key;
        populateAgentPicker(select, agents, value, role === "primary");
      }
      if (select.value !== value) select.value = value;
    }
  };
}
