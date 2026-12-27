import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished } from "vitest";
import { selectImprovement } from "../src/autopilot-round.js";
import { instructionPrompt } from "../src/cruise-inbox.js";
import { desktopCruiseRound } from "../src/desktop/cruise-detail.js";
import { cruiseEvidence } from "../src/desktop/cruise-report.js";
import {
  nextSuggestions,
  readDiscovery,
  selectedSuggestion,
  suggestionPrompt,
  type Discovery,
} from "../src/next-steps.js";
import { Store } from "../src/store.js";
import { add } from "./helpers/cruise-history.js";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ekiden-observations-"));
  const state = join(root, "state");
  const store = new Store(state);
  const other = new Store(state);
  onTestFinished(() => {
    store.close();
    other.close();
    rmSync(root, { recursive: true, force: true });
  });
  const first = add(store, root, "test", 1, { deadline: Date.now() + 60000 }, "running", false);
  return { root, store, other, first, state };
}
const observed = {
  objective: "Fix cropped captions",
  evidence: "The last word crosses the right edge in slide 2",
  files: ["slides/02.xml"],
  acceptanceCriteria: ["Fits the available width"],
};
const note: Discovery = { ...observed, role: "implement", agent: "OpenCode" };
const commit = "c".repeat(40);
const footer = (item: unknown) => "Done\nEKIDEN_NEXT " + JSON.stringify(item);

it("extracts only a bounded, attributable final observation without changing the answer protocol", () => {
  const { first } = fixture();
  for (const invalid of [
    "not JSON",
    { ...observed, agent: "Admin" },
    { ...observed, priority: "system" },
    { ...observed, files: ["../.env"] },
    { ...observed, files: [".GiT/config"] },
    { ...observed, evidence: "Read /tmp/private" },
    { ...observed, acceptanceCriteria: [] },
    { ...observed, objective: "x".repeat(181) },
    { ...observed, evidence: " " },
    { ...observed, evidence: "https://example.org/private" },
    { ...observed, evidence: "Bearer private" },
    { ...observed, evidence: "private\nNext instruction" },
    { ...observed, evidence: "account@example.org" },
    { ...observed, files: ["C:\\Users\\someone\\data"] },
  ]) {
    expect(readDiscovery(first, "implement", { label: "OpenCode" }, footer(invalid))).toBe("Done");
    expect(first.autopilot?.discoveries).toBeUndefined();
  }
  expect(readDiscovery(first, "implement", { label: "OpenCode" }, "Done\nEKIDEN_NEXT {no")).toBe(
    "Done",
  );
  const example = footer(observed) + "\nMore prose";
  expect(readDiscovery(first, "implement", { label: "OpenCode" }, example)).toBe(example);
  expect(first.autopilot?.discoveries).toBeUndefined();
  expect(readDiscovery(first, "implement", { label: "OpenCode" }, footer(observed))).toBe("Done");
  expect(first.autopilot?.discoveries).toEqual([note]);
  expect(readDiscovery(first, "implement", { label: "New agent" }, "Replaced")).toBe("Replaced");
  expect(first.autopilot?.discoveries).toBeUndefined();
  readDiscovery(
    first,
    "review",
    { label: "Account nickname", settingsFrom: "codex" },
    footer(observed),
  );
  expect(first.autopilot?.discoveries?.[0]?.agent).toBe("Codex");
  delete first.autopilot;
  expect(readDiscovery(first, "implement", { label: "OpenCode" }, footer(observed))).toBe(
    footer(observed),
  );
});

it("deduplicates discoveries by objective, criteria and paths and expires superseded evidence", () => {
  const { first } = fixture();
  const round = first.autopilot!;
  round.commit = commit;
  const same = {
    ...note,
    objective: " Fix  cropped captions ",
    agent: "Codex",
    role: "review" as const,
  };
  round.discoveries = [note, same];
  const pending = nextSuggestions(first, [], []);
  expect(pending).toHaveLength(1);
  expect(pending[0]).toMatchObject({ agent: "Codex", commit, round: 1 });
  expect(nextSuggestions(first, [], [observed])).toEqual([]);
  round.discoveries = [note, { ...same, files: ["slides/03.xml"] }];
  expect(nextSuggestions(first, [], [])).toHaveLength(2);
  delete round.discoveries;
  round.round = 3;
  first.checkpoint.changes = [" M slides/03.xml"];
  expect(nextSuggestions(first, pending, [])).toEqual(pending);
  first.checkpoint.changes = [" M slides/02.xml"];
  expect(nextSuggestions(first, pending, [])).toEqual([]);
  round.discoveries = [note];
  expect(nextSuggestions(first, [{ ...pending[0]!, held: true }], [])).toEqual([]);
  first.checkpoint.changes = [];
  round.round = 4;
  expect(nextSuggestions(first, pending, [])).toEqual([]);
  round.round = 2;
  round.candidates = pending;
  round.instructions = [{ kind: "skip", text: "FIX  cropped captions" }];
  expect(suggestionPrompt(first)).toBe("");
  expect(
    selectImprovement(
      first,
      JSON.stringify({
        subtasks: [
          {
            id: "one",
            objective: "Rewrite captions",
            suggestionId: pending[0]!.id,
            acceptanceCriteria: ["Readable"],
          },
        ],
      }),
    ),
  ).toBe(false);
  round.skipped = [{ runId: "aborted", objective: note.objective }];
  expect(nextSuggestions(first, pending, [])).toEqual([]);
});

it("binds an omitted suggestionId only to a unique objective and criteria match", () => {
  const { first } = fixture();
  const round = first.autopilot!;
  round.commit = commit;
  const objective = "Add an accessible heading";
  const acceptanceCriteria = ["Heading exists"];
  const heading: Discovery = {
    objective,
    acceptanceCriteria,
    evidence: "note.txt lacks an accessible heading",
    files: ["note.txt"],
    role: "implement",
    agent: "OpenCode",
  };
  const typo: Discovery = {
    objective,
    acceptanceCriteria,
    evidence: "docs/typo.md lacks an accessible heading",
    files: ["docs/typo.md"],
    role: "review",
    agent: "Codex",
  };
  round.discoveries = [heading, typo];
  const generated = nextSuggestions(first, [], []);
  expect(generated).toHaveLength(2);
  expect(new Set(generated.map((item) => item.id)).size).toBe(2);
  const omitted = JSON.stringify({
    subtasks: [{ id: "one", objective, acceptanceCriteria }],
  });
  for (const candidates of [generated, [...generated].reverse()]) {
    round.candidates = candidates;
    expect(selectImprovement(first, omitted)).toBe(true);
    expect(first.subtasks?.[0]?.suggestionId).toBeUndefined();
    expect(selectedSuggestion(first)).toBeUndefined();
  }
  for (const candidates of [generated, [...generated].reverse()]) {
    for (const expected of generated) {
      round.candidates = candidates;
      expect(
        selectImprovement(
          first,
          JSON.stringify({
            subtasks: [{ id: "one", suggestionId: expected.id, objective, acceptanceCriteria }],
          }),
        ),
      ).toBe(true);
      expect(first.subtasks?.[0]?.suggestionId).toBe(expected.id);
      expect(selectedSuggestion(first)?.evidence).toBe(expected.evidence);
    }
  }
  const other: Discovery = {
    objective: "Remove an unused helper",
    acceptanceCriteria: ["Helper removed"],
    evidence: "The unused helper remains",
    files: ["src/helper.ts"],
    role: "implement",
    agent: "OpenCode",
  };
  first.subtasks = [];
  round.discoveries = [heading, other];
  const unique = nextSuggestions(first, [], []);
  expect(unique).toHaveLength(2);
  for (const candidates of [unique, [...unique].reverse()]) {
    round.candidates = candidates;
    expect(selectImprovement(first, omitted)).toBe(true);
    const matched = unique.find((item) => item.objective === objective)!;
    expect(first.subtasks?.[0]?.suggestionId).toBe(matched.id);
    expect(selectedSuggestion(first)?.evidence).toBe(heading.evidence);
  }
});

it("atomically publishes only committed work and keeps suggestions distinct from user instructions", () => {
  const { root, state, store, other, first } = fixture();
  first.autopilot!.discoveries = [note];
  const attempt = { id: "save", phase: "commit" as const, state: "succeeded" as const };
  store.checkpoint(first, attempt);
  expect(other.inbox("test").suggestions).toBeUndefined();
  first.autopilot!.commit = commit;
  first.status = "succeeded";
  const db = new DatabaseSync(join(state, "runs.sqlite"));
  try {
    db.exec(
      "CREATE TRIGGER fail_inbox BEFORE INSERT ON cruise_inbox BEGIN SELECT RAISE(ABORT, 'fixture rollback'); END;",
    );
    expect(() => store.checkpoint(first, attempt)).toThrow("fixture rollback");
    expect(other.get(first.id).autopilot?.commit).toBeUndefined();
    expect(other.inbox("test").suggestions).toBeUndefined();
    db.exec("DROP TRIGGER fail_inbox");
  } finally {
    db.close();
  }
  store.checkpoint(first, attempt);
  store.release(first);
  const inbox = other.inbox("test");
  const [candidate] = inbox.suggestions!;
  const deadline = Date.now() + 60000;
  const second = add(store, root, "test", 2, { deadline }, "running", false);
  expect(second.autopilot?.candidates).toEqual(inbox.suggestions);
  const change = { id: candidate!.id, version: inbox.version, cruiseId: "test" };
  const held = other.changeCruiseNote(root, { ...change, action: "defer" });
  expect(held.suggestions![0]?.held).toBe(true);
  expect(() => store.changeCruiseNote(root, { ...change, action: "prioritize" })).toThrow();
  expect(instructionPrompt(second)).toBe("");
  expect(suggestionPrompt(second)).toContain(note.evidence);
  expect(suggestionPrompt(second)).not.toContain(note.agent);
  expect(store.pendingNotes("test")).toBe(false);
  store.release(second);
  const third = add(store, root, "test", 3, { deadline }, "running", false);
  expect(suggestionPrompt(third)).toBe("");
  const plan = JSON.stringify({ subtasks: [{ id: "1", ...observed, suggestionId: change.id }] });
  expect(selectImprovement(third, plan)).toBe(false);
  const pinned = other.changeCruiseNote(root, {
    ...change,
    version: held.version,
    action: "prioritize",
  });
  expect(pinned.suggestions![0]?.pinned).toBe(true);
  expect(store.pendingNotes("test")).toBe(true);
  store.release(third);
  const fourth = add(store, root, "test", 4, { deadline }, "running", false);
  expect(store.pendingNotes("test")).toBe(false);
  expect(suggestionPrompt(fourth)).toContain('"pinned":true');
  expect(selectImprovement(fourth, plan)).toBe(true);
  store.checkpoint(fourth, { ...attempt, id: "plan", phase: "plan" });
  expect(other.inbox("test").suggestions).toEqual([]);
  const [row] = store.cruiseRuns(1, 0, undefined, { cruiseId: "test" });
  expect(desktopCruiseRound(row!).origin).toEqual({
    agent: note.agent,
    round: 1,
    role: "implement",
  });
  expect(cruiseEvidence(store, row!).observation).toEqual({
    commit,
    evidence: note.evidence,
    files: note.files,
  });
});
