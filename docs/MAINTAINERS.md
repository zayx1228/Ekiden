# Desktop builds and credits

[简体中文](./MAINTAINERS.zh-CN.md) · [Contributing](../CONTRIBUTING.md) · [Architecture](./ARCHITECTURE.md) · [User guide](./DESKTOP.md)

For a ready-to-use download, see [installation](./guide/quickstart.md#installation). This page covers building, verifying and publishing Ekiden itself.

## Build a desktop package locally

**Windows x64.** Run `pnpm desktop:installer` for an unsigned, per-user NSIS installer at `build/windows/Ekiden-windows-x64-setup.exe`. It builds a separate bundle without rotating `release/`. Run `pnpm desktop:pack` in the repository and launch `release/win-unpacked/Ekiden.exe`. Keep the extracted directory intact. Use `pnpm desktop` for development on Windows and macOS.

**Local builds.** After a successful `pnpm desktop:pack` or `pnpm desktop:pack:mac`, `release/` retains the three newest complete builds across both platforms. New builds keep the standard paths. Older builds are ordered by `app.asar` creation time and removed with their associated files. Copy builds you need to keep outside `release/`. Invoking `electron-builder` directly skips rotation.

### macOS

Open a local build by double-clicking `Ekiden.app`. Electron is included. Git, agents and project-specific tools still come from the host. To build for Apple Silicon, run the following commands from the repository root.

```sh
pnpm install --frozen-lockfile
pnpm desktop:pack:mac
open "release/mac-arm64/Ekiden.app"
```

### Check an unpacked Windows build

Run this in PowerShell beside `Ekiden.exe` to check the bundled runtime. It restores the original environment variable when the check finishes. Leave this variable unset for normal desktop use.

```powershell
$previous = $env:ELECTRON_RUN_AS_NODE
try {
  $env:ELECTRON_RUN_AS_NODE = '1'
  & .\Ekiden.exe .\resources\app.asar\dist\cli.js doctor --runtime-only --json | Out-Host
  if ($LASTEXITCODE -ne 0) { throw "CLI check failed" }
} finally {
  $env:ELECTRON_RUN_AS_NODE = $previous
}
```

## Offline product site

Run `pnpm site:build` in the checkout and open `build/site/index.html` or `build/site/index.zh-CN.html`. Both work from disk. Distribute the complete directory. The desktop app includes the same files under `resources/guide`. To download the site as an artifact, [run Check manually](#desktop-releases) on `main`. Only this standalone run saves `ekiden-guide` for seven days.

[Publish website](https://github.com/zayx1228/Ekiden/actions/workflows/pages.yml) automatically updates the [website](https://zayx1228.github.io/Ekiden/) when a push to the public repository’s `main` branch changes a [listed site input](../.github/workflows/pages.yml). These include published guides, assets and shared build files such as `package.json` and `pnpm-lock.yaml`. Keep the paths in sync with [the manual](../site/manual.mjs) when adding content. Only `build/site` goes to GitHub Pages. To redeploy without changes, run the workflow manually on `main`. Check both languages and a download link after publishing.

Edit the [site sources](../site/home.mjs), user guides and [case library](../examples/README.md) in the repository. The generator uses an explicit list in [manual.mjs](../site/manual.mjs). Add paired pages and licensed assets there. Run `pnpm docs:compat` after changing the adapter registry. The build checks local URLs, anchors, labels, assets and external resource restrictions.

When changing a homepage screenshot, check the full PNG for private content first. Run `pnpm exec electron scripts/refresh-site-previews.mjs`, remove obsolete sizes for that capture in `site/previews` and commit the new WebP files with the original. Run `pnpm site:build` to check the source hashes and image links. Verify that clicking the image opens the matching full-size capture in both themes.

The homepage replay follows `pnpm example:cruise`. Capture only a disposable desktop profile. Keep the simulated agent and rate limit labels next to the demonstration. Recheck the regression on both revisions, the review decision and the local commit before replacing a recording.

Keep the web exports in `site/media` on the `homeMedia` list in [home.mjs](../site/home.mjs). Each language has a 1440 × 810 film and a 720 × 1280 portrait cut, both 40 seconds in H.264 with AAC audio. Use the same [chapter times](../site/film.mjs) for both. Keep source recordings and master exports outside the bundle. Run `pnpm test:desktop` to check offline playback, chapter links and the regression demo.

### Release destination

Ekiden checks the official `zayx1228/Ekiden` release feed without credentials. Keep the `repository` field in `package.json` aligned with the [approved destination](../src/repository.ts). Leave npm’s `private` flag enabled to prevent accidental registry publication. Run `pnpm docs:links`, `pnpm docs:compat` and `pnpm site:build` when updating links or supported agents.

Verify the release, checksums and links before merging changes to the download page. See the [upgrade guide](./guide/projects.md).

## Version policy

Use `MAJOR.MINOR.PATCH` in `package.json`. Increment the patch for compatible fixes and the minor for a feature release. During 0.x, mark incompatible changes in the next minor's upgrade notes. After 1.0 use a new major for incompatible changes. Start matching sections in the [English](../CHANGELOG.md) and [Chinese](../CHANGELOG.zh-CN.md) changelogs with one to eight plain bullets. Cover any migration or backup needs. The app and release page use the same notes.

A release is identified by the version, workflow number and exact Git revision. Several builds can ship under one product version. The `desktop-N-SHA12` tag keeps existing launchers compatible. Source builds have no workflow number. Only a clean checkout of the workflow commit can produce a numbered package.

## Desktop releases

Pushes to `main`, `codex/**` and `release/**` and PRs targeting `main` run the [Linux checks](../.github/workflows/check.yml). A newer commit on the same branch or PR cancels the previous check. Before pushing to `main`, run `pnpm verify:main` from a clean committed checkout. The [local hook](../CONTRIBUTING.md#maintaining-main) checks that exact commit.

For PRs changing only Markdown files at the root or under `docs/` or `examples/`, Linux runs `pnpm test:docs` alongside the credential scan, link checks, build and examples. If the comparison base is missing, the full suite runs.

Every day at 19:00 UTC (03:00 in Shanghai), **Desktop** compares the latest complete desktop release with the current `main` branch. When only the website, documentation, examples or tests have changed, the plan reports `no-desktop-changes` and skips both packaging and publication. The [website](#offline-product-site) updates independently. The offline guide ships with the next desktop release.

Changes to CI, scheduling, release retention or publishing alone also skip the daily build. The planner checks the packaging jobs and Windows signing settings in the two desktop workflows. If the publisher changes, it reads the previous release’s version and changelogs with the current parser and checks them against the published notes. It never runs code from a past release.

Pending changes to the client, dependencies, bundled metadata, signing, packaging commands or shipped files still trigger cross-platform checks and Windows x64 and macOS arm64 builds. This applies even if the last commit only changed documentation. Failed or cancelled runs leave the comparison baseline unchanged. If you move packaging logic into another workflow, update the [planner](../scripts/publish-desktop.ts) and its [tests](../tests/publish-desktop.test.ts).

- To verify all platforms without publishing, select **Actions → Check → Run workflow** or run `gh workflow run check.yml --ref main`.
- To build and publish, select **Actions → [Desktop](https://github.com/zayx1228/Ekiden/actions/workflows/desktop.yml) → Run workflow** on `main` or run `gh workflow run desktop.yml --ref main`. Manual runs can ship a guide-only update. If the latest verified release already uses this commit, the workflow skips the build. Select **Rebuild** or add `-f rebuild=true` to replace it.
- Releases run one at a time. The publisher checks that the commit is still the tip of `main` before publishing and before retiring older builds.

**After a reviewed history rewrite only.** Ordinary releases and rebuilds reject divergent history. Back up the published files, verify the commit mapping and review the new main tree before replacing a build of the same product version. Calculate the confirmation locally with `node -p "require('node:crypto').hash('sha256', 'OLD:NEW')"`. Replace `OLD` with the latest verified release's full commit ID and `NEW` with the reviewed full main commit ID. Use lowercase and no spaces. Run `gh workflow run desktop.yml --ref main -f rebuild=true -f migration=DIGEST` with the resulting digest. Both jobs check the pair, version, old tag and checksums. If either commit changes, review again. A rollback is rejected.

Each desktop build runs the full suite again on Linux, macOS and Windows, even if a separate Check run passed. Windows splits the files between two runners. To reproduce a Windows group locally, run `pnpm test --project=cruise-core` for cruise, resume and CLI supervisor tests or `pnpm test --project=remaining` for everything else. New tests land in the second group unless explicitly assigned in [vitest.config.ts](../vitest.config.ts). Run `pnpm test` for both. Both Windows jobs must pass before publication.

For unsigned releases, each package job checks both example configurations through the CLI extracted from its ZIP, exercises Electron in isolated profiles and runs `pnpm example:relay` before upload. Standalone and pre-signing checks build and test the desktop themselves. No model credentials are required.

CI supervisor tests use the CLI compiled in the same job. Node's compile cache stays in the runner's temporary directory. To reproduce the compiled path, run `pnpm build` first and set `EKIDEN_TEST_BUILT_CLI=1` only for the test command.

[Both builds](../.github/workflows/build-desktop.yml) run alongside the full suite for the same revision. Only the publish job can write a release, after all tests and both packages succeed. A clean hosted Windows runner silently installs the NSIS package at its default path (`%LOCALAPPDATA%/Programs/Ekiden Desktop`), checks the Start menu entry and installed CLI, compares the installed executable and app archive with the ZIP source, then uninstalls and checks that the independent ZIP launcher's directory (`Programs/Ekiden`) and user profile remain intact. Both ZIPs must pass a bundled CLI check after extraction. macOS also checks the ad hoc signature. Both clients go to the [same release](https://github.com/zayx1228/Ekiden/releases/latest) after upload and SHA-256 verification.

The release plan rejects a missing branch, a rollback or a history that diverges from the latest release. Rerun a workflow only while its exact SHA is still at the tip of main. Temporary artifacts are removed on success and retained for one day on failure. Rerun all jobs if the artifacts expire.

The Desktop workflow keeps the newest successful build of each of the last three **distinct product versions**, ordered by workflow number. For example, after builds 21–23 of 0.5.1, the first successful 0.6.0 leaves 0.5.1 build 23 available. Another 0.6.0 replaces only the previous 0.6.0. A late build cannot displace a newer build of the same version. Releases created outside the workflow, previews, drafts, incomplete uploads, unversioned legacy builds and releases with unexpected attachments stay outside automatic rotation. Previously retired downloads are not recreated.

The publisher verifies the draft and published asset digests and checks the actual tag against the full commit. A retry checks the existing release against its own `SHA256SUMS` without overwriting files. Before cleanup it verifies retained downloads and checks every tag scheduled for removal. If verification fails, inspect the release, tag and checksum file before retrying. Never force a tag to agree. Cleanup uses individual GitHub operations. If one fails, check which releases remain before rerunning.

### State upgrades and recovery drill

Before upgrading, stop the desktop, CLI and background cruises. Confirm there is no active writer. Back up the **whole** state directory, including SQLite sidecars, logs and saved skills. Keep it private. The first writable open upgrades unnumbered databases in one transaction. [Schema migrations](../src/store-schema.ts) advance `PRAGMA user_version` only after all steps succeed. Append steps for future versions and keep existing entries in order. Read-only history access never migrates a profile. An unsupported future version blocks a writable open. Older releases may lack this guard.

1. Rehearse on a disposable profile. Keep one saved draft, a finished conversation and a cancelled cruise. Stop all processes and make two copies. Use `EKIDEN_STATE_DIR` to select a copy for each launch. Verify the upgrade twice, including the draft and cancellation status. Run `pnpm exec vitest run tests/store-schema.test.ts tests/publish-desktop.test.ts` for offline failure and retry scenarios.
2. For a bad release, pause distribution, warn users and record the affected version, build number and SHA. Verify a retained build against its checksum file. If rollback is necessary, open the untouched **pre-upgrade copy** with that build. Preserve newer history separately. Never lower `user_version`, reuse an upgraded database in an older client or restart uncertain work.
3. Fix or revert the regression in a new commit. Publish a new patch version with bilingual recovery notes. Confirm the new tag and downloads, then test both a fresh profile and a copy of the affected profile before recommending the update.

### Release privacy and licenses

The Linux check scans the tracked snapshot with a checksum-pinned Gitleaks binary. For a visibility change, also review all branches, tags, pull request refs, commit identities, workflow logs, assets and release notes. A clean checkout scan does not cover older objects or GitHub metadata. Keep real credentials and local account files outside the repository. Revoke a compromised secret first.

The renderer build uses esbuild input metadata and installed production dependencies to create `THIRD-PARTY-NOTICES.txt` in the client resources. Review new licenses, native components, fonts and third-party artwork before adding them. Keep vendor notices intact. Check the unpacked package with `node scripts/check-package.mjs <folder>`. It verifies the allowed archive roots, installed package notices, Electron and Chromium licenses, CLI and native terminal files. Keep all file patterns in the shared allowlist. An exclusion-only platform file set can package the entire working directory.

The release includes `FFmpeg-source.tar.gz` with the matching Chromium FFmpeg sources, Electron patch and instructions. For every Electron change, trace [Electron DEPS](https://github.com/electron/electron/blob/v44.9.1/DEPS), [Chromium DEPS](https://chromium.googlesource.com/chromium/src/+/refs/tags/152.0.7977.167/DEPS) and the [Electron patch series](https://github.com/electron/electron/tree/v44.9.1/patches/ffmpeg). Update `scripts/runtime-source.mjs`, verify the archive and apply the patch in a clean directory. Retain the LGPL text, shared library and upstream notices. Use third-party marks only to identify the corresponding services, avoid implying endorsement and review each owner's current terms.

The release also includes [Windows installer plug-in sources](../third_party/README.md) in `Windows-installer-source.tar.gz`. When upgrading electron-builder, compare the actual installer plug-ins against their upstream binaries. Review the terms, preserve the matching sources and update the archive and checksum before publishing. The portable ZIP does not run the installer.

### Windows signing

The release workflow pins `WINDOWS_SIGNING` to `unsigned` until signing is configured. No request is sent to a signing service. For a future public release, follow the [Foundation conditions](https://signpath.org/terms) and [apply](https://signpath.org/apply) with an existing installer release, project and privacy links, MFA, identified reviewers and verifiable usage. Approval is discretionary.

1. After acceptance, connect only this repository to the [GitHub integration](https://docs.signpath.io/trusted-build-systems/github). Restrict signing to reviewed main builds of the Desktop workflow and configure manual approvals. Update the [policy](../SECURITY.md#code-signing-policy) and Foundation credit on the project page.
2. Import `.github/signpath/windows-inner.xml` and `.github/signpath/windows-installer.xml` in SignPath using their filenames without the extension as configuration slugs. Each restricts signing to named Ekiden executables for the exact four-part product version. Do not sign third-party helpers.
3. Set the repository Actions secret `SIGNPATH_API_TOKEN` for a submitter and variables `SIGNPATH_ORGANIZATION_ID`, `SIGNPATH_PROJECT_SLUG` and `SIGNPATH_SIGNING_POLICY_SLUG`. Keep approval credentials separate. In the same reviewed commit, restore `needs: check` on the `package` job in `.github/workflows/build-desktop.yml` and set `smoke_in_package` to `false` on `check`. Set `WINDOWS_SIGNING` in `desktop.yml` to `signpath` in that commit. The signing preflight requires a successful check dependency.
4. Approve the app and uninstaller together, then the rebuilt installer. Like [Orca](https://github.com/stablyai/orca/blob/32c74c490d6ff2422a58ea2925d092b34466a588/.github/workflows/release-cut.yml), Ekiden captures the transient NSIS uninstaller before embedding it. Each request allows one hour. A timeout, missing credential, unexpected publisher, invalid signature or missing timestamp blocks publication. Check existing requests before retrying a failed job to avoid duplicate approvals.

## Credits and implementation notes

- Inter, Noto Sans SC and JetBrains Mono load from the local package. Font licenses ship in `dist/desktop/fonts`. Data links use @xmldom/xmldom for XML and fflate for PPTX output.
- Office previews read selected ZIP entries with yauzl. PDF.js uses a local worker, character maps, system fonts and two bundled fallbacks (FoxitSymbol and FoxitDingbats). Their licenses are packaged under `dist/desktop/pdf-licenses`.
- The sidebar, navigation and composer bundle [Lucide icons](../desktop/LICENSE-LUCIDE.txt).
- The Autopilot horse and trail are local vector artwork. The saddle, model picker and website share Ekiden’s [letter badges](../desktop/LICENSE-AGENT-MARKS.txt).
- The Windows and macOS controls, local renderer protocol and [isolated preload](https://github.com/anomalyco/opencode/blob/da5e8f154c3dd382ac84016bd6efefdeb9ca3f47/packages/desktop/src/preload/index.ts) adapt [OpenCode Desktop](https://github.com/anomalyco/opencode/tree/da5e8f154c3dd382ac84016bd6efefdeb9ca3f47/packages/desktop/src/main/windows) at `da5e8f154c3dd382ac84016bd6efefdeb9ca3f47`. Ekiden uses an asset allowlist and its own IPC methods. Windows packaging uses `electron-builder`. The [MIT license](../desktop/LICENSE-OPENCODE.txt) ships with the app.
- File review draws on [Codex change review](https://learn.chatgpt.com/docs/code-review). History and branches draw on [VS Code source control](https://code.visualstudio.com/docs/sourcecontrol/history). The file tree uses familiar [Explorer commands](https://github.com/microsoft/vscode/blob/dc8a5bd88b01231e5f400c2d6e9b15b80ba60e62/src/vs/workbench/contrib/files/browser/fileActions.contribution.ts).
- Lazy directory loading, collapse caching and stale request handling adapt the [OpenCode file tree](https://github.com/anomalyco/opencode/blob/da5e8f154c3dd382ac84016bd6efefdeb9ca3f47/packages/app/src/workspaces/files/tree-store.ts) and its [directory state machine](https://github.com/anomalyco/opencode/blob/da5e8f154c3dd382ac84016bd6efefdeb9ca3f47/packages/app/src/workspaces/files/tree-machine.ts). Messages and previews use [Markdown-it](https://github.com/markdown-it/markdown-it) and [Highlight.js](https://github.com/highlightjs/highlight.js). The Git graph renders SVG edges from the parent list of [`git log --topo-order`](https://git-scm.com/docs/git-log).
- The editor uses [CodeMirror 6](https://codemirror.net/). The integrated terminal follows the [OpenCode PTY interface](https://github.com/anomalyco/opencode/blob/da5e8f154c3dd382ac84016bd6efefdeb9ca3f47/packages/core/src/pty/pty.node.ts) and uses xterm.js with [node-pty](https://github.com/microsoft/node-pty/tree/main/examples/electron) and Windows ConPTY.
- [T3 Code](https://github.com/pingdotgg/t3code/blob/c577f01949761a1c1d3b49a9544f58fede185c61/docs/internals/01_architecture.md) uses its own workspace RPC contract. [Orca](https://github.com/stablyai/orca) manages workspaces and agent sessions through its desktop runtime. Both informed workspace and task navigation.

## Runtime limits

The TypeScript orchestrator manages agents, permissions, quotas and task state. Project windows share local SQLite storage. Closing a window closes its terminals and execution contexts. The sandboxed renderer uses a restricted preload API. The editor accepts text files up to 256 KB and previews images up to 8 MiB. Markdown documents can include up to 20 images totaling 8 MiB. File saves, staging and commits are exclusive with orchestration in the same worktree. The conversation opens on the latest 30 turns. Earlier pages are read on demand. Full records remain in the state store.
