// Executed only by the release job, before any draft is created. No npm
// install or GitHub credentials are needed. Review every pin with Electron.
import { createHash, hash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { gunzipSync, gzipSync } from "node:zlib";

const electron = "44.9.1";
const electronCommit = "e02265be96c5e13ae43644ef482b718e1e800499";
const ffmpeg = "2b68d2babae73714846961fb0ee47e3b3d2e39a9";
const sourceURL =
  "https://chromium.googlesource.com/chromium/third_party/ffmpeg/+archive/" + ffmpeg + ".tar.gz";
const patchURL =
  "https://raw.githubusercontent.com/electron/electron/" +
  electronCommit +
  "/patches/ffmpeg/link_with_loader_path.patch";
const sourceHash = "890f8e26b4dfea4651b3be6d4cc32f193a471389a1dc5f584c019fc8fdca3433";
const patchHash = "bc6cdc29ad4ec2641dd59b4c3a25375b9166c35e202e5122cb73190885ec647d";

export function checkRuntime(version) {
  if (version !== electron)
    throw new Error("Review the FFmpeg source and patch pins for Electron " + version);
}

async function download(url, limit) {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(60_000),
        redirect: "error",
        credentials: "omit",
      });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw new Error("Source server returned HTTP " + response.status);
      }
      const chunks = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > limit) throw new Error("Source download exceeded size limit");
        chunks.push(chunk);
      }
      return Buffer.concat(chunks, size);
    } catch (error) {
      if (attempt === 2) throw error;
      await delay(1000 * 2 ** attempt);
    }
  }
}

// The Gitiles archive contains per-request PAX timestamps. Hash exactly the
// path, mode, size and bytes of every regular file in Git order. Never extract
// the upstream archive or carry through links or extended header metadata.
export function sourceFiles(archive) {
  const data = gunzipSync(archive, { maxOutputLength: 160 * 1024 * 1024 });
  const digest = createHash("sha256");
  const files = [];
  for (let cursor = 0; cursor < data.length;) {
    const header = data.subarray(cursor, cursor + 512);
    if (header.length !== 512) throw new Error("Truncated source header");
    if (!header[0]) break;
    const field = (start, end) => header.toString("utf8", start, end).split("\0", 1)[0].trimEnd();
    const size = Number.parseInt(field(124, 136), 8);
    cursor += 512;
    if (!(size >= 0) || cursor + size > data.length) throw new Error("Invalid source size");
    const bytes = data.subarray(cursor, cursor + size);
    cursor += Math.ceil(size / 512) * 512;
    const type = field(156, 157);
    if (type === "5" || type === "x") continue;
    const path = field(0, 100);
    if (
      type !== "0" ||
      field(345, 500) ||
      !/^[\w.+/-]+$/.test(path) ||
      path.split("/").some((part) => !part || part === "." || part === "..")
    )
      throw new Error("Unexpected source archive entry");
    const mode = Number.parseInt(field(100, 108), 8);
    digest.update(path + "\0" + mode.toString(8) + "\0" + size + "\0");
    digest.update(bytes);
    files.push({ path, mode: mode & 0o777, bytes });
  }
  return { files, digest: digest.digest("hex") };
}

// Emit only verified files as ordinary ustar entries, with fixed owners and
// timestamps. This makes repeated downloads independent of Gitiles metadata.
export function archiveFiles(files) {
  const chunks = [];
  for (const { path, mode, bytes } of files) {
    const header = Buffer.alloc(512);
    if (Buffer.byteLength(path) > 100) throw new Error("Overlong source path");
    header.write(path);
    const octal = (offset, length, value) =>
      header.write(value.toString(8).padStart(length - 1, "0") + "\0", offset);
    octal(100, 8, mode);
    octal(108, 8, 0);
    octal(116, 8, 0);
    octal(124, 12, bytes.length);
    octal(136, 12, 0);
    header.fill(32, 148, 156);
    header.write("0", 156);
    header.write("ustar\0" + "00", 257);
    octal(
      148,
      7,
      header.reduce((sum, n) => sum + n, 0),
    );
    chunks.push(header, bytes, Buffer.alloc((512 - (bytes.length % 512)) % 512));
  }
  chunks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(chunks));
}

export function bundle(archive, patch) {
  if (hash("sha256", patch) !== patchHash) throw new Error("Electron patch SHA-256 mismatch");
  const { files, digest } = sourceFiles(archive);
  if (digest !== sourceHash) throw new Error("FFmpeg source SHA-256 mismatch");
  const notes = [
    "FFmpeg source for Electron " + electron + " (Chromium 152.0.7977.167)",
    "",
    "Ekiden distributes the runtime built by Electron, without further FFmpeg changes.",
    "The ffmpeg/ directory contains the unmodified Chromium source and license files.",
    "The Electron patch is covered by LICENSE.electron.txt.",
    "From this directory, apply Electron's patch with the following command.",
    "git -C ffmpeg apply ../link_with_loader_path.patch",
    "",
    "For an Electron build, use the pinned checkout and its DEPS and patch tooling.",
    "Electron applies this patch automatically when synchronizing Chromium.",
    "Do not apply it a second time. See ffmpeg/BUILD.gn and ffmpeg/chromium/config/.",
    "https://github.com/electron/electron/tree/" + electronCommit,
    "https://www.electronjs.org/docs/latest/development/build-instructions-gn",
    sourceURL,
    patchURL,
    "",
  ].join("\n");
  return archiveFiles([
    ...files.map((file) => ({ ...file, path: "ffmpeg/" + file.path })),
    { path: "link_with_loader_path.patch", mode: 0o644, bytes: patch },
    {
      path: "LICENSE.electron.txt",
      mode: 0o644,
      bytes: readFileSync(new URL("../desktop/LICENSE-ELECTRON.txt", import.meta.url)),
    },
    { path: "README-Ekiden.md", mode: 0o644, bytes: Buffer.from(notes) },
  ]);
}

if (import.meta.main) {
  const [output, archive, patch] = process.argv.slice(2);
  if (!output || ![3, 5].includes(process.argv.length))
    throw new Error(
      "Usage: node scripts/runtime-source.mjs OUTPUT [GITILES_ARCHIVE ELECTRON_PATCH]",
    );
  checkRuntime(
    JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).devDependencies
      .electron,
  );
  const data = archive
    ? [readFileSync(archive), readFileSync(patch)]
    : await Promise.all([download(sourceURL, 32 * 1024 * 1024), download(patchURL, 64 * 1024)]);
  writeFileSync(output, bundle(...data), { flag: "wx" });
}
