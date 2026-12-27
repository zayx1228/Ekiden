export const BRAND = {
  id: "ekiden",
  label: "Ekiden",
  appId: "dev.ekiden.desktop",
} as const;

export const CONFIG_FILE = BRAND.id + ".json";

export const binaryOverride = (id: string, env: NodeJS.ProcessEnv) =>
  env["EKIDEN_" + id.toUpperCase() + "_BIN"]?.trim();
