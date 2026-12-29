/** Build a relocatable, offline product site. The desktop and standalone
 * archive use the same directory, including the exact guides checked by CI. */
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { releaseData } from "./publish-desktop.ts";
import { generateManual, resources } from "../site/manual.mjs";
import { home, homeMedia } from "../site/home.mjs";
import { screenshots } from "../site/screenshots.mjs";
import { verifySite } from "./verify-site.mjs";

const root = dirname(import.meta.dirname);
process.chdir(root);
const build = join(root, "build");
const site = join(build, "site");
const owner = "Ekiden offline guide v1";
const marker = "ekiden-guide.txt";
mkdirSync(build, { recursive: true });
if (
  lstatSync(build).isSymbolicLink() ||
  realpathSync(dirname(build)) !== realpathSync(dirname(realpathSync(build)))
)
  throw Error("Unexpected build directory");
if (
  existsSync(site) &&
  (lstatSync(site).isSymbolicLink() || readFileSync(join(site, marker), "utf8") !== owner)
)
  throw Error("Move the unrecognized build/site directory out of the way before building");
const stage = mkdtempSync(join(build, "guide-build-"));
function target(name) {
  const file = resolve(stage, name);
  if (relative(stage, file).startsWith("..") || !file.startsWith(stage + sep))
    throw Error("Invalid output path");
  mkdirSync(dirname(file), { recursive: true });
  return file;
}
const write = (name, body) => writeFileSync(target(name), body);
const copy = (source, name = source) => copyFileSync(source, target(name));

try {
  write(marker, owner);
  const info = releaseData(root);
  for (const zh of [false, true]) {
    generateManual(zh, write);
    write(zh ? "index.zh-CN.html" : "index.html", home(zh, info));
  }
  for (const file of resources) copy(file);
  for (const name of homeMedia) copy("site/media/" + name, "media/" + name);
  for (const { previews } of screenshots.values()) {
    for (const { path } of previews) {
      if (!existsSync("site/" + path))
        throw Error(
          "Stale screenshot preview. Run pnpm exec electron scripts/refresh-site-previews.mjs",
        );
      copy("site/" + path, path);
    }
  }
  copy("LICENSE", "LICENSE.txt");
  copy("NOTICE", "NOTICE.txt");
  copy("desktop/mark.svg", "assets/mark.svg");
  copy("site/client.js", "assets/client.js");
  copy("site/site.css", "assets/site.css");
  for (const font of ["inter", "jetbrains-mono"]) {
    const source = dirname(
      fileURLToPath(import.meta.resolve("@fontsource-variable/" + font + "/package.json")),
    );
    copy(join(source, "files", font + "-latin-wght-normal.woff2"), "assets/" + font + ".woff2");
    copy(join(source, "LICENSE"), "assets/LICENSE-" + font + ".txt");
  }
  const count = verifySite(stage);
  // Replace only this project's validated build output. Never clean a user folder.
  if (existsSync(site)) rmSync(site, { recursive: true, maxRetries: 3 });
  renameSync(stage, site);
  console.log("Offline guide v" + info.version + " · " + count + " verified pages in build/site");
} finally {
  if (existsSync(stage)) rmSync(stage, { recursive: true, maxRetries: 3 });
}
