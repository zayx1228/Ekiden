import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, it } from "vitest";

import { manageLoginRecovery } from "../src/cruise-login.js";

it.runIf(process.platform === "win32")(
  "sets up and removes only the selected Windows login shortcut in a temporary directory",
  () => {
    const folder = mkdtempSync(join(tmpdir(), "ekiden-shortcuts-"));
    const state = join(folder, "巡航 & state");
    const entry = join(folder, "two words", "cli.js");
    const manage = (action: "install" | "uninstall" | "status", path = entry) =>
      manageLoginRecovery(action, path, state, folder);
    try {
      expect(manage("status")).toMatch(/^Disabled/);
      expect(() => manage("install", "src/cli.ts")).toThrow(/built CLI/);
      expect(manage("install")).toMatch(/^Enabled/);
      expect(manage("status")).toMatch(/^Enabled/);
      expect(manage("status", join(folder, "different.js"))).toMatch(/^Outdated/);
      expect(manage("install")).toMatch(/^Enabled/);
      expect(readdirSync(folder)).toEqual([
        expect.stringMatching(/^Ekiden Recovery [a-f0-9]{12}\.lnk$/),
      ]);
      expect(manage("uninstall")).toMatch(/^Disabled/);
      expect(readdirSync(folder)).toEqual([]);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  },
  60000,
);
