import type { Quota } from "../adapters/types.js";

export const LOW_QUOTA_PERCENT = 25;

/** Only the panel's display data, scoped to the project that requested it. */
export interface QuotaReading {
  cwd: string;
  requestedAt: number;
  windows: ReadonlyMap<string, Quota["windows"]>;
}
