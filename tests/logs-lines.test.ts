import { describe, expect, it } from "vitest";

import { addRun, entry, logs, state, writeLog } from "./helpers/logs.js";

const record = (second: number, message: string) => entry(second, "output", message);
describe("CLI logs records", () => {
  it("wires --contains to literal matching and preserves original records and order", async () => {
    const f = state();
    const target = addRun(f, "Target task");
    const other = addRun(f, "Other task");
    const records = [
      record(1, "alpha 普通日志"),
      record(2, "ERROR [x+y]*? (a|b) $ ^ {2}"),
      record(3, "error [x+y]*? (a|b) $ ^ {2}"),
      record(4, "中文事件 空格 定位"),
      record(5, "another ERROR line"),
    ];
    writeLog(f.directory, target.id, records.join("\n") + "\n");
    writeLog(f.directory, other.id, record(9, "ERROR OTHER TASK") + "\n");

    expect(await logs(f.directory, target.id, "--contains", "ERROR")).toBe(
      records[1]! + "\n" + records[4]! + "\n",
    );
    expect(await logs(f.directory, target.id, "--contains", "error")).toBe(records[2]! + "\n");
    expect(await logs(f.directory, target.id, "--contains", "中文事件 空格")).toBe(
      records[3]! + "\n",
    );
    expect(await logs(f.directory, target.id, "--contains", "[x+y]*? (a|b) $ ^ {2}")).toBe(
      records[1]! + "\n" + records[2]! + "\n",
    );
    expect(await logs(f.directory, target.id, "--contains", "nomatch")).toBe("");
  });

  it("returns all existing records when the log is short and keeps empty logs empty", async () => {
    const f = state();
    const run = addRun(f);
    writeLog(f.directory, run.id, "one\ntwo\n");

    expect(await logs(f.directory, run.id, "--tail", "1")).toBe("two\n");
    expect(await logs(f.directory, run.id, "--tail", "2")).toBe("one\ntwo\n");
    expect(await logs(f.directory, run.id, "--tail", "5")).toBe("one\ntwo\n");
    expect(await logs(f.directory, run.id, "--tail", "9007199254740991")).toBe("one\ntwo\n");

    writeLog(f.directory, run.id, "one\ntwo");
    expect(await logs(f.directory, run.id, "--tail", "1")).toBe("two");
    expect(await logs(f.directory, run.id, "--tail", "2")).toBe("one\ntwo");

    writeLog(f.directory, run.id, "");
    expect(await logs(f.directory, run.id, "--tail", "1")).toBe("");
    expect(await logs(f.directory, run.id)).toBe("");
  });

  it("prints only decimal record counts and filters with literal --contains", async () => {
    const f = state();
    const target = addRun(f, "Target task");
    const other = addRun(f, "Other task");
    const records = [
      record(1, "alpha 普通日志"),
      record(2, "ERROR ERROR duplicated"),
      record(3, "error lowercase"),
      record(4, "中文事件 命中 命中"),
      record(5, "ERROR [x+y]*? (a|b) $ ^ {2}"),
    ];
    writeLog(f.directory, target.id, records.join("\n") + "\n");
    writeLog(f.directory, other.id, record(9, "ERROR OTHER TASK") + "\n");

    expect(await logs(f.directory, target.id, "--count")).toBe("5\n");
    expect(await logs(f.directory, target.id, "--count", "--contains", "ERROR")).toBe("2\n");
    expect(await logs(f.directory, target.id, "--contains", "ERROR", "--count")).toBe("2\n");
    expect(await logs(f.directory, target.id, "--count", "--contains", "error")).toBe("1\n");
    expect(await logs(f.directory, target.id, "--count", "--contains", "中文事件 命中")).toBe(
      "1\n",
    );
    expect(
      await logs(f.directory, target.id, "--count", "--contains", "[x+y]*? (a|b) $ ^ {2}"),
    ).toBe("1\n");
    expect(await logs(f.directory, target.id, "--count", "--contains", "nomatch")).toBe("0\n");
  });

  it("counts empty logs, missing log files and a final record without newline", async () => {
    const f = state();
    const run = addRun(f);
    const missingLog = addRun(f);

    writeLog(f.directory, run.id, "");
    expect(await logs(f.directory, run.id, "--count")).toBe("0\n");
    expect(await logs(f.directory, run.id, "--count", "--contains", "MATCH")).toBe("0\n");
    expect(await logs(f.directory, run.id, "--count", "--tail", "1")).toBe("0\n");
    expect(await logs(f.directory, run.id, "--count", "--contains", "MATCH", "--tail", "2")).toBe(
      "0\n",
    );
    expect(await logs(f.directory, missingLog.id, "--count")).toBe("0\n");
    expect(await logs(f.directory, missingLog.id, "--count", "--contains", "MATCH")).toBe("0\n");
    expect(await logs(f.directory, missingLog.id, "--count", "--tail", "3")).toBe("0\n");

    writeLog(f.directory, run.id, "only record without newline");
    expect(await logs(f.directory, run.id, "--count")).toBe("1\n");
    expect(await logs(f.directory, run.id, "--count", "--contains", "without")).toBe("1\n");
    expect(await logs(f.directory, run.id, "--count", "--tail", "5")).toBe("1\n");

    const records = [record(1, "one"), record(2, "MATCH a"), record(3, "MATCH b MATCH")];
    writeLog(f.directory, run.id, records.join("\n"));
    expect(await logs(f.directory, run.id, "--count")).toBe("3\n");
    expect(await logs(f.directory, run.id, "--count", "--contains", "MATCH")).toBe("2\n");
    expect(await logs(f.directory, run.id, "--count", "--contains", "MATCH", "--tail", "1")).toBe(
      "1\n",
    );
    expect(await logs(f.directory, run.id, "--count", "--tail", "2")).toBe("2\n");
    expect(await logs(f.directory, run.id, "--contains", "MATCH", "--tail", "1")).toBe(records[2]!);
  });

  it("filters before selecting the first or last matching lines and counting them", async () => {
    const f = state();
    const run = addRun(f);
    const rows = ["skip", "MATCH one", "skip", "MATCH two", "MATCH three", "skip"].map((s, i) =>
      record(i, s),
    );
    writeLog(f.directory, run.id, rows.join("\n") + "\n");
    const args = ["--contains", "MATCH"];
    for (const [flag, expected] of [
      ["--head", [rows[1], rows[3]]],
      ["--tail", [rows[3], rows[4]]],
    ] as const) {
      const limit = [flag, "2"];
      const output = expected.join("\n") + "\n";
      expect(await logs(f.directory, run.id, ...args, ...limit)).toBe(output);
      expect(await logs(f.directory, run.id, ...limit, ...args)).toBe(output);
      expect(await logs(f.directory, run.id, ...args, ...limit, "--count")).toBe("2\n");
      expect(await logs(f.directory, run.id, "--count", flag, "9", ...args)).toBe("3\n");
      expect(await logs(f.directory, run.id, flag, String(Number.MAX_SAFE_INTEGER), ...args)).toBe(
        [rows[1], rows[3], rows[4]].join("\n") + "\n",
      );
    }
  });
});
