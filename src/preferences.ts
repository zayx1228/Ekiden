import { z } from "zod";

export const preferenceFields = z.strictObject({
  language: z.enum(["system", "en", "zh-CN"]),
  theme: z.enum(["system", "light", "dark"]),
  reopen: z.boolean(),
  sendWith: z.enum(["enter", "modifier"]),
  predictions: z.enum(["off", "inline", "sample"]),
});

export type Preferences = z.infer<typeof preferenceFields>;
export const defaultPreferences: Preferences = {
  language: "system",
  theme: "system",
  reopen: true,
  sendWith: "enter",
  predictions: "inline",
};

export const projectChange = z.strictObject({
  root: z.string().min(1).max(32768),
  action: z.enum(["archive", "restore", "remove"]),
});
export type ProjectChange = z.infer<typeof projectChange>;
export interface SavedProject {
  root: string;
  cwd: string;
}
