import { describe, expect, it } from "vitest";

import { addRun, entry, logs, state, writeLog } from "./helpers/logs.js";

describe("CLI logs --message", () => {
  it("matches the decoded JSON message literally, including escapes and whitespace", async () => {
    const f = state();
    const target = addRun(f, "Target task");
    const other = addRun(f, "Other task");
    const records = [
      entry(1, "route", 'He said "hello"\nPath C:\\tmp\\tool'),
      entry(2, "route", "plain Hello"),
      entry(3, "output", "line1\nline2"),
      entry(4, "output", "tab\there"),
      entry(5, "result", "  keep   spaced  "),
    ];
    writeLog(f.directory, target.id, records.join("\n") + "\n");
    writeLog(f.directory, other.id, entry(9, "route", "OTHER TASK SHOULD NOT APPEAR") + "\n");

    expect(await logs(f.directory, target.id, "--message", 'He said "hello"')).toBe(
      records[0]! + "\n",
    );
    expect(await logs(f.directory, target.id, "--message", '"hello"')).toBe(records[0]! + "\n");
    expect(await logs(f.directory, target.id, "--message", "C:\\tmp\\tool")).toBe(
      records[0]! + "\n",
    );
    expect(await logs(f.directory, target.id, "--message", "line1\nline2")).toBe(
      records[2]! + "\n",
    );
    expect(await logs(f.directory, target.id, "--message", "\\n")).toBe("");
    expect(await logs(f.directory, target.id, "--message", "tab\there")).toBe(records[3]! + "\n");
    expect(await logs(f.directory, target.id, "--message", "Hello")).toBe(records[1]! + "\n");
    expect(await logs(f.directory, target.id, "--message", "hello")).toBe(records[0]! + "\n");
    expect(await logs(f.directory, target.id, "--message", "HELLO")).toBe("");
    expect(await logs(f.directory, target.id, "--message", "  keep   spaced  ")).toBe(
      records[4]! + "\n",
    );
    expect(await logs(f.directory, target.id, "--message", "keep   spaced")).toBe(
      records[4]! + "\n",
    );
    expect(await logs(f.directory, target.id, "--message", "OTHER TASK")).toBe("");
  });

  it("skips corrupt JSON, non-object roots and invalid message fields, and excludes at/event-only matches", async () => {
    const f = state();
    const run = addRun(f);
    const rawRecords = [
      '{ "event" : "route", "message" : "first NEEDLE" }',
      "{not valid json NEEDLE",
      '{"at":"NEEDLE at only","event":"output","message":"plain"}',
      '{"at":"x","event":"NEEDLE event only","message":"plain"}',
      '{"at":"x","event":"route"}',
      '{"at":"x","event":"route","message":null}',
      '{"at":"x","event":"route","message":42}',
      '{"at":"x","event":"route","message":true}',
      '{"at":"x","event":"route","message":["NEEDLE"]}',
      '{"at":"x","event":"route","message":{"text":"NEEDLE"}}',
      "null",
      "[]",
      '"NEEDLE"',
      "123",
      entry(6, "route", "second NEEDLE"),
      entry(7, "output", "NEEDLE last line"),
      entry(8, "route", "unrelated"),
    ];
    const content = rawRecords.join("\n");
    writeLog(f.directory, run.id, content);

    expect(await logs(f.directory, run.id, "--message", "NEEDLE")).toBe(
      rawRecords[0]! + "\n" + rawRecords[14]! + "\n" + rawRecords[15] + "\n",
    );
    expect(await logs(f.directory, run.id, "--message", "NEEDLE", "--head", "1")).toBe(
      rawRecords[0]! + "\n",
    );
    expect(await logs(f.directory, run.id, "--message", "NEEDLE", "--head", "2")).toBe(
      rawRecords[0]! + "\n" + rawRecords[14]! + "\n",
    );
    expect(await logs(f.directory, run.id, "--message", "NEEDLE", "--tail", "2")).toBe(
      rawRecords[14]! + "\n" + rawRecords[15] + "\n",
    );
    expect(await logs(f.directory, run.id, "--message", "NEEDLE", "--count")).toBe("3\n");
    expect(await logs(f.directory, run.id, "--message", "NEEDLE", "--tail", "1", "--count")).toBe(
      "1\n",
    );
    expect(await logs(f.directory, run.id, "--message", "at only")).toBe("");
    expect(await logs(f.directory, run.id, "--message", "event only")).toBe("");
    expect(await logs(f.directory, run.id, "--message", "not valid json")).toBe("");
  });

  it("summarizes only valid message-matching events with --event-summary", async () => {
    const f = state();
    const run = addRun(f);
    const records = [
      entry(1, "route", "MATCH first"),
      entry(2, "output", "MATCH second"),
      entry(3, "route", "unrelated"),
      entry(4, "route", "MATCH third"),
      entry(5, "output", "MATCH fourth"),
      "{not valid json MATCH",
      '{"at":"MATCH","event":"result","message":"plain"}',
      '{"at":"x","event":"result","message":42}',
      '{"at":"x","event":"result"}',
    ];
    writeLog(f.directory, run.id, records.join("\n") + "\n");

    expect(await logs(f.directory, run.id, "--event-summary", "--message", "MATCH")).toBe(
      '{"output":2,"route":2}\n',
    );
    expect(await logs(f.directory, run.id, "--message", "MATCH", "--event-summary")).toBe(
      '{"output":2,"route":2}\n',
    );
    expect(
      await logs(
        f.directory,
        run.id,
        "--event-summary",
        "--message",
        "MATCH",
        "--contains",
        "first",
      ),
    ).toBe('{"route":1}\n');
    expect(
      await logs(
        f.directory,
        run.id,
        "--message",
        "MATCH",
        "--contains",
        "second",
        "--event-summary",
      ),
    ).toBe('{"output":1}\n');
    expect(await logs(f.directory, run.id, "--event-summary", "--message", "MISSING")).toBe("{}\n");
    expect(
      await logs(
        f.directory,
        run.id,
        "--event-summary",
        "--message",
        "MATCH",
        "--contains",
        "MATCH",
      ),
    ).toBe('{"output":2,"route":2}\n');

    expect(() => f.store.logEventSummary(run.id, undefined, "  ")).toThrow(
      "Log message must not be empty or whitespace",
    );
    expect(f.store.logEventSummary(run.id, "MATCH", "MATCH")).toEqual([
      ["output", 2],
      ["route", 2],
    ]);
  });
});
