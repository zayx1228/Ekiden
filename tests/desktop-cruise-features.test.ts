import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { FeatureProgress } from "../src/cruise-feature-map.js";
import { DesktopController } from "../src/desktop/controller.js";
import { mountFeatureMap } from "../src/desktop/cruise-features.js";
import { cruiseRow, reportSummary } from "../src/desktop/cruise-records.js";
import { cruiseScene } from "../src/desktop/cruise-scene.js";
import { setLanguage } from "../src/i18n.js";
import { Store } from "../src/store.js";
import { workspaceKey } from "../src/workspace.js";
import { cruise } from "./helpers/cruise-dialog.js";
import { add, workspace } from "./helpers/cruise-history.js";
import { installFakeDom } from "./helpers/desktop-dom.js";

afterEach(() => {
  setLanguage("zh-CN", "zh-CN");
  vi.unstubAllGlobals();
});

const features = [
  {
    id: "base",
    objective: "Normalize names",
    dependencies: [],
    acceptanceCriteria: ["Preserve existing names"],
  },
  {
    id: "filter",
    objective: "Filter records",
    dependencies: ["base"],
    acceptanceCriteria: ["Match by name", "Keep filtered order"],
  },
  {
    id: "export",
    objective: "Export filtered records",
    dependencies: ["filter"],
    acceptanceCriteria: ["Only matching rows appear"],
  },
];
it("projects counts to the list and sends feature details only to the owning project, even when a filter excludes the latest round", async () => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "ekiden-feature-ui-"));
  const root = join(dir, "current");
  const store = new Store(join(dir, "state"));
  const ui = new DesktopController(store, {}, { cwd: root, root });
  try {
    for (const [id, cwd] of [
      ["active", root],
      ["other", dir],
    ] as const) {
      add(store, cwd, id, 1, {}, "succeeded", true, workspace(workspaceKey(cwd)), (run) => {
        run.options.cruiseTask = "Browse records";
        run.options.config.testCommands = [["node", "--test"]];
        run.autopilot!.featureMap = { features, verified: [] };
      });
    }
    const list = ui.cruises({ page: 0 });
    for (const row of list.cruises) {
      expect(row.stage?.features).toEqual({ verified: 0, total: 3, complete: false, blocked: 0 });
      expect(row.features).toBeUndefined();
      expect(JSON.stringify(row)).not.toContain("Keep filtered order");
    }
    const history = (cruiseId: string) =>
      ui.cruiseHistory({ cruiseId, page: 0, onlyWithCommit: true });
    expect(history("active").rounds).toHaveLength(0);
    expect(history("active").current?.features).toMatchObject({
      total: 3,
      nextId: "base",
      items: [{ status: "ready" }, { status: "waiting" }, { status: "waiting" }],
    });
    expect(history("other").current?.features).toBeUndefined();
    expect(ui.cruiseBrief("active")?.features).toMatchObject({
      verified: 0,
      total: 3,
      complete: false,
    });
    expect(ui.cruiseBrief("other")?.features).toBeUndefined();
  } finally {
    await ui.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function graph(): FeatureProgress {
  return {
    verified: 1,
    total: 3,
    blocked: 0,
    pending: 2,
    activeId: "filter",
    complete: false,
    items: [
      {
        ...features[0]!,
        status: "verified",
        runId: randomUUID(),
        round: 1,
        commit: "c".repeat(40),
      },
      { ...features[1]!, status: "active", round: 2 },
      { ...features[2]!, status: "waiting" },
    ],
  };
}

it("shows prerequisites first and keeps the same order after approval without changing the saved map", () => {
  installFakeDom();
  const host = document.createElement("details");
  const update = mountFeatureMap(host);
  const map = graph();
  map.items.reverse();
  const row = cruise("a", "one", "running", { features: map });
  const order = () => Array.from(host.querySelectorAll("code"), (code) => code.textContent);
  update(row);
  expect(order()).toEqual(["base", "filter", "export"]);
  expect(host.textContent).toContain("验收条件");
  expect(host.textContent).toContain("依赖 filter");
  const active = () =>
    host.querySelector('[aria-current="step"]')?.querySelector("code")?.textContent;
  expect(active()).toBe("filter");
  map.verified = 2;
  map.pending = 1;
  map.activeId = "export";
  map.items[0]!.status = "active";
  map.items[1]!.status = "verified";
  update(row);
  expect(order()).toEqual(["base", "filter", "export"]);
  expect(active()).toBe("export");
  expect(map.items.map(({ id }) => id)).toEqual(["export", "filter", "base"]);
});

it("keeps the feature disclosure readable across polling, language and stage changes, and drops it on navigation", () => {
  installFakeDom();
  const host = document.createElement("details");
  const update = mountFeatureMap(host);
  const features = graph();
  const row = cruise("a", "one", "running", { features });
  update(row);
  expect(host.hidden).toBe(false);
  expect(host.textContent).toContain("已验收 1/3 项");
  expect(host.textContent).toContain("执行中 · Filter records");
  expect(host.textContent).toContain("cccccccccccc");
  expect(host.textContent).toContain("Keep filtered order");
  expect(host.querySelector("progress")?.value).toBe(1);
  expect(host.querySelector("progress")?.max).toBe(3);
  expect(host.querySelectorAll("[data-status]")).toHaveLength(3);
  host.open = true;
  const first = () => host.querySelector("ol")!.querySelector("details")!;
  expect(first()?.open).toBe(false);
  expect(first().querySelector("summary")?.textContent).not.toContain("cccccccccccc");
  first().open = true;
  const list = host.querySelector("ol");
  const summary = host.querySelector("summary");
  update(structuredClone(row));
  expect(host.querySelector("ol")).toBe(list);
  setLanguage("en", "en");
  update(row);
  expect(host.textContent).toContain("1/3 features verified");
  expect(first().open).toBe(true);
  expect(host.textContent).toContain("Waiting for dependencies");
  features.blocked = 2;
  features.pending = 0;
  delete features.activeId;
  features.items[1]!.status = "blocked";
  features.items[2]!.status = "blocked";
  features.items[2]!.blockedBy = ["filter"];
  features.items[0]!.unchanged = true;
  delete features.items[0]!.commit;
  update(row);
  expect(host.textContent).toContain("Blocked by filter");
  expect(host.textContent).toContain("Verified without edits");
  expect(host.open).toBe(true);
  expect(host.querySelector("summary")).toBe(summary);
  expect(first().open).toBe(true);
  update({ ...row, cruiseId: "b" });
  expect(host.open).toBe(false);
  expect(first().open).toBe(false);
  update();
  expect(host.hidden).toBe(true);
  expect(host.textContent).toBe("");
});

it("keeps partial maps and unreviewed priority edits out of the delivery headline", () => {
  installFakeDom();
  const summary = { verified: 1, total: 3, complete: false, blocked: 0 };
  const current = cruise("a", "one", "succeeded", {
    commits: 1,
    stage: { phase: "done", features: summary },
  });
  const scene = () => cruiseScene(current, { kind: "ended", text: "" }, Date.now());
  const report = () =>
    reportSummary({
      features: summary,
      currentProject: true,
      results: [],
      concerns: [],
      ending: "no-work",
    });
  expect(cruiseRow(current, () => {}).row.textContent).not.toContain("已交付");
  expect(scene().title).toContain("1/3");
  expect(report().heading).toContain("2 项未验收");
  expect(report().notStarted).toBe(false);
  summary.verified = 3;
  expect(scene().title).toContain("追加");
  expect(report().heading).toContain("追加");
  summary.complete = true;
  expect(scene().title).toBe("功能清单已全部验收");
  expect(report().heading).toBe("功能清单已全部验收");
});
