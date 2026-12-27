import { describe, expect, it } from "vitest";

import { getRuntimeInfo } from "../src/env.js";

describe("getRuntimeInfo", () => {
  it("reports the current Node.js runtime", () => {
    const runtime = getRuntimeInfo();

    expect(runtime.nodeVersion).toBe(process.version);
    expect(runtime.isLts).toBe(Boolean(process.release.lts));
  });

  it("opens an in-memory SQLite database", () => {
    expect(getRuntimeInfo().sqliteAvailable).toBe(true);
  });
});
