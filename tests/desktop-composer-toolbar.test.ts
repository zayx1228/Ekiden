import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { expect, it, vi } from "vitest";

import type { RunRequest } from "../src/adapters/types.js";
import type { ModelSettings } from "../src/config.js";
import {
  applyModelSettingsToDraft,
  applyRecommendation,
  blankDraft,
  cloneModelSettings,
  composerSelection,
  composerToolbarView,
  currentModels,
  effectiveRoles,
  modelSummary,
  normalizePrimary,
  switchProjectDrafts,
  taskText,
  taskNote,
  withRoleChoice,
  type ComposerDraft,
  type ComposerToolbarInput,
} from "../src/desktop/composer-toolbar.js";
import { DesktopController } from "../src/desktop/controller.js";
import type { DesktopAgent } from "../src/desktop/contracts.js";
import { ModelSettingsEdit } from "../src/desktop/model-settings-state.js";
import { createGitProject } from "../src/desktop/project.js";
import { Store } from "../src/store.js";
import { workspaceKey } from "../src/workspace.js";
import { registered, type Unregistered } from "./helpers/agents.js";

it("applies only the recommended model and drops an incompatible reasoning level without changing defaults", () => {
  const original = {
    models: { codex: "v1", other: "other-model" },
    efforts: { codex: "high", other: "medium" },
  };
  const draft = blankDraft("Fix sidebar");
  expect(applyRecommendation(draft, original, "codex", "v2")).toMatchObject({
    primary: "codex",
    modelSettings: { models: { codex: "v2", other: "other-model" }, efforts: { other: "medium" } },
  });
  expect(
    applyRecommendation(draft, original, "codex", "v2").modelSettings?.efforts.codex,
  ).toBeUndefined();
  expect(original.models.codex).toBe("v1");
  expect(original.efforts.codex).toBe("high");
  expect(draft.primary).toBe("auto");
});

it("includes only the visible delivery reference and keeps the supplement separate", () => {
  const reference = { kind: "revision", body: "Keep the first draft.\nReview changes." } as const;
  const note = "Also cover keyboard navigation.";
  const task = draft({ reference, intent: "deliver" });
  expect(taskText(task, "")).toBe(reference.body);
  const full = taskText(task, note);
  expect(full).toBe(reference.body + "\n\n" + note);
  expect(taskNote(full, reference.body)).toBe(note);
  expect(taskNote(reference.body, reference.body)).toBe("");
  expect(taskNote(reference.body + " extra", reference.body)).toBe(reference.body + " extra");
  expect(taskText({ ...task, intent: "discuss" }, note)).toBe(note);
  expect(taskText(blankDraft(), note)).toBe(note);
});

function testAgent(
  id: string,
  label: string,
  models: DesktopAgent["models"] = "configured",
): DesktopAgent {
  return { id, label, quotaTitle: label, models };
}

const agents: DesktopAgent[] = [
  testAgent("codex", "Codex", "catalog"),
  testAgent("opencode", "OpenCode", "required-catalog"),
  testAgent("zcode", "ZCode", "configured"),
];

function draft(overrides: Partial<ComposerDraft> = {}): ComposerDraft {
  return { ...blankDraft("修改文件"), ...overrides };
}

function toolbarInput(overrides: Partial<ComposerToolbarInput> = {}): ComposerToolbarInput {
  return {
    agents,
    coordinator: "codex",
    roles: { plan: "codex", implement: "opencode", review: "codex" },
    modelSettings: { models: {}, efforts: {} },
    draft: draft(),
    workspace: true,
    pending: false,
    loading: false,
    wrongFolder: false,
    locked: false,
    readOnly: false,
    starting: false,
    headRunning: false,
    running: false,
    cancelRequested: false,
    ...overrides,
  };
}

function recording(id: string, requests: RunRequest[]): Unregistered {
  return {
    probe: async () => ({
      version: "fixture",
      authenticated: true,
      models:
        id === "opencode"
          ? ["opencode-go/deepseek-v4.1-flash", "opencode-go/glm"]
          : ["gpt-fixture"],
      quota: { status: "ok" as const, windows: [] },
    }),
    run: async (request, emit) => {
      requests.push(request);
      if (request.readOnlyPlanning)
        return JSON.stringify(
          /^(?:修改这个文件|补上文件标题)/.test(request.prompt)
            ? { kind: "quick", summary: "Edit the requested file." }
            : { kind: "answer", answer: id + " reply" },
        );
      if (id === "codex" && !request.sessionId) emit({ type: "session", id: "codex-session" });
      if (request.prompt.includes("Edit the requested file.")) {
        writeFileSync(
          join(request.cwd, "notes.md"),
          id === "codex" ? "# Title\nNotes\n" : "Notes\n",
        );
        return JSON.stringify({ kind: "done", answer: id + " reply" });
      }
      return id + " reply";
    },
  };
}

function tempFixture(prefix: string) {
  const base = realpathSync(tmpdir());
  const fixture = mkdtempSync(join(base, prefix));
  return {
    fixture,
    state: join(fixture, "state"),
    cleanup() {
      if (dirname(fixture) === base && basename(fixture).startsWith(prefix))
        rmSync(fixture, { recursive: true, force: true });
    },
  };
}

it("edits the effective roles without changing earlier drafts, models or project defaults", () => {
  const project = { plan: "codex", implement: "opencode", review: "codex" };
  const defaults: ModelSettings = {
    models: { codex: "session-model" },
    efforts: { codex: "high" },
  };
  expect(effectiveRoles(defaults, undefined)).toBeUndefined();
  expect(withRoleChoice(defaults, undefined, "review", "zcode")).toEqual(defaults);
  expect(effectiveRoles(defaults, project)).toEqual(project);
  const session = withRoleChoice(defaults, project, "plan", "zcode");
  const settings = currentModels(undefined, { modelSettings: session }, defaults);
  const updated = withRoleChoice(settings, project, "review", "opencode");
  expect(updated.roles).toEqual({ plan: "zcode", implement: "opencode", review: "opencode" });
  expect(updated.models).toEqual(defaults.models);
  expect(updated.efforts).toEqual(defaults.efforts);
  expect(updated.models).not.toBe(session.models);
  expect(updated.efforts).not.toBe(session.efforts);
  expect(session.roles).toEqual({ ...project, plan: "zcode" });
  expect(project).toEqual({ plan: "codex", implement: "opencode", review: "codex" });
  expect(defaults.roles).toBeUndefined();
  const active = currentModels(
    draft({ modelSettings: updated }),
    { modelSettings: session },
    defaults,
  );
  const view = composerToolbarView(toolbarInput({ roles: project, modelSettings: active }));
  expect(view.routingInfo).toContain("配置偏好：规划 ZCode、实施 OpenCode、审查 OpenCode");
  expect(view.routingInfo).not.toContain("Codex");
});

it("shows auto routing, manual primary and solo selections without inventing an executor", () => {
  const auto = composerToolbarView(toolbarInput());
  expect(auto.primary).toBe("auto");
  expect(auto.primaryLabel).toBe("自动路由");
  expect(auto.collaboration).toBe("auto");
  expect(auto.routingButtonText).toBe("按需协作");
  expect(auto.executor).toEqual({
    determined: false,
    source: "pending",
    label: "发送时确定",
  });
  expect(auto.summary).toContain("路由偏好：自动路由");
  expect(auto.summary).toContain("执行者：发送时确定");
  expect(auto.summary).toContain("按需协作");
  expect(auto.routingInfo).toContain("配置偏好：规划 Codex、实施 OpenCode、审查 Codex");
  expect(auto.routingInfo).toContain("发送时按任务类型、难度和额度确定主 Agent");
  expect(auto.routingNote).toBe("此会话按任务选择主 Agent，可按需委派。");
  expect(auto.routingInfo).not.toContain("仅 Codex");
  expect(auto.sendDisabled).toBe(false);

  const manual = composerToolbarView(toolbarInput({ draft: draft({ primary: "opencode" }) }));
  expect(manual.primary).toBe("opencode");
  expect(manual.primaryLabel).toBe("OpenCode");
  expect(manual.executor).toEqual({
    determined: true,
    source: "preference",
    label: "OpenCode",
  });
  expect(manual.summary).toContain("路由偏好：手动指定主 Agent");
  expect(manual.summary).toContain("执行者：OpenCode");
  expect(manual.routingInfo).toContain("OpenCode 固定为主 Agent");
  expect(manual.summary).not.toContain("实际执行者");
  expect(manual.routingInfo).not.toContain("实际执行者");
  expect(manual.routingNote).toBe("已指定 OpenCode，可按需委派。");
  expect(manual.sendDisabled).toBe(false);
  expect(manual.hint).toBe("");

  const solo = composerToolbarView(
    toolbarInput({
      draft: draft({ primary: "opencode", solo: true }),
    }),
  );
  expect(solo.collaboration).toBe("solo");
  expect(solo.routingButtonText).toBe("仅主 Agent");
  expect(solo.summary).toContain("仅主 Agent");
  expect(solo.sendDisabled).toBe(false);
  expect(solo.routingNote).toBe("由 OpenCode 独立执行，不委派、不换人。");
  expect(solo.routingInfo).toContain("不委派，也不切换到其他 Agent");
  expect(composerSelection(draft({ primary: "opencode", solo: true }), agents)).toEqual({
    primary: "opencode",
    collaboration: "solo",
  });

  const autoSolo = composerToolbarView(toolbarInput({ draft: draft({ solo: true }) }));
  expect(autoSolo.collaboration).toBe("solo");
  expect(autoSolo.routingNote).toBe("每轮只选一位 Agent，不委派、不换人。");
  expect(autoSolo.executor).toEqual({
    determined: false,
    source: "pending",
    label: "发送时确定",
  });
  expect(composerSelection(draft({ solo: true }), agents)).toEqual({
    primary: "auto",
    collaboration: "solo",
  });

  const unknown = composerToolbarView(toolbarInput({ draft: draft({ primary: "removed-agent" }) }));
  expect(unknown.primary).toBe("auto");
  expect(unknown.executor.determined).toBe(false);
  expect(normalizePrimary("removed-agent", agents)).toBe("auto");
});

it("shows a resolved actual executor for auto routing without treating it as a preference", () => {
  const actual = composerToolbarView(toolbarInput({ actualPrimary: "opencode" }));
  expect(actual.primary).toBe("auto");
  expect(actual.executor).toEqual({ determined: true, source: "actual", label: "OpenCode" });
  expect(actual.summary).toContain("路由偏好：自动路由");
  expect(actual.summary).toContain("实际执行者：OpenCode");
  expect(actual.summary).not.toContain("发送时确定");
  expect(actual.routingInfo).toContain("上轮实际执行者：OpenCode");
  expect(actual.routingNote).not.toContain("OpenCode");

  const manual = composerToolbarView(
    toolbarInput({ actualPrimary: "codex", draft: draft({ primary: "opencode" }) }),
  );
  expect(manual.executor).toEqual({
    determined: true,
    source: "preference",
    label: "OpenCode",
  });
  expect(manual.routingInfo).toContain("上轮实际执行者：Codex");
  expect(manual.routingNote).not.toContain("Codex");

  const unknown = composerToolbarView(toolbarInput({ actualPrimary: "removed-agent" }));
  expect(unknown.executor).toEqual({
    determined: false,
    source: "pending",
    label: "发送时确定",
  });
  expect(unknown.summary).toContain("执行者：发送时确定");
  expect(unknown.summary).not.toContain("实际执行者");
  expect(unknown.routingInfo).not.toContain("实际执行者");
  expect(unknown.routingInfo).not.toContain("removed-agent");

  const unknownManual = composerToolbarView(
    toolbarInput({ actualPrimary: "removed-agent", draft: draft({ primary: "opencode" }) }),
  );
  expect(unknownManual.executor).toEqual({
    determined: true,
    source: "preference",
    label: "OpenCode",
  });
  expect(unknownManual.routingInfo).not.toContain("removed-agent");
});

it("allows every single-agent installation to send and explains an empty list", () => {
  const empty = composerToolbarView(toolbarInput({ agents: [] }));
  expect(empty.noAgents).toBe(true);
  expect(empty.executor).toEqual({
    determined: false,
    source: "pending",
    label: "发送时确定",
  });
  expect(empty.sendDisabled).toBe(true);
  expect(empty.sendTitle).toBe("未检测到可用 Agent");
  expect(empty.modelDisabled).toBe(true);
  expect(empty.summary).toContain("无可用 Agent");
  expect(empty.hint).toContain("未检测到可用 Agent");

  for (const agent of [...agents, testAgent("custom", "Local ACP")]) {
    const view = composerToolbarView(toolbarInput({ agents: [agent], coordinator: agent.id }));
    expect(view.noAgents).toBe(false);
    expect(view.sendDisabled).toBe(false);
    expect(view.hint).toBe("");
    if (agent.id !== "opencode") expect(view.routingInfo).toContain("opencode · 未安装");
    expect(view.summary).toBe("路由偏好：自动路由 · 执行者：发送时确定 · 按需协作");
  }
});

it("explains disabled sends without requiring a pointer hover and preserves routing details", () => {
  for (const [state, reason] of [
    [{ wrongFolder: true, agents: [] }, "请切回会话的工作目录"],
    [{ locked: true }, "先确认上次执行已经停止，避免重复派发。"],
    [{ coordinator: null }, "项目配置不可用，请检查配置"],
  ] as const) {
    const view = composerToolbarView(toolbarInput(state));
    expect(view.sendDisabled).toBe(true);
    expect(view.hint).toBe(reason);
    expect(view.sendTitle).toBe(reason);
    if ("coordinator" in state) {
      expect(view.routingDisabled).toBe(true);
      expect(view.modelDisabled).toBe(true);
    }
    expect(view.routingNote).not.toContain(reason);
    expect(composerToolbarView(toolbarInput({ ...state, loading: true })).hint).toBe("");
  }
});

it("summarizes the concrete model only when a primary agent is determined", () => {
  expect(modelSummary({ models: {}, efforts: {} }, "auto", agents)).toEqual({
    label: "模型设置",
    title: expect.stringContaining("自动路由在发送时确定模型"),
  });
  expect(
    modelSummary(
      { models: { codex: "openai/gpt-6-very-long-model-name" }, efforts: {} },
      "auto",
      agents,
    ).label,
  ).toBe("按 Agent 配置");
  expect(
    modelSummary(
      {
        models: { codex: "openai/gpt-6-luna" },
        efforts: { codex: "max" },
      },
      "codex",
      agents,
    ),
  ).toEqual({
    label: "gpt-6-luna · 最大",
    title: "模型与推理 · Codex · openai/gpt-6-luna · 最大",
  });
  expect(modelSummary({ models: {}, efforts: { codex: "high" } }, "codex", agents).label).toBe(
    "默认模型 · 高",
  );
  expect(
    modelSummary(
      {
        models: { opencode: "opencode-go/deepseek-v4.1-flash" },
        efforts: { opencode: "high" },
      },
      "opencode",
      agents,
    ).label,
  ).toBe("deepseek-v4.1-flash · 高");
  expect(
    modelSummary({ models: {}, efforts: { opencode: "high" } }, "opencode", agents).label,
  ).toBe("默认模型");

  const withModel = composerToolbarView(
    toolbarInput({
      draft: draft({ primary: "codex" }),
      modelSettings: {
        models: { codex: "openai/gpt-6-luna" },
        efforts: { codex: "max" },
      },
    }),
  );
  expect(withModel.modelSummary).toBe("gpt-6-luna · 最大");
  expect(withModel.modelTitle).toContain("openai/gpt-6-luna");
});

it("discards cancelled model edits, applies committed settings and isolates project/session state", () => {
  const projectA: ModelSettings = {
    models: { codex: "openai/project-a" },
    efforts: { codex: "high" },
  };
  const original = cloneModelSettings(projectA);
  const edit = new ModelSettingsEdit();
  expect(edit.open("root-a", projectA)).toEqual(projectA);
  const edited: ModelSettings = { models: { codex: "openai/edited" }, efforts: { codex: "max" } };
  edit.edit(edited);
  edit.setProjectDefault(true);
  edited.models.codex = "openai/mutated-editor";
  expect(edit.values()).toEqual({ models: { codex: "openai/edited" }, efforts: { codex: "max" } });
  expect(edit.projectDefault).toBe(true);
  edit.cancel();
  expect(edit.active).toBe(false);
  expect(edit.commit()).toBeUndefined();
  expect(edit.values()).toBeUndefined();
  expect(projectA).toEqual(original);

  // Reopening after cancelling shows the still-effective settings, not the discarded edit.
  expect(edit.open("root-a", projectA)).toEqual(original);
  expect(edit.values()).toEqual(original);
  expect(edit.projectDefault).toBe(false);
  const commit = edit.commit({ models: { codex: "openai/session-a" }, efforts: { codex: "max" } });
  expect(commit).toEqual({
    root: "root-a",
    settings: { models: { codex: "openai/session-a" }, efforts: { codex: "max" } },
    projectDefault: false,
  });
  if (!commit) throw new Error("Expected a model settings commit");
  commit.settings.models.codex = "openai/mutated-commit";
  expect(edit.values()?.models.codex).toBe("openai/session-a");
  edit.setProjectDefault(true);
  expect(edit.commit()).toMatchObject({ root: "root-a", projectDefault: true });
  edit.cancel();

  const applied = applyModelSettingsToDraft(blankDraft("第一个会话"), {
    models: { codex: "openai/session-a" },
    efforts: { codex: "max" },
  });
  expect(applied.modelSettings).not.toBe(projectA);
  expect(applied.modelSettings?.models.codex).toBe("openai/session-a");
  expect(modelSummary(currentModels(applied, undefined, projectA), "codex", agents).label).toBe(
    "session-a · 最大",
  );

  const clone = cloneModelSettings({
    ...projectA,
    roles: { plan: "codex", implement: "opencode", review: "codex" },
  });
  expect(clone).not.toBe(projectA);
  expect(clone.models).not.toBe(projectA.models);
  expect(clone.roles?.plan).toBe("codex");

  const second = applyModelSettingsToDraft(blankDraft("第二个会话"), {
    models: { codex: "openai/session-b" },
    efforts: {},
  });
  const conversations = new Map([
    ["chat-a", applied],
    ["chat-b", second],
  ]);
  expect(currentModels(conversations.get("chat-a"), undefined, projectA).models.codex).toBe(
    "openai/session-a",
  );
  expect(currentModels(conversations.get("chat-b"), undefined, projectA).models.codex).toBe(
    "openai/session-b",
  );
  expect(currentModels(undefined, undefined, projectA)).toEqual(projectA);

  const detail = { effort: "low" };
  const detailSettings = { models: { codex: "openai/from-detail" }, efforts: detail };
  expect(currentModels(undefined, { modelSettings: detailSettings }, projectA)).toBe(
    detailSettings,
  );

  // Switching projects preserves each project's own drafts and model choices.
  const projects = new Map<string, Map<string, ComposerDraft>>();
  const current = switchProjectDrafts(projects, undefined, "root-a", new Map());
  current.set("draft-a", applied);
  current.set("draft-b", blankDraft("未设置模型的会话"));
  const next = switchProjectDrafts(projects, "root-a", "root-b", current);
  expect(next.has("draft-a")).toBe(false);
  next.set(
    "draft-c",
    applyModelSettingsToDraft(blankDraft("乙项目会话"), {
      models: { codex: "openai/project-b" },
      efforts: {},
    }),
  );
  const back = switchProjectDrafts(projects, "root-b", "root-a", next);
  expect(back.get("draft-a")?.modelSettings?.models.codex).toBe("openai/session-a");
  expect(back.get("draft-b")?.modelSettings).toBeUndefined();
  expect(projects.get("root-b")?.get("draft-c")?.modelSettings?.models.codex).toBe(
    "openai/project-b",
  );
  expect(currentModels(back.get("draft-a"), undefined, projectA).models.codex).toBe(
    "openai/session-a",
  );
  expect(currentModels(back.get("draft-b"), undefined, projectA).models.codex).toBe(
    "openai/project-a",
  );
});

it("picks one agent per solo turn from the chat roles unless a primary is pinned", async () => {
  const { optionsSchema } = await import("../src/config.js");
  const { classify, planRoute } = await import("../src/routing.js");
  const adapters = registered({
    codex: recording("codex", []),
    opencode: recording("opencode", []),
    zcode: recording("zcode", []),
  });
  const project = toolbarInput();
  const settings = withRoleChoice(project.modelSettings, project.roles, "plan", "zcode");
  const workspace = { root: "project", head: "", fingerprint: "", changes: [] };
  for (const [request, primary, expected] of [
    ["制定一个实施计划", "auto", "zcode"],
    ["修改这个文件", "auto", "opencode"],
    ["审查代码", "auto", "codex"],
    ["制定一个实施计划", "opencode", "opencode"],
  ] as const) {
    const selection = composerSelection(draft({ primary, solo: true }), agents);
    const route = planRoute(adapters, {
      id: "turn",
      root: workspace.root,
      cwd: workspace.root,
      initial: workspace,
      checkpoint: workspace,
      request,
      options: optionsSchema.parse({
        mode: "agent",
        ...classify(request),
        agent: selection.primary === "auto" ? undefined : selection.primary,
        collaboration: selection.collaboration,
        config: settings,
      }),
      phase: "agent",
      status: "running",
      verification: "pending",
      sessions: {},
      fallbackUsed: false,
      tokenSum: 0,
    });
    expect(route.solo).toBe(true);
    expect(route.candidates).toEqual([expected]);
  }
  expect(project.roles?.plan).toBe("codex");
});

it("sends auto, manual and solo selections with matching parameters", async () => {
  const f = tempFixture("ekiden-toolbar-send-");
  const codexRequests: RunRequest[] = [];
  const opencodeRequests: RunRequest[] = [];
  const zcodeRequests: RunRequest[] = [];
  const controller = new DesktopController(
    new Store(f.state),
    registered({
      codex: recording("codex", codexRequests),
      opencode: recording("opencode", opencodeRequests),
      zcode: recording("zcode", zcodeRequests),
    }),
  );
  try {
    const cwd = await createGitProject(f.fixture, "project", AbortSignal.timeout(15_000));
    await controller.select(cwd);

    const autoPlan = await controller.start({
      task: "制定一个实施计划",
      primary: "auto",
      collaboration: "auto",
      placement: "local",
    });
    await vi.waitFor(() => expect(controller.detail(autoPlan).status).toBe("succeeded"));
    expect(codexRequests).toHaveLength(1);
    expect(codexRequests[0]).toMatchObject({ role: "plan", readOnlyPlanning: true });
    expect(opencodeRequests).toHaveLength(0);
    const autoPlanDetail = controller.detail(autoPlan);
    expect(autoPlanDetail).toMatchObject({
      primary: "codex",
      actualPrimary: "codex",
      selection: "auto",
      collaboration: "auto",
    });
    expect(autoPlanDetail.conversation[0]).toMatchObject({
      primary: "codex",
      actualPrimary: "codex",
    });
    expect(autoPlanDetail.conversation[0]?.routing?.automatic).toBe(true);
    const viewAfterAuto = controller.view();
    const autoToolbar = composerToolbarView(
      toolbarInput({
        agents: viewAfterAuto.agents,
        roles: viewAfterAuto.projectRoles,
        modelSettings: autoPlanDetail.modelSettings,
        actualPrimary: autoPlanDetail.actualPrimary,
      }),
    );
    expect(autoToolbar.executor).toEqual({
      determined: true,
      source: "actual",
      label: "Codex",
    });
    expect(autoToolbar.summary).toContain("路由偏好：自动路由");
    expect(autoToolbar.summary).toContain("实际执行者：Codex");
    expect(autoToolbar.summary).not.toContain("发送时确定");

    const autoEdit = await controller.start({
      task: "修改这个文件",
      primary: "auto",
      collaboration: "auto",
      placement: "local",
    });
    await vi.waitFor(() => expect(controller.detail(autoEdit).status).toBe("succeeded"));
    expect(codexRequests.at(-1)?.readOnlyPlanning).toBe(true);
    expect(opencodeRequests).toHaveLength(1);
    expect(opencodeRequests[0]?.role).toBe("implement");
    expect(readFileSync(join(cwd, "notes.md"), "utf8")).toBe("Notes\n");
    expect(opencodeRequests[0]?.model).toBe("opencode-go/deepseek-v4.1-flash");
    const autoEditDetail = controller.detail(autoEdit);
    expect(autoEditDetail).toMatchObject({
      primary: "opencode",
      actualPrimary: "opencode",
      selection: "auto",
      collaboration: "auto",
    });
    const editToolbar = composerToolbarView(
      toolbarInput({
        agents: viewAfterAuto.agents,
        roles: viewAfterAuto.projectRoles,
        modelSettings: autoEditDetail.modelSettings,
        actualPrimary: autoEditDetail.actualPrimary,
      }),
    );
    expect(editToolbar.executor).toEqual({
      determined: true,
      source: "actual",
      label: "OpenCode",
    });
    expect(editToolbar.summary).toContain("实际执行者：OpenCode");
    expect(editToolbar.summary).not.toContain("发送时确定");

    const manualSolo = await controller.start({
      task: "手动指定 OpenCode",
      primary: "opencode",
      collaboration: "solo",
      placement: "local",
    });
    await vi.waitFor(() => expect(controller.detail(manualSolo).status).toBe("succeeded"));
    expect(opencodeRequests).toHaveLength(2);
    expect(opencodeRequests[1]?.instructions).toContain(
      "External delegation is unavailable on this turn.",
    );
    expect(controller.detail(manualSolo)).toMatchObject({
      primary: "opencode",
      actualPrimary: "opencode",
      selection: "opencode",
      collaboration: "solo",
    });

    const soloCodex = await controller.start({
      task: "单 Agent 完成",
      primary: "codex",
      collaboration: "solo",
      placement: "local",
    });
    await vi.waitFor(() => expect(controller.detail(soloCodex).status).toBe("succeeded"));
    expect(codexRequests.at(-1)?.instructions).toContain(
      "External delegation is unavailable on this turn.",
    );

    const collaborativeCodex = await controller.start({
      task: "补上文件标题",
      primary: "codex",
      collaboration: "auto",
      placement: "local",
    });
    await vi.waitFor(() => expect(controller.detail(collaborativeCodex).status).toBe("succeeded"));
    expect(codexRequests.slice(-2).map((request) => request.role)).toEqual(["plan", "implement"]);
    expect(codexRequests.at(-2)?.readOnlyPlanning).toBe(true);
    expect(codexRequests.at(-2)?.tools).toBeUndefined();
    expect(codexRequests.at(-1)?.prompt).toContain("Edit the requested file.");
    expect(readFileSync(join(cwd, "notes.md"), "utf8")).toBe("# Title\nNotes\n");
    expect(zcodeRequests).toHaveLength(0);
  } finally {
    await controller.close();
    f.cleanup();
  }
}, 60_000);

it("keeps actualPrimary tied to the current run while running and after follow-up routing", async () => {
  const f = tempFixture("ekiden-toolbar-actual-");
  const gate = Promise.withResolvers<void>();
  let hold = true;
  const worker = (id: string, reply: string): Unregistered => ({
    probe: async () => ({
      version: "fixture",
      authenticated: true,
      models: id === "opencode" ? ["opencode-go/deepseek-v4.1-flash"] : ["gpt-fixture"],
      quota: { status: "ok" as const, windows: [] },
    }),
    run: async (request) => {
      if (id === "codex" && hold) {
        hold = false;
        await gate.promise;
      }
      if (request.readOnlyPlanning)
        return JSON.stringify({ kind: "quick", summary: "Implement the cache." });
      if (id !== "opencode") return reply;
      writeFileSync(join(request.cwd, "cache.ts"), "export const cache = new Map();\n");
      return JSON.stringify({ kind: "done", answer: reply });
    },
  });
  const controller = new DesktopController(
    new Store(f.state),
    registered({
      codex: worker("codex", "codex reply"),
      opencode: worker("opencode", "opencode reply"),
    }),
  );
  try {
    const cwd = await createGitProject(f.fixture, "project", AbortSignal.timeout(15_000));
    await controller.select(cwd);
    const first = await controller.start({
      task: "实现缓存",
      primary: "codex",
      collaboration: "solo",
      placement: "local",
    });
    await vi.waitFor(() => expect(controller.detail(first).actualPrimary).toBe("codex"));
    const running = controller.detail(first);
    expect(running.status).toBe("running");
    const runningToolbar = composerToolbarView(
      toolbarInput({
        agents: controller.view().agents,
        roles: controller.view().projectRoles,
        modelSettings: running.modelSettings,
        actualPrimary: running.actualPrimary,
        running: true,
      }),
    );
    expect(runningToolbar.executor).toEqual({
      determined: true,
      source: "actual",
      label: "Codex",
    });
    expect(runningToolbar.summary).toContain("本轮实际执行者：Codex");
    expect(runningToolbar.routingInfo).toContain("本轮实际执行者：Codex");

    gate.resolve();
    await vi.waitFor(() => expect(controller.detail(first).status).toBe("succeeded"));
    expect(controller.detail(first).actualPrimary).toBe("codex");

    const next = await controller.start({
      task: "实现缓存",
      primary: "auto",
      collaboration: "auto",
      placement: "local",
      followUp: first,
    });
    await vi.waitFor(() => expect(controller.detail(next).status).toBe("succeeded"));
    expect(controller.detail(next)).toMatchObject({
      selection: "auto",
      actualPrimary: "opencode",
    });
    expect(controller.detail(first).actualPrimary).toBe("codex");
  } finally {
    gate.resolve();
    await controller.close();
    f.cleanup();
  }
}, 60_000);

it("isolates project and session model settings and handles no available agents", async () => {
  const f = tempFixture("ekiden-toolbar-isolation-");
  const codexRequests: RunRequest[] = [];
  const opencodeRequests: RunRequest[] = [];
  let controller = new DesktopController(
    new Store(f.state),
    registered({
      codex: recording("codex", codexRequests),
      opencode: recording("opencode", opencodeRequests),
      zcode: recording("zcode", []),
    }),
  );
  try {
    const first = await createGitProject(f.fixture, "project-a", AbortSignal.timeout(15_000));
    const second = await createGitProject(f.fixture, "project-b", AbortSignal.timeout(15_000));
    writeFileSync(
      join(first, "ekiden.json"),
      JSON.stringify({
        models: { codex: "openai/gpt-6-a" },
        efforts: { codex: "high" },
      }),
    );
    writeFileSync(
      join(second, "ekiden.json"),
      JSON.stringify({
        models: { codex: "openai/gpt-6-b" },
      }),
    );

    await controller.select(first);
    const viewA = controller.view();
    expect(viewA.modelSettings?.models.codex).toBe("openai/gpt-6-a");
    const toolbarA = composerToolbarView({
      ...toolbarInput({ agents: viewA.agents }),
      roles: viewA.projectRoles,
      modelSettings: viewA.modelSettings ?? { models: {}, efforts: {} },
      draft: draft({ primary: "codex" }),
    });
    expect(toolbarA.modelSummary).toBe("gpt-6-a · 高");
    expect(toolbarA.sendDisabled).toBe(false);

    await controller.select(second);
    const viewB = controller.view();
    expect(viewB.modelSettings?.models.codex).toBe("openai/gpt-6-b");
    expect(viewB.modelSettings?.models.codex).not.toBe("openai/gpt-6-a");
    const toolbarB = composerToolbarView({
      ...toolbarInput({ agents: viewB.agents }),
      roles: viewB.projectRoles,
      modelSettings: viewB.modelSettings ?? { models: {}, efforts: {} },
      draft: draft({ primary: "codex" }),
    });
    expect(toolbarB.modelSummary).toBe("gpt-6-b");

    controller.saveModelDefaults({
      root: workspaceKey(second),
      settings: { models: { codex: "openai/gpt-b-default" }, efforts: {} },
    });
    expect(controller.view().modelSettings?.models.codex).toBe("openai/gpt-b-default");
    await controller.select(first);
    expect(controller.view().modelSettings?.models.codex).toBe("openai/gpt-6-a");

    const runA = await controller.start({
      task: "A 项目",
      primary: "codex",
      placement: "local",
    });
    await vi.waitFor(() => expect(controller.detail(runA).status).toBe("succeeded"));
    expect(codexRequests.at(-1)).toMatchObject({ model: "openai/gpt-6-a", effort: "high" });

    await controller.select(second);
    const runB = await controller.start({
      task: "B 项目",
      primary: "codex",
      placement: "local",
    });
    await vi.waitFor(() => expect(controller.detail(runB).status).toBe("succeeded"));
    expect(codexRequests.at(-1)).toMatchObject({ model: "openai/gpt-b-default" });

    const sessionOne = await controller.start({
      task: "B 会话一",
      primary: "codex",
      placement: "local",
      modelSettings: { models: { codex: "openai/gpt-session-one" }, efforts: {} },
    });
    await vi.waitFor(() => expect(controller.detail(sessionOne).status).toBe("succeeded"));
    const sessionTwo = await controller.start({
      task: "B 会话二",
      primary: "codex",
      placement: "local",
      modelSettings: { models: { codex: "openai/gpt-session-two" }, efforts: {} },
    });
    await vi.waitFor(() => expect(controller.detail(sessionTwo).status).toBe("succeeded"));
    expect(controller.detail(sessionOne).modelSettings.models.codex).toBe("openai/gpt-session-one");
    expect(controller.detail(sessionTwo).modelSettings.models.codex).toBe("openai/gpt-session-two");
    const followUp = await controller.start({
      task: "继续会话一",
      primary: "codex",
      placement: "local",
      followUp: sessionOne,
    });
    await vi.waitFor(() => expect(controller.detail(followUp).status).toBe("succeeded"));
    expect(codexRequests.at(-1)).toMatchObject({ model: "openai/gpt-session-one" });

    const goRun = await controller.start({
      task: "临时指定模型",
      primary: "opencode",
      placement: "local",
      modelSettings: { models: { opencode: "opencode-go/glm" }, efforts: {} },
    });
    await vi.waitFor(() => expect(controller.detail(goRun).status).toBe("succeeded"));
    expect(opencodeRequests).toHaveLength(1);
    const another = await controller.start({ task: "新会话", primary: "opencode" });
    await vi.waitFor(() => expect(controller.detail(another).status).toBe("succeeded"));
    // The next turn resolves the current catalog's default instead of inheriting the pinned model.
    expect(opencodeRequests.map((request) => request.model)).toEqual([
      "opencode-go/glm",
      "opencode-go/deepseek-v4.1-flash",
    ]);

    await controller.close();
    controller = new DesktopController(new Store(f.state), {});
    await controller.select(first);
    const emptyView = controller.view();
    expect(emptyView.agents).toEqual([]);
    const oldDetail = controller.detail(runA);
    expect(oldDetail.primary).toBe("codex");
    expect(oldDetail.actualPrimary).toBeUndefined();
    expect(oldDetail.conversation[0]?.actualPrimary).toBeUndefined();
    const emptyToolbar = composerToolbarView({
      ...toolbarInput({
        agents: emptyView.agents,
        actualPrimary: undefined,
      }),
      roles: emptyView.projectRoles,
      modelSettings: emptyView.modelSettings ?? { models: {}, efforts: {} },
    });
    expect(emptyToolbar.noAgents).toBe(true);
    expect(emptyToolbar.sendDisabled).toBe(true);
    expect(emptyToolbar.executor).toEqual({
      determined: false,
      source: "pending",
      label: "发送时确定",
    });
    const failed = await controller.start({
      task: "没有可用 Agent",
      primary: "auto",
      placement: "local",
    });
    await vi.waitFor(() => expect(controller.detail(failed).status).toBe("failed"));
    const failedDetail = controller.detail(failed);
    expect(failedDetail.message).toContain("只读规划者");
    expect(failedDetail.primary).toBe("codex");
    expect(failedDetail.actualPrimary).toBeUndefined();
    const failedToolbar = composerToolbarView({
      ...toolbarInput({
        agents: emptyView.agents,
        actualPrimary: failedDetail.actualPrimary,
      }),
      roles: emptyView.projectRoles,
      modelSettings: failedDetail.modelSettings,
    });
    expect(failedToolbar.noAgents).toBe(true);
    expect(failedToolbar.executor).toEqual({
      determined: false,
      source: "pending",
      label: "发送时确定",
    });
    expect(failedToolbar.summary).not.toContain("实际执行者");
    expect(failedToolbar.routingInfo).not.toContain("实际执行者");
  } finally {
    await controller.close();
    f.cleanup();
  }
}, 60_000);

it("keeps one composer with agent-neutral routing and accessible controls", () => {
  const html = readFileSync(new URL("../desktop/index.html", import.meta.url), "utf8");
  const css = readFileSync(new URL("../desktop/styles.css", import.meta.url), "utf8");
  const ids = [
    "task",
    "run-button",
    "cancel",
    "routing-button",
    "routing-text",
    "routing-options",
    "routing-info",
    "primary-agent",
    "model-options",
    "model-option-text",
    "agent-hint",
    "composer-summary",
    "apply-models",
    "close-models",
  ];
  const routing = html.match(/<section\s+id="routing-options"[\s\S]*?<\/section>/)?.[0];
  expect(routing).toBeDefined();
  expect(routing).not.toMatch(/\bGo\b|OpenCode|Codex|ZCode/);
  expect(html.match(/id="task"/g)).toHaveLength(1);
  expect(html.match(/id="run-button"/g)).toHaveLength(1);
  for (const id of ids) expect(html).toContain('id="' + id + '"');
  expect(html).toMatch(/<option value="auto">自动选人<\/option>/);
  expect(html).toContain("应用到会话");

  expect(css).toMatch(/\.composer-controls\s*\{[^}]*min-width:\s*0;/);
  expect(css).toMatch(/\.composer-controls\s*\{[^}]*flex-wrap:\s*nowrap;/);
  expect(css).toMatch(/\.composer-toolbar\s*\{[^}]*display:\s*flex;[^}]*min-width:\s*0;/);
  expect(css).toMatch(/\.send\s*\{[^}]*flex:\s*0 0 auto;/);
  expect(css).toMatch(/#model-options\s*\{[^}]*min-width:\s*0;/);
  expect(css).toMatch(
    /#model-option-text\s*\{[^}]*overflow:\s*hidden;[^}]*text-overflow:\s*ellipsis;[^}]*white-space:\s*nowrap;/,
  );
  expect(css).toMatch(/\.composer-summary\s*\{[^}]*overflow-wrap:\s*anywhere;/);
  expect(css).toMatch(/@media \(max-width:\s*720px\)\s*\{[\s\S]*?\.compose-dock/);
  expect(css).toMatch(/@container \(max-width:510px\)\s*\{[\s\S]*?\.composer-toolbar/);
  expect(css).toMatch(/@container \(max-width:510px\)\s*\{[\s\S]*?#model-options/);
  expect(css).toMatch(/@container \(max-width:350px\)\s*\{[\s\S]*?#model-option-text/);
  expect(css).toMatch(/#editor-area\.split\s*\{/);
});
