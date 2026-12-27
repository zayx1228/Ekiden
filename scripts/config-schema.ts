import { writeFileSync } from "node:fs";
import { format, resolveConfig } from "prettier";
import { z } from "zod";
import { configSchema, reservedAgentIds } from "../src/config.js";

const file = "schemas/ekiden.schema.json";

export function projectSchema() {
  const schema = z.toJSONSchema(configSchema, { io: "input", target: "draft-7" });
  const properties = schema.properties!;
  // Local account snapshots belong to workers, never to a project file.
  delete properties.localAccounts;
  const names = typeof properties.agents === "object" && properties.agents.propertyNames;
  if (names && typeof names === "object") names.not = { enum: reservedAgentIds };
  properties.$schema = { type: "string", minLength: 1, description: "Editor metadata only." };
  // Provider defaults depend on the adapters actually installed on this host.
  for (const key of ["roles", "coordinator", "fallback", "delegates"]) {
    const field = properties[key];
    if (!field || typeof field === "boolean") continue;
    delete field.default;
    for (const role of Object.values(field.properties ?? {})) {
      if (typeof role !== "boolean") delete role.default;
    }
  }
  const descriptions = {
    roles: "Preferred agents for planning, implementation and review.",
    agents: "Local ACP launch commands. Review these before running an unfamiliar project.",
    accountPools: "Separate local account directories. Never put tokens in this file.",
    autopilotFocus: "Limit each planning round to this goal.",
    autopilotFallbacks: "Ordered backup agents for each cruise role.",
    timeoutSeconds: "Independent timeout per round, in seconds.",
    testCommands: "Optional checks. Each command is an executable followed by its arguments.",
    autopilotEvidenceCommands: "Additional checks available to supply missing review evidence.",
    autopilotWorktreeSetup: "Setup commands for a new isolated checkout.",
  };
  for (const [key, text] of Object.entries(descriptions)) {
    const field = properties[key];
    if (field && typeof field !== "boolean") field.description = text;
  }
  return { ...schema, title: "Ekiden project configuration" };
}

if (import.meta.main) {
  writeFileSync(
    file,
    await format(JSON.stringify(projectSchema()), {
      ...(await resolveConfig(file)),
      filepath: file,
    }),
  );
}
