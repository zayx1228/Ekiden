/** Scripted local ACP roles for the cruise examples. Only touch the temporary project. */
import assert from "node:assert/strict";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

const [, , role, home, mode] = process.argv;
const cwd = realpathSync(process.cwd());
assert.equal(dirname(cwd), realpathSync(join(home, "state", "worktrees")));
const file = (path) => readFileSync(path, "utf8");
const posted = "clearing search invalidates pending requests";
const send = (msg) => console.log(JSON.stringify({ jsonrpc: "2.0", ...msg }));

// Declare the dependent outcome first. The host must schedule Escape before the race fix.
function teamwork(prompt, covered) {
  if (role === "pacer") {
    if (file("keys.mjs").includes("queryForKey")) {
      assert(prompt.includes('"status":"verified"'));
      assert(prompt.includes('"feature_id"'));
      return '{"feature_id":"race"}';
    }
    // An explicit feature file lets the host request a selection from round one.
    if (prompt.includes('"feature_id"')) return '{"feature_id":"escape"}';
    assert(prompt.includes('"feature_map"'));
    return JSON.stringify({
      feature_map: [
        {
          id: "race",
          objective: "Ignore stale results after Escape",
          dependencies: ["escape"],
          acceptanceCriteria: ["A delayed search cannot repopulate a cleared field"],
        },
        {
          id: "escape",
          objective: "Clear the query on Escape",
          dependencies: [],
          acceptanceCriteria: ["Escape clears the query and both arrows preserve it"],
        },
      ],
    });
  }
  const context = JSON.parse(prompt.slice(prompt.indexOf('{\n  "version": 2')));
  if (role === "scout") {
    assert(context.testResult.includes("exited 0"));
    assert(file("keys.mjs").includes("key === 'Escape'"));
    assert(file("search.test.mjs").includes("only Escape clears the query"));
  }
  if (context.currentSubtask.id === "escape") {
    if (role === "builder") {
      writeFileSync(
        "keys.mjs",
        "export const queryForKey = (key, query) => key === 'Escape' ? '' : query;\n",
        { flag: "a" },
      );
      writeFileSync(
        "search.test.mjs",
        [
          "import { keys, queryForKey } from './keys.mjs';",
          "test('only Escape clears the query', () => {",
          "  assert.deepEqual(keys.map(key => queryForKey(key, 'old')), ['old', 'old', '']);",
          "});",
          "",
        ].join("\n"),
        { flag: "a" },
      );
      return "Added queryForKey and a keyboard test.";
    }
    assert.equal(role, "scout");
    return "PASS\n[F1] keys.mjs clears only on Escape.\n[A1?] Late response handling is still pending.\n[A2] Both arrow keys preserve the current query in search.test.mjs.";
  }
  assert.equal(context.currentSubtask.id, "race");
  if (role === "scout" && covered) {
    assert.equal(context.featureMap.find((item) => item.id === "escape").integrationCheck, "[I1]");
    assert(file("search.mjs").includes("id === revision"));
    return [
      "PASS",
      "[F1] The revision guard discards stale results.",
      "[A1] search.test.mjs resolves an old request after Escape and observes empty results.",
      "[A2] Arrow keys keep the active query.",
      "[I1] escape keys.mjs still clears only on Escape and the keyboard test passes.",
    ].join("\n");
  }
  // Reuse the single-round writer, blocking review and relief agent below.
}

function respond(prompt) {
  assert(prompt.includes("Keep keyboard navigation"));
  assert(prompt.includes("Test a late response"));
  const covered = file("search.test.mjs").includes(posted);
  if (mode === "teamwork") {
    const response = teamwork(prompt, covered);
    if (response) return response;
  }
  if (mode === "ask" && !prompt.includes("Keep the search history.")) {
    assert.equal(role, "pacer");
    assert(!covered);
    return JSON.stringify({
      subtasks: [],
      needsInput: "Should clearing the search field remove search history?",
    });
  }
  if (role === "pacer") {
    if (covered) {
      assert(prompt.includes("Previous reviewed delivery"));
      assert(prompt.includes('"passed"'));
      assert(prompt.includes('"manualChecks":[2]'));
      assert(!prompt.includes("Try arrow keys in the running app"));
      return '{"subtasks":[]}';
    }
    return JSON.stringify({
      subtasks: [
        {
          id: "one",
          objective: "Ignore stale search results",
          acceptanceCriteria: [
            "Preserve keyboard navigation",
            "Test a late response after clearing the input",
          ],
        },
      ],
    });
  }
  if (role === "scout") {
    assert(prompt.includes("exited 0"));
    if (!covered)
      return "BLOCK\nMissing coverage for a late response after clearing search. Add a regression test.";
    assert(prompt.includes("[A1]"));
    return "PASS\n[A1] search.test.mjs covers a late response after clearing the input.\n[A2?] The key handlers are unchanged. Try arrow keys in the running app.";
  }
  if (role === "builder") {
    if (prompt.includes("reviewFindings")) return;
    writeFileSync(
      "search.mjs",
      [
        "let revision = 0;",
        "export async function search(query, fetch, show) {",
        "  const id = ++revision;",
        "  if (!query) return show([]);",
        "  const results = await fetch(query);",
        "  if (id === revision) show(results);",
        "}",
        "",
      ].join("\n"),
    );
    return "Added a revision guard. The existing smoke test still covers normal queries.";
  }
  assert.equal(role, "relief");
  assert(prompt.includes("Missing coverage for a late response"));
  assert(file("search.mjs").includes("id === revision"));
  assert(!covered);
  writeFileSync(
    "search.test.mjs",
    [
      "test('" + posted + "', async () => {",
      "  const pending = Promise.withResolvers();",
      "  let shown;",
      "  const show = results => { shown = results; };",
      "  const earlier = search('old', () => pending.promise, show);",
      mode === "teamwork"
        ? "  await search(queryForKey('Escape', 'old'), null, show);"
        : "  await search('', null, show);",
      "  pending.resolve(['old']);",
      "  await earlier;",
      "  assert.deepEqual(shown, []);",
      "});",
      "",
    ].join("\n"),
    { flag: "a" },
  );
  return "Added a regression test for the outstanding request.";
}

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id == null) continue;
  const reply = (result) => send({ id, result });
  if (method === "initialize")
    reply({ protocolVersion: 1, agentInfo: { name: role, version: "1" } });
  else if (method === "auth/status") reply({ state: "authenticated" });
  else if (method === "session/new") reply({ sessionId: role });
  else if (method === "session/prompt") {
    // The desktop smoke test can pause each writer while it inspects the real
    // progress view. Never keep a fixture alive after a test has gone away.
    if (mode === "teamwork" && role === "builder") {
      const gate = join(
        home,
        file("keys.mjs").includes("queryForKey") ? "hold-race" : "hold-escape",
      );
      const deadline = Date.now() + 35_000;
      while (existsSync(gate)) {
        assert(Date.now() < deadline, "Timed out waiting for " + gate);
        await delay(100);
      }
    }
    // Across ACP processes, interrupt only the first review of the race fix.
    const marker = join(home, "review-interrupted");
    if (
      mode === "teamwork" &&
      role === "scout" &&
      file("search.mjs").includes("id === revision") &&
      !existsSync(marker)
    ) {
      writeFileSync(marker, role);
      send({ id, error: { code: -32000, message: "workspace routing discovery failed" } });
      continue;
    }
    const text = respond(params.prompt.map((block) => block.text).join("\n"));
    if (!text) {
      send({ id, error: { code: -32000, message: "Simulated rate limit (429)" } });
      continue;
    }
    send({
      method: "session/update",
      params: {
        sessionId: params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
      },
    });
    reply({ stopReason: "end_turn" });
  } else reply({});
}
