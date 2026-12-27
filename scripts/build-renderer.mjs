import { copyFile, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { build } from "esbuild";
import { notoCredit, pdfNotices, thirdPartyNotices } from "./third-party.mjs";
import { releaseData } from "./publish-desktop.ts";
import { repository } from "./repository.mjs";

const root = dirname(import.meta.dirname);
const outdir = join(root, "dist", "desktop");
const pdf = dirname(fileURLToPath(import.meta.resolve("pdfjs-dist/package.json")));

// A UI recording is evidence for a particular commit only if the inputs to
// that build came from a clean checkout. Source archives need no Git metadata.
function sourceRevision() {
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      stdio: "pipe",
      windowsHide: true,
    }).trim();
  try {
    const head = git("rev-parse", "--verify", "HEAD");
    if (
      /^(?:[a-f\d]{40}|[a-f\d]{64})$/.test(head) &&
      !git(
        "status",
        "--porcelain",
        "--",
        "src",
        "desktop",
        "scripts",
        "site",
        "docs",
        "examples",
        "*.md",
        "LICENSE",
        "NOTICE",
        "pnpm-workspace.yaml",
        "package.json",
        "pnpm-lock.yaml",
      )
    )
      return head;
  } catch {
    /* Git metadata is optional. */
  }
}
const revision = sourceRevision();

// Sandboxed preloads can only require Electron and a few built-ins. Bundle
// the same DOM controls as the renderer without exposing privileged replies.
const preload = await build({
  metafile: true,
  absWorkingDir: root,
  entryPoints: ["desktop/preload.cjs"],
  outfile: join(outdir, "preload.cjs"),
  bundle: true,
  external: ["electron"],
  platform: "browser",
  format: "cjs",
  legalComments: "eof",
});

const renderer = await build({
  metafile: true,
  absWorkingDir: root,
  entryPoints: [
    "src/desktop/renderer.ts",
    "src/desktop/fonts.css",
    "src/desktop/pdf-render.ts",
    join(pdf, "build", "pdf.worker.mjs"),
  ],
  bundle: true,
  platform: "browser",
  format: "esm",
  legalComments: "eof",
  logLevel: "info",
  entryNames: "[name]",
  assetNames: "fonts/[name]",
  loader: { ".woff2": "file" },
  outdir,
});

await writeFile(
  join(outdir, "..", "THIRD-PARTY-NOTICES.txt"),
  thirdPartyNotices(root, [preload, renderer]),
);

for (const name of ["inter", "noto-sans-sc", "jetbrains-mono"]) {
  const directory = dirname(
    fileURLToPath(import.meta.resolve("@fontsource-variable/" + name + "/index.css")),
  );
  const license = await readFile(join(directory, "LICENSE"), "utf8");
  const credit = name === "noto-sans-sc" ? notoCredit + "\n" : "";
  await writeFile(join(outdir, "fonts", name + "-LICENSE.txt"), credit + license);
}

const commit = revision && revision === sourceRevision() ? revision : undefined;
const buildNumber = process.env.EKIDEN_BUILD_NUMBER;
if (
  buildNumber !== undefined &&
  (!/^[1-9]\d{0,9}$/.test(buildNumber) || !commit || commit !== process.env.GITHUB_SHA)
) {
  throw new Error("A numbered desktop build needs its exact clean workflow revision.");
}
await writeFile(
  join(outdir, "build.json"),
  JSON.stringify({
    ...releaseData(root),
    repository,
    revision: commit,
    number: buildNumber ? Number(buildNumber) : undefined,
  }),
);

// With useSystemFonts enabled and XFA disabled in pdf-render.ts, PDF.js
// requests only these two fallback fonts. Do not redistribute unused fonts
// (notably Liberation Sans 1.x) under the package's umbrella license.
const resources = Object.create(null);
const cmaps = (await readdir(join(pdf, "cmaps"))).filter((name) => name.endsWith(".bcmap")).sort();
if (!cmaps.length) throw new Error("Missing PDF.js character maps");
for (const name of cmaps)
  resources["cMapUrl/" + name] = await readFile(join(pdf, "cmaps", name), "base64");
for (const name of ["FoxitSymbol.pfb", "FoxitDingbats.pfb"])
  resources["standardFontDataUrl/" + name] = await readFile(
    join(pdf, "standard_fonts", name),
    "base64",
  );
await writeFile(
  join(outdir, "pdf-resources.js"),
  "export default " + JSON.stringify(resources) + "\n",
);
const licenses = join(outdir, "pdf-licenses");
await mkdir(licenses, { recursive: true });
// An incremental build may still contain the previous font license.
await rm(join(licenses, "standard_fonts-LICENSE_LIBERATION.txt"), { force: true });
for (const name of ["LICENSE", ...pdfNotices]) {
  await copyFile(join(pdf, name), join(licenses, name.replace("/", "-") + ".txt"));
}
