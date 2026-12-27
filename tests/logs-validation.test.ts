import { existsSync } from "node:fs";
import { join } from "node:path";

import { afterEach, expect, it, vi } from "vitest";

import { Store } from "../src/store.js";
import { addRun, logs, state, tempRoot } from "./helpers/logs.js";

afterEach(() => vi.restoreAllMocks());

it("rejects invalid limits, filters and incompatible flags before opening state", async () => {
  const directory = join(tempRoot(), "absent");
  const open = vi.spyOn(Store, "openReadOnly");
  const query = (...args: string[]) => logs(directory, "missing", ...args);

  for (const flag of ["--head", "--tail"]) {
    for (const value of [
      "0",
      "-1",
      "-1.5",
      "1.5",
      "abc",
      "",
      " 1",
      "+1",
      "1e3",
      "9007199254740992",
      "999999999999999999999999",
    ]) {
      await expect(query(flag, value)).rejects.toThrow(flag + " must be a positive safe integer");
    }
  }
  await expect(query("--head", "1", "--tail", "2")).rejects.toThrow(
    "--head and --tail are mutually exclusive",
  );
  for (const flag of ["--event", "--message", "--contains"]) {
    for (const value of ["", " ", "\t\n", "\u3000"]) {
      await expect(query(flag, value)).rejects.toThrow(flag + " must not be empty or whitespace");
    }
  }
  await expect(query("--event", "route", "--event", " ", "--count")).rejects.toThrow(
    "--event must not be empty or whitespace",
  );
  await expect(query("--event", "", "--event", "result")).rejects.toThrow(
    "--event must not be empty or whitespace",
  );

  for (const args of [["--event", "route"], ["--count"], ["--head", "1"], ["--tail", "1"]]) {
    const error = "--event-summary cannot be combined with " + args[0];
    await expect(query("--event-summary", ...args)).rejects.toThrow(error);
    await expect(query(...args, "--event-summary")).rejects.toThrow(error);
  }
  expect(open).not.toHaveBeenCalled();
  expect(existsSync(directory)).toBe(false);
});

it("rejects ambiguous timestamps and reversed bounds before opening state", async () => {
  const directory = join(tempRoot(), "absent");
  const open = vi.spyOn(Store, "openReadOnly");

  for (const [option, value] of [
    ["--since", ""],
    ["--since", " "],
    ["--since", "\t\n"],
    ["--since", "\u3000"],
    ["--until", ""],
    ["--until", "   "],
    ["--since", "not-a-time"],
    ["--since", "2026-01-01"],
    ["--since", "2026-01-01T00:00:00"],
    ["--until", "2026-01-01T00:00:00.000"],
    ["--since", "2026-02-30T00:00:00Z"],
    ["--until", "2026-13-01T00:00:00Z"],
    ["--since", "2026-01-01T24:00:00Z"],
    ["--since", "2026-01-01T00:60:00Z"],
    ["--since", "2026-01-01T00:00:60Z"],
    ["--since", "2026-01-01T00:00:00+24:00"],
    ["--until", "2026-01-01T00:00:00+08:60"],
    ["--since", " 2026-01-01T00:00:00Z "],
    ["--since", "2026-01-01 00:00:00Z"],
  ] as const) {
    const expected = `${option} ${value.trim() === "" ? "must not be empty or whitespace" : "must be a valid ISO 8601 timestamp with an explicit timezone"}`;

    await expect(logs(directory, "missing", option, value)).rejects.toThrow(expected);
  }
  for (const args of [
    ["--since", "2026-01-01T00:00:02Z", "--until", "2026-01-01T00:00:01Z"],
    ["--until", "2026-01-01T08:00:00+08:00", "--since", "2026-01-01T00:00:00.001Z"],
  ])
    await expect(logs(directory, "missing", ...args)).rejects.toThrow(
      "--since must not be later than --until",
    );
  expect(open).not.toHaveBeenCalled();
  expect(existsSync(directory)).toBe(false);
});

it("validates direct store calls even when the CLI is bypassed", () => {
  const f = state();
  const run = addRun(f);
  expect(() => f.store.logs(run.id, 0)).toThrow("Log tail must be a positive safe integer");
  expect(() => f.store.logCount(run.id, undefined, " ")).toThrow(
    "Log contains must not be empty or whitespace",
  );
  expect(() => f.store.logs(run.id, 1, undefined, 1)).toThrow(
    "Log head and tail cannot be used together",
  );
  expect(() => f.store.logs(run.id, undefined, undefined, 0)).toThrow(
    "Log head must be a positive safe integer",
  );
  expect(() => f.store.logCount(run.id, undefined, undefined, 0)).toThrow(
    "Log head must be a positive safe integer",
  );

  expect(() => f.store.logs(run.id, undefined, undefined, undefined, ["route", "  "])).toThrow(
    "Log event must not be empty or whitespace",
  );
  expect(() => f.store.logCount(run.id, undefined, undefined, undefined, ["", "route"])).toThrow(
    "Log event must not be empty or whitespace",
  );

  expect(() => f.store.logs(run.id, undefined, undefined, undefined, undefined, "")).toThrow(
    "Log message must not be empty or whitespace",
  );
  expect(() => f.store.logCount(run.id, undefined, undefined, undefined, undefined, "  ")).toThrow(
    "Log message must not be empty or whitespace",
  );

  expect(() =>
    f.store.logs(run.id, undefined, undefined, undefined, undefined, undefined, "  "),
  ).toThrow("Log since must not be empty or whitespace");
  expect(() =>
    f.store.logCount(
      run.id,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      "bad",
    ),
  ).toThrow("Log until must be a valid ISO 8601 timestamp with an explicit timezone");
  expect(() =>
    f.store.logEventSummary(
      run.id,
      undefined,
      undefined,
      "2026-01-01T00:00:02Z",
      "2026-01-01T00:00:01Z",
    ),
  ).toThrow("Log since must not be later than log until");
});
