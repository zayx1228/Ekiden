import { describe, expect, it } from "vitest";

import { addRun, entry, logs, state, writeLog } from "./helpers/logs.js";

describe("CLI logs --event-summary", () => {
  it("wires --event-summary in the real CLI and prints sorted event counts as JSON", async () => {
    const f = state();
    const target = addRun(f, "Target task");
    const other = addRun(f, "Other task");

    const records = [
      entry(1, "route", "BODY_MARKER route body"),
      entry(2, "route", "BODY_MARKER second route"),
      entry(3, "Route", "BODY_MARKER different case"),
      entry(4, "__proto__", "BODY_MARKER prototype name"),
      entry(5, "__proto__", "BODY_MARKER prototype name again"),
      entry(6, "constructor", "BODY_MARKER constructor name"),
      entry(7, 'a"b\\c', "BODY_MARKER special characters"),
      entry(8, "中文事件", "BODY_MARKER chinese name"),
      entry(9, "10", "BODY_MARKER numeric name"),
      entry(10, "2", "BODY_MARKER numeric name two"),
    ];
    writeLog(f.directory, target.id, records.join("\n") + "\n");
    writeLog(f.directory, other.id, entry(11, "route", "OTHER TASK SHOULD NOT APPEAR") + "\n");

    const output = await logs(f.directory, target.id, "--event-summary");
    expect(output).toBe(
      '{"10":1,"2":1,"Route":1,"__proto__":2,"a\\"b\\\\c":1,"constructor":1,"route":2,"中文事件":1}\n',
    );
    expect(output).not.toContain("BODY_MARKER");
    const parsed = JSON.parse(output) as Record<string, number>;
    expect(Object.keys(parsed)).toEqual([
      "2",
      "10",
      "Route",
      "__proto__",
      'a"b\\c',
      "constructor",
      "route",
      "中文事件",
    ]);
    expect(Object.prototype.hasOwnProperty.call(parsed, "__proto__")).toBe(true);
    expect(parsed["__proto__"]).toBe(2);
    expect(parsed.constructor).toBe(1);

    expect(await logs(f.directory, target.id, "--event-summary", "--contains", "second")).toBe(
      '{"route":1}\n',
    );
    expect(await logs(f.directory, target.id, "--contains", "second", "--event-summary")).toBe(
      '{"route":1}\n',
    );
    expect(await logs(f.directory, target.id, "--event-summary", "--contains", "MISSING")).toBe(
      "{}\n",
    );
    expect(await logs(f.directory, target.id, "--event-summary", "--contains", "BODY_MARKER")).toBe(
      '{"10":1,"2":1,"Route":1,"__proto__":2,"a\\"b\\\\c":1,"constructor":1,"route":2,"中文事件":1}\n',
    );
    expect(await logs(f.directory, target.id, "--event-summary", "--contains", "Route")).toBe(
      '{"Route":1}\n',
    );
  });

  it("skips corrupt JSON and non-object or invalid event fields, and handles empty or missing logs", async () => {
    const f = state();
    const run = addRun(f);
    const missingLog = addRun(f);

    const rawRecords = [
      '{ "event" : "route", "message" : "first" }',
      "{not valid json",
      '{"at":"2026-01-01T00:00:01.000Z","message":"route without event"}',
      '{"event":42,"message":"numeric event"}',
      '{"event":null,"message":"null event"}',
      '{"event":["route"],"message":"array event"}',
      '{"event":{"type":"route"},"message":"object event"}',
      '{"event":true,"message":"boolean event"}',
      '{"event":"","message":"empty event"}',
      '{"event":"   ","message":"whitespace event"}',
      '{"event":"\u3000","message":"full-width whitespace event"}',
      "null",
      "[]",
      '"route"',
      "123",
      entry(6, "route", "second"),
      entry(7, "output", "route only in output body"),
      entry(8, " route ", "padded event name"),
    ];
    writeLog(f.directory, run.id, rawRecords.join("\n"));

    expect(await logs(f.directory, run.id, "--event-summary")).toBe(
      '{" route ":1,"output":1,"route":2}\n',
    );
    expect(
      await logs(f.directory, run.id, "--event-summary", "--contains", "route only in output"),
    ).toBe('{"output":1}\n');
    expect(await logs(f.directory, run.id, "--event-summary", "--contains", "first")).toBe(
      '{"route":1}\n',
    );

    writeLog(f.directory, run.id, "");
    expect(await logs(f.directory, run.id, "--event-summary")).toBe("{}\n");
    expect(await logs(f.directory, missingLog.id, "--event-summary")).toBe("{}\n");
    expect(await logs(f.directory, missingLog.id, "--event-summary", "--contains", "route")).toBe(
      "{}\n",
    );
    expect(() => f.store.logEventSummary(run.id, "  ")).toThrow(
      "Log contains must not be empty or whitespace",
    );
    expect(() => f.store.logEventSummary(run.id, undefined)).not.toThrow();
  });
});
