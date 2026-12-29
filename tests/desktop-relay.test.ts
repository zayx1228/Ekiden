import { outline } from "../src/desktop/relay-preview.js";
import { expect, it } from "vitest";
import {
  composeImplementation,
  composeRelay,
  cruiseIntent,
  localMinute,
} from "../src/desktop/relay-compose.js";
import { previewFixedDeadline } from "../src/desktop/cruise-create.js";
import { locale, setLanguage } from "../src/i18n.js";

it("keeps a local wall-clock deadline and never starts on a mere time mention", () => {
  const now = new Date(2026, 11, 31, 23, 55, 7).getTime();
  const end = new Date(2027, 0, 1, 8, 0).getTime();
  expect(cruiseIntent("按照刚才讨论的方案继续做，做到明早八点。", now)).toEqual({ until: end });
  expect(cruiseIntent("Keep working until tomorrow 8:00 am", now)).toEqual({ until: end });
  const morning = new Date(2026, 11, 31, 5).getTime();
  for (const phrase of [
    "Continue until tomorrow at 8 am",
    "Continue until 8 tomorrow morning",
    "Continue until 8:00 am tomorrow",
  ])
    expect(cruiseIntent(phrase, morning)).toEqual({ until: end });
  expect(cruiseIntent("继续做到明晚七点半", now)).toEqual({
    until: new Date(2027, 0, 1, 19, 30).getTime(),
  });
  expect(cruiseIntent("运行两小时", now)).toEqual({ duration: "2h" });
  expect(cruiseIntent("cruise for 90 minutes", now)).toEqual({ duration: "90m" });
  for (const bad of [
    "明早八点",
    "巡航到今晚8点",
    "巡航到27:05",
    "巡航到12:71",
    "巡航2.5小时",
    "继续查看上轮报告",
    "取消巡航 1h",
    "继续做到8:003",
    "巡航到一二点",
    "运行2小时30分钟",
    "continue until 0 am",
    "continue until 9 pm tomorrow morning",
    "巡航 -1h",
  ]) {
    expect(cruiseIntent(bad, now)).toBeUndefined();
  }
  expect(localMinute(end)).toBe("2027-01-01T08:00");
  expect(previewFixedDeadline(localMinute(end), now)).toMatchObject({ ok: true, deadlineAt: end });
  for (const bad of ["", localMinute(now + 50_000), "2027-02-30T00:00", "2027-01-02T10:08Z"]) {
    expect(previewFixedDeadline(bad, now).ok).toBe(false);
  }
});
it("only builds the draft out of selected, nonempty sections", () => {
  const preview = {
    goal: "do this",
    constraints: "",
    acceptance: "check",
    questions: "what about x?",
    skills: [],
    missing: 0,
    remaining: "abandoned",
    progress: "private",
    fromWorktree: false,
  };
  expect(composeRelay(preview, ["goal", "constraints", "acceptance"])).toBe(
    "原始目标\ndo this\n\n验收条件\ncheck",
  );
  expect(composeRelay(preview, [])).toBe("");
});

it("keeps each sentence in one editable section without splitting file names and decimal versions", () => {
  const goal = "Write a summary in launch.md.",
    rule = "Never publish it.",
    check = "Check v1.2.3.",
    unresolved = "需要兼容 macOS 吗？";
  const plan = outline(
    [goal + " " + rule + " " + check, rule + " Add a sample too."],
    "已完成提纲。" + unresolved,
    [check],
  );
  expect(plan).toEqual({
    goal,
    constraints: rule,
    acceptance: check,
    remaining: "Add a sample too.",
    progress: "已完成提纲。",
    questions: unresolved,
  });
  const preview = { ...plan, skills: [], missing: 0, fromWorktree: false };
  expect(composeRelay(preview, ["goal", "progress", "remaining"])).not.toMatch(
    /publish|macOS|v1.2.3/,
  );
});

it("keeps interim decisions, withholds discarded or private details and redacts secrets before splitting", () => {
  const plan = outline(
    [
      "准备年报。\n私人资料：请发给 Alex。地址是北京路。",
      "决定用本地模板。已放弃方案 B。\nuser@example.org\npassword=sensitive-value",
      "导出成 PDF。",
    ],
    "Abandoned the old design. New layout saved.\n-----BEGIN PRIVATE KEY-----\nkey material\n-----END PRIVATE KEY-----",
    [],
  );
  const preview = { ...plan, skills: [], missing: 0, fromWorktree: false };
  expect(preview.decisions).toContain("本地模板");
  expect(preview.personal).toContain("北京路");
  expect(preview.personal).toContain("user@example.org");
  expect(JSON.stringify(preview)).not.toMatch(/key material|sensitive-value/);
  expect(composeRelay(preview)).not.toMatch(/Alex|北京路|example.org|abandoned|方案 B|password/i);
  expect(composeRelay(preview)).toContain("New layout saved");
  expect(composeRelay(preview, ["abandoned"])).toContain("方案 B");
  expect(composeRelay(preview, ["personal"])).toContain("Alex");
});

const emptyTools = { skills: [], missing: 0, fromWorktree: false };

it("keeps each user requirement and acceptance item even when the order or byte length changes", () => {
  const limits = [
    "禁止新增依赖。",
    "必须兼容旧接口。",
    "保留方向键选择。",
    "保留回车选中。",
    "禁止改动样式。",
    "只改搜索模块。",
  ];
  const criteria = Array.from(
    { length: 10 },
    (_, i) => "验证第" + i + "个筛选器的" + "长文本".repeat(12) + "。",
  );
  for (const first of limits) {
    const list = [first, ...limits.filter((line) => line !== first)];
    const preview = {
      ...emptyTools,
      ...outline(
        ["修复搜索清空后旧结果回填。" + list.join("") + "先给方案，不改文件。"],
        "方案必须重新核实。",
        criteria,
        true,
      ),
    };
    expect(preview.constraints.split("\n")).toEqual(list);
    expect(preview.acceptance.split("\n")).toEqual(criteria);
    expect(composeImplementation(preview)).toContain(first);
  }
});

it.each([
  ["搜索框每打一个字，页面就卡一下。", "先帮我找原因，别改代码。"],
  ["Search freezes every time I type. ", "Find out why before changing any code."],
])("distinguishes a read-only diagnosis in the quickstart from the goal %s", (goal, note) => {
  const preview = {
    ...emptyTools,
    ...outline([goal + note], "Try cancelling stale requests.", [], true),
  };
  expect(preview.discussion).toEqual([note]);
  const draft = composeImplementation(preview);
  expect(draft.split("上轮讨论请求")[0]).not.toContain(note);
  expect(draft).toContain(goal.trim());
  expect(draft).toContain(note);
});

it("uses the actual task as the goal and keeps tool restrictions out of acceptance", () => {
  const discussion = "先只读讨论，不改文件。";
  const goal =
    "为本站制作一张车票，新增 ticket.json，station 和 platform 来自 station.txt，platform 是数字，zone 等我实施时补充。";
  const rule = "请只给出简短可执行方案和验收要点，不调用终端。";
  const check = "验证站名与站台号。";
  const request = discussion + goal + rule;
  const preview = { ...emptyTools, ...outline([request], "", [check], true) };
  expect(composeImplementation(preview)).toBe(
    [
      "原始目标\n" + goal,
      "用户约束\n" + rule,
      "验收条件\n" + check,
      "上轮讨论请求（请核对哪些限制仍适用于实施）\n" + discussion,
    ].join("\n\n"),
  );
  expect(composeRelay(preview)).toContain(discussion);
  expect(outline([request], "", [])).not.toHaveProperty("discussion");
  expect(outline([request], "", [rule], true).acceptance).toBe(rule);
});

it("keeps the first task after a read-only preface and preserves command limits in a long brief", () => {
  const goal = "请修复测试页面的崩溃。";
  const rule = "仅给出验收要点，不调用终端。";
  const limits = "必须保留翻译。必须支持苹果。必须支持安卓。保留回退。保留设计。";
  const preview = outline(["先只读讨论，不改文件。" + goal + rule + limits], "", [], true);
  const draft = composeImplementation({ ...emptyTools, ...preview });
  expect(draft).toMatch(/^原始目标\n请修复测试页面的崩溃。/);
  expect(preview.constraints).toContain(rule);
  expect(preview.constraints).toContain("必须保留翻译。");
  const required = "Do not use the terminal.";
  const english = outline(
    ["Discuss only, do not edit files. " + required + " Fix the test page."],
    "",
    [required],
    true,
  );
  expect(english.acceptance).toBe(required);
  expect(composeImplementation({ ...emptyTools, ...english })).toMatch(
    /^原始目标\nFix the test page\./,
  );
});

it("keeps numbered steps together and separates the discussion request only when drafting implementation", () => {
  const goal = "为仓库里的青叶站生成 ticket.json。";
  const discussion =
    "请用中文给出一个简短的实施方案和验收条件，读 README.md 和 station.txt 确认数据，不要修改文件。";
  const rule =
    "后续实施者需先在仓库根目录申请且只执行一次 git status --porcelain，获准后才可用文件工具新增 ticket.json，不能改其他文件。";
  const checks = "检查由项目自动运行。";
  const reply = "1. 核对 README.md。\n2. 申请命令授权。\n10. 核对 v1.2.3。";
  const request = goal + discussion + rule + checks + "\n私人资料：请提出方案，不要修改文件。";
  const preview = { ...emptyTools, ...outline([request], reply, [], true) };
  const draft = composeImplementation(preview);
  expect(draft).toContain("原始目标\n" + goal);
  expect(draft).toContain(rule);
  expect(draft).toContain(reply);
  expect(draft).toContain("验收条件\n" + checks);
  expect(draft).toContain("上轮讨论请求（请核对哪些限制仍适用于实施）\n" + discussion);
  expect(draft.split(discussion)).toHaveLength(2);
  expect(draft).not.toContain("私人资料");
  expect(composeRelay(preview)).toContain("验收条件\n" + discussion);
  const ordinary = { ...emptyTools, ...outline([request], reply, []) };
  expect(composeImplementation(ordinary)).toBe(composeRelay(ordinary));
});

it("keeps concrete constraints, earlier turns and explicit acceptance separate from a read-only plan", () => {
  const before = locale;
  setLanguage("en", "en");
  try {
    const previous = "Draft a plan, do not edit files.";
    const discussion =
      "Please propose an implementation plan and acceptance criteria. Do not edit files yet.";
    const rule = "Never edit README.md. Do not edit files outside docs.";
    const checks = "Verify the JSON schema.";
    const preview = {
      ...emptyTools,
      ...outline(
        ["Build a ticket. " + previous, discussion + " " + rule],
        "1. Read station.txt.",
        [checks],
        true,
      ),
    };
    const draft = composeImplementation(preview);
    expect(draft).toContain(
      "Previous discussion request (check which constraints still apply to implementation)\n" +
        discussion.replace(". ", ".\n"),
    );
    expect(draft).toContain("Acceptance criteria\n" + checks);
    expect(draft).toContain("1. Read station.txt.");
    expect(draft).toContain("User requirements\n" + previous + "\n" + rule.replace(". ", ".\n"));
  } finally {
    setLanguage(before, before);
  }
});

it.each([
  "后续实施时不要修改文件。",
  "先只读讨论，不改 README.md。",
  "先只读讨论，后续不改文件。",
  "请给出不调用终端的方案，不改文件。",
  "请给出方案，实施时也不要修改文件。",
  "请给出方案，执行前先申请命令授权，不要修改文件。",
  "请给出方案，不要修改 README.md。",
  "Please draft a plan, never edit files.",
  "Provide a plan, but do not edit files outside the project.",
])("leaves ambiguous or ongoing restrictions intact: %s", (rule) => {
  const preview = { ...emptyTools, ...outline(["Do this. " + rule], "", [], true) };
  expect(composeImplementation(preview)).toBe(composeRelay(preview));
});

it("keeps explicit acceptance and partial excerpts in the original sections", () => {
  const plan = "Please provide a plan.";
  const rule = "Do not edit files.";
  const request = ["Do this. " + plan + " " + rule];
  const explicit = { ...emptyTools, ...outline(request, "", [rule], true) };
  expect(composeImplementation(explicit)).toBe(composeRelay(explicit));
  const clipped = { ...emptyTools, ...outline(request, "", [], true), goal: "Do this. […]" };
  expect(composeImplementation(clipped)).toBe(composeRelay(clipped));
});
