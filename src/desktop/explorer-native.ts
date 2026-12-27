import { Menu, type BrowserWindow, type MenuItemConstructorOptions } from "electron";
import { z } from "zod";
import { explorerGroups, type ExplorerCommand } from "./explorer-menu.js";

const position = z.number().nonnegative().max(100_000);
const menuInput = z.strictObject({
  kind: z.enum(["root", "file", "directory", "link"]),
  expanded: z.boolean(),
  document: z.boolean(),
  canPaste: z.boolean(),
  comparison: z.enum(["selected", "ready"]).optional(),
  x: position,
  y: position,
});

/** Native menus supply keyboard navigation, screen-reader roles, positioning
 * at the display edges and the OS's own contrast and zoom settings. */
export function showExplorerMenu(window: BrowserWindow, value: unknown) {
  const input = menuInput.parse(value);
  return new Promise<ExplorerCommand | null>((resolve) => {
    const template: MenuItemConstructorOptions[] = [];
    for (const group of explorerGroups(input, process.platform)) {
      if (template.length) template.push({ type: "separator" });
      for (const { label, command, enabled, accelerator } of group) {
        template.push({
          label,
          enabled,
          ...(accelerator && { accelerator, registerAccelerator: false }),
          click: () => resolve(command),
        });
      }
    }
    const zoom = window.webContents.getZoomFactor();
    Menu.buildFromTemplate(template).popup({
      window,
      x: Math.round(input.x * zoom),
      y: Math.round(input.y * zoom),
      callback: () => setImmediate(() => resolve(null)),
    });
  });
}
