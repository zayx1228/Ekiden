import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { imageDimensions } from "./shared.mjs";

// Only these public captures get previews. Include the source digest so
// replacing a screenshot can never silently leave the old preview online.
const names = [
  "chat-planning-en",
  "chat-planning-zh-CN",
  "feature-map-en",
  "feature-map-zh-CN",
  "cruise-report-en",
  "cruise-report-zh-CN",
  "cruise-setup-en",
  "cruise-setup-zh-CN",
  "branch-en",
  "branch-zh-CN",
  "workspace-light-en",
  "workspace-dark-en",
  "review-light-en",
  "review-dark-en",
  "workspace-light",
  "workspace-dark",
  "review-light",
  "review-dark",
  "skills-en",
  "skills-zh-CN",
];
export const screenshots = new Map(
  names.map((name) => {
    const file = "docs/assets/" + name + ".png";
    const source = new URL("../" + file, import.meta.url);
    const bytes = readFileSync(source);
    const { width, height } = imageDimensions(source, bytes);
    const digest = createHash("sha256").update(bytes).digest("hex").slice(0, 10);
    const previews = [384, 768, Math.min(1536, width)]
      .filter((size, i) => i === 2 || size < width * 0.8)
      .map((size) => ({
        width: size,
        path: "previews/" + name + "-" + digest + "-" + size + ".webp",
      }));
    return [file, { width, height, previews }];
  }),
);

export function srcset(file) {
  return screenshots
    .get(file)
    .previews.map((p) => p.path + " " + p.width + "w")
    .join(", ");
}
