# Credits and licenses

[User guide](../DESKTOP.md) · [简体中文](./licenses.zh-CN.md)

Ekiden is an independent project. Product names describe compatible tools. They belong to their respective owners and do not imply sponsorship or endorsement. Ekiden’s letter badges identify agents in the model picker, on the Autopilot saddle and on the website.

## Code and artwork

- Ekiden’s original code, guides and [letter badges](../../desktop/LICENSE-AGENT-MARKS.txt) use the [Apache License 2.0](../../LICENSE). Keep the [notices](../../NOTICE) with redistributed copies. Third-party materials retain their own terms.
- The window controls, local protocol, isolated preload and file tree adapt parts of [OpenCode](../../desktop/LICENSE-OPENCODE.txt) under MIT. The [implementation notes](../MAINTAINERS.md#credits-and-implementation-notes) distinguish adapted code from design references.
- The website and desktop use [Lucide icons](../../desktop/LICENSE-LUCIDE.txt). The site serves Inter and JetBrains Mono locally. The app also bundles Noto Sans SC. These fonts use the SIL Open Font License 1.1.

## Desktop components

Find `THIRD-PARTY-NOTICES.txt` in `Ekiden.app/Contents/Resources` on macOS or the `resources` folder next to `Ekiden.exe` on Windows. It lists versions and notices for the dependencies included in that build.

- The [renderer credits](../../desktop/LICENSE-RENDERER.txt) cover the editor, terminal and preview libraries. PDF.js uses system fonts, Adobe character maps and the Foxit Symbol and Dingbats fonts. The package includes their licenses.
- Electron ships with its [license](../../desktop/LICENSE-ELECTRON.txt) and Chromium notices. For FFmpeg (LGPL 2.1 or later), use `FFmpeg-source.tar.gz` from the [release matching your build](https://github.com/zayx1228/Ekiden/releases). It includes the Electron patch and build instructions.
- On Windows, see the [ConPTY terms](../../desktop/LICENSE-CONPTY.txt). The [NSIS installer notices](../../desktop/LICENSE-INSTALLER.txt) accompany the download. For the StdUtils and Nsis7z plug-ins, see `Windows-installer-source.tar.gz` in the same release. The [source archive guide](../../third_party/README.md) covers the installer plug-ins and the Liberation Sans fonts distributed with the original 0.7.0 build.
