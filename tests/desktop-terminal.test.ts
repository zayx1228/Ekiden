import { afterEach, expect, it, vi } from "vitest";

import type { DesktopApi } from "../src/desktop/contracts.js";
import { mountTerminal } from "../src/desktop/terminal-view.js";

vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    options = {};
    loadAddon = vi.fn();
    onData = vi.fn();
    onResize = vi.fn();
    attachCustomKeyEventHandler = vi.fn();
    open = vi.fn();
    focus = vi.fn();
    reset = vi.fn();
    writeln = vi.fn();
  },
}));
vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    fit = vi.fn();
  },
}));

afterEach(() => vi.unstubAllGlobals());

function setup() {
  class Control {
    hidden = true;
    title = "";
    textContent = "";
    dataset = {};
    setAttribute = vi.fn();
    focus = vi.fn();
    removeAttribute = vi.fn();
    onclick?: () => void | Promise<void>;
    click() {
      return this.onclick?.();
    }
  }
  const elements = new Map<string, Control>();
  function element(id: string) {
    if (!elements.has(id)) elements.set(id, new Control());
    return elements.get(id)!;
  }
  element("terminal-open-project").hidden = false;
  vi.stubGlobal("document", { getElementById: element, addEventListener: vi.fn() });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe = vi.fn();
    },
  );
  const startTerminal = vi.fn<DesktopApi["startTerminal"]>(async (_, cwd) => ({
    id: "shell",
    cwd,
    shell: "zsh",
  }));
  const api = { startTerminal, onTerminal: vi.fn(), stopTerminal: vi.fn() };
  const terminal = mountTerminal(api as unknown as DesktopApi);
  return { ...terminal, startTerminal, element, toggle: () => element("toggle-terminal").click() };
}

it.each([
  ["/Users/dev/work/experiments/search", "…/experiments/search"],
  ["C:\\work\\experiments\\search", "…\\experiments\\search"],
])("keeps long launch paths discoverable in the terminal for %s", async (cwd, label) => {
  const { toggle, setWorkspace, element } = setup();
  setWorkspace(cwd);
  toggle();
  const status = element("terminal-location");
  await vi.waitFor(() => expect(status.textContent).toBe("zsh · " + label));
  expect(status.title).toBe(cwd);
  setWorkspace("/another");
  expect(status.textContent).toContain("只读");
});

it("starts at an explicit project subdirectory without interrupting an active shell", async () => {
  const { openDirectory, setWorkspace, startTerminal, element } = setup();
  setWorkspace("/project");
  openDirectory("docs/subdir");
  expect(startTerminal).toHaveBeenCalledExactlyOnceWith(
    { cols: 80, rows: 24 },
    "/project",
    "docs/subdir",
  );
  await vi.waitFor(() => expect(element("terminal-location").textContent).toContain("zsh"));
  expect(() => openDirectory("other")).toThrow("保留运行中的终端");
  expect(startTerminal).toHaveBeenCalledOnce();
});

it("waits on the welcome screen and starts once in the selected chat's worktree", async () => {
  const { toggle, startTerminal, setWorkspace, element } = setup();
  toggle();
  expect(startTerminal).not.toHaveBeenCalled();
  expect(element("terminal-open-project").hidden).toBe(false);
  setWorkspace("/project");
  setWorkspace("/worktree");
  await Promise.resolve();
  expect(startTerminal).toHaveBeenCalledExactlyOnceWith({ cols: 80, rows: 24 }, "/worktree");
  expect(element("terminal-open-project").hidden).toBe(true);
  expect(element("terminal-screen").hidden).toBe(false);
  await vi.waitFor(() => expect(element("terminal-location").textContent).toBe("zsh · /worktree"));
  setWorkspace("/project");
  expect(element("terminal-location").textContent).toContain("只读");
  expect(startTerminal).toHaveBeenCalledTimes(1);
});

it("does not start a hidden terminal or revive a stopped shell when switching chats", async () => {
  const { toggle, startTerminal, setWorkspace, element } = setup();
  toggle();
  toggle();
  setWorkspace("/project");
  await Promise.resolve();
  expect(startTerminal).not.toHaveBeenCalled();
  toggle();
  await vi.waitFor(() => expect(element("terminal-location").textContent).toBe("zsh · /project"));
  expect(element("terminal-start").hidden).toBe(true);
  expect(element("terminal-stop").hidden).toBe(false);
  await element("terminal-stop").click();
  expect(element("terminal-start").hidden).toBe(false);
  expect(element("terminal-stop").hidden).toBe(true);
  setWorkspace("/worktree");
  element("terminal-hide").click();
  expect(element("toggle-terminal").focus).toHaveBeenCalled();
  toggle();
  await Promise.resolve();
  expect(startTerminal).toHaveBeenCalledTimes(1);
  element("terminal-start").click();
  expect(startTerminal).toHaveBeenLastCalledWith({ cols: 80, rows: 24 }, "/worktree");
});
