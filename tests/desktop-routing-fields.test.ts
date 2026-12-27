import { afterEach, expect, it, vi } from "vitest";
import type { DesktopAgent } from "../src/desktop/contracts.js";
import { mountRoutingFields } from "../src/desktop/routing-fields.js";
import { setLanguage } from "../src/i18n.js";
import { installFakeDom } from "./helpers/desktop-dom.js";

afterEach(() => {
  setLanguage("zh-CN", "zh-CN");
  vi.unstubAllGlobals();
});

type Input = Parameters<ReturnType<typeof mountRoutingFields>>[0];
const codex: DesktopAgent = {
  id: "codex",
  label: "Codex",
  mark: "codex",
  quotaTitle: "Codex",
  models: "catalog",
};
const local: DesktopAgent = {
  id: "local",
  label: "Local Agent",
  quotaTitle: "Local",
  models: "configured",
};
const defaults: Input = {
  agents: [codex, local],
  roles: { plan: "codex", implement: "local", review: "codex" },
  primary: "auto",
  solo: false,
  team: false,
  disabled: false,
};

function setup(initial: Partial<Input> = {}) {
  const { doc } = installFakeDom();
  const roles = doc.register("routing-roles");
  const single = doc.register("routing-single");
  const plan = doc.register("routing-plan", "select");
  const implement = doc.register("routing-implement", "select");
  const review = doc.register("routing-review", "select");
  const primary = doc.register("routing-primary", "select");
  const onRole = vi.fn();
  const onPrimary = vi.fn();
  const update = mountRoutingFields({ onRole, onPrimary });
  update({ ...defaults, ...initial });
  return { roles, single, plan, implement, review, primary, onRole, onPrimary, update };
}

it("edits role preferences only in automatic collaboration and keeps native options stable", () => {
  const { roles, single, plan, implement, review, primary, onRole, onPrimary, update } = setup();
  expect(roles.hidden).toBe(false);
  expect(single.hidden).toBe(true);
  expect(primary.disabled).toBe(true);
  expect([plan.value, implement.value, review.value]).toEqual(["codex", "local", "codex"]);
  expect(plan.querySelector("selectedcontent")).not.toBeNull();
  const first = plan.querySelector("option")!;
  expect(first.querySelector("use")?.getAttribute("href")).toBe("agent-marks.svg#codex");
  plan.value = "local";
  plan.dispatch("change");
  expect(onRole.mock.calls).toEqual([["plan", "local"]]);
  expect(onPrimary).not.toHaveBeenCalled();
  update({
    ...defaults,
    agents: [{ ...codex }, { ...local }],
    roles: { ...defaults.roles!, plan: "local" },
  });
  expect(plan.querySelector("option")).toBe(first);
  expect(plan.value).toBe("local");
  update({ ...defaults, agents: [{ ...codex, label: "Updated" }, local] });
  expect(plan.querySelector("option")?.textContent).toBe("Updated");
});

it("shows one primary for solo or pinned routing and accepts a return to automatic", () => {
  const { roles, single, primary, plan, onRole, onPrimary, update } = setup({ solo: true });
  expect(roles.hidden).toBe(true);
  expect(single.hidden).toBe(false);
  expect(primary.value).toBe("auto");
  expect(primary.querySelector("option")?.textContent).toBe("自动路由");
  primary.value = "local";
  primary.dispatch("change");
  update({ ...defaults, primary: "local" });
  expect(single.hidden).toBe(false);
  expect(plan.disabled).toBe(true);
  primary.value = "auto";
  primary.dispatch("change");
  update(defaults);
  expect(onPrimary.mock.calls).toEqual([["local"], ["auto"]]);
  expect(onRole).not.toHaveBeenCalled();
  expect(single.hidden).toBe(true);
  expect(roles.hidden).toBe(false);
});

it("preserves an unavailable choice, rejects it on input and restores it when registered", () => {
  const { plan, primary, onRole, onPrimary, update } = setup({ agents: [local] });
  expect(plan.value).toBe("codex");
  expect(plan.querySelectorAll("option").at(-1)).toMatchObject({
    value: "codex",
    disabled: true,
    textContent: "codex · 未安装",
  });
  plan.dispatch("change");
  expect(onRole).not.toHaveBeenCalled();
  setLanguage("en", "en");
  update({ ...defaults, agents: [local], primary: "codex" });
  expect(primary.value).toBe("codex");
  expect(primary.querySelectorAll("option").at(-1)?.textContent).toBe("codex · Not installed");
  primary.dispatch("change");
  expect(onPrimary).not.toHaveBeenCalled();
  update(defaults);
  expect(plan.querySelectorAll("option")).toHaveLength(2);
  expect(plan.querySelector("option")?.disabled).toBe(false);
  update({ ...defaults, roles: undefined });
  expect(plan.disabled).toBe(true);
  expect(plan.value).toBe("");
  expect(plan.querySelector("option")).toMatchObject({ textContent: "Auto", disabled: true });
});

it("ignores stale changes from hidden, locked, team-owned or empty pickers", () => {
  const { plan, primary, roles, single, onRole, onPrimary, update } = setup();
  for (const state of [
    { disabled: true },
    { agents: [] },
    { team: true },
    { team: true, solo: true },
  ]) {
    update({ ...defaults, ...state });
    expect(plan.disabled).toBe(true);
    expect(primary.disabled).toBe(true);
    plan.value = "local";
    plan.dispatch("change");
    primary.value = "auto";
    primary.dispatch("change");
  }
  expect(roles.hidden).toBe(true);
  expect(single.hidden).toBe(true);
  expect(onRole).not.toHaveBeenCalled();
  expect(onPrimary).not.toHaveBeenCalled();
});
