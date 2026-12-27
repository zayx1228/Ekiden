# Acceptance checks

[User guide](../DESKTOP.md) · [简体中文](./acceptance.zh-CN.md)

Use a project rule to catch regressions in an output. Record a desktop scenario to check the steps you perform in the app after an update.

## Protect an output

1. On a finished result choose **Protect this fix**, or open **Settings → Acceptance → Add a rule**. Enter the requirement, choose a check and fill in any requested file and match fields. For example, require `Contact support` in `README.md`, forbid obsolete wording, preserve a reference file or limit text on the first slide. A subjective preference needs a person to check it.
2. Choose **Save rule** and review the recorded result. A committed sample can be compared with its parent to tell whether the issue occurred before the fix. Enabled rules apply to subsequent tasks. Agents receive the rule text, so exclude secrets.
3. If you choose a project check, read the commands and working directory before enabling it. Changed commands or a new subdirectory pause workflows and cruises before dispatch. Use **Settings → Acceptance → Review checks** to approve trusted changes, or disable the rule. Remove obsolete rules with **Delete rule**.

## Record a desktop scenario

1. Choose **Settings → Acceptance → Record a scenario**. Name it and choose **Start recording** to open the separate sample window.
2. Demonstrate up to 24 supported actions. Try creating a project and chat, switching agents, opening `README.md` and archiving and restoring the project. Sample controls cannot access your other projects. Recording uses no provider calls.
3. Choose **Save and check**. Steps and screenshots stay in the local profile. Enabled checks replay when an updated client starts. Open a failed step to compare screenshots. Choose **Check now** to repeat it or turn off automatic checks for that scenario.

[Review Autopilot results](./autopilot.md#review-a-cruise) · [Configure project commands](../cli/autopilot.md#choosing-checks-and-accepting-work)
