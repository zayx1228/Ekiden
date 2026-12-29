/** Local Codex protocol fixture for the desktop smoke test. The first writer
 * waits for an actual interrupt. A new read-only planner must see the user's
 * correction before another writer can edit the disposable sample. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

assert.equal(realpathSync.native("."), realpathSync.native(process.env.EKIDEN_DESKTOP_WORKSPACE));
const send = (message) => console.log(JSON.stringify(message));
const turnId = "turn";
let threadId;
let planning;
let correction;
let explaining;
let shorten;
let resumed;

function state(status) {
  return { threadId, turn: { id: turnId, status } };
}
function finish(message) {
  send({
    method: "item/completed",
    params: {
      threadId,
      turnId,
      item: { id: "reply", type: "agentMessage", text: JSON.stringify(message) },
    },
  });
  send({ method: "turn/completed", params: state("completed") });
}
const check = "node --check sample.ts";

createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params, result } = JSON.parse(line);
  if (id == null) return;
  const reply = (result) => send({ id, result });
  if (id === "read") {
    assert(result.success);
    assert.match(result.contentItems[0].text, /export const saved = true/);
    if (shorten) {
      assert(correction && explaining, "The short follow-up lost its chat history.");
      assert.match(result.contentItems[0].text, /Saved state/);
      return finish({ kind: "quick", summary: "Shorten the comment and keep the flag." });
    }
    if (explaining) {
      assert(correction, "The next turn lost the user's correction.");
      assert.match(result.contentItems[0].text, /Saved state/);
      return finish({ kind: "answer", answer: "sample.ts exports saved as true." });
    }
    return finish({
      kind: "plan",
      summary: correction ? "Keep the value and document it." : "Update the saved flag.",
      steps: [correction ? "Add a comment." : "Change the value."],
      files: ["sample.ts"],
      checks: [check],
      replanIf: ["The export has moved."],
    });
  }
  if (method === "account/read") return reply({ account: { type: "chatgpt" } });
  if (method === "model/list") return reply({ data: [{ model: "mock", isDefault: true }] });
  if (method === "account/rateLimits/read")
    return reply({ rateLimits: { primary: { usedPercent: 10 } } });
  if (method === "thread/start" || method === "thread/resume") {
    planning = params.sandbox === "read-only";
    resumed = method === "thread/resume";
    if (resumed) {
      assert(!planning);
      assert.equal(params.threadId, "private-executor");
    }
    threadId = planning ? "private-planner" : "private-executor";
    if (planning) {
      assert.equal(params.approvalPolicy, "never");
      assert.equal(params.isolatedDynamicTools, true);
      assert.deepEqual(
        params.dynamicTools.map((tool) => tool.name),
        ["list_directory", "read_file", "search_code"],
      );
    }
    return reply({
      modelProvider: "openai",
      model: "mock",
      thread: { id: threadId, ephemeral: planning, environments: [] },
      isolatedDynamicTools: planning,
      approvalPolicy: "never",
      sandbox: { type: planning ? "readOnly" : "workspaceWrite", networkAccess: false },
    });
  }
  if (method === "turn/interrupt") {
    reply({});
    return send({ method: "turn/completed", params: state("interrupted") });
  }
  if (method !== "turn/start") return reply({});
  const prompt = params.input[0].text;
  if (!resumed) assert.match(prompt, /Update the saved flag in sample.ts/);
  correction = prompt.includes("Keep the value and add a comment.");
  explaining = prompt.includes("What does sample.ts export?");
  shorten = prompt.includes("Shorten the comment in sample.ts.");
  if (explaining && !shorten) assert(planning);
  reply({ turn: state("inProgress").turn });
  send({ method: "turn/started", params: state("inProgress") });
  if (planning) {
    assert.deepEqual(params.sandboxPolicy, { type: "readOnly", networkAccess: false });
    return send({
      id: "read",
      method: "item/tool/call",
      params: {
        threadId,
        turnId,
        callId: "read",
        tool: "read_file",
        arguments: { path: "sample.ts" },
      },
    });
  }
  if (shorten) {
    assert(resumed, "The compatible executor session was not reused");
    assert(explaining, "The resumed executor missed the intervening question");
    assert.match(prompt, /Shorten the comment and keep the flag/);
    const file = readFileSync("sample.ts", "utf8");
    assert.equal(file, "// Saved state\nexport const saved = true;\n");
    writeFileSync("sample.ts", file.replace("Saved state", "Saved"));
    execFileSync(process.execPath, ["--check", "sample.ts"], { stdio: "pipe" });
    return finish({
      kind: "done",
      answer: "Shortened the comment.",
      checks: [{ command: check, status: "passed", detail: "Syntax OK" }],
    });
  }
  assert.match(prompt, /The export has moved/);
  if (!correction) {
    send({
      method: "item/started",
      params: { threadId, turnId, item: { id: "editing", type: "fileChange" } },
    });
    return;
  }
  assert.match(prompt, /Keep the value and document it/);
  const file = readFileSync("sample.ts", "utf8");
  assert.equal(file, "export const saved = true;\n");
  writeFileSync("sample.ts", "// Saved state\n" + file);
  execFileSync(process.execPath, ["--check", "sample.ts"], { stdio: "pipe" });
  finish({
    kind: "done",
    answer: "Documented the original value.",
    checks: [{ command: check, status: "passed", detail: "Syntax OK" }],
  });
});
