import { z } from "zod";
import { featureMapSchema } from "./plan.js";

export const featureMapFileLimit = 64 * 1024;

const source = z.union([
  featureMapSchema,
  z.strictObject({ feature_map: featureMapSchema }).transform((value) => value.feature_map),
]);

/** Both file pickers accept exactly the same JSON. Never expose parser
 * diagnostics, which can include rejected text, paths or object keys. */
export function parseFeatureMapFile(bytes: Uint8Array) {
  if (bytes.byteLength > featureMapFileLimit) return;
  try {
    const json = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return source.safeParse(JSON.parse(json)).data;
  } catch {
    return;
  }
}
