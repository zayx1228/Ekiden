import { describe, expect, it } from "vitest";

import { addRun, logs, state, writeLog } from "./helpers/logs.js";

function entry(at: string, event: string, message: string): string {
  return JSON.stringify({
    at,
    event,
    message,
  });
}

describe("CLI logs --since / --until", () => {
  it("wires time window options, includes both boundaries and preserves raw bytes and order", async () => {
    const f = state();
    const target = addRun(f, "Target task");
    const other = addRun(f, "Other task");
    const records = [
      entry("2026-01-01T07:59:59.999+08:00", "route", "before since"),
      '{ "at" : "2026-01-01T00:00:00.000Z", "event" : "route", "message" : "exact since" }',
      '{  "at": "2026-01-01T08:00:01.5+08:00", "event": "output", "message": "inside MATCH 一"  }',
      entry("2026-01-01T00:00:02.000Z", "route", "inside MATCH 二"),
      entry("2026-01-01T08:00:03+08:00", "route", "exact until"),
      entry("2026-01-01T00:00:03.001Z", "route", "after until"),
    ];
    const content = records.join("\n") + "\n";
    writeLog(f.directory, target.id, content);
    writeLog(
      f.directory,
      other.id,
      entry("2026-01-01T00:00:01.000Z", "route", "OTHER TASK SHOULD NOT APPEAR") + "\n",
    );

    const since = "2026-01-01T08:00:00+08:00";
    const until = "2026-01-01T08:00:03+08:00";

    const windowed = [records[1], records[2], records[3], records[4]].join("\n") + "\n";
    expect(await logs(f.directory, target.id, "--since", since, "--until", until)).toBe(windowed);
    expect(await logs(f.directory, target.id, "--until", until, "--since", since)).toBe(windowed);
    expect(await logs(f.directory, target.id, "--since", "2026-01-01T00:00:00Z")).toBe(
      [records[1], records[2], records[3], records[4], records[5]].join("\n") + "\n",
    );
    expect(await logs(f.directory, target.id, "--until", "2026-01-01T00:00:03.000Z")).toBe(
      [records[0], records[1], records[2], records[3], records[4]].join("\n") + "\n",
    );
    expect(await logs(f.directory, target.id, "--since", "2026-01-01T00:00:02Z")).toBe(
      [records[3], records[4], records[5]].join("\n") + "\n",
    );
    expect(await logs(f.directory, target.id, "--until", "2026-01-01T00:00:00.000Z")).toBe(
      records[0]! + "\n" + records[1]! + "\n",
    );
  });

  it("normalizes equivalent timezone representations and accepts common explicit ISO 8601 forms", async () => {
    const f = state();
    const run = addRun(f);

    const records = [
      entry("2026-01-01T00:00:00.000Z", "output", "zulu"),
      entry("2026-01-01T08:00:00+08:00", "output", "plus eight colon"),
      entry("2025-12-31T18:30:00-05:30", "output", "minus five thirty"),
      entry("2026-01-01T08:00:00+0800", "output", "plus eight compact"),
      entry("2026-01-01t00:00:00.000z", "output", "lowercase designators"),
      entry("2026-01-01T00:00:00.000+00:00", "output", "zero offset"),
    ];
    writeLog(f.directory, run.id, records.join("\n") + "\n");
    for (const since of [
      "2026-01-01T00:00:00Z",
      "2026-01-01T08:00:00+08:00",
      "2026-01-01T08:00:00+0800",
      "2025-12-31T18:30:00-05:30",
      "2026-01-01t00:00:00z",
    ]) {
      const output = await logs(f.directory, run.id, "--since", since, "--until", since);
      expect(output).toBe(records.join("\n") + "\n");
    }
    expect(await logs(f.directory, run.id, "--until", "2025-12-31T19:00:00-05:00")).toBe(
      records.join("\n") + "\n",
    );
  });

  it("compares sub-millisecond and long fractional timestamps exactly without float precision loss", async () => {
    const f = state();
    const run = addRun(f);

    const records = [
      entry("2026-01-01T00:00:00.000000000Z", "output", "zero fraction"),
      entry("2026-01-01T00:00:00.000000001Z", "output", "one nanosecond"),
      entry("2026-01-01T00:00:00.000000002Z", "output", "two nanoseconds"),
      entry("2026-01-01T00:00:00.000000010Z", "output", "ten nanoseconds"),
      entry("2026-01-01T00:00:00.1Z", "output", "one tenth"),
      entry("2026-01-01T00:00:00.100000000Z", "output", "one tenth padded"),
      entry("2026-01-01T00:00:00.123456789012345678901234567890Z", "output", "long fraction 890"),
      entry("2026-01-01T00:00:00.123456789012345678901234567891Z", "output", "long fraction 891"),
    ];
    writeLog(f.directory, run.id, records.join("\n") + "\n");

    expect(
      await logs(
        f.directory,
        run.id,
        "--since",
        "2026-01-01T00:00:00.000000001Z",
        "--until",
        "2026-01-01T00:00:00.000000002Z",
      ),
    ).toBe(records[1]! + "\n" + records[2]! + "\n");
    expect(
      await logs(
        f.directory,
        run.id,
        "--since",
        "2026-01-01T00:00:00.000000002Z",
        "--until",
        "2026-01-01T00:00:00.000000002Z",
      ),
    ).toBe(records[2]! + "\n");
    expect(
      await logs(
        f.directory,
        run.id,
        "--since",
        "2026-01-01T00:00:00.100000000Z",
        "--until",
        "2026-01-01T00:00:00.1Z",
      ),
    ).toBe(records[4]! + "\n" + records[5]! + "\n");
    expect(
      await logs(
        f.directory,
        run.id,
        "--since",
        "2026-01-01T00:00:00.123456789012345678901234567891Z",
      ),
    ).toBe(records[7]! + "\n");
    expect(
      await logs(
        f.directory,
        run.id,
        "--until",
        "2026-01-01T00:00:00.123456789012345678901234567890Z",
      ),
    ).toBe(records.slice(0, 7).join("\n") + "\n");

    await expect(
      logs(
        f.directory,
        run.id,
        "--since",
        "2026-01-01T00:00:00.000000002Z",
        "--until",
        "2026-01-01T00:00:00.000000001Z",
      ),
    ).rejects.toThrow("--since must not be later than --until");
  });

  it("skips corrupt JSON, non-object roots and missing or invalid at values when time filtering", async () => {
    const f = state();
    const run = addRun(f);

    const rawRecords = [
      '{ "at" : "2026-01-01T00:00:01.000Z", "event" : "route", "message" : "MATCH spaced" }',
      "{not valid json",
      "null",
      "[]",
      '"2026-01-01T00:00:01.000Z"',
      "123",
      '{"event":"route","message":"missing at"}',
      '{"at":123,"event":"route","message":"numeric at"}',
      '{"at":null,"event":"route","message":"null at"}',
      '{"at":["2026-01-01T00:00:01.000Z"],"event":"route","message":"array at"}',
      '{"at":{"value":"2026-01-01T00:00:01.000Z"},"event":"route","message":"object at"}',
      '{"at":"","event":"route","message":"empty at"}',
      '{"at":"   ","event":"route","message":"blank at"}',
      '{"at":"not-a-time","event":"route","message":"invalid at"}',
      '{"at":"2026-01-01","event":"route","message":"date only at"}',
      '{"at":"2026-01-01T00:00:01","event":"route","message":"no timezone at"}',
      '{"at":"2026-02-30T00:00:01Z","event":"route","message":"invalid calendar at"}',
      '{"at":"2026-01-01T00:00:00.999Z","event":"route","message":"just before MATCH"}',
      entry("2026-01-01T00:00:01.000Z", "route", "MATCH valid inside"),
      '{"at":"2026-01-01T08:00:02+08:00","event":"output","message":"MATCH equivalent inside"}',
      '{"at":"2026-01-01T00:00:02.001Z","event":"route","message":"MATCH just after"}',
    ];
    const content = rawRecords.join("\n") + "\n";
    writeLog(f.directory, run.id, content);
    const since = "2026-01-01T00:00:01.000Z";
    const until = "2026-01-01T00:00:02.000Z";

    expect(await logs(f.directory, run.id, "--since", since, "--until", until)).toBe(
      [rawRecords[0], rawRecords[18], rawRecords[19]].join("\n") + "\n",
    );
    expect(
      await logs(f.directory, run.id, "--since", since, "--until", until, "--contains", "MATCH"),
    ).toBe([rawRecords[0], rawRecords[18], rawRecords[19]].join("\n") + "\n");
    expect(
      await logs(f.directory, run.id, "--since", since, "--until", until, "--event", "route"),
    ).toBe([rawRecords[0], rawRecords[18]].join("\n") + "\n");
    expect(
      await logs(
        f.directory,
        run.id,
        "--since",
        since,
        "--until",
        until,
        "--message",
        "equivalent",
      ),
    ).toBe(rawRecords[19]! + "\n");
    expect(await logs(f.directory, run.id, "--since", since, "--until", until, "--count")).toBe(
      "3\n",
    );
    expect(await logs(f.directory, run.id)).toBe(content);
  });

  it("intersects time with contains, event and message, then applies head, tail or count in any order", async () => {
    const f = state();
    const run = addRun(f);

    const records = [
      entry("2026-01-01T00:00:00.500Z", "route", "MATCH before window"),
      entry("2026-01-01T00:00:01.000Z", "route", "MATCH one"),
      entry("2026-01-01T00:00:01.500Z", "output", "MATCH two route body"),
      entry("2026-01-01T00:00:02.000Z", "route", "other body"),
      entry("2026-01-01T00:00:02.500Z", "route", "MATCH three"),
      entry("2026-01-01T00:00:03.000Z", "output", "MATCH four"),
      entry("2026-01-01T00:00:03.500Z", "route", "MATCH after window"),
    ];
    writeLog(f.directory, run.id, records.join("\n") + "\n");
    const since = "2026-01-01T00:00:01Z";
    const until = "2026-01-01T00:00:03Z";
    const window = ["--since", since, "--until", until];
    const route = ["--event", "route"];
    const matches = [...window, ...route, "--contains", "MATCH"];
    const query = (...args: string[]) => logs(f.directory, run.id, ...args);

    expect(await query(...window, ...route)).toBe(
      [records[1], records[3], records[4]].join("\n") + "\n",
    );
    expect(await query(...matches)).toBe([records[1], records[4]].join("\n") + "\n");
    expect(await query("--message", "one", ...matches)).toBe(records[1]! + "\n");
    expect(await query(...matches, "--head", "1")).toBe(records[1]! + "\n");
    expect(await query("--tail", "1", ...matches)).toBe(records[4]! + "\n");
    expect(
      await query(
        "--tail",
        "2",
        "--message",
        "MATCH",
        ...route,
        "--until",
        until,
        "--since",
        since,
      ),
    ).toBe([records[1], records[4]].join("\n") + "\n");
    expect(await query("--count", ...matches)).toBe("2\n");
    expect(await query(...window, "--contains", "absent", "--count")).toBe("0\n");
  });

  it("summarizes only records in the time window with other filters", async () => {
    const f = state();
    const run = addRun(f);

    const records = [
      entry("2026-01-01T00:00:00.000Z", "route", "outside before MATCH"),
      entry("2026-01-01T00:00:01.000Z", "route", "inside MATCH α"),
      entry("2026-01-01T00:00:01.500Z", "output", "inside MATCH β"),
      entry("2026-01-01T00:00:02.000Z", "route", "inside no marker"),
      entry("2026-01-01T00:00:02.500Z", "route", "inside MATCH γ"),
      entry("2026-01-01T00:00:03.500Z", "output", "outside after MATCH"),
      '{"at":"2026-01-01T00:00:01.000Z","event":"","message":"inside MATCH invalid event"}',
      '{"at":"2026-01-01T00:00:01.000Z","event":"route","message":',
      '{"at":"bad","event":"result","message":"inside MATCH invalid at"}',
    ];
    writeLog(f.directory, run.id, records.join("\n") + "\n");
    const args = ["--since", "2026-01-01T00:00:01Z", "--until", "2026-01-01T00:00:03Z"];

    expect(await logs(f.directory, run.id, "--event-summary", ...args)).toBe(
      '{"output":1,"route":3}\n',
    );
    expect(await logs(f.directory, run.id, "--contains", "MATCH", "--event-summary", ...args)).toBe(
      '{"output":1,"route":2}\n',
    );
    expect(
      await logs(f.directory, run.id, "--event-summary", "--message", "no marker", ...args),
    ).toBe('{"route":1}\n');
    expect(
      await logs(f.directory, run.id, "--since", "2030-01-01T00:00:00Z", "--event-summary"),
    ).toBe("{}\n");
  });
});
