// Always wait for the GUI executable, including in PowerShell. The extracted
// client then reads its own app.asar through Electron's filesystem layer.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join, dirname, resolve, relative } from "node:path";

const json = (file) => JSON.parse(readFileSync(file, "utf8"));
const expected = json("package.json");
const mac = process.platform === "darwin";
function resourcesFor(exe) {
  return mac ? resolve(dirname(exe), "../Resources") : join(dirname(exe), "resources");
}

function verifyClient(folder) {
  assert(folder, "Pass the extracted directory containing Ekiden.exe or Ekiden.app");
  const exe = resolve(folder, mac ? "Ekiden.app/Contents/MacOS/Ekiden" : "Ekiden.exe");
  const cli = join(resourcesFor(exe), "app.asar", "dist", "cli.js");
  const run = (...args) =>
    execFileSync(exe, args, {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      windowsHide: true,
      timeout: 45_000,
      encoding: "utf8",
    }).trim();
  const receipt = run(import.meta.filename);
  assert.match(receipt, /^Verified packaged build /m);
  assert.equal(run(cli, "--version"), expected.version);
  for (const file of ["ekiden", "autopilot"])
    run(cli, "doctor", "--config-only", "--config", resolve("examples", file + ".json"));
  console.log(receipt);
}

function inspectPackage() {
  const resources = resourcesFor(process.execPath);
  const archive = join(resources, "app.asar");
  // Exclusion-only platform file sets can accidentally include the checkout.
  // Check the archive root before invoking anything bundled in the client.
  assert.deepEqual(readdirSync(archive).sort(), [
    "LICENSE",
    "NOTICE",
    "PRIVACY.md",
    "SECURITY.md",
    "desktop",
    "dist",
    "node_modules",
    "package.json",
  ]);
  const meta = json(join(archive, "dist", "desktop", "build.json"));
  assert.equal("github:" + meta.repository, expected.repository);
  if (process.env.EKIDEN_BUILD_NUMBER && process.env.GITHUB_REPOSITORY)
    assert.equal(meta.repository.toLowerCase(), process.env.GITHUB_REPOSITORY.toLowerCase());
  const manifest = json(join(archive, "package.json"));
  assert.equal(manifest.repository, expected.repository);
  assert.equal(meta.version, expected.version);
  assert.equal(manifest.version, expected.version);
  if (process.env.GITHUB_SHA || process.env.GITHUB_RUN_NUMBER) {
    assert.equal(meta.revision, process.env.GITHUB_SHA);
    assert.equal(meta.number, Number(process.env.GITHUB_RUN_NUMBER));
  }
  for (const key of ["en", "zh-CN"]) assert(meta.notes[key].length > 0);
  for (const name of ["LICENSE", "NOTICE", "PRIVACY.md", "SECURITY.md"])
    assert(readFileSync(join(archive, name)).length > 0);
  const notices = readFileSync(join(resources, "THIRD-PARTY-NOTICES.txt"));
  assert(notices.equals(readFileSync("dist/THIRD-PARTY-NOTICES.txt")), "Unexpected notices");
  const renderer = join(archive, "dist", "desktop");
  const pdfData = readFileSync(join(renderer, "pdf-resources.js"), "utf8");
  // New fallback fonts require a review of their own redistribution terms.
  assert.deepEqual(
    Array.from(pdfData.matchAll(/"standardFontDataUrl\/([^"]+)":/g), (match) => match[1]).sort(),
    ["FoxitDingbats.pfb", "FoxitSymbol.pfb"],
    "Review the PDF font licenses",
  );
  for (const file of [
    "fonts/inter-LICENSE.txt",
    "fonts/jetbrains-mono-LICENSE.txt",
    "fonts/noto-sans-sc-LICENSE.txt",
    "pdf-licenses/LICENSE.txt",
    "pdf-licenses/cmaps-LICENSE.txt",
    "pdf-licenses/standard_fonts-LICENSE_FOXIT.txt",
  ]) {
    const text = readFileSync(join(renderer, file), "utf8").replaceAll("\r", "").trim();
    assert(text && notices.includes(text), "Missing notice for " + file);
  }
  const runtime = mac ? resources : dirname(process.execPath);
  for (const license of ["LICENSE.electron.txt", "LICENSES.chromium.html"]) {
    const upstream = license === "LICENSE.electron.txt" ? "LICENSE" : license;
    assert(
      readFileSync(join(runtime, license)).equals(
        readFileSync(join("node_modules/electron/dist", upstream)),
      ),
      "Missing or altered " + license,
    );
  }
  function inspectFiles(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      assert(
        !/^(?:\.env(?:\..*)?|credentials\.json|auth\.json|tests?|__tests__|__fixtures__|.*\.(?:pfx|p12|key|pem|map|sqlite|sqlite3|db)|.*\.test\.[^.]+)$/i.test(
          entry.name,
        ),
        "Unexpected release file " + path,
      );
      if (entry.isDirectory()) inspectFiles(path);
      else if (entry.name === "package.json" && dir !== archive) {
        const pkg = json(path);
        if (pkg.name && pkg.version)
          assert(
            notices.includes(pkg.name + "@" + pkg.version + " ("),
            "Missing package notice for " + pkg.name,
          );
      }
    }
  }
  inspectFiles(archive);
  const prebuilds = join(archive, "node_modules/node-pty/prebuilds");
  const platform = process.platform + "-" + process.arch;
  assert.deepEqual(readdirSync(prebuilds), [platform], "Unexpected native targets");
  for (const file of mac
    ? ["pty.node", "spawn-helper"]
    : ["conpty.node", "conpty/conpty.dll", "conpty/OpenConsole.exe"])
    assert(
      readFileSync(join(prebuilds, platform, file)).length > 0,
      "Missing terminal helper " + file,
    );
  const guide = join(resources, "guide");
  for (const name of [
    "index",
    "CHANGELOG",
    "PRIVACY",
    "SECURITY",
    "docs/COMPATIBILITY",
    "docs/DESKTOP",
    "examples/README",
  ]) {
    for (const lang of ["", ".zh-CN"])
      assert(readFileSync(join(guide, name + lang + ".html"), "utf8").includes("<h1"));
  }
  for (const file of readdirSync("build/site", { recursive: true, withFileTypes: true })) {
    if (!file.isFile()) continue;
    const source = join(file.parentPath, file.name);
    const destination = join(guide, relative("build/site", source));
    assert(
      readFileSync(source).equals(readFileSync(destination)),
      "Mismatched offline resource " + file.name,
    );
  }
  console.log(
    "Verified packaged build",
    meta.version,
    meta.number,
    meta.revision,
    process.platform,
    process.arch,
  );
}

if (process.versions.electron) inspectPackage();
else verifyClient(process.argv[2]);
