import { hash } from "node:crypto";
import { testRepository } from "./helpers/cruise-repository.js";
import { expect, it, vi } from "vitest";

import {
  planDesktop,
  publishDesktop,
  releaseData,
  releaseNotes,
} from "../scripts/publish-desktop.js";

const version = releaseData().version;
const payloads = [
  "Ekiden-windows-x64-setup.exe",
  "Ekiden-windows-x64.zip",
  "Ekiden-macos-arm64.zip",
  "FFmpeg-source.tar.gz",
  "Windows-installer-source.tar.gz",
];
const checksum = (text: string) => "sha256:" + hash("sha256", text);
const manifest = (names: string[]) =>
  names.map((name) => hash("sha256", name) + "  " + name + "\n").join("");
const digests = new Map(payloads.map((name) => [name, checksum(name)] as const));
digests.set("SHA256SUMS", checksum(manifest(payloads)));

function build(
  id: number,
  product = "0.0." + id,
  sha = id.toString(16).padStart(12, "0").padEnd(40, "0"),
) {
  return {
    id,
    name: "Ekiden " + (product ? "v" + product + " · " : "") + "#" + id + " · " + sha.slice(0, 12),
    tag_name: `desktop-${id}-${sha.slice(0, 12)}`,
    target_commitish: sha,
    body:
      "<!-- ekiden-desktop -->\n\n" +
      (product ? "Ekiden v" + product + " · #" + id + " · " : "") +
      "main · " +
      sha,
    author: { login: "github-actions[bot]" },
    draft: false,
    prerelease: false,
    assets: Array.from(digests, ([name, digest], index) => ({
      id: 10 * id + index,
      name,
      digest,
      state: "uploaded",
      size: 10,
    })),
  };
}

function github(run: number, ...history: ReturnType<typeof build>[]) {
  const next = build(run, version);
  const tags = new Map(
    history.filter((item) => !item.draft).map((item) => [item.tag_name, item.target_commitish]),
  );
  const contents = new Map<number, string>();
  for (const item of history) {
    const file = item.assets.find((asset) => asset.name === "SHA256SUMS");
    if (file)
      contents.set(
        file.id,
        manifest(item.assets.filter((asset) => asset !== file).map((asset) => asset.name)),
      );
  }
  const afterPublish = { sha: next.target_commitish };
  const main = { ref: "refs/heads/main", object: { type: "commit", sha: next.target_commitish } };
  const advance: { after?: "upload" | "PATCH" | "delete" } = {};
  const comparison = { status: "ahead" };
  const gh = vi.fn((...args: string[]) => {
    if (advance.after && args.includes(advance.after)) main.object.sha = "b".repeat(40);
    if (args[1] === "repos/{owner}/{repo}/git/ref/heads/main") return JSON.stringify(main);
    if (args[1]?.startsWith("repos/{owner}/{repo}/compare/")) return comparison.status + "\n";
    if (args.includes("--slurp")) return JSON.stringify([history.slice(0, 2), history.slice(2)]);
    if (args[1]?.includes("matching-refs")) {
      const tag = args[1].split("/").at(-1)!;
      const sha = tags.get(tag);
      return JSON.stringify(sha ? [{ ref: "refs/tags/" + tag, object: { sha } }] : []);
    }
    if (args.includes("Accept: application/octet-stream")) {
      const id = Number(args.at(-1)?.split("/").at(-1));
      if (!contents.has(id)) throw new Error("Unknown manifest");
      return contents.get(id)!;
    }
    if (args[0] === "release") return "";
    if (args.includes("draft=true")) return JSON.stringify({ ...next, draft: true, assets: [] });
    if (args[1]?.endsWith("/releases/" + run)) {
      if (args.includes("PATCH")) tags.set(next.tag_name, afterPublish.sha);
      return JSON.stringify({ ...next, draft: !args.includes("PATCH") });
    }
    throw new Error("Unexpected call: " + args.join(" "));
  });
  const execute = () => publishDesktop(gh, String(run), next.target_commitish, digests);
  const deleted = () => gh.mock.calls.filter((args) => args[1] === "delete");
  return { gh, execute, deleted, next, tags, contents, afterPublish, main, advance, comparison };
}

it("skips the last published SHA across pages and permits an explicit rebuild without writing", () => {
  const manual = build(28);
  manual.author.login = "user";
  const preview = { ...build(29), prerelease: true };
  const { gh, next } = github(26, manual, preview, build(25), build(26, version), {
    ...build(27),
    draft: true,
  });
  expect(planDesktop(gh, next.target_commitish)).toBe("unchanged");
  expect(planDesktop(gh, next.target_commitish, { rebuild: true })).toBe("build");
  for (const call of gh.mock.calls) {
    expect(call[0]).toBe("api");
    expect(call).not.toContain("--method");
    expect(call).not.toContain("-F");
  }
});

it("can ship a first build, retry an interrupted draft or ship another commit of the same version", () => {
  const { gh, next } = github(26);
  expect(planDesktop(gh, next.target_commitish)).toBe("build");
  const previous = build(25, version);
  const retry = github(26, { ...next, draft: true }, previous);
  expect(planDesktop(retry.gh, next.target_commitish)).toBe("build");
  expect(retry.gh).toHaveBeenCalledWith(
    "api",
    "repos/{owner}/{repo}/compare/" + previous.target_commitish + "..." + next.target_commitish,
    "--jq",
    ".status",
  );
});

it("skips only scheduled site, guide and test updates since the last published desktop", () => {
  const f = testRepository({
    "src/app.ts": "app",
    "docs/guide/chats.md": "guide",
    "tests/app.test.ts": "tests",
    "site/home.mjs": "site",
    "scripts/check-desktop.mjs": "smoke",
    ".github/workflows/pages.yml": "pages",
  });
  const base = build(25, version, f.git("rev-parse", "HEAD"));
  const { gh, main, comparison, contents } = github(26, base);
  const scheduled = () => planDesktop(gh, main.object.sha, { scheduledCheckout: f.cwd });
  const commit = () => {
    f.git("add", "-A");
    f.git("commit", "-qm", "change");
    main.object.sha = f.git("rev-parse", "HEAD");
  };
  f.write("site/home.mjs", "redesign");
  f.write("scripts/check-desktop.mjs", "new offline guide test");
  f.write(".github/workflows/pages.yml", "automate");
  commit();
  f.write("README.zh-CN.md", "links");
  f.write("docs/guide/chats.md", "update");
  f.write("tests/app.test.ts", "test change");
  commit();
  expect(scheduled()).toBe("no-desktop-changes");
  expect(planDesktop(gh, main.object.sha)).toBe("build");
  comparison.status = "diverged";
  expect(scheduled).toThrow("not an ancestor");
  comparison.status = "ahead";
  const tip = main.object.sha;
  main.object.sha = "b".repeat(40);
  expect(scheduled).toThrow("Could not compare desktop release inputs");
  main.object.sha = tip;
  contents.clear();
  expect(scheduled).toThrow("Unknown manifest");

  // Unpublished code cannot be hidden by a later documentation-only commit.
  f.write("src/app.ts", "new app");
  commit();
  f.write("README.zh-CN.md", "more links");
  commit();
  expect(scheduled()).toBe("build");
  // A rename into docs must still count as deleting a shipped file.
  f.write("src/app.ts", "app");
  f.git("mv", "src/app.ts", "docs/old.md");
  commit();
  expect(scheduled()).toBe("build");
});

it("defers release administration while keeping changes to signing and packaging", () => {
  const desktop = ".github/workflows/desktop.yml";
  const pipeline = ".github/workflows/build-desktop.yml";
  const settings = "env: {WINDOWS_SIGNING: unsigned}\njobs: {build: {uses: build-desktop.yml}}\n";
  const recipe =
    "jobs:\n  package:\n    runs-on: macos-15\n    steps:\n      - run: pnpm desktop:pack:mac\n";
  const f = testRepository({
    [desktop]: settings,
    [pipeline]: recipe,
    ".github/workflows/check.yml": "old check",
    "scripts/publish-desktop.ts": "old publisher",
    "scripts/desktop-releases.ts": "old retention",
    "scripts/check-package.mjs": "old check",
    "package.json": JSON.stringify({ version }),
    "CHANGELOG.md": "## " + version + "\n- Original",
    "CHANGELOG.zh-CN.md": "## " + version + "\n- 初始版本",
  });
  const base = build(25, version, f.git("rev-parse", "HEAD"));
  base.body = releaseNotes("25", base.target_commitish, releaseData(f.cwd));
  const { gh, main } = github(26, base);
  const scheduled = () => {
    f.git("add", "-A");
    f.git("commit", "-qm", "change");
    main.object.sha = f.git("rev-parse", "HEAD");
    return planDesktop(gh, main.object.sha, { scheduledCheckout: f.cwd });
  };
  f.write(desktop, settings + "on: {schedule: [{cron: '0 19 * * *'}]}\n");
  f.write(pipeline, recipe.replace("    runs-on:", "    timeout-minutes: 35\n    runs-on:"));
  f.write(".github/workflows/check.yml", "new check");
  f.write(".github/workflows/maintenance.yaml", "new automation");
  f.write("scripts/publish-desktop.ts", "new planner");
  f.write("scripts/desktop-releases.ts", "new retention");
  f.write("scripts/check-package.mjs", "new check");
  expect(scheduled()).toBe("no-desktop-changes");
  expect(planDesktop(gh, main.object.sha)).toBe("build");
  f.write("CHANGELOG.md", "## " + version + "\n- Documentation edit");
  expect(scheduled()).toBe("no-desktop-changes");
  const originalBody = base.body;
  base.body = originalBody.replace("Original", "Other notes in shipped build");
  expect(planDesktop(gh, main.object.sha, { scheduledCheckout: f.cwd })).toBe("build");
  base.body = originalBody;
  f.write(pipeline, recipe + "      - run: pnpm example:relay\n");
  expect(scheduled()).toBe("no-desktop-changes");
  f.write(desktop, settings.replace("unsigned", "signpath"));
  expect(scheduled()).toBe("build");
  f.write(desktop, settings);
  f.write(pipeline, recipe.replace("desktop:pack:mac", "desktop:installer"));
  expect(scheduled()).toBe("build");
  f.write(pipeline, recipe);
  f.write("scripts/windows-installer.mjs", "new installer");
  expect(scheduled()).toBe("build");
});

it("does not start native builds for stale runs, broken tags, bad checksums or unavailable release data", () => {
  const { gh, next, main, contents, tags } = github(26, build(26, version));
  expect(planDesktop(gh, build(25).target_commitish, { rebuild: true })).toBe("stale");
  expect(gh).toHaveBeenCalledTimes(1);
  gh.mockReturnValueOnce(JSON.stringify(main)).mockReturnValueOnce("[]");
  expect(() => planDesktop(gh, next.target_commitish)).toThrow("Invalid release listing");
  gh.mockReturnValueOnce(JSON.stringify(main)).mockImplementationOnce(() => {
    throw new Error("API unavailable");
  });
  expect(() => planDesktop(gh, next.target_commitish)).toThrow("API unavailable");
  contents.set(next.assets.find((a) => a.name === "SHA256SUMS")!.id, "wrong");
  expect(() => planDesktop(gh, next.target_commitish)).toThrow("checksums");
  tags.clear();
  expect(() => planDesktop(gh, next.target_commitish, { rebuild: true })).toThrow("Tag moved");
});

it.each(["behind", "diverged", "identical", ""])(
  "rejects a non-forward release comparison (%s) even on rebuild",
  (status) => {
    const { gh, next, comparison } = github(26, build(25));
    comparison.status = status;
    expect(() => planDesktop(gh, next.target_commitish, { rebuild: true })).toThrow(
      "not an ancestor",
    );
  },
);

it("permits a reviewed same-version rewrite only for the confirmed pair of commits", () => {
  const old = build(25, version);
  const { gh, next, comparison, deleted } = github(26, old);
  const sha = next.target_commitish;
  const migration = hash("sha256", old.target_commitish + ":" + sha);
  comparison.status = "diverged";
  expect(() => planDesktop(gh, sha, { migration })).toThrow("explicit rebuild");
  expect(() => planDesktop(gh, sha, { rebuild: true, migration: migration.slice(1) })).toThrow(
    "reviewed release",
  );
  expect(planDesktop(gh, sha, { rebuild: true, migration })).toBe("build");
  expect(gh.mock.calls.every((call) => call[0] === "api" && !call.includes("--method"))).toBe(true);
  const publish = () => publishDesktop(gh, "26", sha, digests, "unsigned", migration);
  expect(publish).toThrow("Unknown manifest");
  expect(deleted()).toEqual([]);
  const verified = github(26, old);
  verified.contents.set(next.assets.at(-1)!.id, manifest(payloads));
  verified.comparison.status = "diverged";
  publishDesktop(verified.gh, "26", sha, digests, "unsigned", migration);
  expect(verified.deleted()).toEqual([
    ["release", "delete", old.tag_name, "--yes", "--cleanup-tag"],
  ]);
});

it("resumes a verified migration after publication without replacing files or rotating twice", () => {
  const old = build(25, version);
  const current = build(26, version);
  const sha = current.target_commitish;
  const migration = hash("sha256", old.target_commitish + ":" + sha);
  const { gh, comparison, deleted } = github(26, current, old);
  comparison.status = "diverged";
  expect(() => planDesktop(gh, sha, { rebuild: true, migration, run: "27" })).toThrow(
    "reviewed release",
  );
  expect(planDesktop(gh, sha, { rebuild: true, migration, run: "26" })).toBe("build");
  expect(() => publishDesktop(gh, "26", sha, digests, "unsigned", "bad")).toThrow(
    "reviewed release",
  );
  publishDesktop(gh, "26", sha, digests, "unsigned", migration);
  expect(deleted()).toEqual([["release", "delete", old.tag_name, "--yes", "--cleanup-tag"]]);
  expect(gh.mock.calls.some((args) => args.includes("upload") || args.includes("PATCH"))).toBe(
    false,
  );
  const done = github(26, current, build(24), build(23), build(22));
  expect(planDesktop(done.gh, sha, { rebuild: true, migration, run: "26" })).toBe("unchanged");
  publishDesktop(done.gh, "26", sha, digests, "unsigned", migration);
  expect(done.deleted()).toEqual([]);
});

it.each(["behind", "identical", "ahead", ""])("rejects migration on comparison %j", (status) => {
  const old = build(25, version);
  const { gh, next, comparison } = github(26, old);
  comparison.status = status;
  const sha = next.target_commitish;
  const migration = hash("sha256", old.target_commitish + ":" + sha);
  expect(() => planDesktop(gh, sha, { rebuild: true, migration })).toThrow("divergent");
});

it("fails closed on missing, changed or damaged migration baselines before writing", () => {
  const old = build(25, version);
  const sha = build(26).target_commitish;
  const migration = hash("sha256", old.target_commitish + ":" + sha);
  for (const history of [[], [build(25)], [old, build(27, version)]]) {
    const { gh } = github(26, ...history);
    expect(() => planDesktop(gh, sha, { rebuild: true, migration })).toThrow("reviewed release");
    expect(() => publishDesktop(gh, "26", sha, digests, "unsigned", migration)).toThrow(
      "reviewed release",
    );
    expect(gh.mock.calls.every((call) => call[0] === "api" && !call.includes("--method"))).toBe(
      true,
    );
  }
  const { gh, contents, main, comparison } = github(26, old);
  comparison.status = "diverged";
  expect(planDesktop(gh, sha, { rebuild: true, migration })).toBe("build");
  contents.clear();
  const publish = () => publishDesktop(gh, "26", sha, digests, "unsigned", migration);
  expect(publish).toThrow("Unknown manifest");
  main.object.sha = "b".repeat(40);
  expect(planDesktop(gh, sha, { rebuild: true, migration })).toBe("stale");
  expect(publish).toThrow("live main");
  expect(gh.mock.calls.every((call) => call[0] === "api" && !call.includes("--method"))).toBe(true);
});

it("publishes the same bilingual notes as the client, with a unique build identity", () => {
  const data = releaseData();
  const { next, gh, execute } = github(14);
  execute();
  const notes = releaseNotes("14", next.target_commitish);
  expect(notes.startsWith("<!-- ekiden-desktop -->")).toBe(true);
  expect(notes).toContain("SHA256SUMS");
  expect(notes).toContain("FFmpeg-source.tar.gz");
  expect(notes).toContain("Windows-installer-source.tar.gz");
  for (const line of [...data.notes.en, ...data.notes["zh-CN"]]) expect(notes).toContain(line);
  expect(gh.mock.calls.find((args) => args.includes("draft=true"))).toEqual(
    expect.arrayContaining([
      "body=" + notes,
      "name=Ekiden v" + data.version + " · #14 · " + next.target_commitish.slice(0, 12),
    ]),
  );
});

it("labels unsigned releases explicitly and never infers signing from missing configuration", () => {
  const data = releaseData();
  const unsigned = releaseNotes("14", build(14).target_commitish, data);
  expect(unsigned).toContain("Ekiden-windows-x64-setup.exe");
  expect(unsigned).toContain("unsigned");
  expect(unsigned).not.toContain("SignPath Foundation");
  expect(releaseNotes("14", build(14).target_commitish, data, "signpath")).toContain(
    "SignPath Foundation",
  );
  expect(() => releaseNotes("14", build(14).target_commitish, data, "unknown")).toThrow(
    "signing mode",
  );
});

it("counts ZIP-only releases but excludes incomplete installer releases", () => {
  const old = build(1);
  old.assets.shift();
  const broken = build(4);
  broken.assets.shift();
  broken.body += "\n\nEkiden-windows-x64-setup.exe";
  const { execute, deleted } = github(5, old, build(2), build(3), broken);
  execute();
  expect(deleted().map((args) => args[2])).toEqual([old.tag_name]);
});

it.each(["FFmpeg-source.tar.gz", "Windows-installer-source.tar.gz"])(
  "accepts old releases without %s but requires the advertised source",
  (source) => {
    const prior = build(27, version);
    prior.assets = prior.assets.filter((file) => file.name !== source);
    prior.assets.at(-1)!.digest = checksum(manifest(payloads.filter((name) => name !== source)));
    const verified = github(27, prior);
    expect(planDesktop(verified.gh, prior.target_commitish)).toBe("unchanged");
    const incomplete = github(27, { ...prior, body: prior.body + "\n\n" + source });
    expect(planDesktop(incomplete.gh, prior.target_commitish)).toBe("build");
  },
);

it("publishes the installer, archives, FFmpeg source and sums before rotating only the fourth bot release", () => {
  const manual = build(2);
  manual.author.login = "user";
  const extra = build(3);
  extra.assets.push({ ...extra.assets[0]!, name: "user.txt" });
  const { gh, execute, deleted } = github(11, build(10), manual, build(8), extra, build(9));
  execute();
  expect(gh).toHaveBeenCalledWith(
    "release",
    "upload",
    build(11).tag_name,
    ...digests.keys(),
    "--clobber",
  );
  const changes = gh.mock.calls.filter((args) => args.includes("PATCH") || args[0] === "release");
  expect(changes.map((args) => (args[0] === "api" ? args.at(-1) : args[1]))).toEqual([
    "upload",
    "make_latest=true",
    "delete",
  ]);
  expect(deleted()).toEqual([["release", "delete", build(8).tag_name, "--yes", "--cleanup-tag"]]);
});

it("never publishes a partial or corrupt upload and preserves the three usable releases", () => {
  for (const broken of [
    "missing",
    "corrupt",
    "missing-installer",
    "corrupt-installer",
    "missing-source",
    "corrupt-source",
  ]) {
    const { next, gh, execute, deleted } = github(4, build(3), build(2), build(1));
    const index = broken.endsWith("-installer") ? 0 : broken.endsWith("-source") ? 3 : 1;
    if (broken.startsWith("missing")) next.assets.splice(index, 1);
    else next.assets[index]!.digest = "sha256:other";
    expect(execute).toThrow("failed verification");
    expect(gh.mock.calls.some((args) => args.includes("PATCH"))).toBe(false);
    expect(deleted()).toEqual([]);
  }
});

it("resumes its own draft without counting an incomplete build towards the limit", () => {
  const partial = build(3);
  partial.assets.pop();
  const { gh, execute, deleted } = github(
    4,
    { ...build(4, version), draft: true, assets: [] },
    partial,
    build(1),
  );
  execute();
  expect(gh.mock.calls.some((args) => args.includes("draft=true"))).toBe(false);
  expect(gh.mock.calls.some((args) => args.includes("PATCH"))).toBe(true);
  expect(deleted()).toEqual([]);
});

it("leaves a verified upload in draft if another push advances main during upload", () => {
  const f = github(6, build(5), build(4), build(3), build(2), build(1));
  f.advance.after = "upload";
  expect(f.execute).toThrow("live main branch");
  expect(f.gh.mock.calls.some((args) => args[1] === "upload")).toBe(true);
  expect(f.gh.mock.calls.some((args) => args.includes("PATCH"))).toBe(false);
  expect(f.deleted()).toEqual([]);
});

it("stops rotation before the next deletion if main moves during publication or cleanup", () => {
  for (const after of ["PATCH", "delete"] as const) {
    const f = github(6, build(5), build(4), build(3), build(2), build(1));
    f.advance.after = after;
    expect(f.execute).toThrow("live main branch");
    expect(f.deleted().map((args) => args[2])).toEqual(
      after === "PATCH" ? [] : [build(3).tag_name],
    );
  }
});

it("requires an exact main commit even when a rerun only needs cleanup", () => {
  for (const mismatch of ["sha", "ref", "type"]) {
    const f = github(4, build(4, version), build(3), build(2), build(1));
    if (mismatch === "ref") f.main.ref = "refs/heads/other";
    if (mismatch === "type") f.main.object.type = "tag";
    if (mismatch === "sha")
      f.main.object.sha = f.next.target_commitish.slice(0, 12) + "1".repeat(28);
    expect(f.execute).toThrow("live main branch");
    expect(f.deleted()).toEqual([]);
  }
});

it("keeps Latest on the newest push when a slower build finishes later", () => {
  const { gh, execute, deleted } = github(9, build(10), build(1), build(8));
  execute();
  expect(gh.mock.calls.some((args) => args.includes("make_latest=false"))).toBe(true);
  expect(deleted().map((args) => args[2])).toEqual([build(1).tag_name]);
});

it("does not overwrite a published build or resurrect a retired run", () => {
  for (const run of [1, 4]) {
    const { gh, execute } = github(run, build(3), build(4, version), build(2));
    execute();
    expect(
      gh.mock.calls.every(
        (args) =>
          args[0] === "api" &&
          !args.includes("POST") &&
          !args.includes("PATCH") &&
          !args.includes("draft=true"),
      ),
    ).toBe(true);
  }
});

it("refuses collisions and leaves a moved tag intact", () => {
  const draft = { ...build(4, version), body: "manual", draft: true };
  expect(github(4, draft).execute).toThrow("Conflicting release");
  const old = build(1);
  const { tags, execute, deleted } = github(4, build(4, version), old, build(3), build(2));
  tags.set(old.tag_name, "moved");
  expect(execute).toThrow("Tag moved");
  expect(deleted()).toEqual([]);
});

it("retains the latest successful run of three distinct versions in workflow order", () => {
  const prior = version === "0.5.1" ? "0.5.0" : "0.5.1";
  const copies = [build(23, prior), build(22, prior), build(21, prior)];
  const first = github(24, ...copies);
  first.execute();
  expect(first.deleted().map((args) => args[2])).toEqual([
    copies[1]!.tag_name,
    copies[2]!.tag_name,
  ]);
  const later = github(
    30,
    build(29, version),
    build(25, "0.1.0"),
    build(28, "0.2.0"),
    build(27, "0.2.0"),
    build(26, "0.3.0"),
  );
  later.execute();
  expect(later.deleted().map((args) => args[2])).toEqual([
    build(29).tag_name,
    build(27).tag_name,
    build(25).tag_name,
  ]);
});

it("does not promote a late duplicate or count unversioned, unrelated or incomplete releases", () => {
  const late = github(9, build(10, version));
  late.execute();
  expect(late.gh).toHaveBeenCalledTimes(1);
  const legacy = build(4, "");
  const broken = build(3);
  broken.assets.pop();
  const handEdited = { ...build(2), name: "My manual release" };
  const inconsistent = { ...build(6), name: build(6, "1.0.0").name };
  const draft = { ...build(1), draft: true };
  const preview = { ...build(5), prerelease: true };
  const { execute, deleted } = github(
    15,
    legacy,
    handEdited,
    inconsistent,
    draft,
    preview,
    broken,
    build(12),
    build(13),
    build(14),
  );
  execute();
  expect(deleted().map((args) => args[2])).toEqual([build(12).tag_name]);
});

it("requires the actual tag to resolve to the full published commit, including reruns", () => {
  for (const rerun of [false, true]) {
    for (const expected of ["", "a".repeat(40)]) {
      const active = build(4, version);
      const f = github(4, ...(rerun ? [active] : []), build(3), build(2), build(1));
      if (rerun) f.tags.set(active.tag_name, expected);
      else f.afterPublish.sha = expected;
      expect(f.execute).toThrow("Tag moved or missing");
      expect(f.deleted()).toEqual([]);
    }
  }
});

it("checks the published manifest and every retained download before any cleanup", () => {
  for (const which of ["current", "previous", "manifest"]) {
    const active = build(6, version);
    const previous = build(5);
    const f = github(6, active, previous, build(4), build(3), build(2), build(1));
    if (which === "manifest") f.contents.set(active.assets.at(-1)!.id, "bad file");
    else (which === "current" ? active : previous).assets[0]!.digest = checksum("wrong");
    expect(f.execute).toThrow("checksums failed verification");
    expect(f.deleted()).toEqual([]);
  }
});

it("preflights every deletion before retiring even the first obsolete build", () => {
  const f = github(6, build(5), build(4), build(3), build(2), build(1));
  f.tags.delete(build(1).tag_name);
  expect(f.execute).toThrow("Tag moved or missing");
  expect(f.deleted()).toEqual([]);
});

it("verifies a previously published rebuild against its own checksums without replacing binaries", () => {
  const existing = build(5, version);
  const f = github(5, existing);
  const info = existing.assets[0]!;
  const sums = manifest(payloads).replace(
    hash("sha256", info.name),
    hash("sha256", "previous installer"),
  );
  info.digest = checksum("previous installer");
  const file = existing.assets.at(-1)!;
  file.digest = checksum(sums);
  f.contents.set(file.id, sums);
  f.execute();
  expect(f.gh.mock.calls.some((args) => args[0] === "release" || args.includes("PATCH"))).toBe(
    false,
  );
  expect(f.gh.mock.calls.some((args) => args.includes("Accept: application/octet-stream"))).toBe(
    true,
  );
});
