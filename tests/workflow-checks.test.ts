import { describe, expect, it, vi } from "vitest";

import type { WorkflowExecution } from "../src/execution.js";
import { runCommand } from "../src/process.js";
import { checkHandoff } from "../src/workflow-checkout.js";
import { runChecks, verificationCommands } from "../src/workflow-checks.js";

vi.mock("../src/process.js", () => ({ runCommand: vi.fn() }));
vi.mock("../src/workflow-checkout.js", () => ({ checkHandoff: vi.fn() }));

// Use the real verification loop. The Git, SQLite and child process boundaries
// are exercised by the evidence/review tests in autopilot.test.ts.
function execution() {
  const formal = [["formal-a"], ["formal-b"], ["formal-a"]];
  const proof = [["proof-a"], ["formal-a"], ["proof-b"], ["proof-a"], ["formal-b"]];
  return {
    run: {
      options: { madRun: true, config: { testCommands: formal, autopilotEvidenceCommands: proof } },
      autopilot: {},
      phase: "test",
      checkpoint: { fingerprint: "snapshot" },
      activeSubtask: "one",
      subtasks: [{ id: "one", implemented: "snapshot" }],
    },
    control: { signal: new AbortController().signal, log: vi.fn(), beforeStart: vi.fn() },
    begin: vi.fn(),
    updateWorkspace: vi.fn(),
  } as unknown as WorkflowExecution;
}

describe("verification command composition", () => {
  it("runs the formal suite and appends distinct proof commands, never review text", async () => {
    const context = execution();
    const { run } = context;
    vi.mocked(runCommand).mockResolvedValue({ code: 0, stdout: Buffer.alloc(0), stderr: "" });
    await runChecks(context);
    run.phase = "retest";
    run.autopilot!.correction = {
      fingerprint: "snapshot",
      verificationOnly: true,
      feedback: 'BLOCK\nVERIFY_ONLY\nRun: ["review-injected"]',
    };
    await runChecks(context);
    const formal = run.options.config.testCommands!;
    expect(vi.mocked(runCommand).mock.calls.map(([argv]) => argv)).toEqual([
      ...formal,
      ...formal,
      ["proof-a"],
      ["proof-b"],
    ]);
    expect(run.verifiedFingerprint).toBe("snapshot");
    expect(checkHandoff).toHaveBeenCalledTimes(formal.length * 2 + 2);
  });

  it("keeps evidence after edits only in Mad Run and compares complete argument lists", () => {
    const { run } = execution();
    run.autopilot!.evidenceRequested = "afterEdit";
    run.options.config.autopilotEvidenceCommands = [["formal-a", "extra"], ["formal-a"]];
    const formal = run.options.config.testCommands!;
    expect(verificationCommands(run)).toEqual([...formal, ["formal-a", "extra"]]);
    run.options.madRun = false;
    expect(verificationCommands(run)).toEqual(formal);
  });
});

// The cruise integration tests check that repair prompts consume this verdict.
describe("consecutive verification failures", () => {
  it.each([
    { label: "different error digits", first: "Expected 3", second: "Expected 5" },
    { label: "meaningful whitespace", first: "Expected 3", second: "  Expected 3  " },
    { label: "a different failing command", command: "build" },
    { label: "different exit codes", code: 2 },
    {
      label: "different errors hidden by redaction",
      first: "SyntaxError: Unexpected token: first",
      second: "SyntaxError: Unexpected token: second",
      expected: [undefined, undefined],
    },
    {
      label: "timing-only differences",
      first: "Assertion failed\nDone in 151ms\n",
      second: "Assertion failed\nDone in 249ms\n",
      expected: [false, true],
    },
    { label: "missing output", first: "", second: "", expected: [undefined, undefined] },
    {
      label: "truncated output",
      first: "E".repeat(3000),
      second: "E".repeat(3000),
      expected: [undefined, undefined],
    },
    {
      label: "a standalone carriage return",
      first: "received <a\rb>",
      second: "received <ab>",
      expected: [undefined, false],
    },
    {
      label: "CRLF and LF",
      first: "Expected 3\r\n",
      second: "Expected 3\n",
      expected: [false, true],
    },
  ])("classifies consecutive verification results with $label", async (example) => {
    const context = execution();
    const { run } = context;
    const command = vi.mocked(runCommand);
    async function fail(output = "Assertion failed", name = "test", code = 1) {
      run.options.config.testCommands = [[name]];
      command.mockImplementationOnce(async (_args, _cwd, _signal, emit) => {
        emit?.(output);
        return { code, stdout: Buffer.from(output), stderr: "" };
      });
      await runChecks(context);
      expect(run.verification).toBe("failed");
      return run.verificationFailure;
    }
    const first = await fail(example.first);
    run.phase = "retest";
    const second = await fail(example.second, example.command, example.code);
    expect([first?.repeated, second?.repeated]).toEqual(example.expected ?? [false, false]);
  });
});
