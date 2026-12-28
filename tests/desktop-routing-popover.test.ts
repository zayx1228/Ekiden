import { readFileSync } from "node:fs";

import { expect, it } from "vitest";

import {
  POPOVER_EDGE,
  POPOVER_WIDTH,
  placePopover,
  popoverWidth,
  type PopoverViewport,
} from "../src/desktop/popover-placement.js";

function reachable(
  placement: ReturnType<typeof placePopover>,
  viewport: PopoverViewport,
  contentHeight: number,
) {
  const renderedHeight = Math.min(contentHeight, placement.maxHeight);
  expect(placement.width).toBeGreaterThan(0);
  expect(placement.width).toBeLessThanOrEqual(viewport.width - POPOVER_EDGE * 2);
  expect(placement.left).toBeGreaterThanOrEqual(POPOVER_EDGE);
  expect(placement.left + placement.width).toBeLessThanOrEqual(viewport.width - POPOVER_EDGE);
  expect(placement.maxHeight).toBeGreaterThan(0);
  expect(placement.maxHeight).toBeLessThanOrEqual(viewport.height - POPOVER_EDGE * 2);
  expect(placement.top).toBeGreaterThanOrEqual(POPOVER_EDGE);
  expect(placement.top + renderedHeight).toBeLessThanOrEqual(viewport.height - POPOVER_EDGE);
}

it("keeps the routing panel inside a 720×580 starter window and scrolls tall content", () => {
  const viewport = { width: 720, height: 580 };
  const anchor = { top: 400, bottom: 431, left: 268, right: 382 };
  const contentHeight = 430;
  const placement = placePopover(anchor, viewport, contentHeight);

  expect(placement.side).toBe("top");
  expect(placement.maxHeight).toBeLessThan(contentHeight);
  expect(placement.maxHeight).toBe(anchor.top - 6 - POPOVER_EDGE);
  expect(placement.top).toBe(POPOVER_EDGE);
  expect(placement.top + placement.maxHeight).toBe(anchor.top - 6);
  expect(placement.width).toBe(POPOVER_WIDTH);
  expect(placement.left).toBe(anchor.left);
  reachable(placement, viewport, contentHeight);
});

it("prefers above when it fits, falls back below near the top, and stays near the trigger", () => {
  const viewport = { width: 1440, height: 900 };
  const above = placePopover({ top: 700, bottom: 731, left: 900, right: 1040 }, viewport, 280);
  expect(above.side).toBe("top");
  expect(above.top + 280).toBe(700 - 6);
  expect(above.left).toBe(900);
  reachable(above, viewport, 280);

  const below = placePopover({ top: 60, bottom: 91, left: 200, right: 320 }, viewport, 280);
  expect(below.side).toBe("bottom");
  expect(below.top).toBe(91 + 6);
  expect(below.maxHeight).toBe(280);
  reachable(below, viewport, 280);
});

it("uses the larger side and clamps horizontally in narrow or split-pane viewports", () => {
  for (const viewport of [
    { width: 320, height: 480 },
    { width: 520, height: 420 },
    { width: 900, height: 320 },
  ]) {
    for (const anchor of [
      { top: viewport.height * 0.45, bottom: viewport.height * 0.45 + 31, left: 4, right: 112 },
      {
        top: viewport.height * 0.55,
        bottom: viewport.height * 0.55 + 31,
        left: viewport.width - 120,
        right: viewport.width - 8,
      },
    ]) {
      const contentHeight = 520;
      const placement = placePopover(anchor, viewport, contentHeight);
      expect(popoverWidth(viewport.width)).toBeLessThanOrEqual(POPOVER_WIDTH);
      expect(placement.width).toBe(popoverWidth(viewport.width));
      expect(placement.maxHeight).toBeLessThan(contentHeight);
      expect(placement.side).toBe(
        anchor.top - 6 - POPOVER_EDGE >= viewport.height - anchor.bottom - 6 - POPOVER_EDGE
          ? "top"
          : "bottom",
      );
      reachable(placement, viewport, contentHeight);
    }
  }
});

it("recomputes a reachable position after the window shrinks or resizes around the trigger", () => {
  const contentHeight = 360;
  for (const viewport of [
    { width: 1280, height: 800 },
    { width: 720, height: 580 },
    { width: 640, height: 360 },
    { width: 360, height: 520 },
  ]) {
    const left = Math.min(300, viewport.width - 140);
    const top = Math.min(420, viewport.height - 60);
    const placement = placePopover(
      { top, bottom: top + 31, left, right: left + 120 },
      viewport,
      contentHeight,
    );
    reachable(placement, viewport, contentHeight);
  }
});

it("presents collaboration choices in a scrollable popover", () => {
  const html = readFileSync(new URL("../desktop/index.html", import.meta.url), "utf8");
  const css = readFileSync(new URL("../desktop/styles.css", import.meta.url), "utf8");
  const section = html.match(/<section[^>]*id="routing-options"[\s\S]*?<\/section>/)?.[0];
  expect(section).toContain('popover="manual"');
  expect(section).toContain("hidden");
  expect(section).toContain("路由与协作");
  expect(section).toContain('name="routing" value="auto" checked');
  expect(section).toContain('name="routing" value="solo"');
  expect(section).toContain("自动分工");
  expect(section).toContain("自动选一位");
  expect(section).not.toContain('type="number"');
  expect(css).toMatch(/\.popover\s*\{[^}]*position:\s*fixed;/);
  expect(css).toMatch(/\.popover\s*\{[^}]*overflow-y:\s*auto;/);
});
