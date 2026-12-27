# 安全问题报告

[English](./SECURITY.md) · [数据与权限](./PRIVACY.zh-CN.md) · [贡献指南](./CONTRIBUTING.zh-CN.md)

## 私下联系维护者

请勿在 Issue、讨论、PR 或构建日志中披露漏洞细节、凭据或私人联系方式。

1. 优先使用 GitHub 的[私密漏洞报告](https://github.com/zayx1228/Ekiden/security/advisories/new)。若入口暂不可用，请通过已有的保密渠道联系[维护者](https://github.com/zayx1228)。如果尚未建立联系，请先约定私密渠道，不披露问题细节。
2. 提供「设置 → 关于 Ekiden」中的构建信息、系统、受影响的 Agent 及版本、触发前提、使用虚构数据的最小示例、预期行为与影响。
3. 去掉令牌、登录目录、真实路径、聊天记录、项目文件和原始日志。检查截图里有无私人内容。修复验证后与维护者商量披露时间。

维护者应私下确认收件，用虚构数据复现，与报告者商定验证和披露方式。一般求助请到[问答区](https://github.com/zayx1228/Ekiden/discussions/categories/q-a)，可复现的故障请用[问题表单](https://github.com/zayx1228/Ekiden/issues/new/choose)。分享前先检查[诊断摘要](./PRIVACY.zh-CN.md)，不要提交原始 `status --json` 输出。若账号面临直接风险，请同时联系服务商，通过其原生工具撤销受影响的凭据。

## 支持范围

请基于默认分支或[最新桌面版](https://github.com/zayx1228/Ekiden/releases/latest)反馈。修复随当前版本线发布。旧安装包用于比较和恢复，不单独维护。版本差异与升级注意事项见[更新日志](./CHANGELOG.zh-CN.md)。

## 代码签名政策

[仓库所有者](https://github.com/zayx1228)维护发布流程并负责签名审批。[Desktop 工作流](./.github/workflows/desktop.yml)对同一份 main 提交并行执行测试和构建。签名和发布都必须等检查通过。Windows 目前提供未签名版本。只有明确标注签名的版本才使用 [SignPath Foundation](https://signpath.org/) 流程。第一轮审批覆盖 Ekiden.exe 和卸载程序，第二轮覆盖 NSIS 安装包。第三方程序保留上游签名。与 Agent 和其他服务交换的数据详见[隐私说明](./PRIVACY.zh-CN.md)。

## 运行陌生项目之前

- 先核对项目配置、Agent 启动命令、环境变量、技能与检查命令。项目声明可以启动本机程序。对模型提出只读要求仍需配合操作系统权限。
- 演示请使用临时目录和测试账号。工作树共享 Git 元数据，不能充当安全隔离环境。
- 从同一正式版下载对应平台的安装包或压缩包及 `SHA256SUMS`，运行或解压前核对摘要。校验值用于发现文件差异，不能证明发布者身份。见[构建与分发](./docs/MAINTAINERS.zh-CN.md)。
- 上一次写入可能仍在进行时，请先停止自动执行并确认实际进程状态。请勿把状态目录附在报告中。
