import { readFileSync } from "node:fs";

// Never derive the update destination from a project, a fork or a Git remote.
const official = "zayx1228/Ekiden";

export function officialRepository(source: unknown) {
  if (source === "github:" + official) return official;
  throw new Error("Unrecognized Ekiden distribution in package.json.");
}

const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
export const repository = officialRepository(manifest.repository);
export const repositoryUrl = "https://github.com/" + repository;
