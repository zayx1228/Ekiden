/** Seed the CLI demo and desktop test with identical roles, inputs and dirty files.
 * The caller supplies a new, disposable home and owns cleanup. */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

export const goal = "Fix stale search results. Keep keyboard navigation.";
export const criteria = "Test a late response after clearing the input.\nKeep keyboard navigation.";

export function cruiseExample(home, scenario = false) {
  const mode = scenario === true ? "ask" : scenario;
  const cwd = join(home, "Local search");
  const directory = join(home, "state");

  const agent = resolve(import.meta.dirname, "relay-race.mjs");
  const options = {
    cwd,
    encoding: "utf8",
    timeout: 60_000,
    windowsHide: true,
    stdio: "pipe",
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      ComSpec: process.env.ComSpec,
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: home,
      TMPDIR: home,
      TMP: home,
      TEMP: home,
      GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
      EKIDEN_STATE_DIR: directory,
    },
  };
  const git = (...args) => execFileSync("git", args, options).trim();
  const write = (name, source) => writeFileSync(join(cwd, name), source);
  mkdirSync(cwd);
  git("init", "--quiet", "--template=", "-b", "main");
  git("config", "user.name", "Local example");
  git("config", "user.email", "example@example.invalid");
  git("config", "core.hooksPath", join(home, "no-hooks"));
  git("config", "commit.gpgsign", "false");
  write(
    "ekiden.json",
    JSON.stringify({
      agents: Object.fromEntries(
        ["pacer", "builder", "scout", "relief"].map((id) => [
          id,
          {
            label: id[0].toUpperCase() + id.slice(1),
            command: [process.execPath, agent, id, home, ...(mode ? [mode] : [])],
          },
        ]),
      ),
      coordinator: "pacer",
      delegates: [],
      fallback: [],
      roles: { plan: "pacer", implement: "builder", review: "scout" },
      autopilotFallbacks: { implement: ["relief"] },
      testCommands: [[process.execPath, "--test", "search.test.mjs"]],
    }),
  );
  write("keys.mjs", "export const keys = ['ArrowDown','ArrowUp','Escape'];\n");
  write(
    "search.mjs",
    "export async function search(query, fetch, show) {\n  if (!query) return show([]);\n  show(await fetch(query));\n}\n",
  );
  write(
    "search.test.mjs",
    [
      "import { test } from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { search } from './search.mjs';",
      "test('normal search', async () => {",
      "  let shown;",
      "  await search('new', async query => [query], x => { shown = x; });",
      "  assert.deepEqual(shown, ['new']);",
      "});",
      "",
    ].join("\n"),
  );
  git("add", ".");
  git("commit", "--quiet", "-m", "Search with an untested race condition");
  const start = git("rev-parse", "HEAD");
  write("notes.md", "This user draft must stay in the original folder.");

  return { options, git, start, cwd, directory };
}
