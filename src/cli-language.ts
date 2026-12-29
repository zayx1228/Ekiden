import { locale, setLanguage } from "./i18n.js";
import { stateDirectory } from "./runtime.js";
import { Store } from "./store.js";
import { preferenceFields } from "./preferences.js";

const chinese: Record<string, string> = {
  "Use a direct session without automatic planning, workers or fallback":
    "直接使用单人会话，关闭自动规划、委派和候补",
  "Load a feature map from JSON (requires --task and testCommands)":
    "从 JSON 加载功能清单和依赖（需要 --task 和 testCommands）",
  "--feature-map requires --task and configured testCommands":
    "使用 --feature-map 需指定 --task 并配置 testCommands",
  "Cannot read --feature-map. Use a local JSON file with unique IDs, valid dependencies and acceptance criteria.":
    "无法加载 --feature-map。请检查本地 JSON 文件、唯一编号、依赖和验收条件。",
  "Feature map invalid. Inspect the saved round before continuing.":
    "功能清单无效。请先检查已保存的回合。",
  "Features · {0}/{1} verified · {2} pending · {3} blocked":
    "功能清单 · 已验收 {0}/{1} · 待完成 {2} · 受阻 {3}",
  "Active feature · {0}": "正在处理 · {0}",
  "Next eligible feature · {0}": "下一项可做 · {0}",
  "Requires · {0}": "依赖 · {0}",
  "Blocked by · {0}": "受阻于 · {0}",
  "feature map complete": "功能清单全部验收",
  "feature map blocked": "功能清单受阻",
  "verified without edits": "无需修改，已验收",
  verified: "已验收",
  active: "进行中",
  ready: "可开始",
  waiting: "等待依赖",
  "Stop the addressed chat attempt and replan with a new user message":
    "中断指定的对话步骤，带着新消息重新规划",
  "Current attempt ID from status --json": "由 status --json 获取当前尝试 ID",
  "Check the run ID, attempt ID and message. Do not include credentials.":
    "请核对运行 ID、尝试 ID 和消息，禁止包含凭据。",
  "Select the project of the active orchestrated chat.": "请选择正在自动编排的会话所属项目。",
  "Message queued. Replanning waits for a confirmed stop.":
    "已收到消息，确认当前步骤停止后将重新规划。",
  "Read-only planner · {0}": "只读规划者 · {0}",
  "Plan · {0}": "计划 · {0}",
  "Files · {0}": "文件 · {0}",
  "Planned check · {0}": "计划验证 · {0}",
  "Replan if · {0}": "重新规划条件 · {0}",
  "Progress review · {0}": "进度复核 · {0}",
  "reported by the executor": "执行者自报",
  'Send guidance · steer {0} "MESSAGE" --attempt {1}':
    '补充要求 · steer {0} "新消息" --attempt {1}',
  "goal unverified": "目标尚未验证",
  "priority unresolved": "追加任务尚未解决",
  "User tasks still queued · {0}": "尚未开始的追加任务 · {0}",
  "No successful read-only inspection was recorded for this feature review":
    "本轮功能审查没有成功的只读检查记录。",
  "Feature review lacks a numbered observation for each required criterion":
    "功能审查缺少逐项编号的验收依据。",
  "No runs.": "暂无运行记录。",
  "No cruises.": "暂无巡航。",
  "No cruise history.": "暂无巡航历史。",
  STATUS: "状态",
  PHASE: "阶段",
  SUBTASKS: "子任务",
  CWD: "工作目录",
  CRUISE: "巡航",
  RUN: "运行",
  ROUND: "轮次",
  COMMITS: "提交数",
  DEADLINE: "截止时间",
  CANCEL: "取消",
  WORKSPACE: "工作区",
  BRANCH: "分支",
  COMMIT: "提交",
  requested: "已请求",
  no: "否",
  "phase ": "阶段 ",
  "candidate ": "候选 ",
  "reason ": "原因 ",
  "retries ": "重试次数 ",
  "sweeps ": "尝试轮数 ",
  "next probe ": "下次检查 ",
  "Reconnect: ": "重连 · ",
  "Setup retry: ": "隔离初始化重试 · ",
  "waiting for automatic retry at ": "等待自动重试 · ",
  "State: ": "状态 · ",
  " · phase ": " · 阶段 ",
  "usage not reported": "未报告用量",
  "this round usage not reported": "本轮未报告用量",
  "this round reported {0} tokens": "本轮上报 {0} Token",
  "Cruise usage: ": "全程用量 · ",
  " tokens": " Token",
  "CWD: ": "工作目录 · ",
  "Autopilot: round ": "巡航轮次 · ",
  " · until ": " · 截止 ",
  "Local commit: ": "本地提交 · ",
  "Previous delivery: ": "上一轮交付 · ",
  "Linked delivery (round {0}): ": "已关联交付（第 {0} 轮）· ",
  "Acceptance: still pending · execution {0} · user acceptance not confirmed":
    "验收 · 仍待核对 · 执行{0} · 尚未确认用户验收",
  "Acceptance: unknown · execution {0} · previous criteria could not be linked reliably":
    "验收 · 未知 · 执行{0} · 无法可靠关联上轮验收条件",
  "Previous review · all criteria had evidence. Current round still in progress.":
    "上轮审查 · 各项均有依据。本轮仍在进行。",
  "Acceptance: no open criteria in the latest linked review · execution {0}":
    "验收 · 最新已关联复核没有待核对条件 · 执行{0}",
  "Previous open criteria (numbers follow nonempty lines of your acceptance):":
    "上轮待核对条件（编号按你的验收条件非空行）：",
  "manual check": "需人工核对",
  "missing evidence": "缺少依据",
  "unknown category": "类别未知",
  "criterion text unavailable": "条件原文未知",
  "commit unknown": "提交未知",
  unknown: "未知",
  "  - [{0}] {1} · commit {2} · {3}": "  - [{0}] {1} · 提交 {2} · {3}",
  "  - [{0}] {1} · {2} · {3}": "  - [{0}] {1} · {2} · {3}",
  "  - unknown condition reference · commit {0} · {1}": "  - 条件编号未知 · 提交 {0} · {1}",
  "Previous delivery record does not match this round or starting commit; its open criteria are unknown.":
    "上一轮交付记录与本轮或起始提交不匹配，其待核对条件未知。",
  "Previous criteria references are invalid; their status is unknown.":
    "上一轮验收条件引用无效，其状态未知。",
  "Previous delivery did not carry linked acceptance notes; open criteria are unknown.":
    "上一轮交付未携带已关联的验收说明，待核对条件未知。",
  "Confirmed handoff · {0} · round {1} · {2} → {3}{4}":
    "已确认交接 · {0} · 第 {1} 轮 · {2} → {3}{4}",
  "replacement replied after failed repairs": "返修未通过，接手方已回复",
  "replacement replied after a quota or rate limit": "额度或速率受限，接手方已回复",
  " · at {0}": " · 时间 {0}",
  "Handoff unconfirmed · incomplete history": "交接未确认 · 历史记录不完整",
  "original Agent": "原 Agent",
  "Your criteria · reviewer notes": "你的验收条件 · 审查说明",
  "Step criteria · reviewer notes": "本轮验收条件 · 审查说明",
  "Manual check · ": "需手动核对 · ",
  "No itemized evidence": "未提供逐项依据",
  "Project checks required after every edit": "每次改动后都须通过项目检查",
  "Decision {0} needed · {1}": "等待你的第 {0} 个决定 · {1}",
  'Continue with resume {0} --answer "{1}=your decision"':
    '继续本轮请用 resume {0} --answer "{1}=你的决定"',
  "Answer the pending cruise question shown by status and continue the same round":
    "答复 status 中列出的待决问题并继续当前轮次",
  "Check status for the current run and its question number before using --answer":
    "使用 --answer 前请用 status 核对运行 ID、问题编号和截止时间",
  "Use one decision of 1 to 400 characters without sensitive content":
    "请填写 1 到 400 字的单行决定，不要包含敏感内容",
  "Command approval: waiting for you · expires {0} · Allow or deny in the Ekiden desktop app under Live team":
    "命令审批 · 等待你处理 · 有效截止 {0} · 请在 Ekiden 桌面端的「本轮协作」选择「允许一次」或「拒绝」",
  "Cancellation: requested": "已请求取消",
  "Stop unconfirmed: the workspace may still change. Inspect it before resume --acknowledge-unknown.":
    "尚未确认停止，工作区可能仍在变化。请先检查再运行 resume --acknowledge-unknown。",
  "Message: ": "消息 · ",
  "Live team: ": "本轮协作 · ",
  "{0} ({1}, {2})": "{0}（{1}，{2}）",
  ", ": "，",
  lead: "协调者",
  inspect: "只读分析",
  "can receive messages": "可接收消息",
  "live input unsupported": "不支持即时消息",
  "input paused": "暂停接收消息",
  "activity unconfirmed": "活动未确认",
  "not connected": "未连接",
  "sending, cannot receive new messages": "正在发送，暂不接收新消息",
  "waiting for approval": "等待审批",
  "Decision needed: {0}": "等待你的决定 · {0}",
  "Stop unconfirmed: the workspace may still change.": "尚未确认停止，工作区可能仍在变化。",
  "Could not confirm the current operation stopped. ": "当前操作是否停止仍待确认。",
  "The previous orchestrator process exited. Inspect its last attempt before resuming.":
    "上一个协调进程已退出。请先检查最后一次尝试，再考虑恢复。",
  "Inspect the workspace and stop any remaining processes before you consider --acknowledge-unknown.":
    "请检查工作区，停止残留进程，确认安全后再考虑使用 --acknowledge-unknown。",
  "Workspace changed after verification": "验证后工作区发生了变化",
  "No runnable subtask remains": "没有可继续的子任务",
  "The correction discarded the entire implementation": "整改丢弃了全部实现",
  "The correction reverted to the workspace that failed review": "整改退回到了未通过审查的工作区",
  "Verification failed after one repair for subtask {0}": "子任务 {0} 返修一次后验证仍未通过",
  "Verification failed after the verification repair for subtask {0}":
    "子任务 {0} 针对验证问题返修后仍未通过",
  "Verification failed after exhausting the configured repair candidates":
    "已用尽配置的返修候选，验证仍未通过",
  "Review evidence check failed": "审查要求的补充验证未通过",
  "Verification failed after the workspace changed": "工作区变化后验证未通过",
  "Uncommitted changes preserved. Inspect the workspace before restarting.":
    "已保留未提交的改动。请先检查工作区再重新启动。",
  "The read-only review changed the workspace. Inspect the changes before continuing.":
    "只读审查改动了工作区。请先检查改动再继续。",
  "Round {0} failed: {1}": "第 {0} 轮失败 · {1}",
  "Cruise · {0} · {1} ({2})": "巡航 · {0} · {1}（{2}）",
  "No independently verifiable improvement was found.": "未找到可独立验证的改进。",
  "Review passed without a workspace change.": "审查通过，工作区没有改动。",
  "Run timed out": "本轮执行超时",
  "Round timer · about {0}s remaining across all stages": "本轮约剩 {0} 秒，所有阶段共用",
  "Round timer elapsed · waiting for an update": "本轮计时已到，等待状态更新",
  "Cruise deadline reached before first plan": "到达截止时间，尚未开始首次规划",
  "Cruise deadline reached before setup": "到达截止时间，尚未完成工作树准备",
  "Review returned no standalone PASS or BLOCK verdict":
    "审查没有给出独立一行的 PASS 或 BLOCK 结论",
  "Inspect the preserved work, then run resume {0} to retry review.":
    "请检查保留的改动，再运行 resume {0} 重新审查。",
  "The cruise window has closed. Inspect the preserved work. No new rounds can start.":
    "巡航时限已过，无法再开始新轮次。请检查保留的改动。",
  "Review reported a blocking issue": "审查报告了阻塞问题",
  "No changes after blocking review": "审查阻塞后没有改动",
  "No changes after failed verification": "验证失败后没有改动",
  "Stop reason: ": "停止原因 · ",
  "Next step: ": "下一步 · ",
  "Verification: not run · no task was selected in this round": "验证 · 未执行 · 本轮未选中任务",
  "Empty plan · no independently verifiable improvement was found; no verification ran in this round.":
    "空计划 · 本轮未找到可独立验证的改进，未执行验证。",
  "Read-only recheck · the review passed without a workspace change; no new commit was created.":
    "只读复核 · 审查通过且工作区没有改动，未产生新提交。",
  "No-change round · this round ended without creating a new commit.":
    "无改动轮次 · 本轮结束，没有产生新提交。",
  "Open acceptance criteria remain; user acceptance is not confirmed.":
    "仍有验收条件待核对，尚未确认用户验收。",
  "Earlier acceptance criteria could not be linked reliably.": "上轮验收条件无法可靠关联。",
  "The cruise stopped early; no need to wait.": "巡航已提前停止，无需等待。",
  'To continue, start a new cruise with autopilot --cwd <path> --for 1h --task "<goal>" (add --acceptance if needed).':
    '如需继续，请重新运行 autopilot --cwd <path> --for 1h --task "<goal>" 开始新巡航（如需验收条件可补充 --acceptance）。',
  "Check the newest round of this cruise for its current state.":
    "请查看该巡航最新一轮的当前状态。",
  "This cruise is still active; check the newest round instead of starting another.":
    "巡航仍在进行，请查看最新一轮，不要重复启动。",
  "Cancelled · the cruise stopped before completing.": "已取消 · 巡航未完成就停止了。",
  "Cancellation requested · the stop is not confirmed yet.": "已请求取消 · 尚未确认停止。",
  "Wait for the cruise to stop and inspect the workspace before starting another.":
    "请等待巡航停止并检查工作区，再决定是否重新开始。",
  "Deadline reached · no new rounds can start.": "已到截止时间 · 不会再开始新轮次。",
  "Round timed out · the active round exceeded its time limit.":
    "本轮超时 · 当前轮超过了单轮时限。",
  "Waiting for your decision · the response window has closed.": "等待你的决定 · 答复期限已过。",
  "Verification failed · this round did not produce an accepted result.":
    "验证失败 · 本轮未产出可接受的结果。",
  "Review blocked · this round was not approved.": "审查未通过 · 本轮未获批准。",
  "Round failed · see the message above.": "本轮失败 · 请查看上方消息。",
  "Round blocked · see the message above.": "本轮已阻塞 · 请查看上方消息。",
  "Round limit reached · no further rounds will start.": "已达轮数上限 · 不会再开始后续轮次。",
  "The reviewed version could not be confirmed.": "无法确认本次复核所对应的版本。",
  "Queued notes remain. Check the newest round.": "还有排队中的待办，请查看最新一轮。",
  "Run status {0} to check acceptance criteria.": "运行 status {0} 查看验收条件。",
  "Review the open criteria shown above before accepting.":
    "请先核对上方列出的待办，再决定是否验收。",
  "Check the earlier round before accepting.": "请先核对上一轮的验收情况。",
  "Inspect preserved work.": "请检查保留的工作。",
  "Inspect the preserved result.": "请检查保留的成果。",
  "Inspect the preserved result; the original deadline is not extended.":
    "请检查保留的成果，原截止时间不会延长。",
  "Inspect the last attempt and workspace before you run resume {0}.":
    "请先核对上次尝试和工作区，确认后可运行 resume {0}。",
  "Review the question and preserved work.": "请检查提出的问题和保留的工作。",
  "Inspect the failed checks and preserved workspace.": "请查看失败的检查和保留的工作区。",
  "Inspect the review and preserved workspace.": "请查看审查意见和保留的工作区。",
  "Check the workspace and address the cause before continuing.":
    "请先检查工作区，解决问题后再继续。",
  "Round {0}": "第 {0} 轮",
  "checks failed": "检查未通过",
  "repair failed": "返修失败",
  "Repair failed · the last edit did not produce a valid correction.":
    "返修失败 · 最后一次修改没有留下有效的修复。",
  "Inspect the last repair and the workspace before deciding what to keep.":
    "请先核对最后一次返修和工作区，再决定保留哪些改动。",
  "preserved worktree · {0}": "保留的工作树 · {0}",
  "Local commits": "本地提交",
  "Incomplete history. Earlier delivery and acceptance are unknown. See status --cruise-history {0}.":
    "轮次记录不完整，先前的交付和验收未知。请查看 status --cruise-history {0}。",
  "Review the available history before accepting.": "请先核对现有记录，再决定是否验收。",
  "no acceptance criteria specified": "未指定验收条件",
  "Acceptance pending": "验收 · 仍有条件待核对",
  "Acceptance unknown · check the original records": "验收 · 未知，请查看原始记录",
  "Acceptance · no open criteria in the linked reviews. Final acceptance is yours.":
    "验收 · 已关联的复核没有待核对条件，最终由你验收。",
  "Not delivered": "未交付",
  "Inspect the last round with status {0}.": "用 status {0} 核对最后一轮。",
  "1 round": "1 轮",
  "{0} rounds": "{0} 轮",
  "Through this round": "截至本轮",
  "{0} skipped": "跳过 {0} 项",
  "1 local commit": "1 次本地提交",
  "{0} local commits": "{0} 次本地提交",
  "Inspect the undelivered work above before starting another cruise.":
    "先用上方的 status 命令检查未交付的工作，再决定是否继续。",
  "Review the open criteria above before accepting.": "验收前请核对上方的条件。",
  "Inspect the listed commits before accepting.": "请检查上方的本地提交，再决定是否验收。",
  "preserved worktree": "工作树已保留",
  permission: "权限不足",
  configuration: "配置有误",
  quota: "额度不足",
  rate_limit: "触发速率限制",
  timeout: "超时",
  transport: "连接异常",
  auth: "登录异常",
  session: "会话异常",
  session_missing: "会话丢失",
  "no work": "无新任务",
  deadline: "已到截止时间",
  maxRounds: "已达轮数上限",
  "needs input": "等待你的决定",
  "review blocked": "审查未通过",
  "review could not inspect files": "审查者无法核对文件",
  "The reviewer could not inspect the required files.": "审查者无法核对所需文件。",
  "Check the preserved work and choose a reviewer with read access.":
    "请核对保留的现场，选择能只读查看文件的审查者。",
  "workspace changed": "工作区有未提交改动",
  "round ended": "本轮已结束",
  "round not resumable": "本轮无法继续",
  "stop unconfirmed": "尚未确认停止",
  "decision changed": "决定已变化",
  "already running": "仍在运行",
  "worktree setup": "工作树准备",
  "worktree setup failed": "工作树准备失败",
  "3 consecutive failures": "连续失败 3 次",
  "Stopped after {0} · {1} ({2})": "已停止 · {0} · {1}（{2}）",
  "Agent: ": "Agent · ",
  "Route: ": "路由 · ",
  "fallback from ": "接手自 ",
  auto: "自动",
  manual: "手动",
  "read-only": "只读",
  "% remaining": "% 剩余",
  "quota unknown": "额度未知",
  "Context: ": "上下文 · ",
  " turns · ": " 轮 · ",
  " bytes · ": " 字节 · ",
  " omitted": " 条已省略",
  " · shortened": " · 已缩短",
  "Verification: ": "验证 · ",
  "Executor: ": "执行者 · ",
  "Previous executor: ": "上次执行者 · ",
  "Previous verification: ": "上次验证 · ",
  "Active subtask: ": "当前子任务 · ",
  "Subtasks:": "子任务",
  "Attempts:": "尝试记录",
  "subtask ": "子任务 ",
  " cached input": " 缓存输入",
  running: "运行中",
  succeeded: "已完成",
  unverified: "待验证",
  failed: "失败",
  blocked: "已阻塞",
  cancelled: "已取消",
  pending: "待处理",
  interrupted: "已中断",
  uncertain: "未确认停止",
  passed: "通过",
  agent: "Agent",
  plan: "规划",
  implement: "实施",
  repair: "修复",
  review: "审查",
  test: "验证",
  retest: "重新验证",
  commit: "提交",
  done: "结束",
  simple: "简单",
  normal: "常规",
  complex: "复杂",
  "A local workspace for coding agents to plan, implement and review changes together.":
    "在本地工作区中，让编程 Agent 协作规划、实施和审查改动。",
  "\nStopping the active operation...": "\n正在停止当前操作…",
  "Cancelled by user": "用户已取消",
  "\nSubtasks": "\n子任务",
  "\nImplementation\n": "\n实施结果\n",
  "\nVerification ": "\n验证 ",
  "\nReview\n": "\n审查\n",
  "\nRun ": "\n运行 ",
  "reported tokens ": "已报告 Token 数 ",
  "no tokens reported": "未报告用量",
  "Override the local SQLite and logs directory": "指定 SQLite 数据库和日志所在目录",
  "Ask a question or give a task. Chat starts with a read-only planner":
    "提问或交代任务，默认先由规划者只读检查",
  "Message to the agent": "发给 Agent 的消息",
  "Project location": "项目位置",
  "Read explicit project configuration JSON": "读取指定的项目配置 JSON",
  "agent, auto, workflow or direct": "agent、auto、workflow 或 direct",
  "simple, normal or complex (inferred in chat)": "simple、normal 或 complex（对话中自动判断）",
  "auto, always or never": "auto、always 或 never",
  "auto (default) or a registered agent id (doctor lists them)":
    "auto（默认）或已注册的 Agent ID，可运行 doctor 查看",
  "Reviewer for this run only (doctor lists registered ids)":
    "仅本次运行使用的审查者，可运行 doctor 查看 ID",
  "No workers or fallback in chat": "本次对话关闭委派和故障切换",
  "Continue the latest turn in a conversation": "从会话的最新回合继续",
  "Start a new chat through a completed reply, excluding later turns":
    "从已完成的回复创建新会话，不带入之后的对话",
  "Choose either --fork or --continue": "--fork 和 --continue 只能选择一个",
  "--fork is available in agent mode": "--fork 只适用于 agent 模式",
  "Task is empty": "任务不能为空",
  "Run ": "运行 ",
  "Let agents plan, implement, check and review one change per round, then commit locally":
    "让 Agent 逐轮规划、实施、检查和审查，每轮通过后在本地提交",
  "Goal and constraints for this cruise, shared across all rounds":
    "这趟巡航的目标和约束，贯穿每一轮",
  "Acceptance criteria shared by every role": "所有角色都要核对的验收条件",
  "Run in a separate worktree at committed HEAD and leave the original checkout untouched":
    "从最新提交创建独立工作树，保留原工作区",
  "Require configured testCommands to pass before every local commit":
    "每轮必须通过已配置的 testCommands 才能本地提交",
  "--task needs a goal of 1 to 4000 characters": "--task 需要 1 到 4000 字的巡航目标",
  "--acceptance needs 1 to 800 characters without secrets":
    "--acceptance 需要 1 到 800 字的验收条件，请勿填入密钥",
  "Time to start new rounds, e.g. 5h, 24h, 90m or 60s":
    "允许开始新轮次的时长，如 5h、24h、90m 或 60s",
  "Stop after this many rounds": "达到指定轮数后停止",
  "Reviewer for this cruise only (doctor lists registered ids)":
    "仅本次巡航使用的审查者，可运行 doctor 查看 ID",
  "Standby reviewer if the review stops on quota or rate limiting":
    "审查因额度或限流停止时接手的备用审查者",
  "Condense progress and disable interactive command approvals. Keep permissions and checks unchanged":
    "无人值守，精简进度输出，关闭交互式命令申请，权限和项目检查保持不变",
  "Coordinate live during implementation (extra agent calls, approvals in desktop)":
    "执行时启用实时协作，会增加 Agent 调用，命令请在桌面端审批",
  "Retry transient failures, restore lost sessions, relay to role candidates and repair failed checks":
    "重试临时错误、重建失效会话、按角色接力并修复未通过的检查",
  "Watch workspace tasks, active models and remaining Agent quota":
    "查看工作区任务、当前模型和 Agent 剩余额度",
  "Workspace location": "工作区位置",
  "Print one snapshot and exit": "输出一次快照后退出",
  "Skip all Agent quota probes and quota refresh timers": "跳过所有额度探测和定时刷新",
  "Resume abandoned supervised cruises, or manage Windows sign-in recovery":
    "恢复异常退出的巡航，或管理 Windows 登录恢复",
  "Expected recovery run, install, status or uninstall":
    "恢复操作应为 run、install、status 或 uninstall",
  "Request graceful cancellation of an active run or autopilot cruise": "请求安全停止任务或巡航",
  "Run ID, or a cruise ID / any round ID of the cruise": "运行 ID、巡航 ID 或任意一轮的 ID",
  "Cancellation requested for ": "已请求取消 ",
  "Continue a run (or the rest of an autopilot cruise) from its latest checkpoint":
    "从最新检查点继续任务或剩余巡航",
  "Run ID": "运行 ID",
  "Confirm you inspected side effects and stopped leftover processes":
    "确认已检查改动并停止残留进程",
  "Continue with run --continue ": "请运行 run --continue ",
  "Stop acknowledged. Continue with run --continue ": "已确认停止。请运行 run --continue ",
  "Cruise checkpoint not found": "找不到巡航检查点",
  "Configuration validation failed": "配置验证失败",
  "Configuration file not found": "找不到配置文件",
  "Invalid JSON": "JSON 格式错误",
  "Configuration OK: ": "配置有效 · ",
  "Configuration check failed: ": "配置检查失败 · ",
  ": not detected": " · 未检测到",
  "(unknown path)": "（路径未知）",
  ": desktop app · ": " · 桌面应用 · ",
  " · CLI adapter requires a command": " · CLI 适配器需要启动命令",
  ": cli · ": " · CLI · ",
  "Invalid ": "无效的",
  Planner: "规划",
  Implementer: "实施",
  Reviewer: "审查",
  "Check runtime, Agent installations, accounts and subscription quota without inference":
    "检查运行环境、Agent 安装、账号和订阅额度，不调用模型",
  "Check an explicit configuration, including cruise accounts": "检查指定配置及巡航账号",
  "Check project configuration offline without starting agents": "离线检查项目配置，不启动 Agent",
  "Check only Node.js and SQLite": "只检查 Node.js 和 SQLite",
  "Print a JSON report": "输出 JSON 报告",
  Runtime: "运行环境",
  "\nAgents discovered": "\n已发现的 Agent",
  "\nSupported agents": "\n支持的 Agent",
  "not authenticated": "未登录",
  " · quota ": " · 额度 ",
  "% used": "% 已使用",
  " · resets ": " · 重置时间 ",
  "    Models: ": "    模型 · ",
  "\nACP catalog": "\nACP 目录",
  "Create {0} using detected Agent installations": "根据已安装的 Agent 创建 {0}",
  "Overwrite an existing {0}": "覆盖已有的 {0}",
  "Confirm Agent roles interactively (requires a TTY)": "交互式确认 Agent 分工（需要终端）",
  " already exists; re-run with --force to overwrite": " 已存在，请使用 --force 覆盖",
  "Skipped: ": "已跳过 · ",
  "No runnable Agent found. Install and sign in to an agent CLI ({0} doctor lists what it detects), or declare any ACP agent under `agents` in {1}.":
    "找不到可运行的 Agent。请安装并登录 CLI（运行 {0} doctor 查看），或在 {1} 的 agents 中声明 ACP Agent。",
  "Validated: ": "已验证 · ",
  "Created ": "已创建 ",
  "Roles: plan=": "分工 · 规划=",
  " implement=": " 实施=",
  " review=": " 审查=",
  "Next: ": "接下来运行 ",
  " must be a ": " 必须为",
  " safe integer": "安全整数",
  "List recent runs or cruises, or show one run and its attempts":
    "列出最近任务或巡航，或查看指定任务及其尝试记录",
  "List autopilot cruises by their newest round": "按最新轮次列出巡航",
  "List every persisted round of one cruise, newest first": "按时间倒序列出该巡航已保存的所有轮次",
  "Show only cruise history rounds with a persisted commit (requires --cruise-history)":
    "只显示有提交的轮次（需使用 --cruise-history）",
  "Show cruises or cruise history rounds with this status; repeat to match any of them (requires --cruises or --cruise-history)":
    "按状态筛选，可重复指定以匹配任意一种状态（需要 --cruises 或 --cruise-history）",
  "Show only cruises whose newest round persisted this exact workspace cwd (case-sensitive; preserves spaces and Unicode; the path need not exist; requires --cruises)":
    "按最新轮的完整工作区路径筛选，保留空格和大小写，路径无需存在（需要 --cruises）",
  "Show only the N most recent cruises or rounds (requires --cruises or --cruise-history)":
    "只显示最近的 N 条巡航或轮次（需要 --cruises 或 --cruise-history）",
  "Skip the N most recent cruises or rounds (requires --cruises or --cruise-history and --limit)":
    "跳过最近的 N 条记录（需要 --limit 和巡航相关选项）",
  "Print raw JSON for local use. May contain private data.":
    "输出供本地查看的原始 JSON，可能含有隐私数据。",
  "Preview limited diagnostic JSON for sharing. Add a run ID to include its status.":
    "预览可供分享的精简 JSON 诊断摘要。指定运行 ID 可附上任务状态。",
  "--diagnostics does not accept list filters": "--diagnostics 不能与列表筛选选项同时使用",
  "Cannot read this run. Check the run ID and local state.":
    "无法读取运行记录。请检查运行 ID 和本地数据。",
  "Run not found: ": "找不到任务 · ",
  "Print a run's persisted JSONL events": "输出已保存的 JSONL 事件",
  "Print only the first N log records; mutually exclusive with --tail":
    "只输出前 N 条日志，与 --tail 互斥",
  "Print only the last N log records; mutually exclusive with --head":
    "只输出最后 N 条日志，与 --head 互斥",
  "Print only log records containing literal text": "按原文筛选日志",
  "Print only log records whose persisted event field exactly matches any given type (case-sensitive); repeatable":
    "按事件类型精确筛选，区分大小写，可重复指定",
  "Print only log records whose decoded JSON message field contains literal text (case-sensitive)":
    "按解码后的 JSON 消息内容筛选，区分大小写",
  "Print only log records whose persisted at timestamp is at or after this ISO 8601 timestamp with explicit timezone":
    "只显示指定时间及之后的日志（带时区的 ISO 8601）",
  "Print only log records whose persisted at timestamp is at or before this ISO 8601 timestamp with explicit timezone":
    "只显示指定时间及之前的日志（带时区的 ISO 8601）",
  "Print only the number of matching log records": "仅输出匹配记录的数量",
  "Print a JSON object counting matching records by persisted event type":
    "按事件类型统计匹配数量，输出 JSON",
  Primary: "主窗口",
  Secondary: "次窗口",
  Week: "周",
  Month: "月",
  "reset due": "等待重置",
  "{0}m": "{0}分",
  "{0}h {1}m": "{0}小时 {1}分",
  "{0}d {1}h": "{0}天 {1}小时",
  "Checking…": "检查中…",
  "Waiting for refresh": "等待刷新",
  "Unavailable · ": "不可用 · ",
  "Account unavailable": "账号不可用",
  "Quota unknown": "额度未知",
  "No runs in this workspace": "当前工作区暂无任务",
  "No registered agents": "尚未注册 Agent",
  "Configured roles": "角色配置",
  Auto: "自动",
  "Model      ": "模型       ",
  "Last model ": "上次模型   ",
  "Agent      ": "Agent      ",
  "Last agent ": "上次 Agent ",
  "ID         ": "ID         ",
  "CWD        ": "工作目录   ",
  "Tokens     ": "Token 数   ",
  "   Verification  ": "   验证  ",
  "Subtask    ": "子任务     ",
  "Resize terminal · Q quit": "请放大终端 · Q 退出",
  "  /  WORKSPACE": "  /  工作区",
  " active  ·  ": " 运行中  ·  ",
  " recent": " 最近",
  " QUOTA CHECKS DISABLED  ·  --no-quota": " 额度检查已关闭  ·  --no-quota",
  " REMAINING QUOTA": " 剩余额度",
  "  ·  refreshing…": "  ·  刷新中…",
  "  ·  checked ": "  ·  检查于 ",
  Quota: "额度",
  "Quota checks disabled (--no-quota)": "已关闭额度检查 (--no-quota)",
  "By Agent": "按 Agent",
  "No recent runs": "暂无任务",
  Runs: "运行记录",
  "Selected run": "选中的任务",
  "Workspace defaults": "工作区默认设置",
  " PAUSED · P Resume  R Refresh  Q Quit": " 已暂停 · P 继续  R 刷新  Q 退出",
  " ↑/↓ Select  A Active  R Refresh  P Pause  Q Quit": " ↑/↓ 选择  A 活动  R 刷新  P 暂停  Q 退出",
  " ↑/↓ Select A Active R Refresh P Pause Q Quit": " ↑/↓ 选择 A 活动 R 刷新 P 暂停 Q 退出",
  " Run in a terminal for live updates": " 在终端运行以实时更新",
  available: "可用",
  unavailable: "不可用",
  authenticated: "已登录",
  "non-negative": "非负",
  positive: "正",
  "--wizard requires an interactive terminal; run init without --wizard for detected defaults":
    "--wizard 需要交互终端。省略该选项可使用自动检测结果。",
  "--config-only cannot be combined with --runtime-only":
    "--config-only 与 --runtime-only 不能同时使用",
  "--reviewer is available with --mode auto, workflow or direct":
    "--reviewer 只适用于 auto、workflow 或 direct 模式",
  "--continue is available in agent mode": "--continue 只适用于 agent 模式",
  "--solo is available in agent mode": "--solo 只适用于 agent 模式",
  "--max-rounds must be a positive integer": "--max-rounds 必须为正整数",
  "--status must be one of ": "--status 可选值为 ",
  "--with-commit is available only with --cruise-history":
    "--with-commit 需要配合 --cruise-history 使用",
  "--workspace must be a non-blank path without NUL characters":
    "--workspace 不能是空白路径或包含空字符",
  "--cruise-history requires a non-blank cruise ID": "--cruise-history 需要非空巡航 ID",
  "--cruise-history cannot be combined with --cruises":
    "--cruise-history 与 --cruises 不能同时使用",
  "--cruise-history shows one cruise; omit the run ID": "查看巡航历程时请省略运行 ID",
  "--workspace cannot be combined with --cruise-history":
    "--workspace 与 --cruise-history 不能同时使用",
  "--workspace is available only with --cruises": "--workspace 需要配合 --cruises 使用",
  "--status is available only with --cruises or --cruise-history":
    "--status 需要配合 --cruises 或 --cruise-history 使用",
  "--limit is available only with --cruises or --cruise-history":
    "--limit 需要配合 --cruises 或 --cruise-history 使用",
  "--offset is available only with --cruises --limit or --cruise-history --limit":
    "--offset 只适用于带 --limit 的巡航列表或历程",
  "--cruises lists cruises; omit the run ID": "列出巡航时请省略运行 ID",
  "--event-summary cannot be combined with --": "--event-summary 不能配合 --",
  "--head and --tail are mutually exclusive": "--head 与 --tail 不能同时使用",
  "--contains must not be empty or whitespace": "--contains 不能为空或全是空格",
  "--event must not be empty or whitespace": "--event 不能为空或全是空格",
  "--message must not be empty or whitespace": "--message 不能为空或全是空格",
  "Usage:": "用法",
  "Options:": "选项",
  "Commands:": "命令",
  "Arguments:": "参数",
  "Global Options:": "全局选项",
  "Show help": "显示帮助",
  "Show version": "显示版本",
  "Show help for a command": "查看命令的帮助信息",
  "Interface language (en, zh-CN or system)": "界面语言（en、zh-CN 或 system）",
};
let active = false;

export function cliText(message: string, ...values: unknown[]) {
  const label =
    active && locale === "zh-CN" && Object.hasOwn(chinese, message) ? chinese[message]! : message;
  return values.length
    ? label.replace(/\{(\d+)\}/gu, (_, index: string) => String(values[Number(index)]))
    : label;
}

export function activeCliLanguage() {
  return active ? locale : undefined;
}

/** Help is built before Commander runs actions. Only inspect language and state
 * flags, leave argument validation and "--" handling to Commander. */
export function configureCliLanguage(args: string[], env: NodeJS.ProcessEnv = process.env) {
  let selection = env.EKIDEN_LANGUAGE;
  let directory: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") break;
    if (arg === "--lang") selection = args[++i];
    else if (arg.startsWith("--lang=")) selection = arg.slice(7);
    else if (arg === "--state-dir") directory = args[++i];
    else if (arg.startsWith("--state-dir=")) directory = arg.slice(12);
  }
  if (!selection) {
    let store: Store | undefined;
    try {
      store = Store.openReadOnly(stateDirectory(directory));
      selection = store?.preferences().language;
    } catch {
      // Old databases predate preferences. Help must still work offline.
    } finally {
      store?.close();
    }
  }
  const parsed = preferenceFields.shape.language.safeParse(selection);
  setLanguage(parsed.success ? parsed.data : "en", Intl.DateTimeFormat().resolvedOptions().locale);
  active = true;
}
