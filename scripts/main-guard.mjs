import { runTask } from "./run-task.mjs";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const git = (...args) =>
  execFileSync("git", args, { encoding: "utf8", windowsHide: true, timeout: 30000 }).trimEnd();
const common = resolve(git("rev-parse", "--git-common-dir"));

function install() {
  const hooks = resolve(git("rev-parse", "--git-path", "hooks"));
  if (
    hooks !== join(common, "hooks") ||
    lstatSync(hooks, { throwIfNoEntry: false })?.isSymbolicLink()
  ) {
    throw new Error("Custom hooks directory detected. Integrate scripts/pre-push.sh manually.");
  }
  mkdirSync(hooks, { recursive: true });
  const hook = join(hooks, "pre-push");
  const body = readFileSync(new URL("./pre-push.sh", import.meta.url), "utf8");
  const existing = lstatSync(hook, { throwIfNoEntry: false });
  if (existing) {
    if (!existing.isFile() || readFileSync(hook, "utf8") !== body)
      throw new Error("An existing pre-push hook was left unchanged. Review scripts/pre-push.sh.");
  } else writeFileSync(hook, body, { flag: "wx", mode: 0o755 });
  chmodSync(hook, 0o755);
  console.log("Local main push check installed for this clone.");
}

function cleanHead() {
  if (git("status", "--porcelain", "--untracked-files=normal"))
    throw new Error("Commit or set aside changes before verifying main.");
  return git("rev-parse", "--verify", "HEAD");
}

function verify() {
  const head = cleanHead();
  // Starting another verification invalidates older receipts, even if this
  // process is killed or a concurrent verification finishes out of order.
  const dir = join(common, "ekiden");
  mkdirSync(dir, { recursive: true });
  const id = randomUUID();
  function replace(name, contents) {
    const pending = join(dir, "pending-" + id);
    writeFileSync(pending, contents + "\n", { flag: "wx" });
    renameSync(pending, join(dir, name));
  }
  const current = join(dir, "verification-id");
  replace("verification-id", id);
  const desktop = process.platform === "win32" || process.platform === "darwin";
  // The desktop check already builds the CLI. Exercise the same fresh output
  // in supervisor subprocesses instead of loading tsx on every worker restart.
  // A standalone pnpm test still starts from source, even with a stale dist/.
  const env = { ...process.env };
  env.NODE_COMPILE_CACHE ??= join(dir, "node-compile-cache");
  for (const task of ["env:check", desktop ? "test:desktop" : "build", "test:examples", "check"]) {
    if (task === "check") env.EKIDEN_TEST_BUILT_CLI = "1";
    runTask(task, env);
  }
  if (cleanHead() !== head) throw new Error("HEAD changed during verification.");
  if (readFileSync(current, "utf8").trim() !== id)
    throw new Error("Superseded by a newer verification.");
  replace("verified-main", head + " " + id);
  console.log("Verified main candidate", head);
}

switch (process.argv[2]) {
  case "install":
    install();
    break;
  case "verify":
    verify();
    break;
  default:
    throw new Error("Expected install or verify");
}
