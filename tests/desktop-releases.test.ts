import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { expect, it, onTestFinished } from "vitest";

import { packDesktop } from "../scripts/desktop-releases.js";

function fixture() {
  const parent = realpathSync.native(tmpdir());
  const project = mkdtempSync(join(parent, "ekiden 打包-"));
  onTestFinished(() => {
    if (dirname(realpathSync.native(project)) === parent)
      rmSync(project, { recursive: true, force: true, maxRetries: 3 });
  });
  const root = join(project, "release");
  return { project, root };
}

function windows(dir: string, id: number, name = "Ekiden") {
  const app = join(dir, "win-unpacked");
  const asar = join(app, "resources", "app.asar");
  mkdirSync(dirname(asar), { recursive: true });
  writeFileSync(join(app, name + ".exe"), name);
  writeFileSync(asar, String(id));
  utimesSync(asar, id, id);
  writeFileSync(join(dir, "builder-debug.yml"), "metadata");
  return asar;
}

it("rotates existing builds and sidecars by archive time and keeps the Windows launch path", () => {
  const { project, root } = fixture();
  const old = join(root, "git-1218");
  windows(join(root, "fix"), 3);
  windows(join(root, "older"), 2);
  windows(old, 1);
  utimesSync(old, new Date(), new Date());
  for (const id of [4, 5, 6, 7]) {
    const current = packDesktop(project, (stage) => windows(stage, id));
    expect(current).toBe(join(root, "win-unpacked"));
    expect(readFileSync(join(current, "resources", "app.asar"), "utf8")).toBe(String(id));
    expect(existsSync(old)).toBe(false);
    expect(readdirSync(root)).toHaveLength(3);
    const files = readdirSync(root, { recursive: true, encoding: "utf8" });
    expect(
      files
        .filter((p) => p.endsWith("app.asar"))
        .map((p) => readFileSync(join(root, p), "utf8"))
        .sort(),
    ).toEqual([id - 2, id - 1, id].map(String));
  }
});

it("counts macOS bundles in the same three-build limit", () => {
  const { project, root } = fixture();
  for (const id of [1, 2, 3]) windows(join(root, String(id)), id);
  packDesktop(project, (stage) => {
    const contents = join(stage, "mac-arm64", "Ekiden.app", "Contents");
    for (const path of ["MacOS/Ekiden", "Resources/app.asar"]) {
      mkdirSync(dirname(join(contents, path)), { recursive: true });
      writeFileSync(join(contents, path), "4");
    }
  });
  expect(readdirSync(root).sort()).toEqual(["2", "3", "mac-arm64"]);
});

it("leaves the current and both previous clients intact when packaging fails or is incomplete", () => {
  const { project, root } = fixture();
  for (const id of [1, 2, 3]) packDesktop(project, (stage) => windows(stage, id));
  const before = readdirSync(root);
  expect(() =>
    packDesktop(project, (stage) => {
      windows(stage, 4);
      throw new Error("packaging failed");
    }),
  ).toThrow("packaging failed");
  expect(() => packDesktop(project, (stage) => mkdirSync(join(stage, "win-unpacked")))).toThrow(
    "incomplete",
  );
  expect(readdirSync(root)).toEqual(before);
  expect(readFileSync(join(root, "win-unpacked", "resources", "app.asar"), "utf8")).toBe("3");
});

it("does not follow directory links or prune unrelated data", () => {
  const { project, root } = fixture();
  const outside = join(project, "outside");
  const target = windows(outside, 1);
  symlinkSync(outside, root, "junction");
  expect(() => packDesktop(project, () => {})).toThrow("local release directory");
  rmSync(root);
  const shared = join(root, "other");
  windows(shared, 2);
  const unrelated = windows(join(root, "other-app"), 1, "Other");
  writeFileSync(join(shared, "personal.md"), "keep");
  symlinkSync(outside, join(root, "linked"), "junction");
  for (const id of [3, 4, 5, 6]) packDesktop(project, (stage) => windows(stage, id));
  expect(existsSync(join(root, "linked"))).toBe(true);
  expect(readFileSync(target, "utf8")).toBe("1");
  expect(readFileSync(unrelated, "utf8")).toBe("1");
  expect(readFileSync(join(shared, "personal.md"), "utf8")).toBe("keep");
});
