import { hash } from "node:crypto";
import { readFileSync } from "node:fs";
import { gzipSync, gunzipSync } from "node:zlib";
import { expect, it } from "vitest";

// The publish job runs with Node alone. Exercise it with tiny, local archives.
const script = "../scripts/runtime-source.mjs";
const { archiveFiles, bundle, checkRuntime, sourceFiles } = await import(script);

const file = { path: "src/one.c", mode: 0o644, bytes: Buffer.from("ok") };

it("requires a reviewed FFmpeg revision whenever Electron changes", () => {
  checkRuntime(JSON.parse(readFileSync("package.json", "utf8")).devDependencies.electron);
  expect(() => checkRuntime("0.0.1")).toThrow("Review the FFmpeg");
});

it("keeps the source archive's Electron patch license in sync with the runtime", () => {
  expect(readFileSync("desktop/LICENSE-ELECTRON.txt", "utf8")).toBe(
    readFileSync("node_modules/electron/LICENSE", "utf8").replaceAll("\r", ""),
  );
});

it("pins the reviewed installer sources to the packaging toolchain", () => {
  expect(JSON.parse(readFileSync("package.json", "utf8")).devDependencies["electron-builder"]).toBe(
    "26.15.7",
  );
  expect(hash("sha256", readFileSync("third_party/Windows-installer-source.tar.gz"))).toBe(
    "5bb285b54569e853aace698beeec2b742e180177b965aa557c647849ec300031",
  );
});

it("ignores Gitiles timestamp variations while pinning file name, permissions and content", () => {
  const original = archiveFiles([file]);
  const { files, digest } = sourceFiles(original);
  expect(files).toEqual([file]);
  expect(digest).toBe(hash("sha256", [file.path, "644", "2", "ok"].join("\0")));
  const raw = gunzipSync(original);
  raw.write("12345670123", 136);
  expect(sourceFiles(gzipSync(raw)).digest).toBe(digest);
  for (const changed of [{ path: "two.c" }, { mode: 0o755 }, { bytes: Buffer.from("no") }]) {
    expect(sourceFiles(archiveFiles([{ ...file, ...changed }])).digest).not.toBe(digest);
  }
  expect(() => bundle(original, Buffer.from("different"))).toThrow("patch SHA-256 mismatch");
});

it("never passes through untrusted archive paths, links or truncated data", () => {
  for (const path of ["../escape", "src//file", "/root", "windows\\file"]) {
    expect(() => sourceFiles(archiveFiles([{ ...file, path }]))).toThrow("Unexpected source");
  }
  const raw = gunzipSync(archiveFiles([file]));
  raw.write("2", 156);
  expect(() => sourceFiles(gzipSync(raw))).toThrow("Unexpected source");
  expect(() => sourceFiles(gzipSync(raw.subarray(0, 511)))).toThrow("Truncated");
  expect(() => sourceFiles(gzipSync(raw.subarray(0, 513)))).toThrow("Invalid source size");
});
