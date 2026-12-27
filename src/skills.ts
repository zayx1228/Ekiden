import type { SkillChange } from "./skill-library.js";
export type { SkillChange };

/** A source is evidence of local configuration, not a live capability probe. */
export interface SkillOrigin {
  agent: string;
  project?: string;
  account?: string;
  plugin?: string;
  disabled?: boolean;
}

export interface SkillInfo {
  id: string;
  name: string;
  description: string;
  file: string;
  version: string;
  sources: SkillOrigin[];
  manualOnly?: boolean;
}

export interface SkillDocument {
  info: SkillInfo;
  content: string;
}

export interface McpEntry extends SkillOrigin {
  name: string;
  enabled: boolean;
  file: string;
}

export interface SkillEntry extends SkillInfo {
  availableVersion?: string;
  archived: boolean;
  saved: boolean;
  sourceState: "current" | "changed" | "missing";
}

export interface SkillRef {
  id: string;
  version: string;
  /** The assignment that first attached this skill to the conversation. */
  via?: string;
}

/** Stable binding order and provenance are part of the native session context. */
export function skillSignature(refs?: readonly SkillRef[]) {
  return refs?.length ? JSON.stringify(refs) : undefined;
}

export interface SkillBinding {
  id: string;
  project: string;
  chat: string;
  agent: string;
  enabled: boolean;
}

export interface SkillTarget {
  project: string;
  chat: string;
}

export interface SkillCatalog {
  agents: { id: string; label: string }[];
  entries: SkillEntry[];
  mcp: McpEntry[];
  warnings: string[];
  bindings: SkillBinding[];
  previous: SkillRef[];
}

export interface SkillRequest {
  target: SkillTarget;
  refresh?: boolean;
  change?: SkillChange;
}

// Use the same Unicode comparison in SQLite conflict checks and in the renderer.
export const skillNameKey = (value: string) => value.normalize("NFC").toLowerCase();

/** Only a still-authorized assignment can travel with a chat. A chat exclusion
 * wins even when its original agent is selected again. */
export function resolveSkills(
  bindings: SkillBinding[],
  entries: Pick<SkillInfo, "id" | "version" | "name">[],
  agent: string,
  previous: SkillRef[] = [],
): SkillRef[] {
  const muted = new Set(bindings.filter((b) => !b.enabled).map((b) => b.id));
  const available = new Map(entries.map((entry) => [entry.id, entry]));
  const selected = new Map<string, { priority: number; ref: SkillRef }>();
  for (const b of bindings) {
    const info = available.get(b.id);
    if (!info || muted.has(b.id)) continue;
    const direct = b.agent === agent;
    if (b.agent && !direct && !previous.some((ref) => ref.id === b.id && ref.via === b.agent))
      continue;
    const priority = (b.chat ? 6 : b.project ? 3 : 0) + (b.agent ? (direct ? 2 : 1) : 0);
    const key = skillNameKey(info.name);
    if ((selected.get(key)?.priority ?? -1) >= priority) continue;
    selected.set(key, {
      priority,
      ref: { id: b.id, version: info.version, ...(b.agent && { via: b.agent }) },
    });
  }
  return [...selected.values()].map(({ ref }) => ref).sort((a, b) => a.id.localeCompare(b.id));
}
