import { chmodSync, copyFileSync, renameSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// node-pty 1.1.0 ships the macOS helper without its executable bit. Fix the
// local copy before ASAR packaging and signing, never inside a signed app.
if (process.platform === "darwin") {
  const root = dirname(fileURLToPath(import.meta.resolve("node-pty/package.json")));
  const helper = join(root, "prebuilds", "darwin-" + process.arch, "spawn-helper");
  if (!(statSync(helper).mode & 0o100)) {
    // Do not chmod a hard link to the shared package store.
    const copy = helper + "." + process.pid;
    copyFileSync(helper, copy);
    chmodSync(copy, 0o755);
    renameSync(copy, helper);
  }
}
