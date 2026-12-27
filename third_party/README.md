# Source downloads for redistributed components

These archives keep their upstream licenses. They are separate from Ekiden’s Apache-2.0 code. No step in the app opens or executes these archives.

## Windows installer

[Download Windows-installer-source.tar.gz](./Windows-installer-source.tar.gz) for the StdUtils 1.14 and Nsis7z 19.00 plug-ins in the Windows setup program. Its SHA-256 is `5bb285b54569e853aace698beeec2b742e180177b965aa557c647849ec300031`. The same archive accompanies new Windows releases. See [installer notices](../desktop/LICENSE-INSTALLER.txt) for the separate terms of NSIS, its bundled components and external plug-ins.

The archive includes both plug-ins’ sources, the relevant LZMA SDK 19.00 sources, upstream notices, project files, build directions and a file manifest. Run `sha256sum -c SHA256SUMS` inside the extracted directory to verify the files. The README identifies the upstream development libraries needed for a rebuild. The unmodified Unicode plug-ins matched the DLLs extracted from the original public setup program. Check the plug-ins and update this archive when changing installer tooling.

- [StdUtils](https://github.com/lordmulder/stdutils/releases/tag/1.14) and its [LGPL clarification](https://github.com/lordmulder/stdutils/blob/1.14/LGPL_CLARIFICATION.txt)
- [Nsis7z](https://nsis.sourceforge.io/Nsis7z_plug-in) and the [LZMA SDK](https://www.7-zip.org/sdk.html)
- [SpiderBanner](https://nsis.sourceforge.io/SpiderBanner_plug-in) and [WinShell](https://nsis.sourceforge.io/WinShell_plug-in) are separate installer plug-ins. The latter is described as freeware. Their binaries are not in this source archive.

## Original public 0.7.0 build 2

[Download the Liberation Fonts 1.07.4 source](./fonts-liberation_1.07.4.orig.tar.gz) for the four unmodified Liberation Sans fonts in that build’s PDF.js resources. The [PDF.js distribution notes](https://github.com/mozilla/pdf.js/blob/v6.5.438/external/standard_fonts/README.md) identify the version. The source includes the editable SFD files, build scripts, GNU GPL v2 and the Liberation font exception. Read `License.txt`, `COPYING` and `README` in the archive.

The upstream tarball is preserved byte for byte from [Debian’s source archive](https://deb.debian.org/debian/pool/main/f/fonts-liberation/). Its SHA-256 matches [Debian’s source manifest](https://deb.debian.org/debian/pool/main/f/fonts-liberation/fonts-liberation_1.07.4-11.dsc), `ad98b7498dc2992f7f0868f79b65ce4a720a3acdb63ab3f1f1cb6881117a5406`. Later Ekiden builds use the host’s system fonts and do not include those four files in the app.

The [original agent icon notices](https://github.com/zayx1228/Ekiden/blob/25e9fcb29cc175e8dd55280eb90fb87c08c8e1e3/desktop/LICENSE-AGENT-MARKS.txt) remain available for that build. See also the supplemental [renderer credits](../desktop/LICENSE-RENDERER.txt) and [Electron patch license](../desktop/LICENSE-ELECTRON.txt).
