import { afterEach, expect, it, vi } from "vitest";

import type { DesktopApi, DesktopSnapshot } from "../src/desktop/contracts.js";
import { mountQuota } from "../src/desktop/quota-view.js";
import { FakeDocument } from "./helpers/desktop-dom.js";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("shows setup help without a project, contacts agents only on demand and isolates readings", async () => {
  vi.useFakeTimers();
  const doc = new FakeDocument();
  const list = doc.register("quota-list");
  const quota = doc.register("quota");
  quota.hidden = true;
  doc.register("quota-time");
  doc.register("refresh-quota", "button");
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", { setInterval });
  const quotas = vi.fn<DesktopApi["quotas"]>().mockResolvedValue({
    checkedAt: 1,
    probes: { relay: { error: "hidden", kind: "auth", canLogin: true } },
  });
  const view: Pick<DesktopSnapshot, "workspace" | "agents"> = {
    workspace: null,
    agents: [],
  };
  const reading = vi.fn();
  const panel = mountQuota(
    { quotas, loginAgent: vi.fn(), cancelAgentLogin: vi.fn(), onLoginCode: vi.fn() },
    () => view,
    vi.fn(),
    reading,
  );
  await vi.advanceTimersByTimeAsync(60_000);
  quota.hidden = false;
  await panel.refresh();
  expect(list.textContent).toContain("安装");
  expect(quotas).not.toHaveBeenCalled();
  view.agents.push({ id: "relay", label: "Relay", quotaTitle: "Relay", models: "catalog" });
  await panel.refresh();
  expect(quotas).toHaveBeenCalledExactlyOnceWith(null);
  expect(list.querySelector("button")?.textContent).toContain("登录 Relay");
  expect(list.textContent).not.toContain("hidden");
  expect(reading).not.toHaveBeenCalled();
});

it("closes Welcome readings on attach and requires an explicit project check even after late results", async () => {
  vi.useFakeTimers();
  const doc = new FakeDocument();
  const list = doc.register("quota-list");
  const panel = doc.register("quota");
  doc.register("quota-time");
  doc.register("refresh-quota", "button");
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", { setInterval });
  const pending = Promise.withResolvers<Awaited<ReturnType<DesktopApi["quotas"]>>>();
  const quotas = vi
    .fn<DesktopApi["quotas"]>()
    .mockReturnValueOnce(pending.promise)
    .mockResolvedValue({ checkedAt: 2, probes: {} });
  const view: Pick<DesktopSnapshot, "workspace" | "agents"> = {
    workspace: null,
    agents: [{ id: "relay", label: "Relay", quotaTitle: "Relay", models: "catalog" }],
  };
  const close = vi.fn(() => {
    panel.hidden = true;
  });
  const quota = mountQuota(
    { quotas, loginAgent: vi.fn(), cancelAgentLogin: vi.fn(), onLoginCode: vi.fn() },
    () => view,
    vi.fn(),
    undefined,
    undefined,
    close,
  );
  const before = quota.refresh();
  view.workspace = { cwd: "/project/subdir", root: "/project" };
  quota.workspaceChanged();
  expect(close).toHaveBeenCalledOnce();
  pending.resolve({
    checkedAt: 1,
    probes: { relay: { error: "stale", kind: "auth", canLogin: true } },
  });
  await before;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(list.textContent).toBe("");
  expect(quotas).toHaveBeenCalledExactlyOnceWith(null);
  panel.hidden = false;
  await quota.refresh();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(quotas.mock.calls).toEqual([[null], ["/project"], ["/project"]]);
  view.workspace = null;
  quota.workspaceChanged();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(close).toHaveBeenCalledTimes(2);
  expect(quotas).toHaveBeenCalledTimes(3);
});

it("groups identical quota notices without merging any login or usage controls", async () => {
  vi.useFakeTimers();
  const doc = new FakeDocument();
  const list = doc.register("quota-list");
  doc.register("quota");
  doc.register("quota-time");
  doc.register("refresh-quota", "button");
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", { setInterval });
  const unavailable = {
    version: "test",
    authenticated: true,
    models: [],
    quota: { status: "unknown" as const, windows: [] },
  };
  const quotas = vi.fn<DesktopApi["quotas"]>().mockResolvedValue({
    checkedAt: 1,
    probes: {
      a: unavailable,
      b: unavailable,
      c: { ...unavailable, canLogin: true },
      d: {
        ...unavailable,
        quota: { status: "ok", windows: [{ name: "weekly", usedPercent: 25 }] },
      },
    },
  });
  const panel = mountQuota(
    { quotas, loginAgent: vi.fn(), cancelAgentLogin: vi.fn(), onLoginCode: vi.fn() },
    () => ({
      workspace: { cwd: "/project" },
      agents: ["a", "b", "c", "d"].map((id) => ({
        id,
        label: id,
        quotaTitle: id,
        models: "catalog",
      })),
    }),
    vi.fn(),
  );
  await panel.refresh();
  expect(list.children.map((item) => item.children[0]?.textContent)).toEqual(["a · b", "c", "d"]);
  expect(list.children[1]?.querySelector("button")?.textContent).toContain("登录");
  expect(list.children[2]?.querySelector("progress")).toBeTruthy();
});

it("shows which account can take over, changes preference locally and preserves an unfinished name", async () => {
  vi.useFakeTimers();
  const doc = new FakeDocument();
  const list = doc.register("quota-list");
  doc.register("quota");
  doc.register("quota-time");
  doc.register("refresh-quota", "button");
  vi.stubGlobal("document", doc);
  vi.stubGlobal("window", { setInterval });
  const first = { id: "codex", label: "A" };
  const second = { id: "codex-local-0123456789abcdef", label: "B" };
  const probe = (usedPercent: number) => ({
    version: "fixture",
    authenticated: true,
    models: [],
    quota: { status: "ok" as const, windows: [{ name: "weekly", usedPercent }] },
  });
  const quotas = vi.fn<DesktopApi["quotas"]>().mockResolvedValue({
    accounts: { codex: { automatic: true, order: [first, second] } },
    probes: { codex: probe(100), [second.id]: probe(20) },
    checkedAt: 1,
  });
  const changeAccount = vi.fn<DesktopApi["changeAccount"]>().mockResolvedValue({
    codex: { automatic: true, order: [second, first] },
  });
  const invalidated = vi.fn();
  const showError = vi.fn();
  const panel = mountQuota(
    { quotas, changeAccount, loginAgent: vi.fn(), cancelAgentLogin: vi.fn(), onLoginCode: vi.fn() },
    () => ({
      workspace: { cwd: "/fixture", root: "/fixture" },
      agents: [{ id: "codex", label: "Codex", quotaTitle: "Codex", models: "catalog" }],
    }),
    showError,
    undefined,
    invalidated,
  );
  await panel.refresh();
  expect(showError).not.toHaveBeenCalled();
  const badges = () => list.querySelectorAll(".account-badge").map((badge) => badge.textContent);
  expect(badges()).toEqual(["首选 · 已限额", "可接力"]);
  const click = (label: string) =>
    list
      .querySelectorAll("button")
      .find((item) => item.textContent === label)!
      .click();
  const manage = list.querySelectorAll(".account-manage")[1]!;
  const actions = list.querySelectorAll(".account-actions")[1]!;
  expect(actions.hidden).toBe(true);
  manage.click();
  expect(manage.getAttribute("aria-expanded")).toBe("true");
  expect(actions.hidden).toBe(false);
  manage.click();
  expect(actions.hidden).toBe(true);
  manage.click();
  click("设为首选");
  await vi.advanceTimersByTimeAsync(0);
  expect(changeAccount).toHaveBeenCalledExactlyOnceWith(
    {
      action: "prefer",
      provider: "codex",
      id: second.id,
    },
    "/fixture",
  );
  expect(invalidated).toHaveBeenCalledOnce();
  expect(badges()).toEqual(["首选", "已限额"]);
  click("＋ 添加账号");
  const editor = list.querySelector("form")!;
  editor.querySelector("input")!.value = "B";
  await vi.advanceTimersByTimeAsync(60_000);
  expect(quotas).toHaveBeenCalledOnce();
  editor.dispatch("submit");
  expect(editor.querySelector("p")?.textContent).toContain("名称已在使用");
  expect(changeAccount).toHaveBeenCalledOnce();
});

it("discards an outdated quota reading even when switching back to the same folder", async () => {
  vi.useFakeTimers();
  const view = {
    quota: { hidden: true },
    "refresh-quota": { disabled: false },
    "quota-time": { textContent: "" },
    "quota-list": { replaceChildren: vi.fn() },
  };
  vi.stubGlobal("document", { getElementById: (id: keyof typeof view) => view[id] });
  vi.stubGlobal("window", { setInterval });
  const pending = Promise.withResolvers<Awaited<ReturnType<DesktopApi["quotas"]>>>();
  const latest = Promise.withResolvers<Awaited<ReturnType<DesktopApi["quotas"]>>>();
  const quotas = vi
    .fn<DesktopApi["quotas"]>()
    .mockReturnValueOnce(pending.promise)
    .mockReturnValueOnce(latest.promise);
  const showError = vi.fn();
  const onReading = vi.fn();
  const workspace = { cwd: "/a" };
  const panel = mountQuota(
    { quotas, loginAgent: vi.fn(), cancelAgentLogin: vi.fn(), onLoginCode: vi.fn() },
    () => ({ workspace, agents: [] }),
    showError,
    onReading,
  );
  await vi.advanceTimersByTimeAsync(60_000);
  expect(quotas).not.toHaveBeenCalled();
  view.quota.hidden = false;
  const original = panel.refresh();
  for (const cwd of ["/b", "/a"]) {
    workspace.cwd = cwd;
    panel.workspaceChanged();
  }
  await vi.advanceTimersByTimeAsync(60_000);
  expect(quotas).toHaveBeenCalledTimes(1);
  pending.resolve({ checkedAt: 1, probes: {} });
  await original;
  expect(onReading.mock.calls).toEqual([[undefined], [undefined]]);
  expect(view["quota-time"].textContent).toBe("");
  expect(view["refresh-quota"].disabled).toBe(true);
  expect(quotas).toHaveBeenCalledTimes(2);
  latest.resolve({ checkedAt: 2, probes: {} });
  await latest.promise;
  expect(onReading).toHaveBeenLastCalledWith(expect.objectContaining({ cwd: "/a" }));
  expect(view["quota-time"].textContent).toContain("更新于");
  expect(view["refresh-quota"].disabled).toBe(false);
  expect(showError).not.toHaveBeenCalled();
});

it("uses the offered agent, suppresses periodic reads during authorization and refreshes on success", async () => {
  vi.useFakeTimers();
  class Control {
    children: Control[] = [];
    textContent = "";
    disabled = false;
    hidden = false;
    dataset = {};
    onclick?: () => void;
    focus = vi.fn();
    setAttribute = vi.fn();
    remove = vi.fn();
    append(...items: Control[]) {
      this.children.push(...items);
    }
    replaceChildren(...items: Control[]) {
      this.children = items;
    }
  }
  const elements = new Map<string, Control>();
  const get = (id: string) => {
    if (!elements.has(id)) elements.set(id, new Control());
    return elements.get(id)!;
  };
  vi.stubGlobal("document", { getElementById: get, createElement: () => new Control() });
  vi.stubGlobal("window", { setInterval });
  const base = { version: "1", authenticated: true, models: [] };
  const quotas = vi
    .fn<DesktopApi["quotas"]>()
    .mockResolvedValueOnce({
      checkedAt: 1,
      probes: {
        relay: {
          ...base,
          canLogin: true,
          quota: {
            status: "unknown",
            windows: [],
            issue: { message: "请登录工作区", login: true },
          },
        },
        other: { error: "private details", kind: "transport" },
      },
    })
    .mockResolvedValue({
      checkedAt: 2,
      probes: {
        relay: {
          error: "model catalog not ready",
          kind: "transport",
          quota: { status: "ok", windows: [{ name: "weekly", usedPercent: 20 }] },
        },
      },
    });
  const session = Promise.withResolvers<"completed">();
  const loginAgent = vi.fn(() => session.promise);
  const unsubscribe = vi.fn();
  const onReading = vi.fn();
  const panel = mountQuota(
    { quotas, loginAgent, cancelAgentLogin: vi.fn(), onLoginCode: () => unsubscribe },
    () => ({
      workspace: { cwd: "/a", root: "/a" },
      agents: ["relay", "other"].map((id) => ({
        id,
        label: id,
        quotaTitle: id,
        models: "catalog",
      })),
    }),
    vi.fn(),
    onReading,
  );
  await panel.refresh();
  const cards = () => get("quota-list").children;
  expect(cards()[0]?.children[1]?.textContent).toBe("请登录工作区");
  expect(cards()[1]?.children.map((item) => item.textContent)).toEqual([
    "other",
    expect.stringContaining("网络"),
  ]);
  const button = cards()[0]?.children.at(-1);
  button?.onclick?.();
  button?.onclick?.();
  expect(loginAgent).toHaveBeenCalledExactlyOnceWith("relay", "/a");
  await vi.advanceTimersByTimeAsync(60_000);
  expect(quotas).toHaveBeenCalledOnce();
  get("quota").hidden = true;
  session.resolve("completed");
  await vi.advanceTimersByTimeAsync(0);
  expect(quotas).toHaveBeenCalledTimes(2);
  expect(unsubscribe).toHaveBeenCalledOnce();
  expect(cards()[0]?.children[1]?.textContent).toContain("模型目录");
  expect(cards()[0]?.children[2]?.children[1]?.textContent).toBe("80% 剩余");
  expect(onReading).toHaveBeenCalledTimes(2);
  expect(onReading).toHaveBeenLastCalledWith(
    expect.objectContaining({
      cwd: "/a",
      windows: new Map([["relay", [{ name: "weekly", usedPercent: 20 }]]]),
    }),
  );
});
