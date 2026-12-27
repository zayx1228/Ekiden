# 致谢与许可

[使用手册](../DESKTOP.zh-CN.md) · [English](./licenses.md)

Ekiden 是独立项目。文中的产品名称归各自权利人所有，仅用于说明兼容性，不代表厂商赞助或背书。模型选择器、巡航鞍布和官网使用 Ekiden 自绘的字母徽章来区分 Agent。

## 代码与设计

- Ekiden 的原创代码、文档和[字母徽章](../../desktop/LICENSE-AGENT-MARKS.txt)采用 [Apache 2.0 许可](../../LICENSE)。再分发时请保留[版权声明](../../NOTICE)。第三方材料各自适用其原有许可。
- 窗口控件、本地协议、隔离预加载和文件树改编了 [OpenCode 的部分代码](../../desktop/LICENSE-OPENCODE.txt)，保留其 MIT 许可。[实现说明](../MAINTAINERS.zh-CN.md)区分了代码改编和设计参考。
- 官网与桌面端使用 [Lucide 图标](../../desktop/LICENSE-LUCIDE.txt)。官网本地加载 Inter 和 JetBrains Mono，桌面端另含 Noto Sans SC。这些字体采用 SIL Open Font License 1.1。

## 桌面端组件

在 macOS 上，可在 `Ekiden.app/Contents/Resources` 中找到 `THIRD-PARTY-NOTICES.txt`。在 Windows 上，该文件位于 `Ekiden.exe` 旁的 `resources` 文件夹。其中列出了该构建实际包含的依赖版本与许可声明。

- [界面组件声明](../../desktop/LICENSE-RENDERER.txt)涵盖编辑器、终端和预览组件。PDF.js 使用系统字体、Adobe 字符映射及 Foxit Symbol、Dingbats 字体。随包资源附有相应许可。
- Electron 随附[许可原文](../../desktop/LICENSE-ELECTRON.txt)和 Chromium 声明。FFmpeg 采用 LGPL 2.1 或更高版本。请从[对应构建的发布页](https://github.com/zayx1228/Ekiden/releases)下载 `FFmpeg-source.tar.gz`，其中包含 Electron 补丁和构建说明。
- Windows 终端请查阅 [ConPTY 条款](../../desktop/LICENSE-CONPTY.txt)。[NSIS 安装器声明](../../desktop/LICENSE-INSTALLER.txt)随包提供。可在同一发布页下载 `Windows-installer-source.tar.gz`，获取 StdUtils 和 Nsis7z 的源码。安装器插件及首个 0.7.0 发布包内的 Liberation Sans 字体均可在[源码归档说明](../../third_party/README.md)中查找。
