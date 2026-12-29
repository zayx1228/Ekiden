import { afterEach, expect, it, vi } from "vitest";
import { installFakeDocument, flush } from "./helpers/fake-dom.js";
import type { CruiseChoices, DesktopApi } from "../src/desktop/contracts.js";
import { setLanguage } from "../src/i18n.js";
import { mountCruiseModels } from "../src/desktop/cruise-models.js";

afterEach(() => {
  vi.unstubAllGlobals();
  setLanguage("zh-CN", "zh-CN");
});

function setup(missing = false) {
  const { elements } = installFakeDocument([
    "cruise-refresh-models",
    "cruise-catalog-status",
    "cruise-lineup",
    "cruise-plan",
    "cruise-implement",
    "cruise-review",
  ]);
  const get = (role: string, index: number) =>
    elements.get("cruise-" + role)!.children[0]!.children[index]!;
  const choices: CruiseChoices = {
    primary: { plan: missing ? -1 : 0, implement: 1, review: 0 },
    agents: ["One", "Two"].map((label, index) => {
      const queue = [index ? { label } : { label, model: "old", effort: "high" }];
      return {
        label,
        source: index ? "required-catalog" : "catalog",
        queues: { plan: queue, implement: queue, review: queue },
      };
    }),
  };
  const api = {
    cruiseCatalog: vi.fn<DesktopApi["cruiseCatalog"]>().mockResolvedValue([
      { id: "large", name: "Large", efforts: ["high", "low"] },
      { id: "small", name: "Small", efforts: [], isDefault: true },
    ]),
  };
  const editor = mountCruiseModels(api, "token", choices, vi.fn());
  function choose(role: string, index: number, value: string) {
    const select = get(role, index);
    select.value = value;
    select.onchange!();
  }
  return {
    editor,
    get,
    choose,
    api,
    lineup: elements.get("cruise-lineup")!,
    refresh: elements.get("cruise-refresh-models")!,
  };
}
it("shows the configured lineup without opening the model catalog and updates it on changes", async () => {
  const { editor, api, lineup, choose } = setup();
  const stages = () =>
    lineup.children.map((step) => step.children.map((label) => label.textContent).join(" "));
  expect(stages()).toEqual(["规划 One", "执行 Two", "审查 One"]);
  expect(api.cruiseCatalog).not.toHaveBeenCalled();
  choose("review", 0, "1");
  await flush();
  expect(stages()[2]).toBe("审查 Two");
  choose("plan", 1, "large");
  expect(lineup.title).toContain("large");
  setLanguage("en", "en");
  editor.languageChanged();
  expect(stages()).toEqual(["Planning One", "Execution Two", "Review Two"]);
});
it("requires a replacement for a missing agent without probing a placeholder", async () => {
  const { editor, api, get, choose } = setup(true);
  expect(editor.needsAgent()).toBe(true);
  expect(editor.valid()).toBe(false);
  expect(get("plan", 0).value).toBe("-1");
  expect(get("plan", 1).disabled).toBe(true);
  expect(api.cruiseCatalog).not.toHaveBeenCalled();
  editor.open();
  await flush();
  expect(api.cruiseCatalog).toHaveBeenCalledTimes(2);
  choose("plan", 0, "1");
  expect(editor.valid()).toBe(true);
  expect(editor.assignments()).toEqual({ assignments: { plan: { agent: 1 } } });
});

it("probes only on expansion, shares the catalog and keeps overrides independent", async () => {
  const { editor, api, get, choose } = setup();
  expect(api.cruiseCatalog).not.toHaveBeenCalled();
  editor.open();
  editor.open();
  await flush();
  expect(api.cruiseCatalog).toHaveBeenCalledTimes(2);
  expect(editor.assignments()).toEqual({});
  choose("plan", 1, "large");
  choose("plan", 2, "high");
  choose("review", 1, "small");
  choose("implement", 0, "0");
  choose("implement", 1, "");
  expect(get("review", 2).disabled).toBe(true);
  expect(get("review", 2).value).toBe("");
  expect(editor.assignments()).toEqual({
    assignments: {
      plan: { agent: 0, model: "large", effort: "high" },
      review: { agent: 0, model: "small" },
      implement: { agent: 0, model: "" },
    },
  });
  editor.lock(true);
  expect(get("plan", 1).disabled).toBe(true);
});
it("does not silently substitute a model that disappears on refresh", async () => {
  const { editor, api, choose, refresh } = setup();
  editor.open();
  await flush();
  choose("review", 1, "large");
  api.cruiseCatalog.mockResolvedValue([]);
  refresh.onclick!();
  expect(editor.valid()).toBe(false);
  await flush();
  expect(editor.valid()).toBe(false);
  choose("review", 1, "");
  expect(editor.valid()).toBe(true);
  editor.dispose();
  expect(refresh.onclick).toBeNull();
});

it("keeps missing team members unassigned until explicitly replaced", async () => {
  const { editor, api, get, choose } = setup();
  editor.apply({ plan: { agent: -1, model: "lost" }, review: { agent: 1, model: "large" } });
  await flush();
  expect(editor.needsAgent()).toBe(true);
  expect(editor.valid()).toBe(false);
  expect(get("plan", 0).value).toBe("-1");
  expect(get("plan", 1).children).toHaveLength(0);
  expect(get("review", 1).value).toBe("large");
  expect(api.cruiseCatalog.mock.calls.flatMap(([call]) => call.agent)).not.toContain(-1);
  editor.lock(true);
  expect(get("plan", 0).disabled).toBe(true);
  editor.lock(false);
  choose("plan", 0, "1");
  expect(editor.assignments()).toEqual({
    assignments: { plan: { agent: 1 }, review: { agent: 1, model: "large" } },
  });
});

it("updates an open team's model labels without reloading agents or replacing a pending choice", async () => {
  const { editor, api, get, choose } = setup();
  editor.open();
  await flush();
  choose("plan", 1, "large");
  choose("plan", 2, "high");
  const before = editor.assignments();
  setLanguage("en", "en");
  editor.languageChanged();
  expect(get("plan", 1).setAttribute).toHaveBeenLastCalledWith("aria-label", "Planning · Model");
  expect(editor.assignments()).toEqual(before);
  expect(api.cruiseCatalog).toHaveBeenCalledTimes(2);
});
