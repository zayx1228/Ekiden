import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parse, type DefaultTreeAdapterMap } from "parse5";
import { afterEach, it, expect } from "vitest";
import { t, knownLabel, locale, setLanguage } from "../src/i18n.js";
import { english } from "../src/i18n-en.js";
import { effortLabel } from "../src/agents/models.js";
import { chatTitle, statusLabels } from "../src/desktop/ui-text.js";
import { cruiseDeadlineHint } from "../src/desktop/cruise-deadline.js";
import { cliText, configureCliLanguage } from "../src/cli-language.js";
import { Store } from "../src/store.js";
import { formatRunList, formatCruiseList } from "../src/report.js";
import { displayWidth } from "../src/cli-width.js";

afterEach(() => {
  setLanguage("zh-CN", "zh-CN");
});

it("provides English for all Chinese shell text, prompts and accessible labels", () => {
  const doc = parse(readFileSync("desktop/index.html", "utf8"));
  const missing = new Set<string>();
  const check = (text: string) => {
    const key = text.trim().replace(/[ \n\t]+/gu, " ");
    if (/\p{Script=Han}/u.test(key) && !knownLabel(text) && !knownLabel(key)) missing.add(key);
  };
  function walk(n: DefaultTreeAdapterMap["node"]) {
    if ("attrs" in n)
      for (const { name, value } of n.attrs)
        if (
          ["title", "aria-label", "aria-description", "placeholder", "data-prompt", "alt"].includes(
            name,
          )
        )
          check(value);
    if ("value" in n) check(n.value);
    if ("childNodes" in n) for (const child of n.childNodes) walk(child);
  }
  walk(doc);
  expect([...missing]).toEqual([]);
  const variables = (key: string) => key.match(/\{\d+\}/gu)?.sort() ?? [];
  const invalid = Object.entries(english).filter(
    ([key, value]) => !value.length || variables(key).join() !== variables(value).join(),
  );
  expect(invalid).toEqual([]);
});

it("switches labels at runtime, keeping user text and placeholders intact", () => {
  const project = "新会话 $& {1} 通知";
  setLanguage("system", "en-AU");
  expect(t("在 {0} 新建会话", project)).toBe("New chat in " + project);
  expect(t("{0} 个文件", 1)).toBe("1 file");
  expect(t("{0} 个文件", 2)).toBe("2 files");
  expect(statusLabels.succeeded).toBe("Completed");
  expect(effortLabel("medium")).toBe("Medium");
  expect(t("关闭")).toBe("Close");
  for (const id of ["off", "none", "disabled"]) expect(effortLabel(id)).toBe("Off");
  expect(effortLabel("provider-defined")).toBe("provider-defined");
  expect(chatTitle("新会话")).toBe("新会话");
  expect(chatTitle("")).toBe("New chat");
  const closing = () =>
    cruiseDeadlineHint(
      { status: "running", deadline: "2026-12-01T00:00:00Z", cancelRequested: false },
      Date.parse("2026-12-02T00:00:00Z"),
    );
  expect(closing().text).not.toMatch(/\p{Script=Han}/u);
  setLanguage("system", "zh-Hans-CN");
  expect(locale).toBe("zh-CN");
  expect(statusLabels.succeeded).toBe("已完成");
  expect(effortLabel("medium")).toBe("中");
  expect(t("关闭")).toBe("关闭");
  for (const id of ["off", "none", "disabled"]) expect(effortLabel(id)).toBe("关闭");
  expect(closing().text).toBe("已到截止时间，当前轮收尾中");
  expect(setLanguage("zh-CN", "en-US")).toBe(false);
});

it("localizes the report and aligns Chinese columns without mutating machine-readable fields", () => {
  const row = {
    id: "test",
    status: "running",
    phase: "review",
    subtaskTotal: 1,
    subtaskSucceeded: 0,
    cwd: "/work/项目",
  } as const;
  const json = JSON.stringify(row);
  configureCliLanguage(["--lang=zh-CN"]);
  const [labels, , values] = formatRunList([row]).split("\n");
  expect(values).toContain("运行中");
  expect(values).toContain("审查");
  expect(displayWidth(labels!.split("工作目录")[0]!)).toBe(
    displayWidth(values!.split(row.cwd)[0]!),
  );
  expect(formatCruiseList([])).toBe("暂无巡航。");
  expect(JSON.stringify(row)).toBe(json);
  configureCliLanguage(["--lang=en"]);
  expect(formatRunList([row])).toContain("running");
  expect(formatCruiseList([])).toBe("No cruises.");
});

it("respects CLI and environment overrides without creating or editing desktop state for help", () => {
  const root = mkdtempSync(join(tmpdir(), "ekiden-language-"));
  try {
    configureCliLanguage(["--state-dir=" + root, "--help"], {});
    expect(existsSync(join(root, "runs.sqlite"))).toBe(false);
    const store = new Store(root);
    try {
      store.updatePreferences({ language: "zh-CN" });
      configureCliLanguage(["--state-dir", root, "--", "--lang=en"], {});
      expect(cliText("Show help")).toBe("显示帮助");
      configureCliLanguage(["--state-dir", root], { EKIDEN_LANGUAGE: "en" });
      expect(cliText("Show help")).toBe("Show help");
      configureCliLanguage(["--state-dir=" + root, "--lang", "zh-CN"], { EKIDEN_LANGUAGE: "en" });
      expect(cliText("Show help")).toBe("显示帮助");
      configureCliLanguage(["--lang=en", "--state-dir=" + root], {});
      expect(cliText("Show help")).toBe("Show help");
      expect(store.preferences().language).toBe("zh-CN");
    } finally {
      store.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
