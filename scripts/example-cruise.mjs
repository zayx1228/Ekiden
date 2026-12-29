/** A real local Git checkout, CLI, supervisor and project checks. All four ACP roles are scripted. */
import assert from "node:assert/strict";
import { cruiseExample, goal, criteria } from "../tests/fixtures/cruise-example.mjs";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Store } from "../dist/store.js";
import { certified } from "../dist/cruise-receipt.js";
import { cruiseBrief, cruiseEvidence } from "../dist/desktop/cruise-report.js";

const home = mkdtempSync(join(realpathSync(tmpdir()), "ekiden-cruise-"));
const cli = resolve(import.meta.dirname, "../dist/cli.js");
try {
  const { options, git, start, cwd, directory } = cruiseExample(home);
  console.log("Temporary Git project · four simulated ACP agents · no provider accounts");
  const result = spawnSync(
    process.execPath,
    [
      cli,
      "--lang",
      "en",
      "--state-dir",
      directory,
      "autopilot",
      "--for",
      "2m",
      "--max-rounds",
      "2",
      "--worktree",
      "--mad-run",
      "--require-checks",
      "--task",
      goal,
      "--acceptance",
      criteria,
    ],
    options,
  );
  const details = [result.error, result.stdout, result.stderr].filter(Boolean).join("\n");
  assert.equal(result.status, 0, details);
  const store = new Store(directory, undefined, { readOnly: true });
  try {
    const [last, first, ...extra] = store.recent();
    assert(first && last && !extra.length, details);
    const receipt = certified(first);
    assert.equal(receipt?.checks, "passed", details);
    assert.equal(last.autopilot.noWork, true);
    assert.equal(last.autopilot.priorDelivery.commit, receipt.commit);
    assert.deepEqual(last.autopilot.priorDelivery.manualChecks, [2]);
    assert.match(first.autopilot.correction.feedback, /^BLOCK\nMissing coverage/);
    const report = cruiseBrief(store, first.autopilot.id, first.initial.worktree.project);
    assert.equal(report.relays, 1, details);
    const relay = report.results[0]?.relay;
    assert.deepEqual(
      relay?.stages.map(({ agent }) => agent),
      ["Pacer", "Builder", "Scout", "Relief", "Scout"],
    );
    assert.equal(relay.correction, "edit");
    assert.equal(relay.handoff?.from, "Builder");
    assert.equal(relay.handoff?.agent, "Relief");
    assert.deepEqual(report.results[0]?.reviewItems, { total: 2, observed: 1 });
    const checklist = cruiseEvidence(store, first).checklist;
    assert.deepEqual(
      checklist.map((item) => item.kind),
      ["observed", "manual"],
    );
    assert.match(checklist[0].note, /search.test.mjs/);
    assert.equal(report.commits, 1);
    assert.equal(report.rounds, 2);
    assert.equal(report.ending, "no-work");
    const turns = store.attempts(first.id);
    assert.equal(
      turns.filter((a) => ["test", "retest"].includes(a.phase) && a.state === "succeeded").length,
      2,
    );
    assert.equal(turns.filter((a) => a.phase === "review" && a.state === "succeeded").length, 2);
    assert.equal(git("rev-parse", receipt.commit + "^"), start);
    assert.equal(git("diff", "--name-only", start, receipt.commit), "search.mjs\nsearch.test.mjs");
    assert.equal(git("rev-parse", "HEAD"), start);
    assert.equal(git("status", "--porcelain"), "?? notes.md");
    assert.equal(
      readFileSync(join(cwd, "notes.md"), "utf8"),
      "This user draft must stay in the original folder.",
    );
    // Run the new test against the old implementation as an independent negative control.
    const before = join(home, "before");
    mkdirSync(before);
    writeFileSync(join(before, "search.mjs"), git("show", start + ":search.mjs"));
    writeFileSync(
      join(before, "search.test.mjs"),
      git("show", receipt.commit + ":search.test.mjs"),
    );
    const test = (cwd) =>
      spawnSync(process.execPath, ["--test", "search.test.mjs"], { ...options, cwd });
    const old = test(before);
    assert.equal(old.status, 1);
    assert.match(old.stdout, /ERR_ASSERTION/);
    assert.equal(test(first.cwd).status, 0);
    console.log("1  Pacer planned the fix. Builder edited search.mjs.");
    console.log("2  Project checks passed. Scout blocked delivery for missing coverage.");
    console.log(
      "3  Builder hit a simulated rate limit. Relief picked up the review and added a regression test.",
    );
    console.log(
      "4  Checks ran again. Scout passed the repair. Local commit " +
        receipt.commit.slice(0, 8) +
        ".",
    );
    console.log("5  Pacer received that commit and stopped. 2 rounds · 1 relay · 1 local commit.");
    console.log("Reviewer reported · " + checklist[0].note);
    console.log("Manual check · " + checklist[1].note);
    console.log(
      "Verified independently: the new test fails before the fix and passes after it. Original checkout untouched.",
    );
  } finally {
    store.close();
  }
} finally {
  rmSync(home, { recursive: true, force: true, maxRetries: 3 });
}
