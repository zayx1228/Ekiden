/** Ordered role settings are shared with the renderer. Repairs reuse the
 * implementation role and only appear as a separate execution phase. */
export const workflowRoles = ["plan", "implement", "review"] as const;
export type Role = (typeof workflowRoles)[number];

/** Build complete settings, queues or labels in the same stable order. */
export function byRole<T>(build: (role: Role) => T): Record<Role, T> {
  return Object.fromEntries(workflowRoles.map((role) => [role, build(role)])) as Record<Role, T>;
}

export const workflowPhases = [...workflowRoles, "repair"] as const;

export function isWorkflowPhase(phase: unknown): phase is (typeof workflowPhases)[number] {
  return workflowPhases.some((value) => value === phase);
}
