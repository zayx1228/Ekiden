import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { addRun, entry, logPath, logs, state, writeLog } from "./helpers/logs.js";

describe("CLI logs --event", () => {
  it("matches the exact union of event names once, in file order", async () => {
    const f = state();
    const target = addRun(f, "Target task");
    const other = addRun(f, "Other task");
    const records = [
      entry(1, "route", "route selected"),
      entry(2, "output", "route appears only in this body"),
      entry(3, "reconnect", "retrying after reset"),
      entry(4, "Route", "different case"),
      entry(5, "result", "execution finished"),
      entry(6, "route", "route again"),
      entry(7, "result", "result again"),
    ];
    writeLog(f.directory, target.id, records.join("\n") + "\n");
    writeLog(f.directory, other.id, entry(9, "route", "OTHER TASK SHOULD NOT APPEAR") + "\n");

    const union = [records[0], records[2], records[4], records[5], records[6]].join("\n") + "\n";
    expect(
      await logs(
        f.directory,
        target.id,
        "--event",
        "route",
        "--event",
        "reconnect",
        "--event",
        "result",
      ),
    ).toBe(union);
    expect(
      await logs(
        f.directory,
        target.id,
        "--event",
        "result",
        "--event",
        "route",
        "--event",
        "reconnect",
      ),
    ).toBe(union);
    expect(
      await logs(
        f.directory,
        target.id,
        "--event",
        "route",
        "--event",
        "result",
        "--event",
        "route",
        "--event",
        "result",
      ),
    ).toBe([records[0], records[4], records[5], records[6]].join("\n") + "\n");
    expect(await logs(f.directory, target.id, "--event", "Route", "--event", "ROUTE")).toBe(
      records[3]! + "\n",
    );
    expect(await logs(f.directory, target.id, "--event", "route", "--event", "missing")).toBe(
      [records[0], records[5]].join("\n") + "\n",
    );
    expect(
      await logs(f.directory, target.id, "--event", "route", "--event", "result", "--count"),
    ).toBe("4\n");
    expect(await logs(f.directory, target.id, "--event", "route")).toBe(
      [records[0], records[5]].join("\n") + "\n",
    );
    expect(await logs(f.directory, target.id)).toBe(records.join("\n") + "\n");
    expect(f.store.logs(target.id, undefined, undefined, undefined, ["route", "result"])).toBe(
      [records[0], records[4], records[5], records[6]].join("\n") + "\n",
    );
    expect(
      f.store.logCount(target.id, undefined, undefined, undefined, ["result", "route", "result"]),
    ).toBe(4);

    expect(await logs(f.directory, target.id, "--event", "ROUTE")).toBe("");
    expect(await logs(f.directory, target.id, "--count", "--event", "missing")).toBe("0\n");
  });
  it("reads real persisted store.log entries without changing the log write format", async () => {
    const f = state();
    const run = addRun(f);

    f.store.log(run.id, { event: "route", message: "routed to worker" });
    f.store.log(run.id, { event: "output", message: "route mentioned in output body" });
    f.store.log(run.id, { event: "reconnect", message: "session reset" });
    f.store.log(run.id, { event: "result", message: "completed" });

    const raw = readFileSync(logPath(f.directory, run.id), "utf8");
    const lines = raw.trimEnd().split("\n");
    expect(lines).toHaveLength(4);
    for (const line of lines) {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      expect(Object.keys(parsed)).toEqual(["at", "event", "message"]);
    }

    expect(await logs(f.directory, run.id, "--event", "route")).toBe(lines[0]! + "\n");
    expect(await logs(f.directory, run.id, "--event", "reconnect")).toBe(lines[2]! + "\n");
    expect(await logs(f.directory, run.id, "--event", "result")).toBe(lines[3]! + "\n");
    expect(await logs(f.directory, run.id, "--event", "route", "--count")).toBe("1\n");
    expect(f.store.logs(run.id, undefined, undefined, undefined, "route")).toBe(lines[0]! + "\n");
    expect(readFileSync(logPath(f.directory, run.id), "utf8")).toBe(raw);
  });

  it("intersects repeated event unions with contains, message, since and until before head, tail and count", async () => {
    const f = state();
    const run = addRun(f);

    const records = [
      entry(1, "route", "start MATCH"),
      entry(2, "reconnect", 'say "hi" MATCH'),
      entry(3, "result", "done keep"),
      entry(4, "route", "late MATCH"),
      entry(5, "output", "route MATCH"),
      entry(6, "result", 'say "hi" end'),
    ];
    writeLog(f.directory, run.id, records.join("\n") + "\n");
    const events = ["--event", "route", "--event", "reconnect", "--event", "result"];

    const query = (...args: string[]) => logs(f.directory, run.id, ...args);
    const matching = [...events, "--message", "MATCH"];
    const since = "2026-01-01T00:00:02Z";
    const until = "2026-01-01T00:00:04Z";

    expect(await query(...matching)).toBe([records[0], records[1], records[3]].join("\n") + "\n");
    expect(await query("--message", 'say "hi"', ...events)).toBe(
      [records[1], records[5]].join("\n") + "\n",
    );
    expect(await query(...events, "--contains", 'say "hi"')).toBe("");
    expect(await query(...events, "--message", "MATCH", "--contains", "late")).toBe(
      records[3]! + "\n",
    );
    expect(
      await query(
        "--until",
        until,
        "--event",
        "result",
        "--since",
        since,
        "--event",
        "route",
        "--event",
        "reconnect",
      ),
    ).toBe([records[1], records[2], records[3]].join("\n") + "\n");
    expect(await query(...matching, "--since", since, "--until", until)).toBe(
      [records[1], records[3]].join("\n") + "\n",
    );
    expect(await query("--head", "2", ...matching)).toBe(
      [records[0], records[1]].join("\n") + "\n",
    );
    expect(await query(...matching, "--tail", "2")).toBe(
      [records[1], records[3]].join("\n") + "\n",
    );
    expect(await query(...matching, "--count")).toBe("3\n");
    expect(await query("--count", "--head", "2", ...matching)).toBe("2\n");
    expect(await query("--tail", "2", ...matching, "--count")).toBe("2\n");
  });

  it("skips corrupt JSON, missing event and invalid event fields while preserving raw matched records", async () => {
    const f = state();
    const run = addRun(f);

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
      "null",
      "[]",
      '"route"',
      "123",
      entry(6, "route", "second MATCH"),
      entry(7, "output", "route only in output body MATCH"),
    ];
    const content = rawRecords.join("\n") + "\n";
    writeLog(f.directory, run.id, content);

    expect(await logs(f.directory, run.id, "--event", "route")).toBe(
      [rawRecords[0], rawRecords[14]].join("\n") + "\n",
    );
    expect(await logs(f.directory, run.id, "--event", "route", "--contains", "MATCH")).toBe(
      rawRecords[14]! + "\n",
    );
    expect(await logs(f.directory, run.id, "--event", "route", "--head", "1")).toBe(
      rawRecords[0]! + "\n",
    );
    expect(await logs(f.directory, run.id, "--event", "route", "--tail", "1")).toBe(
      rawRecords[14]! + "\n",
    );
    expect(await logs(f.directory, run.id, "--event", "route", "--count")).toBe("2\n");
    expect(await logs(f.directory, run.id, "--event", "route", "--event", "output")).toBe(
      [rawRecords[0], rawRecords[14], rawRecords[15]].join("\n") + "\n",
    );
    expect(
      await logs(f.directory, run.id, "--event", "route", "--contains", "MATCH", "--count"),
    ).toBe("1\n");
    expect(await logs(f.directory, run.id, "--event", "output", "--tail", "1")).toBe(
      rawRecords[15]! + "\n",
    );

    expect(await logs(f.directory, run.id)).toBe(content);
    expect(await logs(f.directory, run.id, "--tail", "2")).toBe(
      [rawRecords[14], rawRecords[15]].join("\n") + "\n",
    );
    expect(await logs(f.directory, run.id, "--contains", "MATCH")).toBe(
      [rawRecords[14], rawRecords[15]].join("\n") + "\n",
    );
    expect(await logs(f.directory, run.id, "--count")).toBe(rawRecords.length + "\n");
  });

  it("preserves the final line without a newline in both directions", async () => {
    const f = state();
    const run = addRun(f);
    const records = [
      entry(1, "route", "first"),
      entry(2, "output", "ignored"),
      entry(3, "route", "last no newline"),
    ];
    writeLog(f.directory, run.id, records.join("\n"));
    expect(await logs(f.directory, run.id, "--event", "route")).toBe(
      records[0]! + "\n" + records[2]!,
    );
    expect(await logs(f.directory, run.id, "--event", "route", "--head", "2")).toBe(
      records[0]! + "\n" + records[2]!,
    );
    expect(await logs(f.directory, run.id, "--event", "route", "--head", "1")).toBe(
      records[0]! + "\n",
    );
    expect(await logs(f.directory, run.id, "--event", "route", "--tail", "2")).toBe(
      records[0]! + "\n" + records[2]!,
    );
    expect(await logs(f.directory, run.id, "--event", "route", "--tail", "1")).toBe(records[2]!);
    expect(await logs(f.directory, run.id, "--event", "route", "--count")).toBe("2\n");
    expect(await logs(f.directory, run.id, "--event", "route", "--tail", "1", "--count")).toBe(
      "1\n",
    );
  });
});
