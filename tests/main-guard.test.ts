import { execFileSync, spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { expect, it, onTestFinished } from "vitest";

function repository() {
  const cwd = mkdtempSync(join(tmpdir(), "ekiden-guard-"));
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true, maxRetries: 3 }));
  const hooks = join(cwd, ".git", "hooks");
  // A nested pnpm invocation on Windows may supply NPM_EXECPATH. Node
  // passes only the first case-insensitive match to child processes.
  // The fixture must use only its own repository and test runner.
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^(?:git|npm|pnpm)_/i.test(key)),
  );
  const env = {
    ...inherited,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(cwd, "empty.gitconfig"),
  };
  const opts = { cwd, env, windowsHide: true, timeout: 10000, encoding: "utf8" as const };
  const git = (...args: string[]) => execFileSync("git", args, opts).trim();
  git("init", "--quiet", "--template=", "-b", "main");
  const install = () =>
    spawnSync(process.execPath, [resolve("scripts/main-guard.mjs"), "install"], opts);
  const commit = () => {
    git(
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--allow-empty",
      "-qm",
      "Fixture",
    );
    return git("rev-parse", "HEAD");
  };
  const remote = join(cwd, ".git", "remote.git");
  const withRemote = (initial?: string) => {
    git("init", "--quiet", "--bare", "--template=", "-b", "trunk", remote);
    if (initial) git("push", "-q", remote, initial + ":refs/heads/main");
    const r = install();
    expect(r.status, r.stderr).toBe(0);
  };
  const push = (sha: string, branch = "main") =>
    spawnSync("git", ["push", "--force", "-q", remote, sha + ":refs/heads/" + branch], opts);
  const runner = join(cwd, ".git", "pnpm.mjs");
  const verify = (code: string) => {
    writeFileSync(runner, code);
    return spawnSync(process.execPath, [resolve("scripts/main-guard.mjs"), "verify"], {
      ...opts,
      env: { ...env, npm_execpath: runner },
    });
  };
  return { cwd, hooks, git, install, commit, remote, withRemote, push, verify };
}

const pass = `
if(process.argv[2]!=="run")process.exit(2);
if(process.argv[3]==="check" && process.env.EKIDEN_TEST_BUILT_CLI!=="1") process.exit(3);
console.log("verified-task-"+process.argv[3])
`;

it("preserves existing hooks and installs the main guard idempotently", () => {
  const { hooks, install } = repository();
  const hook = join(hooks, "pre-push");
  mkdirSync(hooks, { recursive: true });
  writeFileSync(hook, "# other tool");
  expect(install().status).not.toBe(0);
  expect(readFileSync(hook, "utf8")).toBe("# other tool");
  rmSync(hook);
  for (let i = 0; i < 2; i++) {
    const r = install();
    expect(r.status, r.stderr).toBe(0);
  }
}, 30000);

it.each([
  ["a failed check", 'if(process.argv[3]==="check")process.exit(1)'],
  ["a working tree change", 'import {writeFileSync} from "node:fs"; writeFileSync("changed","x")'],
] as const)(
  "invalidates a successful receipt after %s",
  (reason, code) => {
    const { cwd, withRemote, commit, verify, push } = repository();
    withRemote();
    const candidate = commit();
    const initial = verify(pass);
    expect(initial.status, initial.stderr).toBe(0);
    const retry = verify(code);
    expect(retry.status).toBe(1);
    if (reason === "a working tree change") {
      expect(retry.stderr).toContain("Commit or set aside changes");
      rmSync(join(cwd, "changed"));
    }
    expect(push(candidate).stderr).toContain("pnpm verify:main");
  },
  30000,
);

it("guards verified fast-forwards, deletions and rewinds without affecting topics", () => {
  const { withRemote, git, remote, commit, verify, push } = repository();
  const first = commit(),
    second = commit();
  withRemote(first);
  expect(push(second, "topic").status).toBe(0);
  expect(push(second).stderr).toContain("pnpm verify:main");
  const checked = verify(pass);
  expect(checked.status, checked.stderr).toBe(0);
  expect(checked.stdout.match(/verified-task-\S+/g)).toEqual([
    "verified-task-env:check",
    process.platform === "win32" || process.platform === "darwin"
      ? "verified-task-test:desktop"
      : "verified-task-build",
    "verified-task-test:examples",
    "verified-task-check",
  ]);
  const ok = push(second);
  expect(ok.status, ok.stderr).toBe(0);
  expect(push("").stderr).toContain("delete main");
  git("checkout", "-q", "--detach", first);
  expect(verify(pass).status).toBe(0);
  expect(push(first).stderr).toContain("non-fast-forward");
  expect(git("--git-dir=" + remote, "rev-parse", "main")).toBe(second);
}, 30000);
