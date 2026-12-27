import { afterEach, expect, it, vi } from "vitest";

import { FakeDocument } from "./helpers/desktop-dom.js";
import type { DesktopApi, DesktopCruise } from "../src/desktop/contracts.js";
import { cruiseRow } from "../src/desktop/cruise-records.js";
import { cruiseDeadlineHint } from "../src/desktop/cruise-deadline.js";
import { mountCruiseInbox } from "../src/desktop/cruise-inbox-view.js";
import type { Suggestion } from "../src/next-steps.js";

const elementIds = [
  "cruise-inbox",
  "note-summary",
  "note-list",
  "note-form",
  "note-text",
  "note-kind",
  "note-error",
  "note-add",
  "note-hint",
];

const tags: Record<string, string> = {
  "cruise-inbox": "details",
  "note-list": "ul",
  "note-form": "form",
  "note-text": "input",
  "note-kind": "select",
  "note-add": "button",
};

const noteId = "00000000-0000-4000-8000-000000000001";
const skipId = "00000000-0000-4000-8000-000000000002";
const heldSkipId = "00000000-0000-4000-8000-000000000003";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function setup() {
  const document = new FakeDocument();
  for (const id of elementIds) document.register(id, tags[id] ?? "div");
  vi.stubGlobal("document", document);
  const copied: string[] = [];
  const api = {
    copy: vi.fn(async (value: string) => {
      copied.push(value);
    }),
    changeCruiseNote: vi.fn(),
  } as unknown as DesktopApi;
  const view = mountCruiseInbox(api, vi.fn(), vi.fn());
  return { elements: document.elements, copied, view };
}

function suggestion(id: string, objective: string, extra: Partial<Suggestion> = {}): Suggestion {
  return {
    id,
    objective,
    evidence: "Evidence for " + objective,
    acceptanceCriteria: ["Outcome"],
    files: ["src/example.ts"],
    role: "review",
    agent: "Codex",
    round: 1,
    commit: "c".repeat(40),
    ...extra,
  };
}

function cruise(inbox: NonNullable<DesktopCruise["inbox"]>): DesktopCruise {
  return {
    cruiseId: "cruise-a",
    runId: "run-a",
    status: "running",
    commits: 1,
    cancelRequested: false,
    inbox,
  };
}

it("shows a retry in the cruise list only while the setup checkpoint is valid", () => {
  setup();
  const item = cruise({ version: 0, accepting: false, items: [] });
  item.status = "blocked";
  item.stage = {
    phase: "plan",
    preparing: true,
    waiting: true,
    retry: { reason: "setup", readyAt: 500, deadline: 1000 },
  };
  const { row, deadline } = cruiseRow(item, vi.fn());
  deadline.update(cruiseDeadlineHint(item, 100), 100);
  expect(row.textContent).toContain("等待重试");
  deadline.update(cruiseDeadlineHint(item, 1000), 1000);
  expect(row.textContent).not.toContain("等待重试");
  expect(row.querySelector<HTMLElement>(".cruise-state")?.dataset.state).toBe("blocked");
});

it("keeps closed-cruise suggestions as copyable history without a next-round preview", async () => {
  const { elements, copied, view } = setup();
  const item = suggestion("d".repeat(16), "Fix cropped captions", { pinned: true });
  view.update(
    cruise({
      version: 1,
      accepting: false,
      items: [{ id: noteId, kind: "task", text: "Keep docs", held: false }],
      suggestions: [item],
    }),
  );
  const summary = elements.get("note-summary")!;
  expect(summary.textContent).toContain("待办和建议 · 2");
  expect(summary.textContent).not.toContain("待评估");
  expect(summary.querySelector(".next-preview")).toBeNull();
  expect(elements.get("note-hint")!.textContent).toContain("建议仅供参考");
  const list = elements.get("note-list")!;
  expect(list.children).toHaveLength(2);
  const noteRow = list.children[0]!;
  const suggestionRow = list.children[1]!;
  expect(suggestionRow.textContent).toContain("Fix cropped captions");
  expect(suggestionRow.textContent).toContain("Evidence for Fix cropped captions");
  expect(suggestionRow.textContent).toContain("第 1 轮 · Codex · 审查");

  noteRow.querySelector("button")!.click();
  suggestionRow.querySelector("button")!.click();
  await Promise.resolve();
  expect(copied).toEqual([
    "Keep docs",
    ["Fix cropped captions", "Evidence for Fix cropped captions", "Outcome", "src/example.ts"].join(
      "\n",
    ),
  ]);
});

it("previews only the first selectable suggestion and excludes active skips by normalized objective", () => {
  const { elements, view } = setup();
  const skippedPinned = suggestion("b".repeat(16), "Fix cropped captions", { pinned: true });
  const skippedDuplicate = suggestion("c".repeat(16), "  fix   CROPPED captions ");
  const pinned = suggestion("d".repeat(16), "Add contrast", { pinned: true });
  const laterPinned = suggestion("e".repeat(16), "Later pinned", { pinned: true });
  const regular = suggestion("f".repeat(16), "Regular selectable");
  const held = suggestion("a".repeat(16), "Held item", { pinned: true, held: true });
  const items = [
    { id: skipId, kind: "skip" as const, text: "  FIX   cropped captions ", held: false },
    { id: heldSkipId, kind: "skip" as const, text: "Add contrast", held: true },
  ];
  view.update(
    cruise({
      version: 1,
      accepting: true,
      items,
      suggestions: [held, skippedPinned, skippedDuplicate, pinned, laterPinned, regular],
    }),
  );
  const summary = elements.get("note-summary")!;
  const list = elements.get("note-list")!;
  expect(summary.textContent).toContain("待办和建议 · 8");
  expect(summary.querySelector(".next-preview")?.textContent).toBe("待评估 · Add contrast");
  expect(list.children).toHaveLength(8);
  expect(list.textContent).toContain("Fix cropped captions");
  expect(list.textContent).toContain("Held item");

  view.update(
    cruise({
      version: 2,
      accepting: true,
      items,
      suggestions: [held, skippedPinned, skippedDuplicate],
    }),
  );
  expect(summary.textContent).toContain("待办和建议 · 5");
  expect(summary.textContent).not.toContain("待评估");
  expect(summary.querySelector(".next-preview")).toBeNull();
  expect(list.children).toHaveLength(5);
});
