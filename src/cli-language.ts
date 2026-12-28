import { locale, setLanguage } from "./i18n.js";
import { stateDirectory } from "./runtime.js";
import { Store } from "./store.js";
import { preferenceFields } from "./preferences.js";

const chinese: Record<string, string> = {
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
  " tokens": " Token",
  "CWD: ": "工作目录 · ",
  "Autopilot: round ": "巡航轮次 · ",
  " · until ": " · 截止 ",
  "Local commit: ": "本地提交 · ",
  "Cancellation: requested": "已请求取消",
  "Stop unconfirmed: the workspace may still change. Inspect it before resume --acknowledge-unknown.":
    "尚未确认停止，工作区可能仍在变化。请先检查再运行 resume --acknowledge-unknown。",
  "Message: ": "消息 · ",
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
  "Send a message to the coding agent, with optional cross-agent delegation":
    "向 Agent 发送消息，可按需委派给其他 Agent",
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
  "Plan and implement changes in a clean Git project, with agent-directed checks, review and local commits":
    "在干净的 Git 项目中规划和实施改动，由 Agent 决定检查方式，审查通过后本地提交",
  "Time to start new rounds, e.g. 5h, 24h, 90m or 60s":
    "允许开始新轮次的时长，如 5h、24h、90m 或 60s",
  "Stop after this many rounds": "达到指定轮数后停止",
  "Reviewer for this cruise only (doctor lists registered ids)":
    "仅本次巡航使用的审查者，可运行 doctor 查看 ID",
  "Standby reviewer if the review stops on quota or rate limiting":
    "审查因额度或限流停止时接手的备用审查者",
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
