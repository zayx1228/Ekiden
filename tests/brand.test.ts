import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, it, vi } from "vitest";

import { BRAND, binaryOverride } from "../src/brand.js";
import { existingConfig, optionsSchema, projectConfigPath, readConfig } from "../src/config.js";
import { stateDirectory } from "../src/runtime.js";

const temp = () => mkdtempSync(join(tmpdir(), "ekiden-brand-"));

afterEach(() => vi.unstubAllEnvs());

it("keeps the Ekiden CLI, application identity and shipped UI in sync", () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  expect(BRAND).toEqual({ id: "ekiden", label: "Ekiden", appId: "dev.ekiden.desktop" });
  expect(manifest.name).toBe(BRAND.id);
  expect(manifest.bin).toEqual({ ekiden: "./dist/cli.js" });
  expect(manifest.build).toMatchObject({ appId: BRAND.appId, productName: BRAND.label });
  const html = readFileSync(new URL("../desktop/index.html", import.meta.url), "utf8");
  expect(html).toContain("<title>" + BRAND.label + "</title>");
  for (const name of ["mark.svg", "icon.png", "icon.icns"]) {
    expect(readFileSync(new URL("../desktop/" + name, import.meta.url)).length).toBeGreaterThan(0);
  }
});

it("identifies integrations with distinct text badges in the desktop and web sprite", () => {
  const sprite = readFileSync("desktop/agent-marks.svg", "utf8");
  const badges = [...sprite.matchAll(/<symbol id="([^"]+)"[^>]*>([\s\S]*?)<\/symbol>/g)];
  expect(badges.length).toBeGreaterThan(0);
  const labels = badges.map(([, id, content]) => {
    const label = content?.match(/<text [^>]+>([A-Z]{2})<\/text>/)?.[1];
    expect(label, id).toBeDefined();
    return label;
  });
  expect(new Set(labels).size).toBe(badges.length);
});

it("accepts retired project options without changing current quota policy", () => {
  const config = { goExtraUsageDisabled: false, allowUnknownGoQuota: true, timeoutSeconds: 1200 };
  expect(optionsSchema.parse({ config })).toEqual(
    optionsSchema.parse({ config: { timeoutSeconds: 1200 } }),
  );
  expect(() => optionsSchema.parse({ config: { ...config, unknownSetting: true } })).toThrow();
});

it("only loads ekiden.json by default and respects an explicit config path", () => {
  const cwd = temp();
  try {
    const current = join(cwd, "ekiden.json");
    const custom = join(cwd, "custom.json");
    writeFileSync(custom, JSON.stringify({ allowUnknownQuota: true, timeoutSeconds: 600 }));
    expect(projectConfigPath(cwd)).toBe(current);
    expect(readConfig(cwd).allowUnknownQuota).toBe(false);
    expect(existingConfig(cwd).settings.timeoutSeconds).toBeUndefined();
    writeFileSync(current, JSON.stringify({ timeoutSeconds: 120 }));
    expect(projectConfigPath(cwd)).toBe(current);
    expect(existingConfig(cwd).settings.timeoutSeconds).toBe(120);
    expect(readConfig(cwd).allowUnknownQuota).toBe(false);
    expect(readConfig(cwd, custom).allowUnknownQuota).toBe(true);
    writeFileSync(current, "{");
    expect(() => readConfig(cwd)).toThrow();
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
});

it("resolves explicit state directories before the environment and platform default", () => {
  const base = tmpdir();
  vi.stubEnv("EKIDEN_STATE_DIR", undefined);
  vi.stubEnv(process.platform === "win32" ? "LOCALAPPDATA" : "XDG_STATE_HOME", base);
  expect(stateDirectory()).toBe(join(base, "ekiden"));
  vi.stubEnv("EKIDEN_STATE_DIR", join(base, "shared"));
  expect(stateDirectory()).toBe(join(base, "shared"));
  expect(stateDirectory(join(base, "private"))).toBe(join(base, "private"));
});

it("resolves only the requested agent's Ekiden binary override", () => {
  const env = { EKIDEN_CODEX_BIN: " custom codex ", OPENCODE_BIN: "other" };
  expect(binaryOverride("codex", env)).toBe("custom codex");
  expect(binaryOverride("opencode", env)).toBeUndefined();
});
