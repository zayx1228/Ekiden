/** Run a two-feature cruise offline, including a real supervisor restart and a relay. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { featureProgress } from "../dist/cruise-feature-map.js";
import { certified } from "../dist/cruise-receipt.js";
import { Store } from "../dist/store.js";
import { cruiseExample, goal, criteria } from "../tests/fixtures/cruise-example.mjs";

const home = mkdtempSync(join(realpathSync(tmpdir()), "ekiden-teamwork-"));
try {
  const { options, git, start, cwd, directory } = cruiseExample(home, "teamwork");
  const cli = (...args) => {
    const file = resolve(import.meta.dirname, "../dist/cli.js");
    const result = spawnSync(
      process.execPath,
      [file, "--lang", "en", "--state-dir", directory, ...args],
      options,
    );
    assert.equal(
      result.status,
      0,
      [result.error, result.stdout, result.stderr].filter(Boolean).join("\n"),
    );
    return result.stdout;
  };
  const history = () => {
    const store = new Store(directory, undefined, { readOnly: true });
    try {
      return store.recent().map((run) => ({ run, attempts: store.attempts(run.id) }));
    } finally {
      store.close();
    }
  };

  console.log("Offline teamwork · four scripted ACP agents · real Git, SQLite and Node tests");
  const output = cli(
    "autopilot",
    "--for",
    "2m",
    "--max-rounds",
    "5",
    "--worktree",
    "--mad-run",
    "--unattended",
    "--task",
    "Clear the search on Escape. " + goal,
    "--acceptance",
    criteria,
  );
  const rows = history();
  assert.equal(rows.length, 2, output);
  const [{ run: last, attempts }, { run: first }] = rows;
  const [base, tip] = [first, last].map((run) => {
    const receipt = certified(run);
    assert.equal(receipt?.checks, "passed", output);
    return receipt.commit;
  });
  assert.equal(git("rev-parse", base + "^"), start);
  assert.equal(git("rev-parse", tip + "^"), base);
  assert.equal(first.autopilot.featureId, "escape");
  assert.equal(featureProgress(first).nextId, "race");
  const progress = featureProgress(last);
  assert.equal(progress.complete, true);
  assert.deepEqual(
    progress.items.map((item) => [item.id, item.dependencies, item.commit]),
    [
      ["race", ["escape"], tip],
      ["escape", [], base],
    ],
  );
  console.log("1  Pacer planned two features. The race fix depends on Escape handling.");
  console.log(
    "2  Escape clears the query. Both arrows keep it. 1/2 verified · " + base.slice(0, 8),
  );

  assert(output.includes("Resuming round 2 · run " + last.id), output);
  assert.deepEqual(
    attempts.map(({ phase, agent, state, failureKind }) =>
      [phase, agent, failureKind ?? state].filter(Boolean).join(" "),
    ),
    [
      "plan pacer succeeded",
      "implement builder succeeded",
      "test succeeded",
      "review scout transport",
      "review scout succeeded",
      "repair builder rate_limit",
      "repair relief succeeded",
      "retest succeeded",
      "review scout succeeded",
      "commit succeeded",
    ],
  );
  assert.match(last.autopilot.correction.feedback, /^BLOCK\nMissing coverage/);
  assert.match(last.review, /^\[I1\] escape /m);
  console.log("3  Scout disconnected. The supervisor resumed only the interrupted review.");
  console.log("4  BLOCK · checks passed but the late response had no regression test.");
  console.log("5  Builder hit a rate limit. Relief took over and added the test.");
  console.log("6  Retest passed. Scout verified both features together · " + tip.slice(0, 8));

  // Apply the same final suite to both commits. Only the race fix should turn it green.
  const check = join(home, "independent");
  mkdirSync(check);
  writeFileSync(join(check, "search.test.mjs"), git("show", tip + ":search.test.mjs"));
  const test = (commit) => {
    for (const file of ["keys.mjs", "search.mjs"])
      writeFileSync(join(check, file), git("show", commit + ":" + file));
    return spawnSync(process.execPath, ["--test", "--test-reporter=tap", "search.test.mjs"], {
      ...options,
      cwd: check,
    });
  };
  const old = test(base);
  assert.equal(old.status, 1);
  assert.match(old.stdout, /^not ok \d+ - clearing search invalidates pending requests/m);
  assert.match(old.stdout, /ERR_ASSERTION/);
  const fixed = test(tip);
  assert.equal(fixed.status, 0, fixed.stdout + fixed.stderr);
  console.log(
    "7  Independent replay · the regression test failed before the fix and passed after.",
  );

  cli("resume", last.id);
  const dispatches = (data) => data.map(({ run, attempts }) => [run.id, attempts.map((a) => a.id)]);
  assert.deepEqual(dispatches(history()), dispatches(rows));
  assert.equal(git("-C", last.cwd, "rev-parse", "HEAD"), tip);
  assert.equal(git("-C", last.cwd, "status", "--porcelain"), "");
  assert.equal(git("rev-parse", "HEAD"), start);
  assert.equal(git("status", "--porcelain"), "?? notes.md");
  assert.equal(
    readFileSync(join(cwd, "notes.md"), "utf8"),
    "This user draft must stay in the original folder.",
  );
  console.log(
    "2/2 verified · 2 rounds · resume dispatched no more work · original checkout untouched.",
  );
} finally {
  rmSync(home, { recursive: true, force: true, maxRetries: 3 });
}
