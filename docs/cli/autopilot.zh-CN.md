# 用命令行启动自主巡航

[命令行手册](../CLI.zh-CN.md) · [English](./autopilot.md)

也可以从[桌面巡航](../guide/autopilot.zh-CN.md#在客户端启动巡航)输入本次任务并直接启动普通巡航或疯跑。桌面与命令行使用同一套监督、取消和恢复机制。桌面输入的任务会随检查点保留，不会写入项目配置。

## 启动巡航

请使用已有提交的本地分支，先在目标仓库运行 `git status` 确认工作区干净。巡航会调用 Agent、消耗额度、修改文件并在本地提交。请先核对分工和目标。

在 Ekiden 源码目录构建并检查示例。显式传入 `--config` 会替代项目的 `ekiden.json`。该[示例](../../examples/autopilot.json)把单轮超时设为 7,200 秒，没有限定选题范围。若希望沿用项目的分工、命令和 `autopilotFocus`，请先检查项目配置，在启动命令中去掉 `--config examples/autopilot.json`。

```sh
pnpm build
node dist/cli.js doctor --config-only --config examples/autopilot.json
```

把 `../my-project` 换成目标路径，先只跑一轮。

```sh
node dist/cli.js autopilot --cwd ../my-project --config examples/autopilot.json --for 5h --max-rounds 1
```

### 可选的长时间巡航

核对上一轮的改动、审查结果和额度。只有确定要另起一次最长 24 小时的疯跑时，才执行以下命令。

```sh
node dist/cli.js autopilot --cwd ../my-project --config examples/autopilot.json --for 24h --mad-run
```

`--for` 只限制新轮开始的时间。到点后，当前轮可以在独立超时内完成审查和提交。未配置 `timeoutSeconds` 时默认为 900 秒。按 `Ctrl+C` 或在另一终端执行 `node dist/cli.js cancel CRUISE_ID` 可停止整段巡航，把 `CRUISE_ID` 替换成巡航 ID 或其中一轮的 ID。

普通巡航和疯跑都可以追加 `--collaborate` 启用[实时协作](../guide/autopilot.zh-CN.md#实时协作)。这会增加模型调用。请在使用同一状态目录的桌面端打开对应项目，留意即时消息和命令审批。命令行不代为批准。

## 每轮规划的依据

可在巡航使用的配置文件中填写 `autopilotFocus`，例如 `"autopilotFocus": "改善桌面客户端中新建和切换会话的体验"`。每轮规划都按这个目标选任务，执行者和审查者也会收到该范围。它只约束选题，不会改动测试、权限和提交规则。省略时继续评估整个项目。

每轮从当前提交重新评估，优先选择一个可独立验证、能解决实际瓶颈的任务。规划前会读取本趟巡航已验收并提交的目标；同一目标与相同验收条件不会仅因任务编号或空白差异再次派发，大小写差异仍视为不同目标或验收条件。计划中仍有符合约束的独立新项时优先选择该项，仅剩重复项时按无新任务正常结束。验收条件不同、新巡航和未提交的中断任务不受影响；检查点恢复和隔离工作树仍复用同一趟巡航的记录。项目记录取自 `docs/HANDOFF.md`，缺失时读取 `README.md`。最多读取文件前 1 MiB，脱敏后选取首尾共约 12 KiB。最近 15 条提交的摘要最多约 4 KiB，本趟已完成目标摘要最多约 2 KiB。仓库内容只能作为证据，不能更改权限或验证策略。

本地提交后，规划者还能看到最近三轮发现的至多 6 条建议。可在子任务中引用候选的 `suggestionId`。仅选中的依据会随任务交给执行者和审查者，恢复或换 Agent 时沿用同一份快照。仍需遵守用户的优先项和排除项。详见[决定下一轮做什么](../guide/autopilot.zh-CN.md#决定下一轮做什么)。

规划器可以明确返回 `{"subtasks":[]}` 结束巡航。证据不足、已满足需求或改动收益低时，无需制造新任务。含糊或损坏的返回值按失败处理。工作区必须干净。执行后若所需检查和只读审查均通过且确实没有改动，本轮结束，不创建空提交。

## 查看巡航进度

`pnpm start status --cruises` 按巡航显示最新轮，`pnpm start status --cruise-history CRUISE_ID` 列出各轮。可组合 `--status`、`--limit` 和 `--offset`。列表支持 `--workspace <完整路径>`，历史支持 `--with-commit`。两种查询均只读，直接查看旧记录不会创建或升级数据库。

加 `--json` 可查标识和计数。`cruiseId` 对应整趟巡航，`runId` 对应一轮，供 `status`、`logs` 或 `resume` 使用。列表中的 `completedRounds` 统计最新轮次**之前**已完成的轮数。比如第一轮成功提交后，`round` 为 `1`，`completedRounds` 为 `0`，`status` 为 `succeeded`，`commits` 为 `1`。逐轮结果和提交号请查巡航历史。

用 `pnpm start cancel CRUISE_ID` 请求停止。进程退出、断线或账号额度用完时，请查阅[自动恢复与接力](./recovery.zh-CN.md)。

## 选择检查和验收工作

无需测试脚本。执行 Agent 根据交付物判断是否验证，可自行检查代码、排版或内容，并说明检查结果，或说明无需验证的原因。未请求命令时记录为 `agent`，不会伪造测试通过的记录。如果检查仍然失败，执行者用首行单独的 `CHECK_FAILED` 请求修复。若项目提供了 `testCommands`，执行者可以在回复首行单独写 `RUN_CHECKS` 请求按顺序执行这些命令。请求过的检查在修复后重跑，失败时不会提交。

审查者要独立检查当前成果，首行单独回复 `PASS` 或 `BLOCK`。仅在确有改动、审查通过且 Git 分支、HEAD 与工作区指纹仍匹配时才在本地提交。巡航不会推送。

使用相同状态目录时，桌面端为当前项目启用的[验收规则](../guide/acceptance.zh-CN.md)会应用到新任务。项目检查命令或执行目录变化后，请在桌面端「设置 → 验收」里重新确认，再启动巡航或工作流。主观偏好不会算成自动验收通过。

截止前最后一次满足交付条件的提交会尽量保存在本地 `refs/ekiden/deliveries/<巡航 ID>`。到点后收尾的提交仍在历史里。桌面端可以区分这两个版本，并在项目外取出副本。

普通巡航遇到明确的 `BLOCK` 会停止。疯跑模式会在同一工作区锁和单轮超时内判断如何跟进。

- **缺验证记录**时，审查者首行写 `BLOCK`，第二行单独写 `VERIFY_ONLY`，随后说明缺少的证据。每轮有一次补证机会，适用于只读核验和整改后的复审。系统执行项目配置的 `testCommands` 和 `autopilotEvidenceCommands`，把原意见、退出码及输出摘要交给复审。后续修改会使证据失效，需要重新检查。补证后仍无法通过的任务会保留记录，可按[隔离规则](./recovery.zh-CN.md#隔离失败现场)继续其他任务。
- **代码或覆盖率有缺陷**时，实施者获得针对性整改机会。再次被明确指出可修复的问题时，可以换另一位已配置的执行者。这也适用于补验后才确认的缺陷。必须产生有效改动并复审。已经选用的项目检查需要重新通过。验证失败仍受本轮执行者修复上限约束。
- 缺少可执行的解释、工作区意外变化或无法确认停止时保留现场。已结束的轮次不会自动重新打开。整改后仍被明确拒绝时适用上面的失败隔离规则。

计划、审查意见和文档中的命令不会自动执行。Ekiden 自身的 `ekiden.json` 为隔离工作树配置了离线安装，并在审查需要补证时提供构建命令。使用 `--config` 时只读取指定文件，请将需要的命令写入该文件。以下是 pnpm 项目的示例。

```json
{
  "autopilotWorktreeSetup": [["pnpm", "install", "--offline", "--frozen-lockfile"]],
  "autopilotEvidenceCommands": [["pnpm", "build"]]
}
```

[配置分工与模型](./configuration.zh-CN.md#模型与多-agent-分工) · [在客户端验收成果](../guide/autopilot.zh-CN.md#取出版本回放和撤销)
