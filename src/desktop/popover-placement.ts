/** Viewport-aware placement for the composer's top-layer routing popover.
 * Native popovers escape panel clipping, but their position still has to be
 * measured against the real window so every option stays reachable on short,
 * narrow or split-pane layouts. */

export interface PopoverAnchor {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

export interface PopoverViewport {
  width: number;
  height: number;
}

export interface PopoverPlacement {
  left: number;
  top: number;
  width: number;
  maxHeight: number;
  side: "top" | "bottom";
}

export const POPOVER_EDGE = 8;
export const POPOVER_GAP = 6;
export const POPOVER_WIDTH = 340;

export function popoverWidth(viewportWidth: number): number {
  return Math.max(0, Math.min(POPOVER_WIDTH, viewportWidth - POPOVER_EDGE * 2));
}

export function placePopover(
  anchor: PopoverAnchor,
  viewport: PopoverViewport,
  contentHeight: number,
): PopoverPlacement {
  const width = popoverWidth(viewport.width);
  const maxViewportHeight = Math.max(0, viewport.height - POPOVER_EDGE * 2);
  const naturalHeight = Math.min(Math.max(0, contentHeight), maxViewportHeight);
  const spaceAbove = Math.max(0, anchor.top - POPOVER_GAP - POPOVER_EDGE);
  const spaceBelow = Math.max(0, viewport.height - anchor.bottom - POPOVER_GAP - POPOVER_EDGE);
  const side =
    spaceAbove >= naturalHeight
      ? "top"
      : spaceBelow >= naturalHeight
        ? "bottom"
        : spaceAbove >= spaceBelow
          ? "top"
          : "bottom";
  const available = side === "top" ? spaceAbove : spaceBelow;
  const maxHeight = Math.max(0, Math.min(maxViewportHeight, available, naturalHeight));
  const height = Math.min(naturalHeight, maxHeight);
  const rawTop = side === "top" ? anchor.top - POPOVER_GAP - height : anchor.bottom + POPOVER_GAP;
  const top = Math.max(POPOVER_EDGE, Math.min(viewport.height - POPOVER_EDGE - height, rawTop));
  const maxLeft = Math.max(POPOVER_EDGE, viewport.width - POPOVER_EDGE - width);
  const left = Math.max(POPOVER_EDGE, Math.min(maxLeft, anchor.left));
  return { left, top, width, maxHeight, side };
}
