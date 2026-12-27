import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

const keep = 3;
const unpacked = /^(?:win(?:-(?:ia32|arm64))?-unpacked|mac(?:-(?:arm64|universal|x64))?)$/;
const sidecars = new Set([
  ".DS_Store",
  ".icon-ico",
  "builder-debug.yml",
  "builder-effective-config.yaml",
]);

function directory(path: string) {
  return (
    lstatSync(path, { throwIfNoEntry: false })?.isDirectory() && realpathSync.native(path) === path
  );
}

function file(path: string) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  return info?.isFile() && info.size && realpathSync.native(path) === path ? info : undefined;
}

// An old build may have its own output folder, including electron-builder metadata.
// Only recognize complete client bundles. Never prune a container shared with other files.
function inspect(path: string) {
  if (!directory(path)) return;
  let bundle = path;
  if (!unpacked.test(basename(path))) {
    const children = readdirSync(path).filter((name) => !sidecars.has(name));
    const [name] = children;
    if (children.length !== 1 || !name || !unpacked.test(name)) return;
    bundle = join(path, name);
    if (!directory(bundle)) return;
  }
  const mac = basename(bundle).startsWith("mac");
  const contents = mac ? join(bundle, "Ekiden.app", "Contents") : bundle;
  const exe = mac ? join(contents, "MacOS", "Ekiden") : join(contents, "Ekiden.exe");
  if (!file(exe)) return;
  const asar = file(join(contents, mac ? "Resources" : "resources", "app.asar"));
  if (asar) return { path, bundle, time: asar.mtimeMs };
}

function removeOutput(root: string, path: string) {
  if (dirname(path) !== root || !directory(root) || !directory(path))
    throw new Error("Unsafe release path: " + path);
  rmSync(path, { recursive: true, maxRetries: 3 });
}

/** Build privately, keep the documented launch path, and only rotate on success. */
export function packDesktop(project: string, build: (stage: string) => void) {
  const root = join(realpathSync.native(project), "release");
  mkdirSync(root, { recursive: true });
  if (!directory(root)) throw new Error("Expected a local release directory");
  const stage = mkdtempSync(join(root, ".pack-"));
  try {
    build(stage);
    const next = inspect(stage);
    if (!next) throw new Error("Missing or incomplete desktop build");
    const name = basename(next.bundle);
    const current = join(root, name);
    let archive: string | undefined;
    if (lstatSync(current, { throwIfNoEntry: false })) {
      const old = inspect(current);
      if (!old) throw new Error("Unrecognized desktop build: " + current);
      const stamp = new Date(old.time).toISOString().replace(/[:.]/g, "-");
      archive = mkdtempSync(join(root, "ekiden-" + stamp + "-"));
      try {
        renameSync(current, join(archive, name));
      } catch (error) {
        rmdirSync(archive);
        throw error;
      }
    }
    try {
      renameSync(next.bundle, current);
    } catch (error) {
      if (archive) {
        renameSync(join(archive, name), current);
        rmdirSync(archive);
      }
      throw error;
    }

    const older = readdirSync(root)
      .filter((entry) => entry !== name && !entry.startsWith("."))
      .flatMap((entry) => inspect(join(root, entry)) ?? [])
      .sort((a, b) => b.time - a.time);
    for (const old of older.slice(keep - 1)) removeOutput(root, old.path);
    return current;
  } finally {
    removeOutput(root, stage);
  }
}
