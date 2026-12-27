import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterAll, onTestFinished } from "vitest";

function cleanup(root: string) {
  // Windows can briefly retain handles after a subprocess exits.
  rmSync(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
}

export function cruiseDirectory() {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "ekiden-cruise-"));
  onTestFinished(() => cleanup(root));
  return root;
}

// Never inherit an index, worktree or object database from a parent hook.
const gitEnv = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !/^git_/i.test(name)),
);

function gitAt(cwd: string, ...args: string[]) {
  return execFileSync("git", args, {
    cwd,
    env: gitEnv,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    timeout: 15_000,
  }).trim();
}

// macOS runners intermittently lost .git/objects during recursive cpSync.
// Capture the tiny committed tree once. No shared Git directory or links
// survive setup, and parents are always created before their contents.
function readSeed(root: string) {
  const directories: string[] = [];
  const files: { path: string; bytes: Buffer; mode: number }[] = [];
  function visit(directory: string) {
    directories.push(directory);
    for (const entry of readdirSync(join(root, directory), { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile()) {
        const file = join(root, path);
        files.push({ path, bytes: readFileSync(file), mode: statSync(file).mode & 0o777 });
      } else throw new Error("Unexpected non-file in Git fixture: " + path);
    }
  }
  visit("");
  return { directories, files };
}

const seeds = new Map<string, ReturnType<typeof readSeed>>();
afterAll(() => seeds.clear());

function repositorySeed(files: Record<string, string>) {
  const key = JSON.stringify(files);
  const existing = seeds.get(key);
  if (existing) return existing;
  const seed = mkdtempSync(join(realpathSync.native(tmpdir()), "ekiden-seed-"));
  try {
    gitAt(seed, "init", "--quiet", "--template=");
    appendFileSync(
      join(seed, ".git/config"),
      "\n[user]\nname = Fixture\nemail = fixture@example.invalid\n[commit]\ngpgSign = false\n",
    );
    for (const [name, contents] of Object.entries(files)) {
      mkdirSync(dirname(join(seed, name)), { recursive: true });
      writeFileSync(join(seed, name), contents);
    }
    // Ignore global hooks while constructing the seed. Do not copy an
    // absolute hooks path into the individual repositories.
    const hooks = "core.hooksPath=" + join(seed, ".git/hooks");
    gitAt(seed, "-c", hooks, "add", "-A");
    // No background maintenance may change objects while capturing the tree.
    gitAt(
      seed,
      "-c",
      hooks,
      "-c",
      "maintenance.auto=false",
      "-c",
      "gc.auto=0",
      "commit",
      "--quiet",
      "-m",
      "Fixture",
    );
    const snapshot = readSeed(seed);
    seeds.set(key, snapshot);
    return snapshot;
  } finally {
    cleanup(seed);
  }
}

export function cruiseRepository(
  notes: string,
  name = "fixture",
  source: "docs/HANDOFF.md" | "README.md" = "docs/HANDOFF.md",
) {
  return testRepository({ [source]: notes + "\n" }, name);
}

export function testRepository(files: Record<string, string>, name = "fixture") {
  const root = cruiseDirectory();
  const cwd = join(root, name);
  const path = (file: string) => join(cwd, file);
  const write = (file: string, content: string) => writeFileSync(path(file), content);
  const git = (...args: string[]) => gitAt(cwd, ...args);
  const hooks = join(root, "hooks");
  mkdirSync(hooks);
  const seed = repositorySeed(files);
  for (const directory of seed.directories) mkdirSync(path(directory));
  for (const file of seed.files) {
    writeFileSync(path(file.path), file.bytes, { flag: "wx", mode: file.mode });
  }
  appendFileSync(path(".git/config"), "[core]\nhooksPath = " + JSON.stringify(hooks) + "\n");
  return { root, cwd, path, write, git };
}
