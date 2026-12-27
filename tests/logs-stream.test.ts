import { readSync } from "node:fs";

import { expect, it, vi } from "vitest";

import { addRun, entry, logs, state, writeLog } from "./helpers/logs.js";

vi.mock("node:fs", async (load) => {
  const fs = await load<{ readSync: typeof readSync }>();
  return { ...fs, readSync: vi.fn(fs.readSync) };
});

function bytesRead() {
  return vi.mocked(readSync).mock.results.reduce((bytes, result) => bytes + result.value, 0);
}

it("keeps multi-byte UTF-8 records intact across chunks in both directions", async () => {
  const f = state();
  const run = addRun(f);
  const long = entry(2, "输出", "长".repeat(100_000) + "命中");
  const content =
    entry(1, "start", "before") + "\n" + long + "\n" + entry(3, "输出", "last without newline");
  writeLog(f.directory, run.id, content);
  const query = (...args: string[]) => logs(f.directory, run.id, ...args);
  const filters = [
    "--contains",
    "命中",
    "--event",
    "输出",
    "--message",
    "长命中",
    "--since",
    "2026-01-01T00:00:02Z",
  ];
  expect(await query("--head", "1", ...filters)).toBe(long + "\n");
  expect(await query("--tail", "1", ...filters)).toBe(long + "\n");
  expect(await query("--count", ...filters)).toBe("1\n");
  expect(await query("--count")).toBe("3\n");

  vi.mocked(readSync).mockClear();
  expect(await query("--event-summary")).toBe('{"start":1,"输出":2}\n');
  expect(bytesRead()).toBe(Buffer.byteLength(content));
});

it("stops scanning when enough matches are found, including for counts", async () => {
  const f = state();
  const run = addRun(f);
  const rows = Array.from({ length: 4000 }, (_, i) => entry(1, "output", "x".repeat(120) + i));
  rows[1000] = entry(2, "route", "命中 one");
  rows[2000] = entry(3, "result", "命中 two");
  rows[3998] = entry(4, "route", "命中 three");
  rows[3999] = entry(5, "result", "命中 four");
  const content = rows.join("\n") + "\n";
  writeLog(f.directory, run.id, content);

  for (const [flag, first, second] of [
    ["--head", 1000, 2000],
    ["--tail", 3998, 3999],
  ] as const) {
    const args = [
      flag,
      "2",
      "--event",
      "result",
      "--event",
      "route",
      "--message",
      "命中",
      "--since",
      "2026-01-01T00:00:02Z",
    ];
    for (const count of [true, false]) {
      vi.mocked(readSync).mockClear();
      const output = await logs(f.directory, run.id, ...args, ...(count ? ["--count"] : []));
      expect(output).toBe(count ? "2\n" : rows[first] + "\n" + rows[second] + "\n");
      expect(bytesRead()).toBeGreaterThan(0);
      expect(bytesRead()).toBeLessThan(Buffer.byteLength(content));
      if (flag === "--tail") expect(bytesRead()).toBeLessThanOrEqual(64 * 1024);
    }
  }
});
