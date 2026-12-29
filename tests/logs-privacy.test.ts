import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { excerpt } from "../src/context.js";
import { previewModel } from "../src/desktop/agent-preview.js";
import { outline } from "../src/desktop/relay-preview.js";
import { cleanExcerpt, reusableText } from "../src/run-logs.js";
import { addRun, logPath, state } from "./helpers/logs.js";

it("redacts standalone provider credentials from derived text without editing the original request", () => {
  const sample = "fictional9".repeat(3);
  const values = [
    ...["ghp", "gho", "github_pat", "hf", "npm", "gsk"].map((name) => name + "_" + sample),
    ...["glpat", "pypi", "xoxb"].map((name) => name + "-" + sample),
    "AK" + "IA" + "Z".repeat(16),
    "AI" + "za" + sample,
    ["ey" + "J" + sample, sample, sample].join("."),
  ];
  const original = "Inspect the export.\n" + values.join(" ");
  const f = state();
  const run = addRun(f, original);
  expect(f.store.findMessages(run.root, "fictional9")).toEqual([]);
  const match = f.store.findMessages(run.root, "Inspect")[0];
  expect(match?.excerpt).toContain("[redacted]");
  expect(match?.excerpt).not.toContain(sample);
  f.store.log(run.id, { event: "route", message: original });
  const log = readFileSync(logPath(f.directory, run.id), "utf8");
  const relay = outline([original], original, []);
  expect(f.store.get(run.id).request).toBe(original);
  expect(relay.goal).toBe("Inspect the export.");
  expect(log.match(/\[redacted\]/g)).toHaveLength(values.length);
  for (const value of values) {
    expect(previewModel(value)).toBe("已隐藏");
    expect(log).not.toContain(value);
    expect(JSON.stringify(relay)).not.toContain(value);
    expect(excerpt(original, 1000)).not.toContain(value);
    expect(reusableText(original, 1000)).not.toContain(value);
  }
});

it("redacts before clipping while retaining ordinary source identifiers and project paths", () => {
  const plain =
    "docs/npm-install-troubleshooting.md npm_config_user_agent src/hf-tokenizer/readme.md ghp_demo eyj.path.ts";
  expect(cleanExcerpt(plain)).toBe(plain);
  expect(previewModel("ghp_demo")).toBe("已隐藏");
  const token = "ghp" + "_" + "fictional".repeat(10);
  expect(excerpt("See " + token, 24)).toBe("See [redacted]");
  expect(cleanExcerpt("https://demo:fictional-pass@example.invalid/path")).toBe(
    "https://[redacted]@example.invalid/path",
  );
  expect(cleanExcerpt("https://test:pre@SYNTHMARK@example.invalid/doc")).toBe(
    "https://[redacted]@example.invalid/doc",
  );
  expect(cleanExcerpt("https://SYNTHMARK@example.invalid/doc")).toBe(
    "https://[redacted]@example.invalid/doc",
  );
  expect(cleanExcerpt("https://example.invalid:8443/path")).toBe(
    "https://example.invalid:8443/path",
  );
  expect(cleanExcerpt("https://example.invalid/path?email=a@b")).toBe(
    "https://example.invalid/path?email=a@b",
  );
});
