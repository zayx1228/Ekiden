/** One live CLI process, a separate steering client and a local app-server fixture.
 * Do not pass a project path, user configuration or credentials into this example. */
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Attempt, Run } from "../src/run.js";

interface Status {
  run: Run;
  attempts: Attempt[];
  steer?: { runId: string; attemptId: string };
}

function runId(output: string) {
  const id = /Run ([a-f0-9-]+)/.exec(output)?.[1];
  assert(id, output);
  return id;
}

export async function chatExample(entry: string, report: (text: string) => void) {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "ekiden-chat-"));
  const cwd = join(root, "Chat project");
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    ComSpec: process.env.ComSpec,
    HOME: root,
    USERPROFILE: root,
    XDG_CONFIG_HOME: root,
    TMPDIR: root,
    TEMP: root,
    TMP: root,
    GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    EKIDEN_CODEX_BIN: process.execPath,
    EKIDEN_DESKTOP_WORKSPACE: cwd,
  };
  const options = { cwd, env, encoding: "utf8", windowsHide: true, timeout: 20_000 } as const;
  const git = (...args: string[]) => execFileSync("git", args, options).trim();
  const flags = [entry, "--lang", "en", "--state-dir", join(root, "state")];
  function invoke(args: string[], expected = 0) {
    const result = spawnSync(process.execPath, [...flags, ...args], options);
    assert.equal(
      result.status,
      expected,
      [result.error, result.stderr, result.stdout].filter(Boolean).join("\n"),
    );
    return result.stdout;
  }
  const status = (id: string) => JSON.parse(invoke(["status", id, "--json"])) as Status;
  const source = () => readFileSync(join(cwd, "sample.ts"), "utf8");
  try {
    mkdirSync(cwd);
    git("init", "--quiet", "--template=", "-b", "main");
    git("config", "core.hooksPath", join(root, "no-hooks"));
    const fixture = new URL("../tests/fixtures/chat-app-server.mjs", import.meta.url);
    writeFileSync(join(cwd, "app-server"), "import(" + JSON.stringify(fixture.href) + ");\n");
    writeFileSync(
      join(cwd, "ekiden.json"),
      JSON.stringify({
        roles: { plan: "codex", implement: "codex", review: "codex" },
        coordinator: "codex",
        fallback: [],
        delegates: [],
        timeoutSeconds: 60,
      }),
    );
    writeFileSync(join(cwd, "sample.ts"), "export const saved = true;\n");
    git("add", ".");
    git(
      "-c",
      "user.name=Example",
      "-c",
      "user.email=sample@example.invalid",
      "commit",
      "--no-gpg-sign",
      "--quiet",
      "-m",
      "Start with a saved flag",
    );
    report("Offline chat · simulated Codex app-server · temporary Git project");
    const worker = spawn(
      process.execPath,
      [...flags, "run", "--agent", "codex", "Update the saved flag in sample.ts"],
      { cwd, env, stdio: "pipe", windowsHide: true, timeout: 60_000 },
    );
    let output = "";
    for (const stream of [worker.stdout, worker.stderr])
      stream.setEncoding("utf8").on("data", (chunk: string) => {
        output += chunk;
      });
    const closed = once(worker, "close");
    try {
      const until = Date.now() + 15_000;
      while (!output.includes("fileChange") && worker.exitCode === null && Date.now() < until)
        await delay(80);
      assert.match(output, /fileChange/);
      const id = runId(output);
      const initial = status(id);
      assert.equal(initial.run.orchestration?.stage, "executing");
      const attempt = initial.attempts.at(-1)!.id;
      assert.deepEqual(initial.steer, { runId: id, attemptId: attempt });
      const progress = invoke(["status", id]);
      assert(progress.includes("--attempt " + attempt));
      assert(progress.includes("Replan if") && !progress.includes("private-executor"));
      report(
        "1  Read-only plan · sample.ts · node --check sample.ts · replan if the export moved.",
      );
      const correction = "Keep the value and add a comment.";
      const steer = (target: string, ...more: string[]) => [
        "steer",
        id,
        correction,
        "--attempt",
        target,
        ...more,
      ];
      invoke(steer(initial.attempts[0]!.id), 1);
      invoke(steer(attempt, "--cwd", root), 1);
      const sent = invoke(steer(attempt));
      assert(sent.includes("confirmed stop"));
      report("2  Direction changed · " + correction);
      assert.equal((await closed)[0], 0, output);
      const current = status(id);
      assert.equal(current.steer, undefined);
      assert.deepEqual(
        current.attempts.map(({ state }) => state),
        ["succeeded", "interrupted", "succeeded", "succeeded"],
      );
      const history = current.run.orchestration?.history;
      assert.equal(history?.length, 1);
      assert.equal(history?.[0]?.reason, "steer");
      assert.equal(history?.[0]?.steer, correction);
      invoke(steer(attempt), 1);
      assert(output.includes("reported by the executor") && !output.includes('"kind"'));
      assert.equal(source(), "// Saved state\nexport const saved = true;\n");
      report("3  First executor interrupted. A new plan kept saved = true and added the comment.");
      const followup = invoke(["run", "--continue", id, "What does sample.ts export?"]);
      const question = status(runId(followup));
      assert(followup.includes("sample.ts exports saved as true."));
      assert.deepEqual(
        question.attempts.map(({ phase }) => phase),
        ["plan"],
      );
      report("4  Follow-up question · one planner response, no executor.");
      const last = invoke([
        "run",
        "--continue",
        question.run.id,
        "Shorten the comment in sample.ts.",
      ]);
      const quick = status(runId(last));
      assert.equal(quick.run.orchestration?.plan?.kind, "quick");
      assert.deepEqual(
        quick.attempts.map(({ phase }) => phase),
        ["plan", "implement"],
      );
      assert.equal(source(), "// Saved\nexport const saved = true;\n");
      assert.equal(git("diff", "--name-only"), "sample.ts");
      execFileSync(process.execPath, ["--check", "sample.ts"], options);
      report("5  Short plan · one edit. Verified the actual file and reran the syntax check.");
      return { current, question, quick };
    } finally {
      if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGTERM");
      await closed;
    }
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

if (import.meta.main)
  await chatExample(resolve(import.meta.dirname, "../dist/cli.js"), console.log);
