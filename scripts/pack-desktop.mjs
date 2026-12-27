import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname } from "node:path";

import { packDesktop } from "./desktop-releases.ts";

const builder = createRequire(import.meta.url).resolve("electron-builder/cli.js");
const platform = process.argv[2];
if (platform !== "--win" && platform !== "--mac") throw new Error("Expected --win or --mac");

const project = dirname(import.meta.dirname);
const current = packDesktop(project, (output) => {
  execFileSync(
    process.execPath,
    [builder, platform, "--dir", "--publish", "never", "--config.directories.output=" + output],
    { cwd: project, stdio: "inherit", windowsHide: true, timeout: 20 * 60_000 },
  );
});
console.log("Desktop build:", current);
