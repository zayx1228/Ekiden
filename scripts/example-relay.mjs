/** Exercise the built CLI and the exact prompt received by a second local ACP process.
 * No vendor account, checkout, or user history is needed. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { Store } from "../dist/store.js";

const base = resolve(tmpdir());
const prefix = "ekiden-relay-";
const home = mkdtempSync(join(base, prefix));
const cwd = join(home, "Sample project");
const state = join(home, "library");
const cli = resolve(import.meta.dirname, "../dist/cli.js");
const fixture = resolve(import.meta.dirname, "../tests/fixtures/cruise-acp.mjs");
const command = [process.execPath, fixture, "echo"];
const options = {
  cwd,
  windowsHide: true,
  encoding: "utf8",
  timeout: 45_000,
  stdio: "pipe",
  env: {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: home,
    EKIDEN_STATE_DIR: state,
    GIT_CONFIG_GLOBAL: join(home, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
  },
};

function send(agent, request, links, expected, excluded = []) {
  const output = execFileSync(
    process.execPath,
    [
      cli,
      "--lang",
      "en",
      "--state-dir",
      state,
      "run",
      "--cwd",
      cwd,
      "--solo",
      "--agent",
      agent,
      ...links,
      request,
    ],
    options,
  );
  const id = /^Run ([a-f0-9-]{36})/m.exec(output)?.[1];
  assert(id, "Missing run ID");
  const store = new Store(state, undefined, { readOnly: true });
  try {
    const turn = store.get(id);
    assert.equal(turn.status, "succeeded");
    assert.equal(turn.activeAgent, agent);
    for (const tag of expected) assert(turn.answer.includes(tag), "Missing shared context: " + tag);
    for (const tag of excluded)
      assert(!turn.answer.includes(tag), "Crossed a branch boundary: " + tag);
    return id;
  } finally {
    store.close();
  }
}

try {
  mkdirSync(cwd);
  execFileSync("git", ["init", "-q", "-b", "main"], options);
  writeFileSync(
    join(cwd, "ekiden.json"),
    JSON.stringify({
      agents: { author: { command }, reader: { command } },
      coordinator: "author",
      delegates: [],
      fallback: [],
      allowUnknownQuota: true,
    }),
  );
  const one = send("author", "Project Atlas. Keep the source file.", [], ["Atlas"]);
  const two = send(
    "reader",
    "Compare two ways to index it.",
    ["--continue", one],
    ["Atlas", "index"],
  );
  console.log("1. The reader received the author's constraint.");
  const three = send("author", "Use the Copper route.", ["--continue", two], ["Atlas", "Copper"]);
  const branch = send(
    "author",
    "Explore the Indigo route.",
    ["--fork", two],
    ["Atlas", "index", "Indigo"],
    ["Copper"],
  );
  console.log("2. The branch includes the chosen reply and leaves out the later Copper turn.");
  send("reader", "Review this proposal.", ["--continue", branch], ["Atlas", "Indigo"], ["Copper"]);
  send(
    "reader",
    "Review the original proposal.",
    ["--continue", three],
    ["Atlas", "Copper"],
    ["Indigo"],
  );
  console.log("3. Returning to the reader kept both histories separate. No provider contacted.");
} finally {
  if (dirname(home) === base && basename(home).startsWith(prefix))
    rmSync(home, { recursive: true, force: true, maxRetries: 4 });
}
