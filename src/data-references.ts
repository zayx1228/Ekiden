import { z } from "zod";
import { calculation, type Calculation } from "./data-values.js";
import type { Fact } from "./data-targets.js";
import type { GridCell } from "./delimited.js";

export const dataTable =
  "CREATE TABLE IF NOT EXISTS data_links (root TEXT PRIMARY KEY,data TEXT NOT NULL)";
const files = z.string().min(1).max(4096);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const index = z.number().int().nonnegative().max(3999);
const document = files.regex(/\.(?:md|markdown|pptx)$/i);
const cellSource = files.regex(/\.(?:xlsx|csv)$/i);

export interface Reference {
  id: string;
  target: string;
  revision: string;
  index: number;
  page: number;
  value: string;
  format: string;
  calc: Calculation;
  author?: { agent: string; task: string };
}
export interface Estimate extends Reference {
  error?: string;
  next?: string;
  token?: string;
  inputs?: GridCell[];
}
export interface DataView {
  rows: Estimate[];
  target?: { path: string; revision: string; facts: Fact[] };
  sheets?: string[];
  preview?: { inputs: GridCell[]; value: string; token: string };
}
const binding = {
  root: files,
  target: document,
  index,
  revision: digest,
  calc: calculation,
  replaces: z.uuid().optional(),
};
export const dataRequest = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("inspect"),
    root: files,
    target: document.optional(),
    onlyLinked: z.boolean().optional(),
  }),
  z.strictObject({ action: z.literal("sheets"), root: files, source: cellSource }),
  z.strictObject({ action: z.literal("estimate"), ...binding }),
  z.strictObject({ action: z.literal("link"), ...binding, token: digest }),
  z.strictObject({ action: z.literal("remove"), root: files, id: z.uuid() }),
  z.strictObject({
    action: z.literal("update"),
    root: files,
    changes: z
      .array(z.strictObject({ id: z.uuid(), token: digest }))
      .min(1)
      .max(256),
  }),
]);
export type DataRequest = z.infer<typeof dataRequest>;

export const attribution = z
  .array(
    z
      .strictObject({
        target: document.regex(/^Results\/(?:[^./][^/]*\/){0,8}[^./][^/]*$/),
        value: z.string().min(1).max(32),
        page: z.number().int().positive().optional(),
        ...calculation.shape,
      })
      .extend({ source: cellSource.regex(/^Inputs\/[^/]+$/) }),
  )
  .max(128);
