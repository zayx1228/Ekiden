import { readFileSync } from "node:fs";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as sheet from "../src/desktop/sheet.js";
import { credentialProbes, plainCandidates, plainLabel } from "./helpers/cruise-role-fixtures.js";
import { flush, installFakeDocument, FakeElement } from "./helpers/fake-dom.js";
import type { AgentAdapter } from "../src/adapters/types.js";
import { declaredSpec } from "../src/agents/registry.js";
import { configSchema, cruiseTask } from "../src/config.js";
import { effortLabel } from "../src/agents/models.js";
import type { CruisePreview, CruiseRoleCandidate, DesktopApi } from "../src/desktop/contracts.js";
import {
  CRUISE_DURATION_BLANK_ERROR,
  CRUISE_DURATION_FORMAT_ERROR,
  CRUISE_DURATION_TOO_SHORT_ERROR,
  CRUISE_DURATION_UNSAFE_ERROR,
  cruiseTaskFeedback,
  mountCruiseForm,
  previewCruiseDuration,
} from "../src/desktop/cruise-create.js";
import { CRUISE_TASK_MAX_LENGTH, inspectCruiseTask } from "../src/cruise-task.js";
import { cruiseRoles } from "../src/desktop/cruise-launch.js";
import { formatCruiseDeadline, formatCruiseDuration } from "../src/desktop/cruise-deadline.js";
import { parseDuration } from "../src/duration.js";

const baseTime = new Date(2026, 11, 17, 23, 30, 0).getTime();

const elementIds = [
  "cruise-dialog",
  "cruise-heading",
  "cruise-list-view",
  "cruise-rows",
  "cruise-empty",
  "cruise-status",
  "cruise-page",
  "cruise-prev",
  "cruise-next",
  "cruise-refresh",
  "cruise-auto-refresh",
  "cruise-auto-refresh-label",
  "cruise-close",
  "cruise-filter",
  "cruise-filter-clear",
  "cruise-workspace-filter",
  "cruise-workspace-clear",
  "cruise-create",
  "cruise-create-view",
  "cruise-create-workspace",
  "cruise-create-branch",
  "cruise-create-task",
  "cruise-create-task-hint",
  "cruise-create-duration",
  "cruise-until",
  "cruise-time-mode",
  "cruise-relative",
  "cruise-clock-label",
  "cruise-create-duration-hint",
  "cruise-create-mad-run",
  "cruise-collaboration",
  "cruise-restore-modes",
  "cruise-command-jump",
  "cruise-create-error",
  "cruise-create-start",
  "cruise-create-status",
  "cruise-create-scope",
  "cruise-recheck",
  "cruise-settings",
  "cruise-refresh-models",
  "cruise-catalog-status",
  "cruise-presets",
  "cruise-plan",
  "cruise-implement",
  "cruise-review",
  "cruise-stop",
  "cruise-mode",
  "cruise-task",
  "cruise-mission",
  "cruise-create-back",
  "cruise-history-view",
  "cruise-history-id",
  "cruise-history-filter",
  "cruise-history-with-commit",
  "cruise-history-filter-clear",
  "cruise-history-rows",
  "cruise-history-empty",
  "cruise-history-status",
  "cruise-history-page",
  "cruise-history-prev",
  "cruise-history-next",
  "cruise-history-refresh",
  "cruise-history-back",
  "cruise-history-retry",
];

function textOf(target: FakeElement): string {
  return [target.textContent, ...target.children.map(textOf)].filter(Boolean).join(" ");
}

describe("cruise duration preview", () => {
  it("reuses the CLI duration parser and accepts case-insensitive whole units", () => {
    expect(previewCruiseDuration("1m", baseTime)).toMatchObject({
      ok: true,
      ms: 60_000,
      durationText: "1 分钟",
    });
    expect(previewCruiseDuration("60s", baseTime)).toMatchObject({ ok: true, ms: 60_000 });
    const fiveHours = previewCruiseDuration("5H", baseTime);
    expect(fiveHours).toMatchObject({ ok: true, ms: parseDuration("5H"), durationText: "5 小时" });
    expect(previewCruiseDuration("90M", baseTime)).toMatchObject({
      ok: true,
      ms: 90 * 60_000,
      durationText: "1 小时 30 分钟",
    });
    expect(previewCruiseDuration("90s", baseTime)).toMatchObject({
      ok: true,
      durationText: "1 分钟 30 秒",
    });
    expect(previewCruiseDuration("24H", baseTime)).toMatchObject({
      ok: true,
      durationText: "24 小时",
    });
    expect(previewCruiseDuration("0001m", baseTime)).toMatchObject({ ok: true, ms: 60_000 });
    expect(formatCruiseDuration(3_661_000)).toBe("1 小时 1 分钟 1 秒");
    expect(formatCruiseDuration(0)).toBe("0 秒");
    expect(formatCruiseDuration(Number.NaN)).toBe("");
  });

  it("checks overflow against the preview clock only", () => {
    const max = 8_640_000_000_000_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(max - 1);
    try {
      expect(previewCruiseDuration("1m", max - 60_000)).toMatchObject({
        ok: true,
        deadlineAt: max,
      });
      expect(previewCruiseDuration("1m", max - 59_999)).toMatchObject({ ok: false });
      expect(() => parseDuration("1m")).toThrow(/Invalid duration/);
    } finally {
      clock.mockRestore();
    }
  });

  it("reports blank, malformed, too short and unsafe durations in Chinese", () => {
    for (const input of ["", "   ", "\t\n"]) {
      expect(previewCruiseDuration(input, baseTime)).toMatchObject({
        ok: false,
        error: CRUISE_DURATION_BLANK_ERROR,
      });
    }
    for (const input of ["5", "h", "1h30m", "1.5h", "-5m", "5 h", " 5h ", "5d", "abc"]) {
      expect(previewCruiseDuration(input, baseTime)).toMatchObject({
        ok: false,
        error: CRUISE_DURATION_FORMAT_ERROR,
      });
    }
    for (const input of ["0s", "0m", "0h", "59s", "59S"]) {
      expect(previewCruiseDuration(input, baseTime)).toMatchObject({
        ok: false,
        error: CRUISE_DURATION_TOO_SHORT_ERROR,
      });
    }
    for (const input of ["999999999999999999999h", "9007199254740993s", "999999999999999m"]) {
      expect(previewCruiseDuration(input, baseTime)).toMatchObject({
        ok: false,
        error: CRUISE_DURATION_UNSAFE_ERROR,
      });
    }
    for (const now of [Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER]) {
      expect(previewCruiseDuration("5h", now)).toMatchObject({
        ok: false,
        error: CRUISE_DURATION_UNSAFE_ERROR,
      });
    }
    expect(CRUISE_DURATION_UNSAFE_ERROR).toContain("无法安全计算截止时间");
    expect(formatCruiseDeadline(Number.NaN)).toBe("");
    expect(formatCruiseDeadline(Number.POSITIVE_INFINITY)).toBe("");
  });

  it("previews the local deadline across midnight and day boundaries", () => {
    const preview = previewCruiseDuration("2h", baseTime);
    expect(preview).toEqual({
      ok: true,
      input: "2h",
      ms: 2 * 3_600_000,
      amount: 2,
      unit: "h",
      normalizedDuration: "2h",
      durationText: "2 小时",
      deadlineAt: new Date(2026, 11, 18, 1, 30, 0).getTime(),
      deadlineText: "2026年12月18日 01:30:00",
    });
    expect(previewCruiseDuration("0001M", baseTime)).toMatchObject({
      ok: true,
      amount: 1,
      unit: "m",
      normalizedDuration: "1m",
    });
    expect(preview.ok && preview.deadlineText).not.toContain("12月17日");
    const newYear = new Date(2026, 11, 31, 23, 59, 30).getTime();
    const crossingYear = previewCruiseDuration("1m", newYear);
    expect(crossingYear.ok && crossingYear.deadlineText).toBe("2027年01月01日 00:00:30");
  });
});

describe("cruise task validation", () => {
  it("matches the backend task schema at newline and emoji boundaries", () => {
    const base = "修复\n😀";
    expect(base.length).toBe(5);
    expect(inspectCruiseTask(base).length).toBe(4);
    const exact = base.repeat(1000);
    expect(exact.length).toBe(5000);
    expect(inspectCruiseTask(exact)).toMatchObject({
      length: 4000,
      remaining: 0,
      overBy: 0,
      valid: true,
      tooLong: false,
    });
    expect(cruiseTask.safeParse(exact).success).toBe(true);
    expect(cruiseTaskFeedback(exact)).toEqual({
      hint: "已到 4000 字上限。",
      over: false,
      invalid: false,
      valid: true,
    });
    const padded = "  \n" + exact + "\n  ";
    expect(cruiseTask.safeParse(padded).success).toBe(true);
    expect(inspectCruiseTask(padded)).toMatchObject({ length: 4000, valid: true });
    const emoji = "😀".repeat(CRUISE_TASK_MAX_LENGTH);
    expect(emoji.length).toBe(8000);
    expect(cruiseTask.safeParse(emoji).success).toBe(true);
    expect(inspectCruiseTask(emoji)).toMatchObject({ length: 4000, valid: true });
    const over = exact + "😀";
    expect(inspectCruiseTask(over)).toMatchObject({
      length: 4001,
      remaining: -1,
      overBy: 1,
      valid: false,
      tooLong: true,
    });
    expect(cruiseTask.safeParse(over).success).toBe(false);
    expect(cruiseTaskFeedback(over)).toEqual({
      hint: "已超出 1 字，请删减后再开始。",
      over: true,
      invalid: true,
      valid: false,
    });
    expect(cruiseTask.safeParse("a".repeat(4001)).success).toBe(false);
    const lone = "a".repeat(3999) + "\uD800";
    expect(cruiseTask.safeParse(lone).success).toBe(true);
    expect(inspectCruiseTask(lone)).toMatchObject({ length: 4000, valid: true });
    const near = base.repeat(999);
    expect(cruiseTaskFeedback(near)).toEqual({
      hint: "接近上限，还可输入 4 字。",
      over: false,
      invalid: false,
      valid: true,
    });
    expect(cruiseTaskFeedback("短任务")).toEqual({
      hint: "",
      over: false,
      invalid: false,
      valid: true,
    });
    for (const blank of ["", "   ", "\n\t"]) {
      expect(cruiseTask.safeParse(blank).success).toBe(false);
      expect(inspectCruiseTask(blank).valid).toBe(false);
      expect(cruiseTaskFeedback(blank).valid).toBe(false);
    }
    expect(cruiseTask.safeParse("修\0复").success).toBe(false);
    expect(cruiseTaskFeedback("修\0复")).toEqual({
      hint: "任务包含不可用的控制字符，请删去后再开始。",
      over: false,
      invalid: true,
      valid: false,
    });
  });
});

describe("cruise creation dialog wiring", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(baseTime);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function choicesFor(queues: ReturnType<typeof cruiseRoles>): CruisePreview["choices"] {
    return {
      primary: { plan: 0, implement: 1, review: 2 },
      agents: (["plan", "implement", "review"] as const).map((role) => ({
        label: role,
        source:
          queues[role][0]?.modelDefault === "auto"
            ? "required-catalog"
            : queues[role][0]?.modelDefault === "local"
              ? "configured"
              : "catalog",
        queues,
      })),
    };
  }

  function candidatesFor(row: FakeElement) {
    const relay = row.children[1]!;
    expect(relay.hidden).toBe(false);
    return relay.children[1]!.children[0]!;
  }

  const preview: CruisePreview = {
    token: "inspected",
    cwd: "/work/demo",
    branch: "main",
    choices: choicesFor({
      plan: [
        { label: "Planner", model: "deepseek-v4.1-flash", effort: "xhigh" },
        { label: "OpenCode", modelDefault: "auto", effortDefault: "default" },
      ],
      implement: [
        {
          label: "一个名字很长很长需要在窄窗口里换行核对的开发 Agent",
          model: "opencode-go/glm-5",
          effort: "max",
        },
      ],
      review: [
        { label: "Reviewer", model: "deepseek-v4.1-flash", effort: "xhigh" },
        { label: "本机审查配置", modelDefault: "local", effortDefault: "local" },
      ],
    }),
    scope: "仅修改客户端",
  };
  async function setup(shown: CruisePreview = preview) {
    const { elements } = installFakeDocument(elementIds);
    const get = (id: string) => elements.get("cruise-" + id)!;
    for (const value of ["30m", "1h", "2h", "8h"]) {
      const preset = new FakeElement("button");
      preset.value = value;
      get("presets").append(preset);
    }
    const { mountCruises } = await import("../src/desktop/cruises.js");
    const prepareCruise = vi.fn<DesktopApi["prepareCruise"]>().mockResolvedValue(shown);
    const startCruise = vi.fn<DesktopApi["startCruise"]>().mockResolvedValue("new");
    const cancel = vi.fn();
    const cruises = vi.fn<DesktopApi["cruises"]>().mockResolvedValue({
      page: 0,
      size: 10,
      hasNext: false,
      cruises: [],
    });
    const cruiseHistory = vi.fn<DesktopApi["cruiseHistory"]>().mockResolvedValue({
      cruiseId: "new",
      page: 0,
      size: 10,
      hasNext: false,
      rounds: [],
      current: {
        cruiseId: "new",
        runId: "first",
        status: "running",
        cancelRequested: false,
        canCancel: true,
        commits: 0,
        stage: { phase: "plan", task: "修复草稿", madRun: true },
      },
    });
    const api = {
      prepareCruise,
      cruiseCatalog: vi.fn().mockResolvedValue([]),
      startCruise,
      cruises,
      cruiseHistory,
      cancel,
    } as unknown as DesktopApi;
    const open = mountCruises(api, { workspace: () => shown });
    open();
    await flush();
    return { get, open, prepareCruise, startCruise, cruises, cruiseHistory, cancel };
  }

  it("uses exactly one duration source and never silently falls back after clearing custom input", async () => {
    const { get, startCruise } = await setup();
    get("create").onclick!();
    await flush();
    const input = get("create-duration");
    const presets = get("presets").children;
    const task = get("create-task");
    task.value = "Review the draft";
    task.oninput!();
    expect(input.value).toBe("");
    expect(presets[1]).toMatchObject({ ariaPressed: "true" });
    input.value = "90m";
    input.oninput!();
    for (const preset of presets) expect(preset).toMatchObject({ ariaPressed: "false" });
    input.value = "";
    input.oninput!();
    expect(get("create-start").disabled).toBe(true);
    input.value = "3h";
    input.oninput!();
    presets[3]!.onclick!();
    expect(input.value).toBe("");
    expect(get("create-start").disabled).toBe(false);
    get("create-start").onclick!();
    await flush();
    expect(startCruise).toHaveBeenCalledWith(expect.objectContaining({ duration: "8h" }));
  });

  it("restores the task and duration without reusing permission choices or a launch token", async () => {
    const { get, open, prepareCruise } = await setup();
    const start = () => get("create").onclick!();
    start();
    await flush();
    get("create-task").value = "Keep headings";
    get("create-duration").value = "38m";
    get("create-duration").oninput!();
    get("create-mad-run").checked = true;
    get("collaboration").checked = true;
    get("create-back").onclick!();
    start();
    await flush();
    expect(prepareCruise).toHaveBeenCalledTimes(2);
    expect(get("create-task").value).toBe("Keep headings");
    expect(get("create-duration").value).toBe("38m");
    expect(get("create-mad-run").checked).toBe(false);
    expect(get("collaboration").checked).toBe(false);
    const restore = get("restore-modes");
    expect(restore.textContent).toContain("疯跑模式、实时协作");
    expect(restore.hidden).toBe(false);
    restore.onclick!();
    expect(restore.hidden).toBe(true);
    expect(get("create-mad-run").checked).toBe(true);
    expect(get("collaboration").checked).toBe(true);
    open.workspaceChanged();
    await flush();
    expect(get("create-task").value).toBe("");
  });

  it("isolates drafts by the freshly inspected branch and preserves edits during inspection", async () => {
    const { get, prepareCruise } = await setup();
    get("create").onclick!();
    await flush();
    get("create-task").value = "Main branch goal";
    get("collaboration").checked = true;
    get("create-back").onclick!();
    prepareCruise.mockResolvedValueOnce({ ...preview, branch: "test-branch" });
    get("create").onclick!();
    get("create-task").value = "Typed during inspection";
    await flush();
    expect(get("create-task").value).toBe("Typed during inspection");
    expect(get("restore-modes").hidden).toBe(true);
    get("create-back").onclick!();
    get("create").onclick!();
    await flush();
    expect(get("create-task").value).toBe("Main branch goal");
    expect(get("restore-modes").hidden).toBe(false);
  });

  const skillRef = { id: "a".repeat(64), version: "b".repeat(64) };
  async function setupTeamDraft() {
    const html = readFileSync(new URL("../desktop/index.html", import.meta.url), "utf8");
    const teamIds = Array.from(
      html.matchAll(/id="((?:team-|cruise-team-|cruise-mounts)[^"]*)"/g),
      (m) => m[1]!,
    );
    const { elements } = installFakeDocument([...elementIds, ...teamIds]);
    const get = (id: string) => elements.get(id)!;
    Object.assign(get("team-repair"), { querySelector: () => new FakeElement("span") });
    Object.assign(get("team-message"), { classList: { toggle: vi.fn() } });
    vi.stubGlobal(
      "Option",
      class extends FakeElement {
        constructor(label: string, value: string) {
          super("option");
          this.textContent = label;
          this.value = value;
        }
      },
    );
    const team = {
      orderKey: "first",
      presets: [],
      skills: [{ ...skillRef, name: "Test", selected: false }],
    };
    const startCruise = vi.fn<DesktopApi["startCruise"]>().mockResolvedValue("started");
    const prepareCruise = vi
      .fn()
      .mockResolvedValueOnce(preview)
      .mockResolvedValue({ ...preview, token: "fresh" });
    const cruiseCatalog = vi
      .fn()
      .mockResolvedValue([{ id: "local-model", label: "Local", efforts: ["high"] }]);
    const form = mountCruiseForm(
      {
        prepareCruise,
        prepareTeam: vi.fn(),
        teamCatalog: vi.fn().mockResolvedValue(team),
        editTeam: vi.fn(),
        cruiseCatalog,
        startCruise,
      },
      () => baseTime,
      vi.fn(),
    );
    const open = async () => {
      form.open(preview, { task: "Update examples" });
      await flush();
    };
    const assignment = () => get("cruise-implement").children[0]!.children;
    await open();
    const [agent, model, effort] = assignment();
    agent!.value = "0";
    agent!.onchange!();
    await flush();
    model!.value = "local-model";
    model!.onchange!();
    effort!.value = "high";
    effort!.onchange!();
    get("team-inherit").checked = false;
    get("cruise-mounts").children[0]!.children[1]!.children[0]!.children[0]!.checked = true;
    get("team-acceptance").value = "Check the docs";
    get("cruise-create-mad-run").checked = true;
    form.reset();
    return { open, assignment, get, startCruise, cruiseCatalog, team, form };
  }

  it("never restores a skill removed from an otherwise identical handoff", async () => {
    const { form, get, startCruise } = await setupTeamDraft();
    const open = async (selected: boolean) => {
      form.open(preview, {
        task: "Same goal",
        draftKey: "reply:source",
        customHandoff: true,
        skills: [{ ...skillRef, name: "Test", selected }],
      });
      await flush();
    };
    await open(true);
    form.reset();
    await open(false);
    get("cruise-create-start").onclick!();
    expect(startCruise).toHaveBeenCalledWith(expect.objectContaining({ mounts: [] }));
  });

  it("rechecks temporary assignments and skills against the new inspection without re-enabling mad run", async () => {
    const { open, assignment, get, startCruise, cruiseCatalog } = await setupTeamDraft();
    await open();
    expect(cruiseCatalog).toHaveBeenCalledWith({ token: "fresh", agent: 0 });
    expect(assignment().map((item) => item.value)).toEqual(["0", "local-model", "high"]);
    expect(get("team-acceptance").value).toBe("Check the docs");
    expect(get("cruise-create-mad-run").checked).toBe(false);
    expect(get("cruise-create-start").disabled).toBe(false);
    get("cruise-create-start").onclick!();
    expect(startCruise).toHaveBeenCalledWith(
      expect.objectContaining({
        token: "fresh",
        madRun: false,
        acceptance: "Check the docs",
        assignments: { implement: { agent: 0, model: "local-model", effort: "high" } },
        mounts: [skillRef],
      }),
    );
  });

  it("requires a new choice after the provider order changes, including on repeated opens", async () => {
    const { open, assignment, get, startCruise, team } = await setupTeamDraft();
    team.orderKey = "changed";
    for (let i = 0; i < 2; i++) {
      await open();
      expect(assignment()[0]!.value).toBe("-1");
      expect(get("team-repair").hidden).toBe(false);
      expect(get("cruise-create-start").disabled).toBe(true);
      get("cruise-create-start").onclick!();
    }
    expect(startCruise).not.toHaveBeenCalled();
  });

  it("opts in per cruise and opens an approval directly on its unfiltered history", async () => {
    const { get, open, startCruise, cruiseHistory } = await setup();
    get("create").onclick!();
    await flush();
    expect(get("collaboration").checked).toBe(false);
    get("collaboration").checked = true;
    get("create-task").value = "Check the implementation";
    get("create-start").onclick!();
    expect(get("collaboration").disabled).toBe(true);
    await flush();
    expect(startCruise).toHaveBeenCalledWith(expect.objectContaining({ collaboration: true }));
    open.updateApproval("another");
    expect(get("command-jump").hidden).toBe(false);
    get("command-jump").onclick!();
    await flush();
    expect(cruiseHistory).toHaveBeenLastCalledWith({ cruiseId: "another", page: 0 });
    open("requested-by-another-window");
    await flush();
    expect(cruiseHistory).toHaveBeenLastCalledWith({
      cruiseId: "requested-by-another-window",
      page: 0,
    });
    open.updateApproval(undefined);
    expect(get("command-jump").hidden).toBe(true);
    get("history-back").onclick!();
    await flush();
    get("create").onclick!();
    await flush();
    expect(get("collaboration").checked).toBe(false);
  });

  it("submits a fixed deadline without a fabricated relative duration", async () => {
    const { get, startCruise } = await setup();
    get("create").onclick!();
    await flush();
    get("create-task").value = "Check the outline";
    get("time-mode").onclick!();
    const until = new Date(get("until").value).getTime();
    get("create-start").onclick!();
    await flush();
    expect(startCruise).toHaveBeenCalledWith(expect.objectContaining({ until }));
    expect(startCruise.mock.calls[0]![0]).not.toHaveProperty("duration");
  });

  it("launches once from validated input, follows the new id and cancels only after confirmation", async () => {
    const { get, startCruise, cruises, cruiseHistory, cancel } = await setup();
    get("create").onclick!();
    await flush();
    const start = get("create-start"),
      task = get("create-task"),
      duration = get("create-duration");
    expect(get("create-task").focused).toBe(true);
    const planner = candidatesFor(get("plan")),
      implement = candidatesFor(get("implement")),
      review = candidatesFor(get("review"));
    expect(get("plan").children[0]!.children.map((item) => item.tagName)).toEqual([
      "select",
      "select",
      "select",
    ]);
    expect(planner.tagName).toBe("ol");
    expect(planner.children.map(textOf)).toEqual([
      "首选 Planner 模型 deepseek-v4.1-flash · 推理强度 极高",
      "接力 1 OpenCode 模型 自动选择默认模型 · 推理强度 默认",
    ]);
    expect(implement.children.map(textOf)).toEqual([
      "首选 一个名字很长很长需要在窄窗口里换行核对的开发 Agent 模型 opencode-go/glm-5 · 推理强度 最大",
    ]);
    expect(review.children.map(textOf)).toEqual([
      "首选 Reviewer 模型 deepseek-v4.1-flash · 推理强度 极高",
      "接力 1 本机审查配置 模型 未指定（沿用本机配置） · 推理强度 未指定（沿用本机配置）",
    ]);
    expect(get("create-scope").textContent).toContain(preview.scope);
    expect(start.disabled).toBe(true);
    task.value = "  修复草稿\n保留输入历史  ";
    task.oninput!();
    duration.value = "59s";
    duration.oninput!();
    expect(start.disabled).toBe(true);
    expect(get("create-error").textContent).toBe(CRUISE_DURATION_TOO_SHORT_ERROR);
    duration.value = "90m";
    duration.oninput!();
    expect(start.textContent).toBe("开始巡航");
    get("create-mad-run").checked = true;
    get("create-mad-run").onchange!();
    expect(start.textContent).toBe("开始疯跑");
    expect(startCruise).not.toHaveBeenCalled();
    start.onclick!();
    start.onclick!();
    await flush();
    expect(startCruise).toHaveBeenCalledExactlyOnceWith({
      token: preview.token,
      task: "修复草稿\n保留输入历史",
      duration: "90m",
      madRun: true,
    });
    expect(cruiseHistory).toHaveBeenCalledExactlyOnceWith({ cruiseId: "new", page: 0 });
    expect(get("history-view").hidden).toBe(false);
    expect(get("mode").textContent).toBe("疯跑模式");
    expect(get("stop").hidden).toBe(false);
    const decision = vi
      .spyOn(sheet, "confirmAction")
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    get("stop").onclick!();
    await flush();
    expect(decision).toHaveBeenCalledWith(
      "停止这趟巡航？",
      expect.stringContaining("保留"),
      "停止巡航",
      { danger: true },
    );
    expect(cancel).not.toHaveBeenCalled();
    get("stop").onclick!();
    await flush();
    expect(cancel).toHaveBeenCalledExactlyOnceWith("first");
    get("history-back").onclick!();
    await flush();
    expect(cruises).toHaveBeenCalledTimes(2);
    expect(get("list-view").hidden).toBe(false);
  });

  it("does not cap the task textarea in HTML so pastes keep their full text", () => {
    const html = readFileSync(new URL("../desktop/index.html", import.meta.url), "utf8");
    const textarea = html.match(/<textarea[^>]*id="cruise-create-task"[^>]*>/)?.[0] ?? "";
    expect(textarea).not.toBe("");
    expect(textarea).not.toContain("maxlength");
    expect(textarea).toContain('aria-describedby="cruise-create-task-hint"');
    expect(html).toContain('id="cruise-create-task-hint"');
  });

  it("preserves over-limit pasted text, blocks launch until revised and submits the full task", async () => {
    const { get, startCruise } = await setup();
    get("create").onclick!();
    await flush();
    const task = get("create-task"),
      start = get("create-start"),
      hint = get("create-task-hint");
    expect(hint.hidden).toBe(true);
    task.value = "  \n ";
    task.oninput!();
    expect(start.disabled).toBe(true);
    start.onclick!();
    await flush();
    expect(startCruise).not.toHaveBeenCalled();
    const base = "修复\n😀";
    task.value = base.repeat(999);
    task.oninput!();
    expect(hint.hidden).toBe(false);
    expect(hint.textContent).toBe("接近上限，还可输入 4 字。");
    expect(start.disabled).toBe(false);
    const exact = base.repeat(1000);
    task.value = exact;
    task.oninput!();
    expect(hint.textContent).toBe("已到 4000 字上限。");
    expect(start.disabled).toBe(false);
    const over = exact + "😀";
    task.value = over;
    task.oninput!();
    expect(task.value).toBe(over);
    expect(hint.hidden).toBe(false);
    expect(hint.dataset.over).toBe("true");
    expect(hint.textContent).toBe("已超出 1 字，请删减后再开始。");
    expect(task.ariaInvalid).toBe("true");
    expect(start.disabled).toBe(true);
    start.onclick!();
    await flush();
    expect(startCruise).not.toHaveBeenCalled();
    const revised = base.repeat(999) + "\n收尾";
    task.value = revised;
    task.oninput!();
    expect(task.value).toBe(revised);
    expect(hint.hidden).toBe(false);
    expect(hint.dataset.over).toBe("false");
    expect(hint.textContent).toBe("接近上限，还可输入 1 字。");
    expect(task.ariaInvalid).toBe("false");
    expect(start.disabled).toBe(false);
    start.onclick!();
    await flush();
    expect(startCruise).toHaveBeenCalledExactlyOnceWith({
      token: preview.token,
      task: revised,
      duration: "1h",
      madRun: false,
    });
  });

  it("preserves the task on recheck, rejects stale previews and ignores late starts after close", async () => {
    const { get, open, prepareCruise, startCruise, cruiseHistory } = await setup();
    const old = Promise.withResolvers<CruisePreview>();
    prepareCruise.mockReturnValueOnce(old.promise).mockRejectedValueOnce(new Error("工作区未清理"));
    get("create").onclick!();
    const task = get("create-task"),
      start = get("create-start");
    task.value = "别的项目";
    open.workspaceChanged();
    old.resolve(preview);
    await flush();
    expect(task.value).toBe("");
    expect(get("create-status").textContent).toContain("工作区未清理");
    task.value = "只修改客户端";
    task.oninput!();
    expect(start.disabled).toBe(true);
    get("recheck").onclick!();
    await flush();
    expect(task.value).toBe("只修改客户端");
    const late = Promise.withResolvers<string>();
    startCruise.mockRejectedValueOnce(new Error("分支已变化")).mockReturnValueOnce(late.promise);
    start.onclick!();
    await flush();
    expect(get("create-status").textContent).toContain("分支已变化");
    expect(start.disabled).toBe(true);
    get("recheck").onclick!();
    await flush();
    start.onclick!();
    expect(startCruise).toHaveBeenLastCalledWith({
      task: task.value,
      token: preview.token,
      duration: "1h",
      madRun: false,
    });
    get("close").onclick!();
    open();
    late.resolve("other");
    await flush();
    expect(cruiseHistory).not.toHaveBeenCalled();
  });

  it("renders cleaned candidates without leaking paths or secrets in text or titles", async () => {
    const hidden = "已隐藏";
    const samples = [
      {
        label: "本机开发「/example/private/runner」",
        model: "models/../private/weights.gguf",
        effort: "profiles/../private/effort-profile",
        leaks: ["example/private/runner", "weights.gguf", "effort-profile", ".."],
      },
      {
        label: "本机开发|/example/private/runner",
        model: "Authorization: Basic dXNlcjpwYXNz",
        effort: "--api-key example-key-123",
        leaks: [
          "example/private/runner",
          "Authorization",
          "Basic",
          "dXNlcjpwYXNz",
          "api-key",
          "example-key-123",
        ],
      },
      {
        label: "Authorization: Basic dXNlcjpwYXNz",
        model: "C:\\Users\\private\\models\\runner.gguf",
        effort: "sk-1234567890abcdef",
        leaks: [
          "Authorization",
          "Basic",
          "dXNlcjpwYXNz",
          "private",
          "runner.gguf",
          "sk-1234567890abcdef",
        ],
      },
      {
        label: "Worker --auth dXNlcjpwYXNz",
        model: "本机开发（Private-Weights.GGUF）",
        effort: "xhigh",
        leaks: ["Worker", "--auth", "dXNlcjpwYXNz", "本机开发", "Private-Weights", "GGUF"],
        shown: { label: hidden, model: hidden, effort: "xhigh" },
      },
      {
        label: "本机开发 private-weights.gguf",
        model: "opencode-go/glm-5",
        effort: "max",
        leaks: ["本机开发", "private-weights", "weights.gguf"],
        shown: { label: hidden, model: "opencode-go/glm-5", effort: "max" },
      },
      {
        label: "本机开发 private-weights.tflite",
        model: "models/private-weights.tflite",
        effort: "apitoken",
        leaks: ["本机开发", "private-weights", "tflite", "models", "apitoken"],
        shown: { label: hidden, model: hidden },
      },
      {
        label: "本机开发（GITHUB_TOKEN dXNlcjpwYXNz）",
        model: "deepseek-v4.1-flash",
        effort: "xhigh",
        leaks: ["本机开发", "GITHUB_TOKEN", "dXNlcjpwYXNz"],
        shown: { label: hidden, model: "deepseek-v4.1-flash", effort: "xhigh" },
      },
      ...Object.values(credentialProbes).map((probe) => ({
        label: `${plainLabel} ${probe}`,
        model: "opencode-go/glm-5",
        effort: "max",
        leaks: [plainLabel, ...probe.split(" ")],
        shown: { label: hidden, model: "opencode-go/glm-5", effort: "max" },
      })),
      {
        label: "Asian Reviewer",
        model: "provider/basic-v2.1",
        effort: "xhigh",
        leaks: [],
        shown: { label: "Asian Reviewer", model: "provider/basic-v2.1", effort: "xhigh" },
      },
      {
        label: "Monkey",
        model: "Turkey",
        effort: "high",
        leaks: [],
        shown: { label: "Monkey", model: "Turkey", effort: "high" },
      },
      {
        label: plainLabel,
        model: credentialProbes.basic,
        effort: "xhigh",
        leaks: ["Basic", "dTpw"],
        shown: { label: plainLabel, model: hidden, effort: "xhigh" },
      },
      {
        label: plainLabel,
        model: "deepseek-v4.1-flash",
        effort: credentialProbes.basic,
        leaks: ["Basic", "dTpw"],
        shown: { label: plainLabel, model: "deepseek-v4.1-flash", effort: hidden },
      },
      {
        label: "本机开发（-X）",
        model: "private-weights.GGUF",
        effort: "--AUTH",
        leaks: ["本机开发", "-X", "private-weights", "GGUF", "--AUTH", "AUTH"],
      },
    ] as const;
    for (const sample of samples) {
      const agent = {
        spec: declaredSpec("local-path", {
          command: ["private-runner"],
          label: sample.label,
        }),
        probe: vi.fn(),
        run: vi.fn(),
      } as unknown as AgentAdapter;
      const roles = cruiseRoles(
        { "local-path": agent },
        configSchema.parse({
          agents: {
            "local-path": {
              command: ["private-runner"],
              label: sample.label,
            },
          },
          roles: { plan: "local-path", implement: "local-path", review: "local-path" },
          models: { "local-path": sample.model },
          efforts: { "local-path": sample.effort },
        }),
      );
      const serialized = JSON.stringify(roles);
      for (const leak of sample.leaks) expect(serialized).not.toContain(leak);
      const { get } = await setup({ ...preview, choices: choicesFor(roles) });
      get("create").onclick!();
      await flush();
      const candidates = ["plan", "implement", "review"].flatMap((role) =>
        candidatesFor(get(role)).children.map((item) => ({
          text: textOf(item),
          name: item.children[1]!.textContent,
          title: item.children[1]!.title,
          detail: textOf(item.children[2]!),
        })),
      );
      const shown =
        "shown" in sample ? sample.shown : { label: hidden, model: hidden, effort: hidden };
      const expectedModel = shown.model;
      const expectedEffort = "effort" in shown ? effortLabel(shown.effort) : "默认";
      expect(candidates).toEqual(
        Array.from({ length: 3 }, () => ({
          text: `首选 ${shown.label} 模型 ${expectedModel} · 推理强度 ${expectedEffort}`,
          name: shown.label,
          title: shown.label,
          detail: `模型 ${expectedModel} · 推理强度 ${expectedEffort}`,
        })),
      );
      const rendered = JSON.stringify(candidates);
      for (const leak of sample.leaks) expect(rendered).not.toContain(leak);
    }
  });

  it("renders simple names, provider/model versions and known effort labels", async () => {
    const effortText = {
      xhigh: "极高",
      max: "最大",
      medium: "中",
      none: "关闭",
      low: "低",
      high: "高",
      minimal: "最小",
    } as const;
    for (const sample of plainCandidates) {
      const candidate = { label: sample.label, model: sample.model, effort: sample.effort };
      const roles = { plan: [candidate], implement: [candidate], review: [candidate] };
      const { get } = await setup({ ...preview, choices: choicesFor(roles) });
      get("create").onclick!();
      await flush();
      const candidates = ["plan", "implement", "review"].flatMap((role) =>
        candidatesFor(get(role)).children.map((item) => ({
          text: textOf(item),
          name: item.children[1]!.textContent,
          title: item.children[1]!.title,
        })),
      );
      expect(candidates).toEqual(
        Array.from({ length: 3 }, () => ({
          text: `首选 ${sample.label} 模型 ${sample.model} · 推理强度 ${effortText[sample.effort]}`,
          name: sample.label,
          title: sample.label,
        })),
      );
    }
  });

  it("renders default, auto, local and unnamed candidate hints", async () => {
    const cases: {
      candidate: CruiseRoleCandidate;
      detail: string;
    }[] = [
      {
        candidate: { label: "未命名 Agent", modelDefault: "default", effortDefault: "default" },
        detail: "模型 默认模型 · 推理强度 默认",
      },
      {
        candidate: { label: "OpenCode", modelDefault: "auto", effortDefault: "default" },
        detail: "模型 自动选择默认模型 · 推理强度 默认",
      },
      {
        candidate: { label: "ZCode", modelDefault: "local", effortDefault: "local" },
        detail: "模型 未指定（沿用本机配置） · 推理强度 未指定（沿用本机配置）",
      },
    ];
    for (const sample of cases) {
      const roles = {
        plan: [sample.candidate],
        implement: [sample.candidate],
        review: [sample.candidate],
      };
      const { get } = await setup({ ...preview, choices: choicesFor(roles) });
      get("create").onclick!();
      await flush();
      const candidates = ["plan", "implement", "review"].flatMap((role) =>
        candidatesFor(get(role)).children.map((item) => ({
          text: textOf(item),
          name: item.children[1]!.textContent,
          detail: textOf(item.children[2]!),
        })),
      );
      expect(candidates).toEqual(
        Array.from({ length: 3 }, () => ({
          text: `首选 ${sample.candidate.label} ${sample.detail}`,
          name: sample.candidate.label,
          detail: sample.detail,
        })),
      );
    }
  });

  it("keeps role candidates readable and clearly marked as configured candidates", () => {
    const html = readFileSync(new URL("../desktop/index.html", import.meta.url), "utf8");
    const css = readFileSync(new URL("../desktop/cruises.css", import.meta.url), "utf8");
    expect(html).toContain("刷新模型");
    expect(css).toMatch(/\.cruise-role-candidate\s*\{[^}]*flex-wrap:\s*wrap;/);
    expect(css).toMatch(/\.cruise-role-name\s*\{[^}]*overflow-wrap:\s*anywhere;/);
    expect(css).toMatch(/\.cruise-role-config\s*\{[^}]*overflow-wrap:\s*anywhere;/);
    expect(css).toMatch(/\.cruise-role-config\s*\{[^}]*color:\s*var\(--detail\);/);
  });
});
