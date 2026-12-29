import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

import { cliText } from "./cli-language.js";
import { featureProgress } from "./cruise-feature-map.js";
import { featureMapFileLimit, parseFeatureMapFile } from "./feature-map-file.js";
import type { RunView } from "./run.js";

// Limit the file before JSON parsing, then validate the compact map against
// the same contract as a planner decision. Never echo rejected input.
export function readFeatureMap(file: string) {
  try {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.size > featureMapFileLimit) throw new Error();
      const bytes = Buffer.alloc(info.size + 1);
      if (readSync(fd, bytes, 0, bytes.length, 0) !== info.size) throw new Error();
      const features = parseFeatureMapFile(bytes.subarray(0, info.size));
      if (!features) throw new Error();
      return features;
    } finally {
      closeSync(fd);
    }
  } catch {
    throw new Error(
      cliText(
        "Cannot read --feature-map. Use a local JSON file with unique IDs, valid dependencies and acceptance criteria.",
      ),
    );
  }
}

export function featureLines(run: RunView, detail = false) {
  if (!run.autopilot?.featureMap) return [];
  const summary = featureProgress(run);
  if (!summary) return [cliText("Feature map invalid. Inspect the saved round before continuing.")];
  const { verified, total, blocked, pending, activeId, nextId, items } = summary;
  const lines = [
    cliText(
      "Features · {0}/{1} verified · {2} pending · {3} blocked",
      verified,
      total,
      pending,
      blocked,
    ),
  ];
  if (activeId) lines.push(cliText("Active feature · {0}", activeId));
  else if (nextId) lines.push(cliText("Next eligible feature · {0}", nextId));
  if (detail)
    for (const item of items) {
      const link =
        item.commit?.slice(0, 12) ??
        (item.unchanged ? cliText("verified without edits") : undefined);
      lines.push(
        "  " +
          ["[" + cliText(item.status) + "] " + item.id, item.objective, link]
            .filter(Boolean)
            .join(" · "),
      );
      if (item.dependencies.length)
        lines.push("    " + cliText("Requires · {0}", item.dependencies.join(", ")));
      if (item.blockedBy?.length)
        lines.push("    " + cliText("Blocked by · {0}", item.blockedBy.join(", ")));
      for (const requirement of item.acceptanceCriteria) lines.push("    - " + requirement);
    }
  return lines;
}
