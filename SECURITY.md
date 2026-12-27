# Reporting a security issue

[简体中文](./SECURITY.zh-CN.md) · [Data and permissions](./PRIVACY.md) · [Contributing](./CONTRIBUTING.md)

## Contact the maintainer privately

Keep vulnerability details, credentials and contact addresses out of issues, discussions, pull requests and build logs.

1. Use [Report a vulnerability](https://github.com/zayx1228/Ekiden/security/advisories/new) if available. Otherwise use an existing confidential channel with the [maintainer](https://github.com/zayx1228). If you have no channel, ask to arrange private contact without disclosing the issue.
2. Include the build from **Settings → About Ekiden**, OS, affected agent and version, prerequisites, a minimal example using invented data, expected behavior and impact.
3. Leave out tokens, credentials, login folders, chat history, private paths, real project files and unedited logs. A screenshot can reveal them too. Coordinate disclosure with the maintainer after a fix has been verified.

The maintainer should acknowledge privately, reproduce with synthetic data and agree on verification and disclosure with the reporter. For ordinary problems use [Q&A](https://github.com/zayx1228/Ekiden/discussions/categories/q-a) or the [bug form](https://github.com/zayx1228/Ekiden/issues/new/choose). Review any [diagnostic summary](./PRIVACY.md) before sharing it. Never submit raw `status --json`. Report immediate account risks to the provider and revoke affected credentials using its own tools.

## Support scope

Report issues against the current default branch or the [latest desktop build](https://github.com/zayx1228/Ekiden/releases/latest). Fixes ship on the current line. Older archives are available for comparison and recovery without a separate maintenance commitment. Review the [change history](./CHANGELOG.md) for affected versions and upgrade notes.

## Code signing policy

The [repository owner](https://github.com/zayx1228) maintains the release workflow and reviews signing requests. The [Desktop workflow](./.github/workflows/desktop.yml) builds from the exact main commit alongside tests. Signing and publication require successful verification. Windows downloads are currently unsigned. Only a release explicitly marked as signed uses the [SignPath Foundation](https://signpath.org/) workflow. Its two approvals cover Ekiden.exe with its uninstaller, then the NSIS installer. Vendor binaries keep their upstream signatures. See the [privacy policy](./PRIVACY.md) for data exchanged with agents and services.

## Before running unfamiliar projects

- Inspect project settings, agent launch commands, environment overrides, skills and checks first. A project declaration can run local software. A model instruction to work read-only cannot replace operating-system permissions.
- Use a disposable checkout and test accounts for demonstrations. Worktrees share Git metadata and are not a security boundary.
- Download your installer or archive and `SHA256SUMS` from the same release. Compare the digest before opening the file. This detects a mismatched file and does not establish who built it. See [build and distribution](./docs/MAINTAINERS.md).
- Stop automation if a previous writer might still be active. Confirm its actual state before resuming. Do not attach the state directory to a report.
