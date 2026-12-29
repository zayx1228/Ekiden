/** The agents this build knows before anything is installed: the three native
 * CLIs as spec data, plus the ACP catalog. Membership at run time is the set of
 * adapters the runtime assembled. Every lookup takes that set, so core never
 * consults a global list. A native agent is a spec here, an adapter, and one
 * row in the adapter table. */

import { z } from "zod";

import { ACP_CATALOG, type AcpCatalogEntry } from "./acp-catalog.js";
import type { Adapters, AgentSpec } from "../adapters/types.js";

export const codexEffort = z.enum([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
]);
export const goModelId = z.string().regex(/^opencode-go\/[A-Za-z0-9._-]+$/);
export const modelVariant = z
  .string()
  .min(1)
  .max(120)
  .regex(/^[^#\s]+$/)
  .refine((value) => !value.includes("\0"));

const goBilling = {
  pool: "opencode-go",
  poolLabel: "Go",
  requiresKnownQuota: true,
  checkOnGreeting: true,
} as const;

export const AGENTS = {
  codex: {
    label: "Codex",
    kind: "native",
    capabilities: {
      readOnlyPlanning: true,
      sample: true,
      delegate: true,
      steer: true,
      commandApproval: true,
      shell: true,
      streaming: true,
    },
    billing: { pool: "codex", requiresKnownQuota: true },
    models: "catalog",
    effort: codexEffort,
    command: ["codex"],
    macCliPaths: [
      "Codex.app/Contents/Resources/codex",
      "ChatGPT.app/Contents/Resources/codex-cli/bin/codex",
      "ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
    ],
  },
  opencode: {
    label: "OpenCode",
    kind: "native",
    capabilities: {
      readOnlyPlanning: true,
      delegate: false,
      steer: true,
      commandApproval: true,
      shell: true,
      shellRequiresApproval: true,
      streaming: true,
    },
    billing: goBilling,
    models: "required-catalog",
    modelId: goModelId,
    effort: modelVariant,
    command: ["opencode"],
    macBinDirs: [".opencode/bin"],
    macCliPaths: ["OpenCode.app/Contents/Resources/opencode-cli"],
  },
  zcode: {
    label: "ZCode",
    kind: "native",
    capabilities: { delegate: false, shell: false, streaming: false, resumeSameModel: true },
    billing: goBilling,
    models: "configured",
    command: ["zcode", "zcode-acp-server"],
  },
} as const satisfies Record<string, AgentSpec>;

export type BuiltinAgentId = keyof typeof AGENTS;
export const builtinAgentIds = Object.keys(AGENTS) as readonly BuiltinAgentId[];
export const macBinDirs = Object.values<AgentSpec>(AGENTS).flatMap((spec) => spec.macBinDirs ?? []);

/** Known ids complete in the editor; ids configured at runtime arrive as strings. */
export type AgentId = BuiltinAgentId | (string & Record<never, never>);

export const agentIdPattern = /^[a-z][a-z0-9-]*$/;

/** A locally declared ACP agent: any stdio JSON-RPC command works. */
export interface DeclaredAgent {
  label?: string | undefined;
  command: readonly string[];
  env?: Record<string, string> | undefined;
  capabilities?:
    | {
        shell?: boolean | undefined;
        shellRequiresApproval?: boolean | undefined;
        streaming?: boolean | undefined;
        resumeSameModel?: boolean | undefined;
      }
    | undefined;
  permission?: "deny" | "allow" | undefined;
}

/** Catalog ACP agents stream their output, run shell tools themselves and
 * spend a subscription of their own. Their model choices come from the
 * session's declared config options, so an unreadable quota never blocks. */
function acpSpec(
  label: string,
  pool: string,
  { command, capabilities, permission }: DeclaredAgent,
): AgentSpec {
  const commandApproval = permission !== "deny";
  return {
    label,
    kind: "acp",
    capabilities: {
      delegate: false,
      commandApproval,
      shell:
        (capabilities?.shell ?? true) && (!capabilities?.shellRequiresApproval || commandApproval),
      ...(capabilities?.shellRequiresApproval && { shellRequiresApproval: true }),
      streaming: capabilities?.streaming ?? true,
      ...(capabilities?.resumeSameModel && { resumeSameModel: true }),
    },
    billing: { pool, requiresKnownQuota: false },
    models: "catalog",
    command,
  };
}

export const catalogSpec = (entry: AcpCatalogEntry): AgentSpec =>
  acpSpec(entry.label, entry.id, entry);

/** Project declarations can narrow or override the catalog defaults. */
export const declaredSpec = (id: string, entry: DeclaredAgent): AgentSpec =>
  acpSpec(entry.label ?? id, id, entry);

/** Agents a configuration may name without declaring them. */
export const knownAgentIds: readonly string[] = [
  ...builtinAgentIds,
  ...ACP_CATALOG.map((entry) => entry.id),
];

export function knownSpec(id: string): AgentSpec | undefined {
  if (Object.hasOwn(AGENTS, id)) return AGENTS[id as BuiltinAgentId];
  const entry = ACP_CATALOG.find((candidate) => candidate.id === id);
  return entry ? catalogSpec(entry) : undefined;
}

/** A project can reuse a known id for an unrelated ACP command. Only identify
 * the original tool when the adapter kind and ACP launch command match. */
export function matchingSpec(id: string, { kind, command }: Pick<AgentSpec, "kind" | "command">) {
  const spec = knownSpec(id);
  if (!spec || spec.kind !== kind) return undefined;
  if (kind === "native") return spec;
  const expected = spec.command;
  return expected &&
    expected.length === command?.length &&
    expected.every((part, index) => command[index] === part)
    ? spec
    : undefined;
}

/** Package-runner commands download on first use, so they only run once declared. */
export const requiresDeclaration = (id: string): boolean =>
  ACP_CATALOG.some((entry) => entry.id === id && entry.runner);

export const specOf = (adapters: Adapters, id: string): AgentSpec | undefined =>
  Object.hasOwn(adapters, id) ? adapters[id]?.spec : undefined;

export const labelOf = (adapters: Adapters, id: string): string =>
  specOf(adapters, id)?.label ?? id;

/** Agents without a registered spec spend a pool of their own. */
export const poolOf = (adapters: Adapters, id: string): string =>
  specOf(adapters, id)?.billing.pool ?? id;

/** Quota panels are titled by the pool an agent spends; a shared pool shows. */
export function quotaTitleOf(adapters: Adapters, id: string): string {
  const spec = specOf(adapters, id);
  if (!spec || spec.billing.pool === id) return spec?.label ?? id;
  return spec.label + " / " + (spec.billing.poolLabel ?? spec.billing.pool);
}
