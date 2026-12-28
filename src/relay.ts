import { z } from "zod";
import { agentId } from "./adapters/types.js";

const digest = z.string().regex(/^[0-9a-f]{64}$/u);
export const skillRef = z.strictObject({ id: digest, version: digest });
export const mountSelection = z.array(skillRef).max(64);
export type MountSelection = z.infer<typeof mountSelection>;
export type MountOption = MountSelection[number] & { name: string; selected: boolean };
export const handoffSchema = z.strictObject({
  from: z.uuid(),
  recipient: agentId,
  body: z
    .string()
    .max(6000)
    .refine((value) => !value.includes("\0")),
  readOnly: z.boolean(),
  mounts: mountSelection,
});
export type Handoff = z.infer<typeof handoffSchema>;

export interface RelayPreview {
  goal: string;
  /** Exact, filtered user sentences for a discussion-to-implementation draft only. */
  discussion?: string[];
  constraints: string;
  decisions?: string;
  abandoned?: string;
  personal?: string;
  progress: string;
  acceptance: string;
  remaining: string;
  questions: string;
  skills: MountOption[];
  missing: number;
  capabilities?: {
    shell: boolean;
    shellRequiresApproval?: boolean;
    commandApproval: boolean;
    delegate: boolean;
  };
  fromWorktree: boolean;
}
