import { outline } from "../src/desktop/relay-preview.js";
import { expect, it } from "vitest";
import { composeRelay, cruiseIntent, localMinute } from "../src/desktop/relay-compose.js";
import { previewFixedDeadline } from "../src/desktop/cruise-create.js";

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
