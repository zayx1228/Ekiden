import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  checkUpdate,
  compareRelease,
  dataOverview,
  guideEntry,
  releaseUrl,
} from "../src/desktop/about.js";
import { buildLabel, updateText } from "../src/desktop/about-view.js";
import { findExecutable, runCommand } from "../src/process.js";
import { setLanguage } from "../src/i18n.js";
import { releaseData, releaseNotes } from "../scripts/publish-desktop.js";

vi.mock("../src/process.js", () => ({ findExecutable: vi.fn(), runCommand: vi.fn() }));
const build = { ...releaseData(), number: 13, revision: "a".repeat(40), platform: "win32 x64" };
const publicBuild = { ...build, edition: "public" as const };
const previousBuild = { ...build, edition: "private" as const };
afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  setLanguage("zh-CN", "zh-CN");
});
function release(n = 13, version = build.version) {
  return {
    name: `Ekiden v${version} · #${n} · aaaaaaaaaaaa`,
    tag_name: `desktop-${n}-aaaaaaaaaaaa`,
    target_commitish: build.revision,
    draft: false,
    prerelease: false,
    author: { login: "github-actions[bot]" },
    body: releaseNotes(String(n), build.revision, { ...build, version }),
    assets: [
      "Ekiden-windows-x64-setup.exe",
      "Ekiden-windows-x64.zip",
      "Ekiden-macos-arm64.zip",
      "SHA256SUMS",
      "FFmpeg-source.tar.gz",
      "Windows-installer-source.tar.gz",
    ].map((name) => ({
      name,
      state: "uploaded",
      size: 123,
    })),
  };
}

it("matches build numbers, handles a local checkout and rejects broken or inconsistent releases", () => {
  expect(compareRelease(build, release(12)).status).toBe("ahead");
  expect(compareRelease(build, release()).status).toBe("current");
  expect(compareRelease(build, release(100)).status).toBe("available");
  expect(compareRelease({ ...releaseData(), platform: "win32 x64" }, release()).status).toBe(
    "local",
  );
  for (const patch of [
    { draft: true },
    { prerelease: true },
    { body: "unrelated" },
    { tag_name: "desktop-99-aaaaaaaaaaaa" },
    { assets: release().assets.slice(1) },
    { assets: [...release().assets, release().assets[0]] },
    { assets: [...release().assets.slice(1), { ...release().assets[0], size: 0 }] },
    { assets: [...release().assets.slice(1), { ...release().assets[0], state: "pending" }] },
    { author: { login: "other" } },
    { target_commitish: "b".repeat(40) },
    { name: "run me" },
    { name: "Ekiden #13 · aaaaaaaaaaaa" },
  ]) {
    expect(compareRelease(build, { ...release(), ...patch })).toEqual({ status: "invalid" });
  }
  expect(compareRelease({ ...build, revision: "b".repeat(40) }, release()).status).toBe("invalid");
  expect(compareRelease({ ...build, version: "999.0.0" }, release()).status).toBe("invalid");
  expect(buildLabel(build, false)).toBe("v" + build.version + " · #13 · aaaaaaaaaaaa");
  expect(buildLabel(build)).toBe("v" + build.version + " · #13 · aaaaaaaaaaaa · win32 x64");
  expect(updateText(compareRelease(build, release(14)))).toContain("#14");
});

it("uses semantic versions before per-repository run numbers and handles a channel change", () => {
  const installed = { ...previousBuild, number: 27, version: "0.6.0" };
  expect(compareRelease(installed, release(1, "0.7.0")).status).toBe("available");
  expect(compareRelease(installed, release(27, "0.7.0")).status).toBe("available");
  expect(compareRelease(installed, release(1, "0.6.0")).status).toBe("other-edition");
  expect(compareRelease(installed, release(44, "0.6.0")).status).toBe("other-edition");
  expect(compareRelease(installed, release(300, "0.5.9")).status).toBe("ahead");
  const sameChannel = { ...publicBuild, number: 27, version: "0.6.0" };
  expect(compareRelease(sameChannel, release(14, "0.10.0")).status).toBe("available");
  expect(compareRelease(sameChannel, release(40, "0.5.9")).status).toBe("ahead");
  expect(compareRelease(sameChannel, release(28, "0.6.0")).status).toBe("available");
  expect(compareRelease(sameChannel, release(29, "0.06.0")).status).toBe("invalid");
  expect(compareRelease(sameChannel, release(29, "0.99999999999999999.0")).status).toBe("invalid");
});

it("requires all public downloads even for older installations and incomplete notes", () => {
  const current = release();
  for (const asset of current.assets) {
    const missing = {
      ...current,
      assets: current.assets.filter((item) => item !== asset),
      body: current.body.replaceAll(asset.name, ""),
    };
    expect(compareRelease(publicBuild, missing).status).toBe("invalid");
    expect(compareRelease(previousBuild, missing).status).toBe("invalid");
  }
});

it.each([publicBuild, previousBuild])(
  "checks a fixed public URL anonymously for a $edition installation",
  async (installed) => {
    const network = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({
        ...release(14),
        html_url: "file:///wrong",
        url: "https://invalid.example/",
      }),
    );
    vi.stubGlobal("fetch", network);
    const signal = AbortSignal.timeout(1000);
    expect(releaseUrl).toBe("https://github.com/zayx1228/Ekiden/releases/latest");
    expect(await checkUpdate(installed, signal)).toEqual({
      status: installed.edition === "public" ? "available" : "other-edition",
      number: 14,
      version: build.version,
    });
    expect(network).toHaveBeenCalledExactlyOnceWith(
      "https://api.github.com/repos/zayx1228/Ekiden/releases/latest",
      {
        headers: { accept: "application/vnd.github+json", "user-agent": "Ekiden" },
        credentials: "omit",
        redirect: "error",
        signal,
      },
    );
    expect(findExecutable).not.toHaveBeenCalled();
    expect(runCommand).not.toHaveBeenCalled();
  },
);

it("never falls back to credentials for malformed responses, missing public releases, limits or outages", async () => {
  const network = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", network);
  const query = () => checkUpdate(publicBuild, AbortSignal.timeout(1000));
  for (const [status, expected] of [
    [404, "unpublished"],
    [429, "rate-limited"],
    [403, "unavailable"],
    [503, "unavailable"],
  ] as const) {
    network.mockResolvedValueOnce(new Response("private server text", { status }));
    expect(await query()).toEqual({ status: expected });
  }
  network.mockResolvedValueOnce(
    new Response("", { status: 403, headers: { "x-ratelimit-remaining": "0" } }),
  );
  expect(await query()).toEqual({ status: "rate-limited" });
  for (const response of [
    new Response("private server text"),
    Response.json({ ...release(), body: "<!-- ekiden-desktop -->" }),
    Response.json({ ...release(), body: release(14).body }),
    Response.json(release(), { headers: { "content-length": "262145" } }),
    new Response(JSON.stringify(release()) + " ".repeat(256 * 1024)),
    new Response(null),
  ]) {
    network.mockResolvedValueOnce(response);
    expect(await query()).toEqual({ status: "invalid" });
  }
  network.mockRejectedValueOnce(new Error("private server text"));
  expect(await query()).toEqual({ status: "unavailable" });
  expect(findExecutable).not.toHaveBeenCalled();
  expect(runCommand).not.toHaveBeenCalled();
});

it("honors cancellation before a request and while downloading metadata", async () => {
  const controller = new AbortController();
  const network = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
    expect(init?.signal).toBe(controller.signal);
    controller.abort(new DOMException("test", "TimeoutError"));
    return Response.json(release());
  });
  vi.stubGlobal("fetch", network);
  expect(await checkUpdate(publicBuild, AbortSignal.abort())).toEqual({ status: "unavailable" });
  expect(await checkUpdate(previousBuild, AbortSignal.abort())).toEqual({ status: "unavailable" });
  expect(network).not.toHaveBeenCalled();
  expect(findExecutable).not.toHaveBeenCalled();
  expect(await checkUpdate(publicBuild, controller.signal)).toEqual({ status: "timeout" });
});

it("explains anonymous update checks in either language", () => {
  for (const language of ["zh-CN", "en"] as const) {
    setLanguage(language, "en");
    expect(updateText()).toContain(language === "en" ? "No sign-in needed" : "无需登录");
    expect(updateText({ status: "unavailable" })).not.toContain("CLI");
    expect(updateText({ status: "rate-limited" })).toContain("GitHub");
  }
});

it("exposes only fixed local resources and database totals without account names or chat contents", async () => {
  expect(guideEntry("manual", "en")).toBe("index.html");
  expect(guideEntry("setup", "en")).toBe("docs/guide/quickstart.html");
  expect(guideEntry("setup", "zh-CN")).toBe("docs/guide/quickstart.zh-CN.html");
  expect(guideEntry("privacy", "zh-CN")).toBe("PRIVACY.zh-CN.html");
  expect(guideEntry("licenses", "en")).toBe("docs/guide/licenses.html");
  expect(guideEntry("licenses", "zh-CN")).toBe("docs/guide/licenses.zh-CN.html");
  for (const input of ["../file", "https://other.example", "__proto__", {}, null])
    expect(() => guideEntry(input, "en")).toThrow();
  const dir = mkdtempSync(join(tmpdir(), "ekiden-summary-"));
  try {
    writeFileSync(join(dir, "runs.sqlite"), "never-send");
    writeFileSync(join(dir, "runs.sqlite-wal"), "data");
    const overview = await dataOverview(dir, {
      codex: { automatic: true, order: [{ id: "codex", label: "private account" }] },
    });
    expect(overview).toEqual({
      directory: dir,
      databaseBytes: 14,
      accounts: [{ provider: "codex", count: 1, automatic: true }],
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
