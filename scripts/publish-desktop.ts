import { execFileSync } from "node:child_process";
import { hash } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type * as YAML from "yaml";

const keep = 3;
const marker = "<!-- ekiden-desktop -->";
const installer = "Ekiden-windows-x64-setup.exe";
const archives = ["Ekiden-windows-x64.zip", "Ekiden-macos-arm64.zip"];
const source = "FFmpeg-source.tar.gz";
const installerSource = "Windows-installer-source.tar.gz";
const downloads = [installer, ...archives, source, installerSource];
const files = [...downloads, "SHA256SUMS"];
const repo = "repos/{owner}/{repo}";
const releases = repo + "/releases";

/** The app, release and site use the exact same bilingual notes. Keep them
 * plain text so no remote markup enters the app or the generated website. */
export function releaseData(root = join(import.meta.dirname, "..")) {
  return readReleaseData((file) => readFileSync(join(root, file), "utf8"));
}

function readReleaseData(read: (file: string) => string) {
  const version: string = JSON.parse(read("package.json")).version;
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version))
    throw new Error("Invalid release version");
  function notes(file: string) {
    const [, heading, ...rest] = read(file).split(/^## (.+)\r?$/m);
    const lines = rest[0]
      ?.trim()
      .split(/\r?\n/)
      .map((line) => line.trim());
    if (
      heading?.trim() !== version ||
      !lines?.length ||
      lines.length > 8 ||
      lines.some((line) => !/^- [^<>\r\n]{3,360}$/u.test(line))
    )
      throw new Error("Update the first version and bullet list in " + file);
    return lines.map((line) => line.slice(2));
  }
  const en = notes("CHANGELOG.md");
  const zh = notes("CHANGELOG.zh-CN.md");
  if (en.length !== zh.length) throw new Error("Release translations are out of sync");
  return { version, notes: { en, "zh-CN": zh } };
}

function heading(run: string, sha: string, version?: string) {
  return (version ? `Ekiden v${version} · #${run} · ` : "") + "main · " + sha;
}

function noteSections(data: ReturnType<typeof releaseData>) {
  return [
    "## What's new",
    data.notes.en.map((note) => "- " + note).join("\n"),
    "## 本版更新",
    data.notes["zh-CN"].map((note) => "- " + note).join("\n"),
  ].join("\n\n");
}

export function releaseNotes(run: string, sha: string, data = releaseData(), signing = "unsigned") {
  if (signing !== "unsigned" && signing !== "signpath")
    throw new Error("Invalid Windows signing mode");
  return [
    marker,
    heading(run, sha, data.version),
    noteSections(data),
    "## Install · 安装",
    `Windows x64 · Run ${installer} for a per-user install, or extract the ZIP and start Ekiden.exe. 运行安装包后从开始菜单启动，或完整解压便携版后运行 Ekiden.exe。`,
    signing === "signpath"
      ? "Free code signing provided by [SignPath.io](https://signpath.io), certificate by [SignPath Foundation](https://signpath.org). See the code signing policy in SECURITY.md."
      : "Windows binaries are unsigned. Windows 版本暂未签名。",
    "macOS · Apple Silicon. Ad hoc signed, not notarized. 仅支持 Apple 芯片，使用临时签名，尚未公证。",
    `Electron includes [FFmpeg](https://ffmpeg.org/) under LGPL 2.1 or later. Download its source and Electron patch in ${source} below. Electron 内含采用 LGPL 2.1 或更高版本许可的 FFmpeg，源码与补丁见下方同名附件。`,
    `For the Windows installer plug-ins StdUtils and Nsis7z, see ${installerSource} for source, licenses and build instructions. Windows 安装器插件的源码、许可及构建说明见该附件。`,
    "Check your download against SHA256SUMS before use. 运行或解压前请核对下载文件的 SHA-256。",
  ].join("\n\n");
}

type Gh = (...args: string[]) => string;
type Release = {
  id: number;
  name: string | null;
  tag_name: string;
  target_commitish: string;
  author: { login: string };
  body: string | null;
  draft: boolean;
  prerelease: boolean;
  assets: { id: number; name: string; state: string; size: number; digest: string | null }[];
};

type Build = { release: Release; number: number; version: string | undefined };

// The title names the product version. Older automatic builds without one
// can keep Latest ahead of a late run, but do not occupy a version slot.
function identify(release: Release): Build | undefined {
  const tag = /^desktop-([1-9]\d{0,9})-([a-f0-9]{12})$/.exec(release.tag_name);
  const title = /^Ekiden (?:v(\d+\.\d+\.\d+) · )?#([1-9]\d*) · ([a-f0-9]{12})$/.exec(
    release.name ?? "",
  );
  if (
    !tag ||
    !title ||
    title[2] !== tag[1] ||
    title[3] !== tag[2] ||
    !/^[a-f0-9]{40}$/.test(release.target_commitish) ||
    release.target_commitish.slice(0, 12) !== tag[2] ||
    release.author.login !== "github-actions[bot]" ||
    !release.body?.startsWith(marker) ||
    release.body.split(/\r?\n\r?\n/, 2)[1] !==
      heading(tag[1]!, release.target_commitish, title[1]) ||
    release.prerelease ||
    new Set(release.assets.map((asset) => asset.name)).size !== release.assets.length ||
    release.assets.some((asset) => !files.includes(asset.name))
  )
    return undefined;
  return { release, number: Number(tag[1]), version: title[1] };
}

function complete(release: Release, digests?: Map<string, string>) {
  // Earlier releases predate the installer or the source archive. Never
  // treat either as optional for new uploads or if advertised in the notes.
  return files.every(
    (name) =>
      (!digests &&
        (name === installer || name === source || name === installerSource) &&
        !release.body?.includes(name) &&
        !release.assets.some((a) => a.name === name)) ||
      release.assets.some(
        (asset) =>
          asset.name === name &&
          asset.state === "uploaded" &&
          asset.size > 0 &&
          (!digests || asset.digest === digests.get(name)),
      ),
  );
}

function tagTarget(gh: Gh, tag: string) {
  const refs: { ref: string; object: { sha: string } }[] = JSON.parse(
    gh("api", repo + "/git/matching-refs/tags/" + tag),
  );
  return refs.find((item) => item.ref === "refs/tags/" + tag)?.object.sha;
}

function checkTag(gh: Gh, release: Release) {
  if (tagTarget(gh, release.tag_name) !== release.target_commitish)
    throw new Error("Tag moved or missing: " + release.tag_name);
}

// Release jobs are serialized, but pushes to main are not. A large upload
// or a retention check can outlive the workflow's initial branch check.
function liveMain(gh: Gh) {
  const head: { ref: string; object: { type: string; sha: string } } = JSON.parse(
    gh("api", repo + "/git/ref/heads/main"),
  );
  if (
    head.ref !== "refs/heads/main" ||
    head.object?.type !== "commit" ||
    !/^[a-f0-9]{40}$/.test(head.object.sha)
  )
    throw new Error("Invalid live main branch response");
  return head.object.sha;
}

function checkMain(gh: Gh, sha: string) {
  if (liveMain(gh) !== sha)
    throw new Error("The live main branch no longer matches this desktop build.");
}

// Reruns must verify the published files in place. Rebuilding an installer
// can produce different bytes even at the exact same commit.
function checkPublished(gh: Gh, release: Release) {
  checkTag(gh, release);
  const manifest = release.assets.find((file) => file.name === "SHA256SUMS")!;
  const sums = gh(
    "api",
    "-H",
    "Accept: application/octet-stream",
    releases + "/assets/" + manifest.id,
  );
  const expected = release.assets
    .filter((file) => file !== manifest)
    .map((file) => {
      if (!file.digest || !/^sha256:[a-f0-9]{64}$/.test(file.digest))
        throw new Error("Missing digest: " + file.name);
      return file.digest.slice(7) + "  " + file.name;
    });
  if (
    "sha256:" + hash("sha256", sums) !== manifest.digest ||
    sums.trimEnd().split(/\r?\n/).sort().join("\n") !== expected.sort().join("\n")
  )
    throw new Error("Published checksums failed verification: " + release.tag_name);
}

function listReleases(gh: Gh): Release[] {
  const pages: Release[][] = JSON.parse(
    gh("api", "--paginate", "--slurp", releases + "?per_page=100"),
  );
  if (!Array.isArray(pages) || !pages.length || !pages.every(Array.isArray))
    throw new Error("Invalid release listing");
  return pages.flat();
}

function publishedBuilds(all: Release[]) {
  return all.flatMap((item) => {
    const build = identify(item);
    return build && !item.draft && complete(item) ? [build] : [];
  });
}

function latestBuild(published: Build[]) {
  return published.reduce<Build | undefined>(
    (latest, item) => (!latest || item.number > latest.number ? item : latest),
    undefined,
  );
}

function compare(gh: Gh, release: Release, sha: string) {
  const path = repo + "/compare/" + release.target_commitish + "..." + sha;
  return gh("api", path, "--jq", ".status").trim();
}

// Bind manual confirmation to the reviewed pair without putting an old
// commit link in workflow inputs. A different tip requires a new review.
function checkMigration(gh: Gh, published: Build[], sha: string, migration: string, run: string) {
  const version = releaseData().version;
  if (process.env.GITHUB_ACTIONS === "true") {
    for (const { release } of published) {
      if (release.target_commitish === sha) continue;
      console.log("::add-mask::" + release.target_commitish);
      console.log("::add-mask::" + release.target_commitish.slice(0, 12));
    }
  }
  let latest = latestBuild(published);
  // PATCH may have succeeded before cleanup failed. Only the exact same
  // workflow run may resume, using the original files and previous baseline.
  if (
    latest?.release.target_commitish === sha &&
    latest.version === version &&
    String(latest.number) === run
  ) {
    checkPublished(gh, latest.release);
    latest = latestBuild(published.filter((item) => String(item.number) !== run));
    if (latest?.version !== version) return "complete";
  }
  if (
    !latest ||
    latest.version !== version ||
    hash("sha256", latest.release.target_commitish + ":" + sha) !== migration
  )
    throw new Error("History migration does not match the reviewed release and main.");
  checkPublished(gh, latest.release);
  if (compare(gh, latest.release, sha) !== "diverged")
    throw new Error("History migration requires divergent histories.");
  return "ready";
}

// These two workflows also control the client that ships. Compare their build
// inputs, leaving schedule, runner timeouts, CI checks and publication alone.
function packageInputs(file: string, source: string) {
  // The separate publish job runs on bare Node without project dependencies.
  const { parse }: typeof YAML = createRequire(import.meta.url)("yaml");
  const { env, defaults, jobs } = parse(source);
  if (file === ".github/workflows/desktop.yml") {
    const { uses, with: inputs, secrets } = jobs.build;
    return {
      signing: env.WINDOWS_SIGNING,
      output: jobs.plan?.outputs?.signing,
      uses,
      inputs,
      secrets,
    };
  }
  const job = jobs.package;
  return {
    env,
    defaults,
    runner: job["runs-on"],
    container: job.container,
    matrix: job.strategy?.matrix,
    buildEnv: job.env,
    buildDefaults: job.defaults,
    steps: job.steps
      .filter(
        (step: Record<string, unknown>) =>
          step.run !== "node scripts/check-desktop.mjs" && step.run !== "pnpm example:relay",
      )
      .map((step: Record<string, unknown>) => {
        const { name: _name, "timeout-minutes": _timeout, ...inputs } = step;
        if (String(step.uses).startsWith("actions/upload-artifact@") && step.with) {
          const {
            "retention-days": _retention,
            "compression-level": _compression,
            ...upload
          } = step.with as Record<string, unknown>;
          inputs.with = upload;
        }
        return inputs;
      }),
  };
}

// Use both trees, including deleted paths. A rename into docs must not hide a
// source deletion. Keep unknown files as build inputs.
function desktopChanged(cwd: string, latest: Release, head: string) {
  const base = latest.target_commitish;
  const deferred = [
    "site/**",
    "docs/**",
    "examples/**",
    "*.md",
    "scripts/pre-push.sh",
    "scripts/main-guard.mjs",
    "scripts/run-task.mjs",
    "scripts/desktop-releases.ts",
    "scripts/check-package.mjs",
    "scripts/build-site.mjs",
    "scripts/verify-site.mjs",
    "scripts/refresh-site-previews.mjs",
    "scripts/compatibility.ts",
    "scripts/sync-links.mjs",
    "tests/**",
    "vitest.config.ts",
    "scripts/check-desktop.mjs",
    "scripts/example-relay.mjs",
    "scripts/test-changes.mjs",
    "scripts/test-selection.ts",
  ];
  function git(...args: string[]) {
    try {
      return execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        stdio: "pipe",
        timeout: 30_000,
        windowsHide: true,
      });
    } catch (cause) {
      throw new Error("Could not compare desktop release inputs", { cause });
    }
  }
  const changes = git(
    "diff",
    "--name-status",
    "-z",
    "--no-renames",
    base,
    head,
    "--",
    ".",
    ...deferred.map((pattern) => ":(exclude,glob)" + pattern),
  ).split("\0");
  const previous = (file: string) => git("show", base + ":" + file);
  for (let i = 0; i < changes.length - 1; i += 2) {
    const file = changes[i + 1]!;
    if (file.startsWith(".github/workflows/")) {
      // Only these workflows participate in building or signing the packages.
      if (
        file !== ".github/workflows/desktop.yml" &&
        file !== ".github/workflows/build-desktop.yml"
      )
        continue;
      if (changes[i] !== "M") return true;
      const current = git("show", head + ":" + file);
      if (!isDeepStrictEqual(packageInputs(file, previous(file)), packageInputs(file, current)))
        return true;
    } else if (file === "scripts/publish-desktop.ts" && changes[i] === "M") {
      // Only releaseData feeds the renderer. Apply today's reader to the shipped
      // inputs, never execute historical source or force a build for edited docs.
      const data = readReleaseData(previous);
      if (
        data.version !== identify(latest)?.version ||
        !latest.body?.replaceAll("\r\n", "\n").includes(noteSections(data))
      )
        return true;
    } else return true;
  }
  return false;
}

// Only a successful release counts, so a failed or cancelled run can be retried.
export function planDesktop(
  gh: Gh,
  sha: string,
  options: { rebuild?: boolean; migration?: string; run?: string; scheduledCheckout?: string } = {},
) {
  const { rebuild = false, migration = "", run = "", scheduledCheckout } = options;
  if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error("Invalid build");
  if (liveMain(gh) !== sha) return "stale";
  const published = publishedBuilds(listReleases(gh));
  if (migration) {
    if (!rebuild) throw new Error("History migration requires an explicit rebuild.");
    return checkMigration(gh, published, sha, migration, run) === "ready" ? "build" : "unchanged";
  }
  const latest = latestBuild(published)?.release;
  if (!latest) return "build";
  if (latest.target_commitish === sha) {
    checkPublished(gh, latest);
    return rebuild ? "build" : "unchanged";
  }
  // Never turn a rewind or divergent history into an automatic rollback.
  if (compare(gh, latest, sha) !== "ahead")
    throw new Error("The latest desktop release is not an ancestor of main.");
  if (scheduledCheckout && !rebuild && !desktopChanged(scheduledCheckout, latest, sha)) {
    checkPublished(gh, latest);
    return "no-desktop-changes";
  }
  checkTag(gh, latest);
  return "build";
}

function rotate(gh: Gh, published: Build[], current: Release) {
  const retained = new Map<string, Release>();
  const expired: Release[] = [];
  // A rollback can intentionally ship an earlier product version again.
  // Keep the highest workflow number for each of the three latest versions.
  for (const { version, release } of published.sort((a, b) => b.number - a.number)) {
    if (!version) continue;
    if (!retained.has(version) && retained.size < keep) retained.set(version, release);
    else expired.push(release);
  }
  if (!expired.length) return;
  // Complete every preflight before deleting anything. A tag may have
  // changed since publication or a previous download could be unusable.
  for (const saved of retained.values()) if (saved !== current) checkPublished(gh, saved);
  for (const old of expired) checkTag(gh, old);
  for (const old of expired) {
    checkMain(gh, current.target_commitish);
    gh("release", "delete", old.tag_name, "--yes", "--cleanup-tag");
    console.log("Retired release ID", old.id);
  }
}

export function publishDesktop(
  gh: Gh,
  run: string,
  sha: string,
  digests: Map<string, string>,
  signing = "unsigned",
  migration = "",
) {
  if (!/^[1-9]\d{0,9}$/.test(run) || !/^[a-f0-9]{40}$/.test(sha)) throw new Error("Invalid build");
  const tag = `desktop-${run}-${sha.slice(0, 12)}`;
  const data = releaseData();
  const all = listReleases(gh);
  const current = all.find((item) => item.tag_name === tag);
  const matches = (item: Release) =>
    item.tag_name === tag &&
    item.target_commitish === sha &&
    identify(item)?.version === data.version;
  if (current && (!matches(current) || (!current.draft && !complete(current))))
    throw new Error("Conflicting release: " + tag);

  const published = publishedBuilds(all);
  if (migration) {
    checkMain(gh, sha);
    if (checkMigration(gh, published, sha, migration, run) === "complete") return;
  }
  if (current && !current.draft) {
    checkPublished(gh, current);
    rotate(gh, published, current);
    return;
  }

  // Never overwrite a newer build of the same version, resurrect an
  // expired version, or move Latest backwards when jobs finish out of order.
  const newer = published.filter((item) => item.number > Number(run));
  const versions = new Set(newer.map((item) => item.version).filter(Boolean));
  if (versions.has(data.version) || versions.size >= keep) return;
  if (tagTarget(gh, tag)) throw new Error("Tag already exists: " + tag);
  const notes = releaseNotes(run, sha, data, signing);
  const draft: Release =
    current ??
    JSON.parse(
      gh(
        "api",
        releases,
        "-F",
        "draft=true",
        "-f",
        "tag_name=" + tag,
        "-f",
        "target_commitish=" + sha,
        "-f",
        "body=" + notes,
        "-f",
        `name=Ekiden v${data.version} · #${run} · ${sha.slice(0, 12)}`,
      ),
    );
  if (!draft.draft || !matches(draft)) throw new Error("Unexpected release draft");
  const url = releases + "/" + draft.id;
  gh("release", "upload", tag, ...files, "--clobber");
  const uploaded: Release = JSON.parse(gh("api", url));
  if (!uploaded.draft || !matches(uploaded) || !complete(uploaded, digests))
    throw new Error("Draft assets failed verification");
  checkMain(gh, sha);
  const result: Release = JSON.parse(
    gh(
      "api",
      url,
      "--method",
      "PATCH",
      "-F",
      "draft=false",
      "-f",
      "body=" + notes,
      "-f",
      "make_latest=" + (newer.length === 0),
    ),
  );
  if (result.draft || !matches(result) || !complete(result, digests))
    throw new Error("Release failed verification");
  if (migration) checkPublished(gh, result);
  else checkTag(gh, result);
  console.log("Published", result.tag_name, "for", sha);
  rotate(gh, [...published, identify(result)!], result);
}

const gh: Gh = (...args) =>
  execFileSync("gh", args, {
    encoding: "utf8",
    timeout: 5 * 60_000,
    maxBuffer: 16 * 1024 * 1024,
  });

function manualMigration() {
  const migration = process.env.MIGRATION ?? "";
  if (
    migration &&
    (process.env.GITHUB_EVENT_NAME !== "workflow_dispatch" ||
      process.env.GITHUB_REF !== "refs/heads/main" ||
      process.env.REBUILD !== "true")
  )
    throw new Error("History migration requires a manual rebuild of main.");
  return migration;
}

if (import.meta.main && process.argv[2] === "--plan") {
  const decision = planDesktop(gh, process.env.GITHUB_SHA ?? "", {
    rebuild: process.env.REBUILD === "true",
    migration: manualMigration(),
    run: process.env.GITHUB_RUN_NUMBER ?? "",
    scheduledCheckout: process.env.GITHUB_EVENT_NAME === "schedule" ? process.cwd() : "",
  });
  console.log("Desktop release decision:", decision);
  if (process.env.GITHUB_OUTPUT)
    appendFileSync(process.env.GITHUB_OUTPUT, "build=" + (decision === "build") + "\n");
} else if (import.meta.main) {
  const digests = new Map<string, string>();
  const sums = downloads
    .map((name) => {
      const data = readFileSync(name);
      if (!data.length) throw new Error("Empty download: " + name);
      const digest = hash("sha256", data);
      digests.set(name, "sha256:" + digest);
      return digest + "  " + name + "\n";
    })
    .join("");
  writeFileSync("SHA256SUMS", sums);
  digests.set("SHA256SUMS", "sha256:" + hash("sha256", sums));
  publishDesktop(
    gh,
    process.env.GITHUB_RUN_NUMBER ?? "",
    process.env.GITHUB_SHA ?? "",
    digests,
    process.env.WINDOWS_SIGNING ?? "",
    manualMigration(),
  );
}
