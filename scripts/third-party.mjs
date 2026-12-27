import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";

// The npm manifests cover the packages, but some files have their own terms.
export const pdfNotices = ["cmaps/LICENSE", "standard_fonts/LICENSE_FOXIT"];
// The font files and google/fonts ofl/notosanssc/OFL.txt credit Adobe.
// Fontsource's standalone license only lists Google.
export const notoCredit =
  "Copyright 2014-2021 Adobe (http://www.adobe.com/), with Reserved Font Name 'Source'";

const approved = new Set([
  "MIT",
  "ISC",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "Apache-2.0",
  "PSF-2.0",
  "OFL-1.1",
]);
const read = (file) => readFileSync(file, "utf8").replaceAll("\r", "").trim();
const manifest = (directory) => JSON.parse(read(join(directory, "package.json")));

// Walk installed production dependencies, including nested pnpm versions.
// A bundled library may be a devDependency, so also use esbuild's actual inputs.
export function thirdPartyNotices(root, bundles) {
  const packages = new Map();
  const visited = new Set();
  function include(directory) {
    const pkg = manifest(directory);
    const id = pkg.name + "@" + pkg.version;
    if (!approved.has(pkg.license))
      throw new Error("Review license for " + id + ": " + pkg.license);
    const files = readdirSync(directory)
      .filter((name) => /^(licen[sc]e|notice|copying)([._-].*)?$/i.test(name))
      .sort();
    if (!files.some((name) => /^(licen[sc]e|copying)/i.test(name)))
      throw new Error("Missing license for " + id);
    const notices = files.map((file) => read(join(directory, file)));
    if (notices.some((text) => !text)) throw new Error("Empty third-party license for " + id);
    // esbuild drops ordinary comments, including PDF.js's @licstart and
    // the separate Microsoft notice in xterm's distributed bundle.
    const headerFile = {
      "@xterm/xterm": "lib/xterm.mjs",
      "pdfjs-dist": "build/pdf.mjs",
    }[pkg.name];
    if (headerFile) {
      const header = read(join(directory, headerFile)).match(/^(?:\/\*[\s\S]*?\*\/\n)+/)?.[0];
      if (!header?.includes("Copyright")) throw new Error("Review header for " + id);
      notices.unshift(header.trim());
    }
    if (pkg.name === "@fontsource-variable/noto-sans-sc")
      notices[0] = notoCredit + "\n" + notices[0];
    packages.set(id, id + " (" + pkg.license + ")\n\n" + notices.join("\n\n"));
  }
  function production(dir) {
    if (visited.has(dir)) return;
    visited.add(dir);
    const require = createRequire(join(dir, "package.json"));
    for (const name of Object.keys(manifest(dir).dependencies ?? {})) {
      const found = require.resolve
        .paths(name)
        ?.map((base) => join(base, name))
        .find((p) => existsSync(join(p, "package.json")));
      if (!found) throw new Error("Missing production package " + name);
      const directory = realpathSync(found);
      if (visited.has(directory)) continue;
      include(directory);
      production(directory);
    }
  }
  production(root);
  const inputs = new Set();
  for (const bundle of bundles) {
    for (const file of Object.keys(bundle.metafile.inputs)) {
      const match = /^((?:.*\/)?node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(
        file.replaceAll("\\", "/"),
      );
      if (match) inputs.add(resolve(root, match[1]));
    }
  }
  for (const directory of inputs) include(directory);
  const upstream = [
    "LICENSE-AGENT-MARKS.txt",
    "LICENSE-OPENCODE.txt",
    "LICENSE-CONPTY.txt",
    "LICENSE-INSTALLER.txt",
  ].map((file) => read(join(root, "desktop", file)));
  const pdf = resolve(root, "node_modules/pdfjs-dist");
  for (const name of pdfNotices)
    upstream.push("pdfjs-dist/" + name + "\n\n" + read(join(pdf, name)));
  upstream.push("winpty\n\n" + read(join(root, "node_modules/node-pty/deps/winpty/LICENSE")));
  return (
    [
      "Ekiden · Third-party software notices",
      "Electron and Chromium notices are distributed alongside the runtime.",
      ...[...packages.keys()].sort().map((id) => packages.get(id)),
      ...upstream,
    ].join("\n\n----------------------------------------\n\n") + "\n"
  );
}
